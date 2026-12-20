// CTT's own automation engine.
//
// How it works, because the shape matters more than any individual function:
//
//   A run is a durable row, not an in-memory job. A Worker invocation lasts
//   seconds and an automation can wait days between steps, so progress lives
//   in the database. Each run records which step it is on and when it is next
//   due. A cron claims whatever is due and advances it.
//
//   Steps execute until one of three things happens: the list ends, a wait
//   step defers the run, or an action throws. A throw is retried a few times
//   with backoff and then the run is marked failed with the reason kept, so a
//   transient email hiccup does not silently drop somebody's follow-up.
//   A PermanentError skips the retries: an unset API key or an unverified
//   sending domain will not fix itself, and a run left waiting on one reads
//   as patience on the automation screen when it is really a broken step.
//
//   Triggers only enqueue. They never execute inline, because the request that
//   fired the trigger, a form submission say, must not be slowed down or made
//   to fail by an automation that is misconfigured.

import { uid, now, clean, cleanText, oneOf, PermanentError } from './util.js';
import { tenantFor } from './tenant.js';
import { sendAutomationEmail, automationEmailHtml } from './email.js';
import { isSuppressed, unsubscribeToken, marketingFooter } from './suppression.js';

export const TRIGGERS = [
  'form.submitted',
  'contact.created',
  'booking.created',
  'booking.final_payment_due',
  // The travel moments worth saying something at. The portal already finds
  // these for its own to-do lists; firing them as triggers lets a GoHighLevel
  // campaign do the talking instead of the advisor remembering to.
  'booking.returned',
  // A trip a set number of days from sailing. The days are the automation's own:
  // online check-in, passports, final documents and "what to pack" all have a
  // different distance from departure, and one trigger with a number serves them all.
  'booking.departing',
  // The client said yes. Until now that was recorded and nothing followed it,
  // so the form, the deposit reminder and the welcome all waited on an advisor
  // noticing. It is the one moment in the whole arc where the client has just
  // acted and is still paying attention.
  'option.chosen',
  // And the client said no, which until now the portal had no way to hear at
  // all. Worth a campaign more than the yes is: somebody who declined this
  // year is a warm lead next year, and the advisor who says nothing after a no
  // is the reason they book with somebody else.
  'quote.declined',
  // And the yes. Fired where the client accepted a quote that had nothing to
  // choose between; where they picked an option, option.chosen already says so
  // and says which one.
  'quote.accepted',
];

export const ACTIONS = [
  'wait', 'send_email', 'create_task', 'notify_team',
];

// Actions that existed when the CRM did.
//
// send_sms needed a phone number and a messaging provider, add_tag and
// add_note wrote onto a CRM contact, and add_to_workflow handed somebody to a
// drip campaign built in the CRM. None of those have anywhere to go now.
//
// Named rather than deleted, because automations already saved carry these
// steps and will be run again. An unknown action is skipped with "unknown
// action", which reads like a bug in the portal; this reads like what
// happened, and the run carries on to the steps that still work.
const RETIRED = {
  send_sms: 'sending SMS needed the CRM',
  add_tag: 'contact tags lived in the CRM',
  add_note: 'contact notes lived in the CRM',
  add_to_workflow: 'workflows lived in the CRM',
};


const MAX_RUNS_PER_PASS = 25;
const MAX_STEPS_PER_PASS = 20;
const MAX_ATTEMPTS = 4;

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------
export function parseSteps(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const s of list.slice(0, 40)) {
    const action = oneOf(s.action, ACTIONS);
    const step = { action };
    if (action === 'wait') {
      step.minutes = Math.max(1, Math.min(Number(s.minutes) || 60, 60 * 24 * 90));
    } else if (action === 'send_email') {
      step.subject = clean(s.subject, 200);
      // Paragraphs kept. clean() turns every run of whitespace into one space,
      // which is right for a subject line and made every email an automation
      // sent read as a single wall of text.
      step.body = cleanText(s.body, 6000);
      if (!step.subject || !step.body) continue;
      // Stated rather than guessed. A note about somebody's own booking is
      // transactional and always sends; anything they could reasonably not
      // want is marketing, checks the suppression list and carries a footer
      // with a postal address and a way out. Defaulting to transactional
      // keeps every automation written before this behaving as it did.
      step.marketing = Boolean(s.marketing);
    } else if (action === 'create_task') {
      step.title = clean(s.title, 160);
      step.dueInDays = Math.max(0, Math.min(Number(s.dueInDays) || 1, 365));
      if (!step.title) continue;
    } else if (action === 'notify_team') {
      step.subject = clean(s.subject, 200) || 'Automation notification';
      step.body = cleanText(s.body, 4000);
      if (!step.body) continue;
    }
    out.push(step);
  }
  return out;
}

