// The marketing pipeline: people who have not booked yet.
//
// A card here is a person, not a deal. Somebody rang, or a form came in, or a
// client sent a friend, and the question the board answers is "who have I got
// and who have I not rung back". That is a different question from the
// reservation board next door, which is about trips that already exist, and
// keeping them apart is the point: one is people, the other is money.
//
// A lead is a `clients` row with a stage on it, not a row in a leads table.
// Same person, earlier. Two tables would mean whoever rang in March and booked
// in June exists twice, and this portal has already paid for that lesson once,
// with CRM contacts sitting beside clients and the same name typed in twice.
//
// They leave the board by booking, and that is derived from whether a
// reservation exists rather than from anybody remembering to move the card. A
// pipeline whose last column has to be maintained by hand is a pipeline whose
// last column is wrong.

import { json, badRequest, notFound, uid, now, clean, cleanText, cleanDate, oneOf, oneOfOrNull, readJson }
  from './util.js';
import { requireUser } from './auth.js';
import { tenantFor } from './tenant.js';
import * as db from './db.js';
import { layout, sendHtml } from './email.js';
import { brandForUser } from './brand.js';
import { isSuppressed } from './suppression.js';
import { fillWords, wordingFor, greeting, LEAD_HELLO, LEAD_FOLLOWUP } from './tripemails.js';
import { escapeHtml, PermanentError, toCents } from './util.js';
import { SOURCE_KINDS, SOURCE_KIND_IDS } from './attribution.js';
import { dayInZone, zoneOfUser } from './eventzone.js';
import { readTrip, tripTotals } from './quicktrip.js';

// Where somebody is in the conversation, in the words an advisor would use.
// "Booked" is not here on purpose: it is a fact about reservations, so it is
// counted rather than staged.
export const LEAD_STAGES = [
  { id: 'new', name: 'New' },
  { id: 'contacted', name: 'Reached out' },
  { id: 'talking', name: 'In conversation' },
  // A quote has gone out by email and nothing has come back yet. Moved here by the send itself, so nobody drags it.
  { id: 'quoted', name: 'Quoted' },
  { id: 'nurture', name: 'Keeping warm' },
  { id: 'lost', name: 'Gone cold' },
  // Booked without a reservation started from the lead: they booked on their own, with a vendor, or somebody else made the
  // reservation. Somebody who does have a reservation leaves the board by themselves, so this is for the ones who do not.
  { id: 'booked', name: 'Booked' },
];
const STAGE_IDS = LEAD_STAGES.map((s) => s.id);

// What somebody is after. A signup for the free guide or for deal alerts is a reader, not a request for a quote, and the two
// need different handling: a guide signup is an email address to send to, a cruise request is somebody to ring. Told from the
// form they came in on, since that is what they actually did.
const GUIDE_SOURCE = /free guide|deal alerts/i;
// Somebody who signed up for the guide and said they are ready to book soon is a person to ring, so they are counted with the
// cruise requests and not with the readers.
const interestOf = (source, guideStatus) => (guideStatus === 'soon' ? 'request'
  : GUIDE_SOURCE.test(String(source || '')) ? 'guide' : 'request');
// What a free guide signup said about where they are with the cruise. Anything else is a lead from before the question.
const GUIDE_STATUS_IDS = ['planning', 'soon', 'booked'];

// A lead who sails soon is the one worth a call. "Soon" is this many months out: far enough that a booking is still a real
// possibility, near enough that a guest who has picked a date is shopping rather than dreaming.
const HOT_MONTHS = 3;

const MONTH_NUMBER = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10,
  november: 11, december: 12 };

/**
 * The sailing date somebody chose on a form, as YYYY-MM-DD, or '' when there is none or it cannot be read.
 *
 * The guide builder saves the date twice: as words ("Saturday, July 3, 2027") and inside the guide link (d=2027-07-03). The link is
 * the exact one, so it is read first; the words are the fallback, and a hand-corrected answer on the Forms page is read the same
 * way. A date that does not parse is left blank rather than guessed at.
 */
