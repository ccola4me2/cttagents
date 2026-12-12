// The tasks that follow every trip, written once.
//
// The same four things happen after every cruise: chase the deposit, take the
// final payment, get documents out, welcome them home. Typing those per
// booking is not the cost; forgetting one on the trip that mattered is.
//
// A template hangs off a date on the reservation rather than a date of its
// own, because it is written today for a trip booked next year. Departure
// minus fourteen means documents go out a fortnight before, whenever that is.
//
// Nothing fires retroactively and nothing chases the dates afterwards: the
// tasks are made when the reservation is, from the dates it had then. A
// booking whose departure moves is a conversation with the client, and a task
// list that quietly rewrites itself underneath that is worse than one that
// does not.

import { json, badRequest, notFound, clean, cleanText, oneOf, uid, now, readJson } from './util.js';
import { requireUser } from './auth.js';
import * as db from './db.js';
import { KINDS } from './tasks.js';
import { PRODUCT_TYPES } from './producttypes.js';
import { checkinReminderDays } from './checkin.js';

// Which date on the reservation the task hangs off. Booked is the day the
// reservation was made, which is the only one every trip has.
export const ANCHORS = [
  { key: 'booked', label: 'the day it was booked', column: null },
  { key: 'depart_date', label: 'departure', column: 'depart_date' },
  { key: 'return_date', label: 'the return', column: 'return_date' },
  { key: 'deposit_due', label: 'the deposit due date', column: 'deposit_due' },
  { key: 'final_payment_due', label: 'final payment', column: 'final_payment_due' },
  // Worked out from the cruise line: 45 days out for Royal Caribbean, 21 for NCL, and so on. Not a column.
  { key: 'checkin_opens', label: 'the day the cruise line opens online check-in', column: null },
];

const ANCHOR_KEYS = ANCHORS.map((a) => a.key);
const PRIORITIES = ['normal', 'high', 'low'];

const COLUMNS = `id, user_id, title, kind, priority, notes, anchor, offset_days,
                 product_type, active, position, shared, created_at, updated_at`;

function parse(body) {
  const title = clean(body.title, 200);
  if (!title) return { error: 'Give the task a title.' };
  const offset = Number(body.offsetDays);
  if (!Number.isFinite(offset) || Math.abs(offset) > 730) {
    return { error: 'The offset has to be a number of days within two years.' };
  }
  return {
    fields: {
      title,
      kind: oneOf(body.kind, KINDS),
      priority: oneOf(body.priority, PRIORITIES),
      notes: cleanText(body.notes, 2000),
      anchor: oneOf(body.anchor, ANCHOR_KEYS),
      offsetDays: Math.round(offset),
      // Blank means every kind of trip. Stored as null rather than an empty
      // string so "any" is one value and not two.
      productType: PRODUCT_TYPES.includes(clean(body.productType, 40))
        ? clean(body.productType, 40) : null,
      active: body.active === false ? 0 : 1,
      shared: body.shared === true || body.shared === 1 ? 1 : 0,
    },
  };
}

/**
 * Everything that fires for this advisor: the agency's, and their own.
 *
 * Shared first, because that is the order they read in. The agency's process
 * is the spine and an advisor's own habits hang off it, and a list that
 * interleaved the two by creation date would make it impossible to see at a
 * glance which is which.
 */
export async function listTemplates(env, user) {
  const scope = db.scopeWhere(db.agencyScope(user), 'user_id');
  const { results } = await env.DB.prepare(
    `SELECT ${COLUMNS} FROM task_templates
      WHERE user_id = ? OR (shared = 1 AND ${scope.sql})
      ORDER BY shared DESC, position ASC, created_at ASC`
  ).bind(user.id, ...scope.binds).all();
  return results || [];
}

/**
 * Whether this person may write this template.
 *
 * Their own, always. The agency's, only if they own the agency: a shared
 * template fires on everybody's reservations, so an associate editing one is
 * changing how their colleagues work without anybody agreeing to it.
 */
function mayWrite(user, row) {
  if (!row) return false;
  if (row.shared) return user.role === 'admin' && Boolean(user.agency_id);
  return row.user_id === user.id;
}

async function getTemplate(env, user, id) {
  const scope = db.scopeWhere(db.agencyScope(user), 'user_id');
  return env.DB.prepare(
    `SELECT ${COLUMNS} FROM task_templates
      WHERE id = ? AND (user_id = ? OR (shared = 1 AND ${scope.sql}))`
  ).bind(id, user.id, ...scope.binds).first();
}

export async function handleListTemplates(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  return json({
    templates: await listTemplates(env, user),
    anchors: ANCHORS,
    kinds: KINDS,
    productTypes: PRODUCT_TYPES,
    // So the page can say whose a template is, and offer the shared tick only
    // to somebody allowed to use it.
    canShare: user.role === 'admin' && Boolean(user.agency_id),
    me: user.id,
  });
}