export function hydrateAutomation(row) {
  if (!row) return null;
  let steps = [];
  let cfg = {};
  try { steps = JSON.parse(row.steps_json); } catch { steps = []; }
  try { cfg = row.trigger_config_json ? JSON.parse(row.trigger_config_json) : {}; } catch { cfg = {}; }
  return {
    id: row.id,
    // Who the automation belongs to. A step that makes a task has to make it
    // for somebody, and the owner is the only answer that is always right.
    ownerId: row.created_by || null,
    name: row.name,
    description: row.description || '',
    triggerType: row.trigger_type,
    triggerConfig: cfg,
    steps,
    active: row.active === 1,
    runsStarted: row.runs_started || 0,
    runsDone: row.runs_done || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Templating
//
// Deliberately tiny: {{first_name}} style substitution against the run's
// context, with anything unknown replaced by empty string rather than left as
// a visible placeholder. A client should never receive "Hi {{first_name}}".
// ---------------------------------------------------------------------------
export function fill(template, context) {
  return String(template || '').replace(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi, (_, key) => {
    const value = key.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), context);
    return value == null ? '' : String(value);
  });
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------
/**
 * Starts every active automation matching a trigger. Never throws: a broken
 * automation must not break the thing that fired it.
 */
// How long after crossing its line a trip still counts as having just crossed it.
const DEPARTING_GRACE_DAYS = 7;

export async function fireTrigger(env, agencyId, triggerType, context = {}, { key = null } = {}) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM automations
        WHERE agency_id = ? AND trigger_type = ? AND active = 1`
    ).bind(agencyId, triggerType).all();

    for (const row of results || []) {
      const a = hydrateAutomation(row);
      if (!a.steps.length) continue;

      // trigger_config narrows which events match, e.g. one specific form.
      if (a.triggerConfig.formId && a.triggerConfig.formId !== context.formId) continue;

      // And, for a form that asks it, which answer the guest gave to "where are you with the cruise".
      // Only a guide signup that said so carries one, so this never matches anything else.
      if (a.triggerConfig.guideStatus && a.triggerConfig.guideStatus !== context.guide_status) continue;

      // A trip is "departing" for an automation once it is inside that automation's own
      // distance, and for a week after: the week is a catch-up so a trip entered, or an
      // automation switched on, just after the line does not send to every trip already
      // inside it, only to the ones that crossed it lately.
      if (triggerType === 'booking.departing') {
        const days = Number(a.triggerConfig.daysBefore) || 0;
        const left = Number(context.days_to_go);
        if (!days || !(left <= days && left > days - DEPARTING_GRACE_DAYS)) continue;
      }

      const ts = now();
      try {
        // A repeat insert for the same key hits the partial unique index and
        // throws, which is exactly what should happen: the event already
        // started a run and must not start another.
        await env.DB.prepare(
          `INSERT INTO automation_runs
             (id, automation_id, agency_id, contact_id, contact_email, contact_name,
              context_json, step_index, status, next_run_at, trigger_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?)`
        ).bind(uid(), a.id, agencyId, context.contactId || null,
               context.email || null, context.name || null,
               JSON.stringify({ ...context, ownerId: a.ownerId }), ts, key, ts, ts).run();
      } catch (e) {
        if (key && /UNIQUE|constraint/i.test(String(e.message || e))) continue;
        throw e;
      }

      await env.DB.prepare('UPDATE automations SET runs_started = runs_started + 1 WHERE id = ?')
        .bind(a.id).run();
    }
  } catch (e) {
    console.error('fireTrigger', triggerType, e);
  }
}

async function log(env, run, stepIndex, action, status, detail) {
  try {
    await env.DB.prepare(
      `INSERT INTO automation_logs (id, run_id, automation_id, step_index, action, status, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(uid(), run.id, run.automation_id, stepIndex, action, status,
           detail ? String(detail).slice(0, 500) : null, now()).run();
  } catch (e) {
    console.error('automation log', e);
  }
}