function sailingDateOf(data) {
  const d = data || {};
  const link = String(d['guide_link'] || '').match(/[?&]d=(\d{4})-(\d{2})-(\d{2})(?:&|$)/);
  const text = String(d['sailing_date'] || '');
  let y; let m; let day;
  if (link) { [, y, m, day] = link.map(Number); }
  else {
    const iso = text.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    const us = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    const words = text.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
    if (iso) { y = Number(iso[1]); m = Number(iso[2]); day = Number(iso[3]); }
    else if (us) { m = Number(us[1]); day = Number(us[2]); y = Number(us[3]); }
    else if (words) {
      const key = Object.keys(MONTH_NUMBER).find((n) => n.startsWith(words[1].toLowerCase()) && words[1].length >= 3);
      if (key) { m = MONTH_NUMBER[key]; day = Number(words[2]); y = Number(words[3]); }
    }
  }
  if (!y || !m || !day || m > 12 || day > 31 || y < 2000 || y > 2100) return '';
  const back = new Date(Date.UTC(y, m - 1, day));
  if (back.getUTCMonth() !== m - 1) return '';
  return back.toISOString().slice(0, 10);
}

/** The last day that still counts as hot: HOT_MONTHS from today. */
function hotCutoff(todayIso) {
  // The day of the month is held at the end of a shorter month, so Nov 30 plus three months is Feb 28, not March 2.
  const [y, m, d] = todayIso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + HOT_MONTHS + 1, 0));
  return new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), Math.min(d, last.getUTCDate()))).toISOString().slice(0, 10);
}

function shape(r) {
  return {
    id: r.id,
    name: r.name,
    email: r.email || '',
    phone: r.phone || '',
    source: r.source || '',
    interest: interestOf(r.source, r.lead_guide_status),
    guideStatus: GUIDE_STATUS_IDS.includes(r.lead_guide_status) ? r.lead_guide_status : '',
    // The channel and the note beside it. One is countable and one says which
    // form, whose party, which post.
    sourceKind: r.source_kind || '',
    referredBy: r.referred_by_client_id || '',
    referredByName: r.referred_by_name || '',
    stage: r.lead_stage,
    askedAbout: r.lead_asked_about || '',
    // A figure typed in by hand, for somebody not worth a full quote yet. A real quote, when there is one, takes its place.
    valueCents: r.lead_value_cents || 0,
    nextStep: r.lead_next_step || '',
    nextStepOn: r.lead_next_step_on || '',
    since: r.lead_at || r.created_at,
    trips: r.trips || 0,
    href: `/app/client?id=${r.id}`,
  };
}