export async function handleSaveTemplate(request, env, id = null) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const { fields, error } = parse(await readJson(request));
  if (error) return badRequest(error);
  const canShare = user.role === 'admin' && Boolean(user.agency_id);
  // Asking to share without being allowed to is refused rather than quietly
  // filed as personal: a template somebody believes their colleagues are
  // getting, and who are not, is worse than being told no.
  if (fields.shared && !canShare) {
    return badRequest('Only the agency owner can write a template for everybody.');
  }
  const ts = now();

  if (id) {
    const before = await getTemplate(env, user, id);
    if (!before) return notFound('Template not found.');
    if (!mayWrite(user, before)) {
      return badRequest(before.shared
        ? 'That is one of the agency\'s templates. Only the owner can change it.'
        : 'That template is not yours.');
    }
    // The same predicate the read used, carried into the write. mayWrite above
    // is the precise rule and this is the outer bound: the statement cannot
    // touch a row the caller could not see, whatever a later edit does to the
    // check in front of it.
    const reach = db.scopeWhere(db.agencyScope(user), 'user_id');
    const res = await env.DB.prepare(
      `UPDATE task_templates SET title = ?, kind = ?, priority = ?, notes = ?, anchor = ?,
         offset_days = ?, product_type = ?, active = ?, shared = ?, updated_at = ?
       WHERE id = ? AND (user_id = ? OR (shared = 1 AND ${reach.sql}))`
    ).bind(fields.title, fields.kind, fields.priority, fields.notes || null, fields.anchor,
           fields.offsetDays, fields.productType, fields.active,
           canShare ? fields.shared : before.shared, ts, id, user.id, ...reach.binds).run();
    if (!res.meta || res.meta.changes === 0) return notFound('Template not found.');
    return json({ ok: true, templates: await listTemplates(env, user) });
  }

  const count = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM task_templates WHERE user_id = ?'
  ).bind(user.id).first();
  if ((count?.n || 0) >= 40) {
    return badRequest('Forty templates is plenty. Turn some off rather than adding more.');
  }

  await env.DB.prepare(
    `INSERT INTO task_templates
       (id, user_id, title, kind, priority, notes, anchor, offset_days,
        product_type, active, position, shared, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid(), user.id, fields.title, fields.kind, fields.priority, fields.notes || null,
         fields.anchor, fields.offsetDays, fields.productType, fields.active,
         count?.n || 0, fields.shared, ts, ts).run();

  return json({ ok: true, templates: await listTemplates(env, user) }, 201);
}

export async function handleDeleteTemplate(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const before = await getTemplate(env, user, id);
  if (!before) return notFound('Template not found.');
  if (!mayWrite(user, before)) {
    return badRequest(before.shared
      ? 'That is one of the agency\'s templates. Only the owner can remove it.'
      : 'That template is not yours.');
  }

  const reach = db.scopeWhere(db.agencyScope(user), 'user_id');
  const res = await env.DB.prepare(
    `DELETE FROM task_templates
      WHERE id = ? AND (user_id = ? OR (shared = 1 AND ${reach.sql}))`
  ).bind(id, user.id, ...reach.binds).run();
  if (!res.meta || res.meta.changes === 0) return notFound('Template not found.');
  return json({ ok: true, templates: await listTemplates(env, user) });
}

function shift(iso, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Make a new reservation's standard tasks.
 *
 * Best effort and never fatal: a template that cannot work out its date is
 * skipped rather than blocking the booking, because losing a reservation to a
 * task list would be the wrong way round entirely.
 *
 * A template whose anchor the reservation has no date for produces nothing. A
 * hotel stay with no final payment date recorded has no "chase the final
 * payment" task, which is right: a task due on a date nobody knows is a task
 * that sits undated for ever.
 */
export async function applyTemplates(env, user, booking, { onlyMissing = false, extra = [] } = {}) {
  if (!booking || !booking.id) return { made: 0 };
  const userId = user.id;

  let templates;
  try {
    // The agency's and their own, which is the whole change: an advisor's
    // first booking now runs the agency's process rather than nothing.
    templates = [...await listTemplates(env, user), ...extra];
  } catch (e) {
    console.error('task templates', e);
    return { made: 0 };
  }

  const today = new Date().toISOString().slice(0, 10);
  const ts = now();
  const rows = [];

  // Adding the milestones to a trip that already has some must not make a second copy of any.
  let have = new Set();
  if (onlyMissing) {
    const { results } = await env.DB.prepare('SELECT title FROM tasks WHERE booking_id = ? AND user_id = ?').bind(booking.id, userId).all()
      .catch(() => ({ results: [] }));
    have = new Set((results || []).map((x) => String(x.title).trim().toLowerCase()));
  }

  for (const t of templates) {
    if (!t.active) continue;
    if (have.has(String(t.title).trim().toLowerCase())) continue;
    if (t.product_type && t.product_type !== booking.product_type) continue;

    const anchor = ANCHORS.find((a) => a.key === t.anchor);
    if (!anchor) continue;
    const base = anchor.key === 'checkin_opens'
      ? shift(booking.depart_date, -checkinReminderDays(booking.supplier))
      : anchor.column ? booking[anchor.column] : today;
    let due = shift(base, t.offset_days);
    if (!due) continue;

    // "Twenty-one days before the day it was booked" is a date in the past by
    // construction: the booking is being made now. Rather than refusing the
    // template, the task lands today, which is the earliest it could ever have
    // been done. Only for this anchor: a documents task dated before departure
    // on a trip booked late really is overdue, and should say so.
    if (anchor.key === 'booked' && due < today) due = today;

    rows.push({ id: uid(), t, due });
  }

  if (!rows.length) return { made: 0 };

  const stmt = env.DB.prepare(
    `INSERT INTO tasks (id, user_id, title, notes, due_date, priority, kind,
       booking_id, client_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  try {
    await env.DB.batch(rows.map(({ id, t, due }) => stmt.bind(
      id, userId, t.title, t.notes || null, due, t.priority, t.kind,
      booking.id, booking.client_id || null, ts, ts
    )));
  } catch (e) {
    console.error('task templates insert', e);
    return { made: 0 };
  }

  return { made: rows.length };
}

/**
 * Put the usual milestones on a reservation that is already there.
 *
 * Tasks are made when a reservation is, from the templates of the day, so a trip booked before they existed has none. This
 * runs the same templates against it, plus any of the usual ones the agency has not set up, and skips any title the trip already
 * has. It does not write any template, so it never changes how the agency's next reservations are set up. That is the button on
 * the settings page.
 */
export async function handleAddMilestones(request, env, bookingId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const owner = await db.writerForBooking(env, user, bookingId);
  if (!owner) return notFound('Reservation not found.');
  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking) return notFound('Reservation not found.');
  if (!booking.depart_date) return badRequest('Give the reservation a departure date first. The milestones are dated from it.');

  const mine = new Set((await listTemplates(env, user)).map((t) => String(t.title).trim().toLowerCase()));
  const extra = STARTER_TEMPLATES.filter((t) => !mine.has(t.title.toLowerCase())).map((t) => ({
    title: t.title, kind: t.kind, priority: t.priority || 'normal', notes: t.notes || null, anchor: t.anchor,
    offset_days: t.offsetDays, product_type: null, active: 1,
  }));
  const { made } = await applyTemplates(env, owner, booking, { onlyMissing: true, extra });
  return json({ ok: true, made });
}