/**
 * The agency record behind a run's partition.
 *
 * A run carries an agency id and the footer needs the agency's name and
 * address, so this is a read by primary key. It used to be a search by
 * sub-account, which could match two agencies or none. One lookup per marketing
 * send, which is the rate marketing sends happen at.
 *
 * Null when the agency has been deleted, which suppresses nothing and puts no
 * address in the footer rather than inventing either.
 */
// The same one-liner email.js, share.js and publicform.js each keep privately.
// Worth a shared home one day; not worth a fifth import today.
function appUrl(env) {
  return (env.APP_URL || 'https://cttagents.com').replace(/\/$/, '');
}

async function agencyRecord(env, agencyId) {
  if (!agencyId) return null;
  try {
    return await env.DB.prepare(
      'SELECT id, name, address FROM agencies WHERE id = ? LIMIT 1'
    ).bind(agencyId).first();
  } catch (e) {
    console.error('agencyRecord', e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function runStep(env, run, step, context) {
  switch (step.action) {
    case 'send_email': {
      const to = context.email;
      if (!to) return { status: 'skipped', detail: 'no email address on the contact' };

      // Every email to a client carries its way out, marketing or not, and an
      // automatic one goes to nobody who has used it.
      const agency = await agencyRecord(env, run.agency_id);
      if (await isSuppressed(env, agency?.id || null, to)) {
        // Skipped, not failed. The run carries on to whatever follows,
        // because a person who opted out of the newsletter has not opted out
        // of the task the next step creates for their advisor.
        return { status: 'skipped', detail: `${to} has unsubscribed` };
      }
      const unsubscribeUrl = `${appUrl(env)}/u/${await unsubscribeToken(env, agency?.id || null, to)}`;
      const footer = marketingFooter({ agencyName: agency?.name, unsubscribeUrl });

      // Replies go to a person. Without this a client answering "are you sailing this
      // winter" or "I cannot check in" is writing to noreply@, and the answer is lost.
      let replyTo = context.advisor_email || null;
      if (!replyTo && context.ownerId) {
        const owner = await env.DB.prepare('SELECT email, notify_email FROM users WHERE id = ?')
          .bind(context.ownerId).first().catch(() => null);
        replyTo = (owner && (owner.notify_email || owner.email)) || null;
      }
      await sendAutomationEmail(env, to, fill(step.subject, context), fill(step.body, context),
        { footer, unsubscribeUrl, replyTo });
      return { status: 'ok', detail: `emailed ${to}, with an opt out` };
    }
    // The advisor's own to-do list, not a contact task in a CRM that is gone.
    // This is the one retired action with a real home to move to, and the home
    // is better: a task made here shows up on /app/tasks, in the morning
    // digest, and in the overdue count, alongside every task made by hand.
    case 'create_task': {
      if (!context.ownerId) return { status: 'skipped', detail: 'no owner for the task' };
      const title = fill(step.title, context);
      if (!title) return { status: 'skipped', detail: 'no title' };
      const due = new Date(Date.now() + (step.dueInDays || 0) * 86400000)
        .toISOString().slice(0, 10);
      const ts = now();
      await env.DB.prepare(
        `INSERT INTO tasks (id, user_id, title, notes, due_date, priority, kind,
           booking_id, client_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'normal', 'follow_up', ?, ?, ?, ?)`
      ).bind(uid(), context.ownerId, title.slice(0, 160),
             `Made by an automation.`, due,
             context.bookingId || null, context.clientId || null, ts, ts).run();
      return { status: 'ok', detail: `task for ${due}` };
    }
    case 'notify_team': {
      const to = env.NOTIFY_EMAIL;
      if (!to) return { status: 'skipped', detail: 'NOTIFY_EMAIL is not set' };
      // To the team's own address, so there is nobody to unsubscribe.
      await sendAutomationEmail(env, to, fill(step.subject, context), fill(step.body, context), { internal: true });
      return { status: 'ok', detail: `notified ${to}` };
    }
    default:
      return RETIRED[step.action]
        ? { status: 'skipped', detail: `${step.action} is no longer available: ${RETIRED[step.action]}` }
        : { status: 'skipped', detail: `unknown action ${step.action}` };
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------
/** Advances one run as far as it can go. Returns its final status. */
async function advanceRun(env, run) {
  // Unscoped on purpose: the id comes from the run being advanced, not from a
  // request, and the run already carries the location it belongs to.
  const autoRow = await env.DB.prepare('SELECT * FROM automations WHERE id = ?')
    .bind(run.automation_id).first();
  const automation = hydrateAutomation(autoRow);

  if (!automation || !automation.active) {
    await env.DB.prepare("UPDATE automation_runs SET status='cancelled', updated_at=? WHERE id=?")
      .bind(now(), run.id).run();
    return 'cancelled';
  }

  let context = {};
  try { context = run.context_json ? JSON.parse(run.context_json) : {}; } catch { context = {}; }
  context.email = context.email || run.contact_email || '';
  context.name = context.name || run.contact_name || '';
  context.contactId = context.contactId || run.contact_id || null;
  const parts = String(context.name || '').split(/\s+/);
  context.first_name = context.first_name || parts[0] || '';
  context.last_name = context.last_name || parts.slice(1).join(' ') || '';

  let index = run.step_index;

  for (let n = 0; n < MAX_STEPS_PER_PASS; n++) {
    if (index >= automation.steps.length) {
      await env.DB.prepare("UPDATE automation_runs SET status='done', step_index=?, updated_at=? WHERE id=?")
        .bind(index, now(), run.id).run();
      await env.DB.prepare('UPDATE automations SET runs_done = runs_done + 1 WHERE id = ?')
        .bind(automation.id).run();
      return 'done';
    }

    const step = automation.steps[index];

    if (step.action === 'wait') {
      const due = now() + step.minutes * 60;
      await env.DB.prepare(
        "UPDATE automation_runs SET status='waiting', step_index=?, next_run_at=?, attempts=0, updated_at=? WHERE id=?"
      ).bind(index + 1, due, now(), run.id).run();
      await log(env, run, index, 'wait', 'ok', `waiting ${step.minutes} minutes`);
      return 'waiting';
    }

    try {
      const res = await runStep(env, run, step, context);
      await log(env, run, index, step.action, res.status, res.detail);
      index += 1;
      await env.DB.prepare('UPDATE automation_runs SET step_index=?, attempts=0, updated_at=? WHERE id=?')
        .bind(index, now(), run.id).run();
    } catch (e) {
      const attempts = (run.attempts || 0) + 1;
      const message = String(e && e.message ? e.message : e).slice(0, 400);
      const permanent = e instanceof PermanentError || e?.permanent === true;
      await log(env, run, index, step.action, 'error', message);

      if (permanent || attempts >= MAX_ATTEMPTS) {
        // next_run_at is zeroed with it. Nothing claims a failed run, but a
        // failed row still carrying a future retry time reads as though one is
        // coming. Zero rather than NULL because the column is NOT NULL.
        await env.DB.prepare(
          "UPDATE automation_runs SET status='failed', attempts=?, last_error=?, next_run_at=0, updated_at=? WHERE id=?"
        ).bind(attempts, message, now(), run.id).run();
        return 'failed';
      }
      // Back off and try this same step again on a later pass.
      await env.DB.prepare(
        "UPDATE automation_runs SET status='waiting', attempts=?, last_error=?, next_run_at=?, updated_at=? WHERE id=?"
      ).bind(attempts, message, now() + attempts * 300, now(), run.id).run();
      return 'retrying';
    }
  }

  // Hit the per-pass ceiling. Leave it due immediately so the next pass
  // continues rather than stalling a long automation.
  await env.DB.prepare(
    "UPDATE automation_runs SET status='pending', step_index=?, next_run_at=?, updated_at=? WHERE id=?"
  ).bind(index, now(), now(), run.id).run();
  return 'continuing';
}

/**
 * Time based triggers.
 *
 * Everything else fires from a user action. This is the one that has to be
 * looked for, so the cron sweeps unpaid payments falling due inside the
 * window and fires one run per payment, keyed on the payment id so a week of
 * passes produces exactly one reminder.
 */
export async function scanTimeTriggers(env, agencyId, { withinDays = 7 } = {}) {
  const through = new Date(Date.now() + withinDays * 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);

  // Only the payments belonging to advisors in this agency.
  //
  // This once swept every advisor's payments in the database and fired the
  // calling partition's automations against all of them. Narrowing it to the
  // old sub-account key fixed less than it looked: an advisor without one of
  // their own fell back to a single shared default, so on a multi-agency portal
  // the sweep still crossed agencies. The agency is the fence, so it is the
  // key. See 0073_agency_partition.sql.
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.kind, p.amount_cents, p.due_date,
            b.client_name, b.supplier, b.product_name, b.depart_date, b.ghl_contact_id
       FROM booking_payments p
       JOIN bookings b ON b.id = p.booking_id
       JOIN users u ON u.id = p.user_id
      WHERE u.agency_id = ?
        AND p.paid_date IS NULL
        AND p.due_date IS NOT NULL
        AND p.due_date >= ? AND p.due_date <= ?
        AND b.status IN ('quoted','booked')
      LIMIT 200`
  ).bind(agencyId, today, through).all();

  let fired = 0;

  // Clients home from a trip and not yet welcomed back. Same location filter as
  // the payments above, and for the same reason: one advisor's clients must
  // never reach another advisor's campaigns.
  const { results: home } = await env.DB.prepare(
    `SELECT b.id, b.client_name, b.supplier, b.product_name, b.return_date,
            b.ghl_contact_id
       FROM bookings b
       JOIN users u ON u.id = b.user_id
      WHERE u.agency_id = ?
        AND b.status = 'travelled'
        AND b.personal = 0
        AND b.welcomed_at IS NULL
        AND b.return_date IS NOT NULL
        AND b.return_date <= ?
      LIMIT 100`
  ).bind(agencyId, today).all();

  for (const row of home || []) {
    await fireTrigger(env, agencyId, 'booking.returned', {
      bookingId: row.id,
      contactId: row.ghl_contact_id || null,
      name: row.client_name,
      supplier: row.supplier || '',
      product: row.product_name || '',
      return_date: row.return_date || '',
    }, { key: `home:${row.id}` });
    fired += 1;
  }

  // Trips a set distance from sailing, for whichever automations ask for one. Looked at
  // only when there is one, because it reads every booked trip in the next year.
  const { results: asking } = await env.DB.prepare(
    `SELECT trigger_config_json FROM automations
      WHERE agency_id = ? AND trigger_type = 'booking.departing' AND active = 1`
  ).bind(agencyId).all();
  const furthest = Math.max(0, ...(asking || []).map((r) => {
    try { return Number(JSON.parse(r.trigger_config_json || '{}').daysBefore) || 0; } catch { return 0; }
  }));
  if (furthest) {
    const outer = new Date(Date.now() + furthest * 86400000).toISOString().slice(0, 10);
    const { results: leaving } = await env.DB.prepare(
      `SELECT b.id, b.user_id, b.client_id, b.client_name, b.supplier, b.product_name,
              b.depart_date, b.return_date, b.ghl_contact_id, c.email AS client_email,
              u.first_name AS advisor_first, COALESCE(u.notify_email, u.email) AS advisor_email
         FROM bookings b
         JOIN users u ON u.id = b.user_id
         LEFT JOIN clients c ON c.id = b.client_id AND c.user_id = b.user_id
        WHERE u.agency_id = ?
          AND b.status = 'booked'
          AND b.personal = 0
          AND b.depart_date > ? AND b.depart_date <= ?
        ORDER BY b.depart_date ASC
        LIMIT 500`
    ).bind(agencyId, today, outer).all();

    for (const row of leaving || []) {
      const left = Math.round((Date.parse(`${row.depart_date}T00:00:00Z`)
        - Date.parse(`${today}T00:00:00Z`)) / 86400000);
      await fireTrigger(env, agencyId, 'booking.departing', {
        bookingId: row.id,
        clientId: row.client_id || null,
        contactId: row.ghl_contact_id || null,
        email: row.client_email || null,
        name: row.client_name,
        supplier: row.supplier || '',
        product: row.product_name || '',
        depart_date: row.depart_date || '',
        return_date: row.return_date || '',
        days_to_go: left,
        // The booking's own advisor signs it and takes the replies.
        advisor: row.advisor_first || '',
        advisor_email: row.advisor_email || '',
      }, { key: `depart:${row.id}` });
      fired += 1;
    }
  }

  for (const row of results || []) {
    await fireTrigger(env, agencyId, 'booking.final_payment_due', {
      paymentId: row.id,
      kind: row.kind,
      amount: (row.amount_cents / 100).toFixed(2),
      due_date: row.due_date,
      contactId: row.ghl_contact_id || null,
      name: row.client_name,
      supplier: row.supplier || '',
      product: row.product_name || '',
      depart_date: row.depart_date || '',
    }, { key: row.id });
    fired += 1;
  }
  return { candidates: (results || []).length, fired };
}

/**
 * Housekeeping. Finished runs and their logs accumulate forever otherwise, and
 * a busy automation firing on every form submission fills the table with rows
 * nobody will read again. Keeps recent history for the activity view and drops
 * anything older; failed runs are kept longer because they are the ones
 * someone may still want to look at.
 */
export async function purgeOldRuns(env, { doneAfterDays = 30, failedAfterDays = 90 } = {}) {
  const doneBefore = now() - doneAfterDays * 86400;
  const failedBefore = now() - failedAfterDays * 86400;

  await env.DB.prepare(
    `DELETE FROM automation_logs WHERE run_id IN (
       SELECT id FROM automation_runs
        WHERE (status IN ('done','cancelled') AND updated_at < ?)
           OR (status = 'failed' AND updated_at < ?))`
  ).bind(doneBefore, failedBefore).run();

  const res = await env.DB.prepare(
    `DELETE FROM automation_runs
      WHERE (status IN ('done','cancelled') AND updated_at < ?)
         OR (status = 'failed' AND updated_at < ?)`
  ).bind(doneBefore, failedBefore).run();

  return { removed: res.meta?.changes || 0 };
}

/** One scheduled pass over everything that is due. */
export async function processDueRuns(env, { automationId = null } = {}) {
  // Oldest first, because a queue that serves the newest arrival first is not
  // a queue. The ceiling is what keeps a pass inside a Worker's budget, and it
  // is also why this can be asked for one automation: a run triggered a second
  // ago sits behind everything already due, so "did my automation fire" is a
  // question a full pass cannot answer while anything is queued ahead of it.
  const { results } = await env.DB.prepare(
    `SELECT * FROM automation_runs
      WHERE status IN ('pending','waiting') AND next_run_at <= ?
        AND (? IS NULL OR automation_id = ?)
      ORDER BY next_run_at ASC LIMIT ?`
  ).bind(now(), automationId, automationId, MAX_RUNS_PER_PASS).all();

  const out = { processed: 0, done: 0, waiting: 0, failed: 0 };
  for (const run of results || []) {
    try {
      const status = await advanceRun(env, run);
      out.processed += 1;
      if (status === 'done') out.done += 1;
      if (status === 'waiting') out.waiting += 1;
      if (status === 'failed') out.failed += 1;
    } catch (e) {
      console.error('advanceRun', run.id, e);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Portal API
// ---------------------------------------------------------------------------
import { json, badRequest, notFound, readJson } from './util.js';
import { requireUser } from './auth.js';
import * as db from './db.js';

export async function handleListAutomations(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const agencyId = tenantFor(env, user);

  const { results } = await env.DB.prepare(
    `SELECT a.*,
       (SELECT COUNT(*) FROM automation_runs r WHERE r.automation_id = a.id AND r.status IN ('pending','waiting')) AS active_runs,
       (SELECT COUNT(*) FROM automation_runs r WHERE r.automation_id = a.id AND r.status = 'failed') AS failed_runs
     FROM automations a WHERE a.agency_id = ? ORDER BY a.updated_at DESC`
  ).bind(agencyId).all();

  return json({
    automations: (results || []).map((r) => ({
      ...hydrateAutomation(r),
      activeRuns: r.active_runs || 0,
      failedRuns: r.failed_runs || 0,
    })),
    triggers: TRIGGERS,
    actions: ACTIONS,
  });
}

export async function handleGetAutomation(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Scoped by location. The runs below carry contact names and email
  // addresses, and knowing an id is not the same as being allowed to see it.
  const row = await env.DB.prepare('SELECT * FROM automations WHERE id = ? AND agency_id = ?')
    .bind(id, tenantFor(env, user)).first();
  if (!row) return notFound('Automation not found.');

  const { results: runs } = await env.DB.prepare(
    `SELECT id, contact_name, contact_email, status, step_index, next_run_at, last_error, created_at
       FROM automation_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT 50`
  ).bind(id).all();

  const { results: logs } = await env.DB.prepare(
    `SELECT step_index, action, status, detail, created_at
       FROM automation_logs WHERE automation_id = ? ORDER BY created_at DESC LIMIT 100`
  ).bind(id).all();

  return json({ automation: hydrateAutomation(row), runs: runs || [], logs: logs || [] });
}

export async function handleSaveAutomation(request, env, id = null) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const body = await readJson(request);
  const name = clean(body.name, 120);
  if (!name) return badRequest('Give the automation a name.');

  const triggerType = oneOf(body.triggerType, TRIGGERS);
  const steps = parseSteps(body.steps);
  if (!steps.length) return badRequest('Add at least one step.');

  // A run that opens with a wait and never acts is almost always a mistake,
  // and it is invisible until someone wonders why nothing happened.
  if (steps.every((s) => s.action === 'wait')) {
    return badRequest('This automation only waits. Add a step that does something.');
  }

  const agencyId = tenantFor(env, user);
  const cfg = {};
  if (clean(body.formId, 64)) cfg.formId = clean(body.formId, 64);
  if (['planning', 'soon', 'booked'].includes(clean(body.guideStatus, 20))) cfg.guideStatus = clean(body.guideStatus, 20);
  if (triggerType === 'booking.departing') {
    const days = Math.round(Number(body.daysBefore));
    if (!(days >= 1 && days <= 365)) return badRequest('How many days before departure? Between 1 and 365.');
    cfg.daysBefore = days;
  }
  const ts = now();

  if (id) {
    const res = await env.DB.prepare(
      `UPDATE automations SET name=?, description=?, trigger_type=?, trigger_config_json=?,
         steps_json=?, active=?, updated_at=? WHERE id=? AND agency_id=?`
    ).bind(name, clean(body.description, 400), triggerType, JSON.stringify(cfg),
           JSON.stringify(steps), body.active === false ? 0 : 1, ts, id, agencyId).run();
    if (!res.meta || res.meta.changes === 0) return notFound('Automation not found.');
    await db.logActivity(env, user.id, 'automation.update', `Updated ${name}`, { id });
  } else {
    id = uid();
    await env.DB.prepare(
      `INSERT INTO automations (id, agency_id, name, description, trigger_type,
         trigger_config_json, steps_json, active, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, agencyId, name, clean(body.description, 400), triggerType,
           JSON.stringify(cfg), JSON.stringify(steps),
           body.active === false ? 0 : 1, user.id, ts, ts).run();
    await db.logActivity(env, user.id, 'automation.create', `Created ${name}`, { id });
  }

  const row = await env.DB.prepare('SELECT * FROM automations WHERE id = ? AND agency_id = ?')
    .bind(id, agencyId).first();
  return json({ ok: true, automation: hydrateAutomation(row) });
}

export async function handleDeleteAutomation(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const res = await env.DB.prepare('DELETE FROM automations WHERE id = ? AND agency_id = ?')
    .bind(id, tenantFor(env, user)).run();
  if (!res.meta || res.meta.changes === 0) return notFound('Automation not found.');
  await db.logActivity(env, user.id, 'automation.delete', 'Deleted an automation', { id });
  return json({ ok: true });
}

/** Runs a pass now rather than waiting for the cron. Useful while testing one. */
export async function handleRunAutomations(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const body = await readJson(request).catch(() => ({}));
  const only = clean(body.automationId, 80) || null;

  // Asked about one automation, check it belongs to this location first: an
  // id is not permission to run somebody else's rules.
  if (only) {
    const owned = await env.DB.prepare(
      'SELECT id FROM automations WHERE id = ? AND agency_id = ?'
    ).bind(only, tenantFor(env, user)).first();
    if (!owned) return notFound('Automation not found.');
  }

  await scanTimeTriggers(env, tenantFor(env, user)).catch(() => null);
  const result = await processDueRuns(env, { automationId: only });
  await db.logActivity(env, user.id, 'automation.run',
    only ? 'Ran one automation' : 'Ran a pass', result);
  return json({ ok: true, result });
}

// ---------------------------------------------------------------------------
// Reading an email before it goes
// ---------------------------------------------------------------------------

// What each trigger would put in the context, with made up people and dates. These are only for the preview: they are
// the keys the real triggers send, so a placeholder that is filled here is filled in a real send too.
const SAMPLE_PERSON = {
  name: 'Sam Sample', first_name: 'Sam', last_name: 'Sample', full_name: 'Sam Sample',
  email: 'sam@example.com', phone: '(555) 010-0199',
};
const SAMPLE_TRIP = {
  supplier: 'Royal Caribbean', product: 'Harmony of the Seas', cruise: 'Margaritaville at Sea Paradise',
  depart_date: '2027-03-13', return_date: '2027-03-20', days_to_go: 60,
};
const SAMPLE_BY_TRIGGER = {
  'form.submitted': { ...SAMPLE_PERSON, ...SAMPLE_TRIP, formName: 'Free Guide' },
  'contact.created': { ...SAMPLE_PERSON, ...SAMPLE_TRIP },
  'booking.created': { ...SAMPLE_PERSON, ...SAMPLE_TRIP, final_payment_due: '2026-12-13' },
  'booking.returned': { ...SAMPLE_PERSON, ...SAMPLE_TRIP },
  'booking.departing': { ...SAMPLE_PERSON, ...SAMPLE_TRIP },
  'booking.final_payment_due': { ...SAMPLE_PERSON, ...SAMPLE_TRIP, kind: 'final', amount: '1840.00', due_date: '2026-12-13' },
  'option.chosen': { ...SAMPLE_PERSON, option: 'Balcony', amount: 184000, part: 'the whole trip', chosen_by: 'client' },
  'quote.accepted': { ...SAMPLE_PERSON, amount: 184000 },
  'quote.declined': { ...SAMPLE_PERSON, amount: 184000 },
};

/**
 * POST /api/automations/preview { subject, body, triggerType } : an email step as it would read, in the real layout with the
 * real footer, filled in with sample details. A placeholder nobody has a sample for shows in [brackets] and is listed, so it is
 * obvious which ones depend on what the person typed in the form.
 */
export async function handlePreviewAutomationEmail(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const body = await readJson(request);
  const subjectText = clean(body.subject, 200);
  const bodyText = cleanText(body.body, 6000);
  if (!subjectText && !bodyText) return badRequest('There is nothing written to show yet.');

  const advisor = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email;
  const base = {
    ...(SAMPLE_BY_TRIGGER[body.triggerType] || SAMPLE_PERSON),
    advisor_name: advisor, advisor_first_name: user.first_name || advisor, advisor_email: user.notify_email || user.email,
    agency_name: user.agency_name || '',
  };
  // Anything the template mentions that has no sample is shown in brackets rather than left blank, because blank is what the
  // person would really get and the writer needs to see where.
  const unknown = new Set();
  const context = { ...base };
  for (const m of `${subjectText} ${bodyText}`.matchAll(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi)) {
    const key = m[1];
    const has = key.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), context);
    if (has == null) { unknown.add(key); context[key] = `[${key}]`; }
  }

  const agency = await agencyRecord(env, user.agency_id);
  // A note to the team's own address carries no footer, the same as when it is sent.
  const footer = body.internal === true ? undefined
    : marketingFooter({ agencyName: agency && agency.name, unsubscribeUrl: `${(env.APP_URL || 'https://cttagents.com').replace(/\/$/, '')}/u/preview` });
  const subject = fill(subjectText, context);
  return json({
    ok: true,
    subject,
    html: automationEmailHtml(env, subject, fill(bodyText, context), footer),
    unknown: [...unknown],
  });
}