export async function handleLeadBoard(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const url = new URL(request.url);
  const scope = db.scopeFor(env, user, request);
  const scoped = db.scopeWhere(scope, 'c.user_id');
  const query = clean(url.searchParams.get('q'), 80);

  const binds = [...scoped.binds];
  let search = '';
  if (query) {
    search = 'AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)';
    const like = `%${query}%`;
    binds.push(like, like, like);
  }

  // The scope predicate sits in the statement rather than being joined in from
  // an array, so a reader and check-scope can both see which fence this read is
  // behind without following a variable.
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.user_id, c.name, c.email, c.phone, c.source, c.created_at,
            c.source_kind, c.referred_by_client_id,
            -- The referrer's name, so the dialog can show who sent them rather
            -- than an id nobody can read.
            (SELECT r.name FROM clients r WHERE r.id = c.referred_by_client_id
               AND r.user_id = c.user_id) AS referred_by_name,
            c.lead_stage, c.lead_at, c.lead_asked_about, c.lead_next_step, c.lead_next_step_on, c.lead_value_cents,
            c.lead_guide_status,
            (SELECT COUNT(*) FROM bookings b
              WHERE b.client_id = c.id AND b.status IN ('booked','travelled')) AS trips
       FROM clients c
      WHERE ${scoped.sql} AND c.lead_stage IS NOT NULL ${search}
      ORDER BY c.lead_next_step_on IS NULL ASC, c.lead_next_step_on ASC, c.lead_at DESC
      LIMIT 500`
  ).bind(...binds).all();

  const everyone = (results || []).map(shape);

  // People taken off the board. Taking somebody off clears their stage and nothing else, so the person, what they asked
  // about, how they found us and any figure typed in all stay; this is the list that says so. Anybody who has ever been a
  // lead (lead_at is set) and is not on the board now. Same fence as the board, and the same search.
  const { results: offRows } = await env.DB.prepare(
    `SELECT c.id, c.user_id, c.name, c.email, c.phone, c.source, c.created_at,
            c.source_kind, c.referred_by_client_id,
            (SELECT r.name FROM clients r WHERE r.id = c.referred_by_client_id
               AND r.user_id = c.user_id) AS referred_by_name,
            c.lead_stage, c.lead_at, c.lead_asked_about, c.lead_next_step, c.lead_next_step_on, c.lead_value_cents,
            c.lead_guide_status,
            (SELECT COUNT(*) FROM bookings b
              WHERE b.client_id = c.id AND b.status IN ('booked','travelled')) AS trips
       FROM clients c
      WHERE ${scoped.sql} AND c.lead_stage IS NULL AND c.lead_at IS NOT NULL ${search}
      ORDER BY c.updated_at DESC
      LIMIT 500`
  ).bind(...binds).all();
  const offBoard = (offRows || []).map(shape);

  // What each lead has been quoted. The newest quote that has a price and has not been turned down or turned into a
  // reservation, so a revised quote replaces the old figure and the column does not count the same trip twice. Only the
  // advisor's own proposals through the same fence as the leads themselves.
  const scopedQuotes = db.scopeWhere(scope, 'user_id');
  const { results: quoteRows } = await env.DB.prepare(
    `SELECT lead_id, trip_json, response, booking_id
       FROM quick_proposals
      WHERE ${scopedQuotes.sql} AND lead_id IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1000`
  ).bind(...scopedQuotes.binds).all().catch(() => ({ results: [] }));
  const quoted = new Map();
  for (const q of quoteRows || []) {
    if (q.booking_id || q.response === 'declined') continue;
    const cents = tripTotals(readTrip(q.trip_json)).totalCents;
    if (!(cents > 0)) continue;
    const seen = quoted.get(q.lead_id) || { cents, count: 0 };
    seen.count += 1;
    quoted.set(q.lead_id, seen);
  }
  for (const l of everyone) {
    const q = quoted.get(l.id);
    l.quoteCents = q ? q.cents : 0;
    l.quoteCount = q ? q.count : 0;
  }
  // Booked is derived, so it cannot disagree with the reservations. Somebody
  // who books leaves the board on their own.
  const allOpen = everyone.filter((l) => !l.trips);
  // Cruise requests and guide signups are counted apart, and the board shows one kind at a time when asked: a column of
  // ninety guide signups buries the ten people who asked for a quote.
  const counts = {
    request: allOpen.filter((l) => l.interest === 'request' && l.stage !== 'booked').length,
    guide: allOpen.filter((l) => l.interest === 'guide' && l.stage !== 'booked').length,
    all: allOpen.filter((l) => l.stage !== 'booked').length,
  };
  const wanted = url.searchParams.get('interest');
  const interest = wanted === 'request' || wanted === 'guide' ? wanted : 'all';
  const open = interest === 'all' ? allOpen : allOpen.filter((l) => l.interest === interest);
  const converted = everyone.filter((l) => l.trips);
  const today = new Date().toISOString().slice(0, 10);

  // When each lead is sailing, from the date they picked on a form (the free guide asks for one). Newest submission wins, so a
  // corrected answer is the one that counts. The form belongs to the agency, so the agency is the fence; only people already on
  // this board are given a date, so nobody else's submission is shown.
  const { results: subRows } = await env.DB.prepare(
    `SELECT s.contact_id, s.data_json FROM form_submissions s
      WHERE s.agency_id = ? AND s.contact_id IS NOT NULL AND s.data_json LIKE '%sailing_date%'
      ORDER BY s.created_at DESC LIMIT 3000`
  ).bind(tenantFor(env, user)).all().catch(() => ({ results: [] }));
  const sails = new Map();
  for (const r of subRows || []) {
    if (sails.has(r.contact_id)) continue;
    let parsed = {};
    try { parsed = JSON.parse(r.data_json || '{}') || {}; } catch { parsed = {}; }
    sails.set(r.contact_id, sailingDateOf(parsed));
  }
  const cutoff = hotCutoff(today);
  for (const l of everyone) {
    l.sailsOn = sails.get(l.id) || '';
    l.hot = !!(l.sailsOn && l.sailsOn >= today && l.sailsOn <= cutoff && l.stage !== 'lost' && l.stage !== 'booked' && !l.trips);
  }
  // Within a column the hot ones come first, soonest sailing first; everyone else keeps the order they were in.
  // Somebody who said they are ready to book soon is first of all, then the ones sailing within a few months.
  const ready = (l) => l.guideStatus === 'soon' && l.stage !== 'lost' && l.stage !== 'booked' && !l.trips;
  for (const l of everyone) l.ready = ready(l);
  const hotFirst = (a, b) => (a.ready === b.ready ? 0 : a.ready ? -1 : 1)
    || (a.hot === b.hot ? 0 : a.hot ? -1 : 1) || (a.hot && b.hot ? a.sailsOn.localeCompare(b.sailsOn) : 0);

  const stages = LEAD_STAGES.map((st, i) => {
    const items = open.filter((l) => l.stage === st.id).sort(hotFirst);
    return { ...st, position: i, count: items.length, leads: items, quoteCents: items.reduce((a, l) => a + (l.quoteCents || 0), 0),
      valueCents: items.reduce((a, l) => a + (l.quoteCents ? 0 : (l.valueCents || 0)), 0) };
  });

  return json({
    stages,
    // The channels, from the one place they are written down. The dialog builds
    // its dropdown from this for the same reason it builds the stage dropdown
    // from `stages`: a second copy is a second thing to keep in step.
    kinds: SOURCE_KINDS,
    // Booked ones stay on the board for the record but are not live: nobody is waiting on them.
    total: open.filter((l) => l.stage !== 'booked').length,
    counts,
    interest,
    // Live leads sailing within hotMonths months, so the tile and the tag cannot disagree.
    hot: open.filter((l) => l.hot).length,
    hotMonths: HOT_MONTHS,
    // The ones who have not been answered. A pipeline exists to produce this
    // number and most of them make it hard to find.
    // Readers are left out of both numbers: a guide signup is emailed, not rung, so it is never owed a call.
    nudge: open.filter((l) => l.interest === 'request' && l.stage !== 'lost' && l.stage !== 'booked'
      && l.nextStepOn && l.nextStepOn <= today).length,
    // Nobody has rung them and nothing is scheduled. Worse than overdue,
    // because overdue at least means somebody made a plan.
    untouched: open.filter((l) => l.interest === 'request' && l.stage === 'new' && !l.nextStepOn).length,
    converted: converted.length,
    // Kept, not deleted: everybody who was a lead and is off the board now.
    offBoard,
    // Everyone who became a client, not a sample, because the tile that counts them opens the list.
    convertedRecent: converted,
    today,
    scope: db.scopeLabel(scope, user),
    advisors: await db.advisorOptions(env, user),
  });
}

function parse(body) {
  const name = clean(body.name, 120);
  if (!name) return { error: 'Who called?' };
  const on = clean(body.nextStepOn, 10);
  if (on && !/^\d{4}-\d{2}-\d{2}$/.test(on)) {
    return { error: 'A follow-up date has to be a real date.' };
  }
  return {
    fields: {
      name,
      email: clean(body.email, 254) || null,
      phone: clean(body.phone, 40) || null,
      source: clean(body.source, 120) || null,
      // Null rather than a default. Nobody has said where this person came
      // from, and "other" would be the portal saying it for them.
      sourceKind: oneOfOrNull(body.sourceKind, SOURCE_KIND_IDS),
      sourceKindGiven: Object.prototype.hasOwnProperty.call(body, 'sourceKind'),
      referredBy: clean(body.referredBy, 64) || null,
      stage: oneOf(body.stage, STAGE_IDS) || 'new',
      askedAbout: cleanText(body.askedAbout, 500) || null,
      nextStep: clean(body.nextStep, 160) || null,
      nextStepOn: on || null,
      // A rough dollar figure without a quote. Blank clears it; a save that does not mention it leaves it alone.
      valueGiven: Object.prototype.hasOwnProperty.call(body, 'estimate'),
      valueCents: body.estimate === undefined || body.estimate === null || String(body.estimate).trim() === '' ? null : toCents(body.estimate),
    },
  };
}

/**
 * Somebody rang.
 *
 * Resolves against the advisor's own book first, so a client ringing about a
 * second trip lands on the person who is already there rather than making a
 * duplicate of them. That is the whole reason leads live on `clients`.
 */
export async function handleAddLead(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const { fields, error } = parse(await readJson(request));
  if (error) return badRequest(error);

  const existing = await env.DB.prepare(
    'SELECT id FROM clients WHERE user_id = ? AND name = ?'
  ).bind(user.id, fields.name).first();

  const ts = now();
  if (existing) {
    await env.DB.prepare(
      `UPDATE clients
          SET email = COALESCE(NULLIF(email, ''), ?),
              phone = COALESCE(NULLIF(phone, ''), ?),
              source = COALESCE(NULLIF(source, ''), ?),
              -- Where somebody came from is a fact about the first time, so an
              -- existing one is never written over by a later form or call.
              source_kind = COALESCE(source_kind, ?),
              referred_by_client_id = COALESCE(referred_by_client_id, ?),
              lead_stage = ?, lead_at = COALESCE(lead_at, ?), lead_asked_about = ?,
              lead_next_step = ?, lead_next_step_on = ?, updated_at = ?
        WHERE id = ? AND user_id = ?`
    ).bind(fields.email, fields.phone, fields.source,
           fields.sourceKind, fields.referredBy, fields.stage, ts,
           fields.askedAbout, fields.nextStep, fields.nextStepOn, ts,
           existing.id, user.id).run();
    return json({ ok: true, id: existing.id, matched: true });
  }

  const id = uid();
  await env.DB.prepare(
    `INSERT INTO clients
       (id, user_id, name, email, phone, source, source_kind, referred_by_client_id,
        lead_stage, lead_at,
        lead_asked_about, lead_next_step, lead_next_step_on, lead_value_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, fields.name, fields.email, fields.phone, fields.source,
         fields.sourceKind, fields.referredBy,
         fields.stage, ts, fields.askedAbout, fields.nextStep, fields.nextStepOn, fields.valueCents,
         ts, ts).run();

  await db.logActivity(env, user.id, 'lead.add', `${fields.name} got in touch`);
  return json({ ok: true, id }, 201);
}