/** What a new advisor starts with, so the feature is visible rather than empty. */
export const STARTER_TEMPLATES = [
  { title: 'Chase the deposit', kind: 'payment', anchor: 'deposit_due', offsetDays: -3 },
  { title: 'Take the final payment', kind: 'payment', anchor: 'final_payment_due', offsetDays: -7,
    priority: 'high' },
  { title: 'Check passports and travel documents', kind: 'document', anchor: 'depart_date', offsetDays: -60 },
  { title: 'Book excursions, dining and packages', kind: 'other', anchor: 'depart_date', offsetDays: -75 },
  { title: 'Remind client to complete online check-in', kind: 'document', anchor: 'checkin_opens', offsetDays: 0,
    notes: 'The cruise line sets the window, and it is dated from the line on this reservation.' },
  { title: 'Send documents', kind: 'document', anchor: 'depart_date', offsetDays: -14 },
  { title: 'Send bon voyage message', kind: 'email', anchor: 'depart_date', offsetDays: -3 },
  { title: 'Welcome home call', kind: 'call', anchor: 'return_date', offsetDays: 2 },
  { title: 'Ask about their next trip', kind: 'call', anchor: 'return_date', offsetDays: 30 },
];

/** Add whichever of the usual templates this person does not have yet. Returns how many were added. */
async function seedStarters(env, user) {
  const existing = await listTemplates(env, user);
  const have = new Set(existing.map((t) => String(t.title).trim().toLowerCase()));
  const missing = STARTER_TEMPLATES.filter((t) => !have.has(t.title.toLowerCase()));
  if (!missing.length) return 0;

  // An owner seeding the usual ones is setting the agency's process, so they
  // go in shared. An associate doing it is setting their own, which is the
  // only thing they are allowed to set.
  const shared = user.role === 'admin' && Boolean(user.agency_id) ? 1 : 0;

  const ts = now();
  await env.DB.batch(missing.map((t, i) => env.DB.prepare(
    `INSERT INTO task_templates
       (id, user_id, title, kind, priority, notes, anchor, offset_days,
        product_type, active, position, shared, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid(), user.id, t.title, t.kind, t.priority || 'normal', t.notes || null, t.anchor, t.offsetDays,
         null, 1, existing.length + i, shared, ts, ts)));
  return missing.length;
}

export async function handleSeedTemplates(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const added = await seedStarters(env, user);
  return json({ ok: true, added, templates: await listTemplates(env, user) }, added ? 201 : 200);
}