export async function handleUpdateLead(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');

  const { fields, error } = parse(await readJson(request));
  if (error) return badRequest(error);

  // A save that does not mention the channel leaves it alone.
  if (!fields.sourceKindGiven) {
    const cur = await env.DB.prepare('SELECT source_kind FROM clients WHERE id = ? AND user_id = ?')
      .bind(id, owner.id).first();
    fields.sourceKind = (cur && cur.source_kind) || null;
  }

  // Booked has nothing left to do, so no follow-up stays on it to turn up in the To do list.
  if (fields.stage === 'booked') { fields.nextStep = null; fields.nextStepOn = null; }

  const res = await env.DB.prepare(
    `UPDATE clients
        SET name = ?, email = ?, phone = ?, source = ?,
            source_kind = ?, referred_by_client_id = ?, lead_stage = ?,
            lead_asked_about = ?, lead_next_step = ?, lead_next_step_on = ?,
            lead_value_cents = CASE WHEN ? = 1 THEN ? ELSE lead_value_cents END, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(fields.name, fields.email, fields.phone, fields.source,
         fields.sourceKind, fields.referredBy, fields.stage,
         fields.askedAbout, fields.nextStep, fields.nextStepOn,
         fields.valueGiven ? 1 : 0, fields.valueCents, now(), id, owner.id).run();
  if (!res.meta || res.meta.changes === 0) return notFound('That lead is not here.');
  return json({ ok: true });
}

/**
 * The follow-up is done.
 *
 * Its own endpoint rather than the full save, for the same reason a drag has
 * one: this knows one field, and posting back the rest from whatever the To do
 * drawer was rendered with is how a stale row overwrites an edit made
 * somewhere else.
 *
 * Only the date goes. The stage stays, so they stay on the board, and the note
 * about what you were going to do stays with them, because "I rang her" is not
 * the same as "she is no longer a lead". Closing a lead has its own button on
 * the board, where you can see what you are closing.
 *
 * Send a date and it goes back on instead, which is what unticking does.
 */
export async function handleFollowedUp(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');

  // A date to put back, for a tick somebody did not mean. Clearing a date is
  // the one thing in this drawer that cannot be worked out again afterwards,
  // so undoing it has to carry the date rather than guess at one.
  const on = cleanDate((await readJson(request)).on);

  const res = await env.DB.prepare(
    `UPDATE clients SET lead_next_step_on = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND lead_stage IS NOT NULL`
  ).bind(on || null, now(), id, owner.id).run();
  if (!res.meta || res.meta.changes === 0) return notFound('That lead is not here.');
  return json({ ok: true });
}

/**
 * Drag a card.
 *
 * Its own endpoint rather than the full save, because a drag knows one field,
 * and posting back the rest from whatever the card was rendered with is how a
 * stale card overwrites an edit made in another tab.
 */
/**
 * A quote has gone out by email to somebody on the board: they move to Quoted, with a follow-up in three days.
 *
 * Called by the send itself, never by anything automatic. Sending is the only thing that moves them, and somebody who has
 * already booked stays booked. Sending a second time starts the three days again.
 */
export async function markLeadQuoted(env, user, clientId) {
  await env.DB.prepare(
    `UPDATE clients SET lead_stage = 'quoted', lead_next_step = 'Follow up on the quote you sent',
            lead_next_step_on = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND lead_stage IS NOT NULL AND lead_stage <> 'booked'`
  ).bind(dayInZone(zoneOfUser(env, user), 3), now(), clientId, user.id).run();
}

export async function handleMoveLead(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');

  const body = await readJson(request);
  const stage = oneOf(body.stage, STAGE_IDS);
  if (!stage) return badRequest('That is not one of the columns.');

  // Booked has nothing left to do, so the follow-up goes with it rather than turning up in the To do list.
  const res = stage === 'booked'
    ? await env.DB.prepare(
      `UPDATE clients SET lead_stage = ?, lead_next_step = NULL, lead_next_step_on = NULL, updated_at = ?
        WHERE id = ? AND user_id = ?`
    ).bind(stage, now(), id, owner.id).run()
    : await env.DB.prepare(
      'UPDATE clients SET lead_stage = ?, updated_at = ? WHERE id = ? AND user_id = ?'
    ).bind(stage, now(), id, owner.id).run();
  if (!res.meta || res.meta.changes === 0) return notFound('That lead is not here.');
  return json({ ok: true, stage });
}

/**
 * Take somebody off the pipeline without deleting the person.
 *
 * The record stays and keeps its name, address and history, because a lead who
 * went nowhere is still somebody who rang once and may ring again. Only the
 * stage goes, which is what taking them off a board should mean.
 */
export async function handleCloseLead(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');
  const res = await env.DB.prepare(
    `UPDATE clients SET lead_stage = NULL, lead_next_step = NULL,
            lead_next_step_on = NULL, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(now(), id, owner.id).run();
  if (!res.meta || res.meta.changes === 0) return notFound('That lead is not here.');
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Saying hello
// ---------------------------------------------------------------------------

const FOLLOW_UP_DAYS = 3;
// Days on in the advisor's own day, not Greenwich's: a note sent at eight in the evening is not a day ahead of itself.
const dayPlus = (days, zone) => dayInZone(zone, days);

/** The lead as the hello is written for them: only this advisor's, and only somebody on the board. */
async function leadFor(env, owner, id) {
  return env.DB.prepare(
    `SELECT id, name, email, phone, lead_stage, lead_asked_about FROM clients
      WHERE id = ? AND user_id = ? AND lead_stage IS NOT NULL`
  ).bind(id, owner.id).first();
}

/** The agency's first note, filled in for this person and this advisor, for the advisor to change before it goes. */
async function helloDraft(env, advisor, lead, kind) {
  const form = (String(lead.lead_asked_about || '').match(/^From the (.+) form$/) || [])[1] || '';
  const name = [advisor.first_name, advisor.last_name].filter(Boolean).join(' ') || advisor.email || '';
  const vars = {
    first_name: greeting(lead.name),
    thanks: form ? `Thank you for filling in our ${form} form.` : 'Thank you for getting in touch.',
    advisor: name, agency: advisor.agency_name || '', phone: advisor.phone || '',
  };
  const w = (await wordingFor(env, advisor.agency_id)).get(kind);
  const filled = fillWords(w.subject, w.body, vars);
  return { subject: filled.subject, body: filled.paragraphs.join('\n\n') };
}

/** GET /api/leads/:id/hello : the note that would go, and whether it can. */
export async function handleLeadHelloDraft(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');
  const lead = await leadFor(env, owner, id);
  if (!lead) return notFound('That lead is not here.');
  const advisor = await db.getUserById(env, owner.id);
  const stopped = lead.email ? await isSuppressed(env, advisor.agency_id, lead.email) : false;
  return json({ to: lead.email || '', canSend: Boolean(lead.email) && !stopped, stopped,
    // The first note for somebody new, the second for somebody already written to who has not replied.
    kind: lead.lead_stage === 'new' ? 'hello' : 'followup',
    ...(await helloDraft(env, advisor, lead, lead.lead_stage === 'new' ? LEAD_HELLO.kind : LEAD_FOLLOWUP.kind)) });
}

/** The next step after reaching somebody: a nudge to follow up, so nobody is dropped after one note. */
async function afterReaching(env, owner, id, step, days = FOLLOW_UP_DAYS) {
  await env.DB.prepare(
    `UPDATE clients SET lead_stage = CASE WHEN lead_stage = 'new' THEN 'contacted' ELSE lead_stage END,
            lead_next_step = ?, lead_next_step_on = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND lead_stage IS NOT NULL`
  ).bind(step, dayPlus(days, zoneOfUser(env, owner)), now(), id, owner.id).run();
}

/** POST /api/leads/:id/hello { subject, body } : send it, move them to Reached out, and plan the follow-up. */
export async function handleLeadHello(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');
  const lead = await leadFor(env, owner, id);
  if (!lead) return notFound('That lead is not here.');
  if (!lead.email) return badRequest('There is no email address for them yet. Add one on their record, or ring them.');

  const advisor = await db.getUserById(env, owner.id);
  if (await isSuppressed(env, advisor.agency_id, lead.email)) {
    return badRequest('They asked not to get email, so this was not sent. Ring them instead.');
  }
  const body = await readJson(request);
  const subject = clean(body.subject, 160);
  const text = cleanText(body.body, 4000);
  if (!subject || !text) return badRequest('A note needs a subject and some words.');

  const html = layout(env, {
    brand: await brandForUser(env, owner.id),
    heading: subject,
    body: text.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join(''),
  });
  try {
    await sendHtml(env, {
      to: lead.email, replyTo: advisor.notify_email || advisor.email, subject, html,
      unsubscribe: { agencyId: advisor.agency_id || null, agencyName: advisor.agency_name || '' },
    });
  } catch (e) {
    return badRequest(e instanceof PermanentError ? String(e.message) : 'That did not send. Try again in a minute.');
  }
  // A second note is the last prompt: the next one is a week out, and a lead who still has not answered then is a call.
  await afterReaching(env, owner, id, lead.lead_stage === 'new' ? 'Follow up if they have not replied' : 'Ring them, or let them go quiet', lead.lead_stage === 'new' ? FOLLOW_UP_DAYS : 7);
  await db.logActivity(env, owner.id, 'lead.hello', `Sent a first note to ${lead.name}`, { id });
  return json({ ok: true });
}

/** POST /api/leads/:id/reached : they were rung, so they move to Reached out and the follow-up is planned. */
export async function handleLeadReached(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const owner = await db.writerFor(env, user, 'clients', id);
  if (!owner) return notFound('That lead is not here.');
  const lead = await leadFor(env, owner, id);
  if (!lead) return notFound('That lead is not here.');
  await afterReaching(env, owner, id, 'Follow up after your call');
  await db.logActivity(env, owner.id, 'lead.reached', `Rang ${lead.name}`, { id });
  return json({ ok: true });
}
