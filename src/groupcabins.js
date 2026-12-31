// The sheet behind a group: one row per cabin booking, who booked it, and where it stands.
//
// A group's cabins are booked by several people, each on the cruise line's own system and each under their own
// reservation number, so the portal's reservations cannot be the record of who has what. This is the group's
// own sheet, typed or pasted in or filled from a sign-up, and it is where the numbers that matter are worked
// out: how many cabins are in, how many guests, who booked which, and how many tour conductor credits the
// guests have earned.
//
// The rule is the cruise line's: one tour conductor credit for every twelve guests, counted across everybody's
// bookings in the group and credited to the group's owner, whoever made the booking. A cancelled cabin stops
// counting. A group is live from six staterooms.
//
// The group's owner is the fence, as for every other part of a group: the rows carry the owner's user_id, and
// whoever may change the group may change its sheet.

import { json, badRequest, notFound, clean, cleanText, oneOf, uid, now, readJson } from './util.js';
import { requireUser } from './auth.js';
import { pdfRead } from './pdftext.js';
import { parseMasAgentCopy } from './masconfirmation.js';
import { tripVaraPeople, takeToTripVara, forgetTripVara } from './peertv.js';
import * as db from './db.js';
import { syncFromCtt } from './deskcopy.js';
import { listPricing, clientLines } from './pricing.js';
import { isResort } from './groupsite.js';

export const CABIN_STATUSES = ['held', 'deposit', 'paid', 'cancelled'];
const GUESTS_PER_TC = 12;
const MINIMUM_CABINS = 6;
const MAX_ROWS = 400;

/** The totals for a sheet. Pure, so the same sums are on the page, in the export and in the desk's overview. */
export function summarise(rows) {
  const live = rows.filter((r) => r.status !== 'cancelled');
  const guests = live.reduce((n, r) => n + (Number(r.guests) || 0), 0);
  const byBooker = {};
  for (const r of live) {
    const who = (r.booked_by || '').trim() || 'Nobody yet';
    byBooker[who] = byBooker[who] || { cabins: 0, guests: 0 };
    byBooker[who].cabins += 1;
    byBooker[who].guests += Number(r.guests) || 0;
  }
  const totalCents = live.reduce((n, r) => n + (Number(r.total_cents) || 0), 0);
  const paidCents = live.reduce((n, r) => n + (Number(r.paid_cents) || 0), 0);
  return {
    cabins: live.length,
    guests,
    // What the confirmations say the cabins cost and what has been paid on them.
    totalCents, paidCents, balanceCents: Math.max(0, totalCents - paidCents),
    paidCabins: live.filter((r) => r.status === 'paid').length,
    paidGuests: live.filter((r) => r.status === 'paid').reduce((n, r) => n + (Number(r.guests) || 0), 0),
    cancelled: rows.length - live.length,
    tcEarned: Math.floor(guests / GUESTS_PER_TC),
    // Guests still needed for the next credit. Twelve exactly when the last one has just been earned.
    toNextTc: GUESTS_PER_TC - (guests % GUESTS_PER_TC),
    perTc: GUESTS_PER_TC,
    minimum: MINIMUM_CABINS,
    minimumMet: live.length >= MINIMUM_CABINS,
    byBooker,
  };
}

/** One row as the page and the export read it. */
function shape(r) {
  return {
    id: r.id, cabinNo: r.cabin_no || '', category: r.category || '', guests: Number(r.guests) || 0,
    guestNames: r.guest_names || '', bookedBy: r.booked_by || '', bookingNo: r.booking_no || '',
    status: r.status || 'held', tc: Number(r.tc) === 1, notes: r.notes || '',
    totalCents: Number(r.total_cents) || 0, paidCents: Number(r.paid_cents) || 0,
    registrationId: r.registration_id || null, updatedAt: r.updated_at,
    // One of somebody's own reservations, kept up to date from it and not changed here.
    linked: Boolean(r.booking_id),
    // Which portal that reservation is in, so the sheet can say where to go and
    // change it. Only meaningful when linked.
    source: r.booking_source === 'tv' ? 'tv' : 'ctt',
  };
}

// The fields a row has, how each is cleaned, and the column each is kept in.
const FIELDS = {
  cabinNo: ['cabin_no', (v) => clean(v, 20)],
  category: ['category', (v) => clean(v, 60)],
  guests: ['guests', (v) => Math.max(0, Math.min(Math.floor(Number(v) || 0), 12))],
  guestNames: ['guest_names', (v) => cleanText(v, 600)],
  bookedBy: ['booked_by', (v) => clean(v, 80)],
  bookingNo: ['booking_no', (v) => clean(v, 40)],
  status: ['status', (v) => oneOf(v, CABIN_STATUSES)],
  tc: ['tc', (v) => (v === true || v === 1 || v === '1' || /^(y|yes|true|tc)$/i.test(String(v || '').trim()) ? 1 : 0)],
  notes: ['notes', (v) => cleanText(v, 1000)],
  totalCents: ['total_cents', (v) => Math.max(0, Math.min(Math.round(Number(v) || 0), 100000000))],
  paidCents: ['paid_cents', (v) => Math.max(0, Math.min(Math.round(Number(v) || 0), 100000000))],
};

/** The group this sheet belongs to, for somebody who may change it, with its owner. */
async function groupFor(env, user, groupId) {
  const owner = await db.writerFor(env, user, 'travel_groups', groupId);
  if (!owner) return null;
  const group = await env.DB.prepare(
    `SELECT g.id, g.user_id, g.name, g.vendor, g.product_name, g.group_code, g.group_number, g.depart_date,
            g.return_date, g.option_date, g.final_payment_due, g.cabins_held, g.group_type, u.first_name, u.last_name
       FROM travel_groups g JOIN users u ON u.id = g.user_id
      WHERE g.id = ? AND g.user_id = ?`
  ).bind(groupId, owner.id).first();
  return group ? { group, owner } : null;
}

async function loadRows(env, groupId, ownerId) {
  const { results } = await env.DB.prepare(
    `SELECT id, cabin_no, category, guests, guest_names, booked_by, booking_no, status, tc, notes,
            registration_id, booking_id, booking_source, total_cents, paid_cents, updated_at
       FROM group_cabins WHERE group_id = ? AND user_id = ? AND hidden = 0 ORDER BY sort_order ASC, created_at ASC`
  ).bind(groupId, ownerId).all();
  return results || [];
}

/** Sign-ups that have not been put on the sheet yet, newest first. */
async function waitingSignups(env, groupId, ownerId) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.name, r.party_size, r.created_at, rt.room_type AS rate_name
       FROM group_registrations r
       LEFT JOIN group_rates rt ON rt.id = r.rate_id
      WHERE r.group_id = ? AND r.user_id = ? AND r.status <> 'cancelled'
        AND NOT EXISTS (SELECT 1 FROM group_cabins c WHERE c.registration_id = r.id AND c.user_id = ?)
      ORDER BY r.created_at DESC LIMIT 100`
  ).bind(groupId, ownerId, ownerId).all().catch(() => ({ results: [] }));
  return (results || []).map((r) => ({
    id: r.id, name: r.name, party: Number(r.party_size) || 1, category: r.rate_name || '', createdAt: r.created_at,
  }));
}

/** The names a "booked by" box offers: the people on the desk, and anybody already written on the sheet. */
async function bookerNames(env, user, rows) {
  const names = new Set(rows.map((r) => (r.booked_by || '').trim()).filter(Boolean));
  if (user.agency_id) {
    const { results } = await env.DB.prepare(
      "SELECT first_name, last_name FROM users WHERE agency_id = ? AND status = 'active'"
    ).bind(user.agency_id).all().catch(() => ({ results: [] }));
    for (const u of results || []) {
      const n = `${u.first_name || ''} ${u.last_name || ''}`.trim();
      if (n) names.add(n);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// The portal owner's own reservations
// ---------------------------------------------------------------------------
//
// The owner books cabins into these groups from their own CTT account, and those reservations are the record of
// what they have booked. Typing each one onto a sheet a second time is the job this removes: a Margaritaville at
// Sea reservation whose group number is the sheet's group number turns up on it by itself, as a row that stays
// true to the reservation. One that has no group number but sails the same day is offered, for a click.
//
// A narrow door, on purpose. Only the portal owner's own account is ever read, only reservations with
// Margaritaville at Sea on them, and only the cabin, category, guests, booking number, what the client's trip
// costs and what they have paid. Never commission, contact details or anything about the agency. It finds the owner's account through the
// address the owner uses for both, so nobody else's reservations can be reached by adding somebody to the desk.

const norm = (v) => String(v === undefined || v === null ? '' : v).trim().toLowerCase();
const MAS = '%margaritaville%';

/** The desk members who are also the portal owner, with the CTT account that is theirs. */
async function bridges(env) {
  const { results } = await env.DB.prepare(
    `SELECT c.id AS ctt_id, d.first_name, d.last_name
       FROM users d JOIN users c ON c.email = d.desk_email
      WHERE d.agency_id IN (SELECT id FROM agencies WHERE is_desk = 1) AND d.desk_email IS NOT NULL
        AND c.platform_owner = 1 AND c.status = 'active'
        AND c.agency_id NOT IN (SELECT id FROM agencies WHERE is_desk = 1)`
  ).all().catch(() => ({ results: [] }));
  return (results || []).map((r) => ({
    cttId: r.ctt_id, name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
  }));
}

/** The person's booked Margaritaville at Sea reservations. */
async function masBookings(env, cttId) {
  const { results } = await env.DB.prepare(
    `SELECT b.id, b.client_name, b.cabin, b.cabin_category, b.confirmation_number, b.travellers, b.status,
            b.depart_date, b.group_number, b.gross_cents
       FROM bookings b
      WHERE b.user_id = ? AND b.status IN ('booked', 'travelled')
        AND (LOWER(b.supplier) LIKE ? OR LOWER(b.product_name) LIKE ?)
      ORDER BY b.depart_date ASC`
  ).bind(cttId, MAS, MAS).all().catch(() => ({ results: [] }));
  return results || [];
}

/** One of the person's reservations, of any status, or null when it is not theirs. */
async function bookingOf(env, cttId, bookingId) {
  return env.DB.prepare(
    `SELECT b.id, b.client_name, b.cabin, b.cabin_category, b.confirmation_number, b.travellers, b.status,
            b.gross_cents
       FROM bookings b WHERE b.id = ? AND b.user_id = ?`
  ).bind(bookingId, cttId).first().catch(() => null);
}

/**
 * The person's own booked reservations that were put on a CTT group, whatever the cruise line or group number.
 *
 * A reservation is on a group by the group it is attached to, and the group number typed on it is a second, separate
 * fact that is often missing (a group with no number yet has none to copy). The desk copy of a CTT group reads both,
 * so putting a reservation on the group is enough for its cabin to turn up on the desk.
 */
async function groupBookings(env, cttId, cttGroupId) {
  const { results } = await env.DB.prepare(
    `SELECT b.id, b.client_name, b.cabin, b.cabin_category, b.confirmation_number, b.travellers, b.status,
            b.depart_date, b.group_number, b.gross_cents
       FROM bookings b
      WHERE b.user_id = ? AND b.group_id = ? AND b.status IN ('booked', 'travelled')
      ORDER BY b.depart_date ASC`
  ).bind(cttId, cttGroupId).all().catch(() => ({ results: [] }));
  return results || [];
}

/** What a reservation says about the cabin, in the sheet's own terms. */
async function describe(env, cttId, b) {
  const { results: people } = await env.DB.prepare(
    'SELECT name FROM travellers WHERE booking_id = ? AND user_id = ? ORDER BY is_lead DESC, name ASC'
  ).bind(b.id, cttId).all().catch(() => ({ results: [] }));
  const names = (people || []).map((p) => p.name).filter(Boolean);
  const pay = await env.DB.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN paid_date IS NOT NULL THEN 1 ELSE 0 END) AS paid
       FROM booking_payments WHERE booking_id = ? AND user_id = ? AND payment_class = 'hard'`
  ).bind(b.id, cttId).first().catch(() => null);
  const total = (pay && pay.total) || 0;
  const paid = (pay && pay.paid) || 0;
  // What the client's trip costs, as the client is told it (the breakdown when there is one, else the total on
  // the reservation), and what has arrived: a payment with a paid date that is not a refund.
  const lines = clientLines(await listPricing(env, b.id, { all: false, userId: cttId, self: true }).catch(() => []));
  const broken = lines.reduce((n, l) => n + (l.deduct ? -l.amountCents : l.amountCents), 0);
  const tripCents = Math.max(0, lines.length ? broken : (Number(b.gross_cents) || 0));
  const arrived = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM booking_payments
      WHERE booking_id = ? AND user_id = ? AND payment_class = 'hard' AND paid_date IS NOT NULL
        AND kind <> 'refund' AND amount_cents > 0`
  ).bind(b.id, cttId).first().catch(() => null);
  let status = 'held';
  if (b.status === 'cancelled') status = 'cancelled';
  else if (total > 0 && paid >= total) status = 'paid';
  else if (paid > 0) status = 'deposit';
  return {
    cabinNo: clean(b.cabin, 20), category: clean(b.cabin_category, 60),
    guests: Math.max(1, Math.min(names.length || Number(b.travellers) || 1, 12)),
    guestNames: cleanText(names.length ? names.join(', ') : b.client_name, 600),
    bookingNo: clean(b.confirmation_number, 40), status,
    totalCents: tripCents, paidCents: Number(arrived && arrived.cents) || 0,
  };
}

/** Puts a reservation's present facts onto its row. */
async function applyReservation(env, group, rowId, d) {
  await env.DB.prepare(
    `UPDATE group_cabins SET cabin_no = ?, category = ?, guests = ?, guest_names = ?, booking_no = ?, status = ?,
            total_cents = ?, paid_cents = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?`
  ).bind(d.cabinNo, d.category, d.guests, d.guestNames, d.bookingNo, d.status, d.totalCents, d.paidCents, now(),
    rowId, group.id, group.user_id).run();
}

/**
 * Brings the owner's reservations onto a group's sheet and keeps them true.
 *
 * Every linked row is refreshed from its reservation, and every booked Margaritaville at Sea reservation whose
 * group number is this group's is added if it is not there. A row somebody took off is hidden, not deleted, so it
 * is not added again.
 */
/**
 * A row somebody already typed for this booking, which the bridge should take over rather than sit beside.
 *
 * Without this the sheet grows a second copy of a cabin that was typed in or read off an uploaded confirmation
 * before the reservation existed, and the two look identical to a reader. It is not only untidy: cabins and
 * guests are counted off these rows, and a tour conductor credit is one per twelve guests, so a duplicate can
 * invent a credit that the cruise line will not honour.
 *
 * Matched the way an uploaded confirmation matches: the booking number, and the cabin when it agrees. Only a row
 * that is not already somebody's reservation, and only one that is still on the sheet.
 */
async function rowToAdopt(env, group, bookingNo, cabinNo) {
  const no = clean(bookingNo, 40);
  if (!no) return null;
  const cabin = clean(cabinNo, 20);
  if (cabin) {
    const exact = await env.DB.prepare(
      `SELECT id FROM group_cabins WHERE group_id = ? AND user_id = ? AND booking_no = ? AND cabin_no = ?
          AND booking_id IS NULL AND hidden = 0`
    ).bind(group.id, group.user_id, no, cabin).first().catch(() => null);
    if (exact) return exact.id;
  }
  const byNumber = await env.DB.prepare(
    `SELECT id FROM group_cabins WHERE group_id = ? AND user_id = ? AND booking_no = ?
        AND booking_id IS NULL AND hidden = 0 ORDER BY sort_order ASC LIMIT 1`
  ).bind(group.id, group.user_id, no).first().catch(() => null);
  return byNumber ? byNumber.id : null;
}

/** Hand a typed row over to the reservation it was standing in for. */
async function adopt(env, group, rowId, bookingId, source) {
  await env.DB.prepare(
    `UPDATE group_cabins SET booking_id = ?, booking_source = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?`
  ).bind(bookingId, source, now(), rowId, group.id, group.user_id).run();
}

export async function refreshBridge(env, group) {
  const number = norm(group.group_number) || norm(group.group_code);
  // Callers hand over different slices of the group, so the link back to the CTT original is read here when it is missing.
  const link = group.ctt_group_id !== undefined ? group : (await env.DB.prepare(
    'SELECT ctt_group_id, ctt_owner_id FROM travel_groups WHERE id = ? AND user_id = ?'
  ).bind(group.id, group.user_id).first().catch(() => null)) || {};
  const { results: linked } = await env.DB.prepare(
    `SELECT id, booking_id, booking_source FROM group_cabins
      WHERE group_id = ? AND user_id = ? AND booking_id IS NOT NULL`
  ).bind(group.id, group.user_id).all();

  // Two portals, two id spaces. A row says which one its reservation lives in,
  // because looking a Trip Vara id up in this database finds nothing and would
  // quietly stop keeping that row true.
  const here = new Map();
  const there = new Map();
  for (const r of linked || []) {
    (r.booking_source === 'tv' ? there : here).set(r.booking_id, r.id);
  }

  for (const person of await bridges(env)) {
    for (const [bookingId, rowId] of here) {
      const b = await bookingOf(env, person.cttId, bookingId);
      if (b) await applyReservation(env, group, rowId, await describe(env, person.cttId, b));
    }
    // What is on the CTT group this one is a copy of, and what carries this group's number.
    const byNumber = number ? (await masBookings(env, person.cttId)).filter((b) => norm(b.group_number) === number) : [];
    const byGroup = link.ctt_group_id && link.ctt_owner_id === person.cttId
      ? await groupBookings(env, person.cttId, link.ctt_group_id) : [];
    const wanted = [...byGroup, ...byNumber.filter((b) => !byGroup.some((x) => x.id === b.id))];
    for (const b of wanted) {
      if (here.has(b.id)) continue;
      const d = await describe(env, person.cttId, b);
      const mine = await rowToAdopt(env, group, d.bookingNo, d.cabinNo);
      if (mine) {
        await adopt(env, group, mine, b.id, 'ctt');
        await applyReservation(env, group, mine, d);
        here.set(b.id, mine);
        continue;
      }
      await insertRow(env, group, { id: group.user_id }, null, { ...d, bookedBy: person.name }, { bookingId: b.id });
      here.set(b.id, true);
    }
  }

  // The same again for the desk members who work in Trip Vara. Their cabins
  // arrive described, so there is nothing to read out of a reservation here.
  for (const person of await tripVaraPeople(env)) {
    for (const b of person.bookings || []) {
      const rowId = there.get(b.id);
      if (rowId) { await applyReservation(env, group, rowId, b); continue; }
      if (!number || norm(b.groupNumber) !== number) continue;
      const mine = await rowToAdopt(env, group, b.bookingNo, b.cabinNo);
      if (mine) {
        await adopt(env, group, mine, b.id, 'tv');
        await applyReservation(env, group, mine, b);
        there.set(b.id, mine);
        continue;
      }
      await insertRow(env, group, { id: group.user_id }, null,
        { ...b, bookedBy: person.name }, { bookingId: b.id, bookingSource: 'tv' });
      there.set(b.id, true);
    }
  }
}

/** Reservations that sail the same day with no group number, offered for a click. */
async function suggestionsFor(env, group) {
  const out = [];
  if (!group.depart_date) return out;
  const { results: linked } = await env.DB.prepare(
    'SELECT booking_id FROM group_cabins WHERE group_id = ? AND user_id = ? AND booking_id IS NOT NULL'
  ).bind(group.id, group.user_id).all();
  const have = new Set((linked || []).map((r) => r.booking_id));
  for (const person of await bridges(env)) {
    for (const b of await masBookings(env, person.cttId)) {
      if (have.has(b.id) || b.depart_date !== group.depart_date || norm(b.group_number)) continue;
      out.push({
        id: b.id, person: person.name, client: b.client_name || '', cabin: b.cabin || '',
        category: b.cabin_category || '', confirmation: b.confirmation_number || '',
        guests: Number(b.travellers) || 1, cttId: person.cttId,
      });
    }
  }
  // And the same from Trip Vara, so a cabin one of them booked without the
  // group number on it is offered rather than silently absent.
  for (const person of await tripVaraPeople(env)) {
    for (const b of person.bookings || []) {
      if (have.has(b.id) || b.departDate !== group.depart_date || norm(b.groupNumber)) continue;
      out.push({
        id: b.id, person: person.name, client: b.guestNames || '', cabin: b.cabinNo || '',
        category: b.category || '', confirmation: b.bookingNo || '',
        guests: Number(b.guests) || 1, source: 'tv',
        // The described cabin, kept for the attach and stripped before the
        // page sees it. A Trip Vara id cannot be looked up in this database,
        // so if the answer is not carried here there is nothing to carry.
        full: b,
      });
    }
  }
  return out;
}

/**
 * How many cabins the group has, how many are booked and how many are left, overall and by cabin type.
 *
 * The group's size is what the supplier is holding, and the by type counts come from the rate grid on the group,
 * where each cabin type says how many of it the block holds. A booked cabin is counted under the type its row names,
 * matched loosely (Balcony matches Balcony, Ocean View Balcony), and any that match no type are counted apart rather
 * than lost. A cancelled cabin is back on the shelf.
 */
export async function availabilityOf(env, group, ownerId, rows) {
  const { results } = await env.DB.prepare(
    'SELECT room_type, cabins FROM group_rates WHERE group_id = ? AND user_id = ? ORDER BY sort_order ASC'
  ).bind(group.id, ownerId).all().catch(() => ({ results: [] }));
  const held = Number(group.cabins_held) || 0;
  const live = rows.filter((r) => r.status !== 'cancelled');
  const key = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  const types = new Map();
  for (const r of results || []) {
    const k = key(r.room_type);
    if (!k) continue;
    const t = types.get(k) || { name: r.room_type, held: 0, booked: 0 };
    t.held += Number(r.cabins) || 0;
    types.set(k, t);
  }
  let unmatched = 0;
  for (const r of live) {
    const k = key(r.category);
    const hit = k && (types.get(k) || [...types.entries()].find(([tk]) => tk.includes(k) || k.includes(tk)));
    const t = hit && (Array.isArray(hit) ? hit[1] : hit);
    if (t) t.booked += 1; else unmatched += 1;
  }
  return {
    held, booked: live.length, available: Math.max(0, held - live.length), over: Math.max(0, live.length - held),
    types: [...types.values()].map((t) => ({ ...t, available: Math.max(0, t.held - t.booked) })),
    unmatched,
  };
}

/** GET /api/groups/:id/cabins */
export async function handleListCabins(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  // A group brought from CTT is brought up to date with the original before the sheet is read.
  if (user.agency_is_desk) await syncFromCtt(env, groupId, user.agency_id).catch((e) => console.error('desk copy', e));
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');
  const { group, owner } = found;

  await refreshBridge(env, group);
  const rows = await loadRows(env, group.id, owner.id);
  const suggestions = (await suggestionsFor(env, group)).map(({ cttId: _c, full: _f, ...s }) => s);
  return json({
    group: {
      id: group.id, name: group.name, vendor: group.vendor || '', ship: group.product_name || '',
      groupCode: group.group_number || group.group_code || '',
      departDate: group.depart_date || '', returnDate: group.return_date || '', cabinsHeld: group.cabins_held || 0,
      optionDate: group.option_date || '', finalPaymentDue: group.final_payment_due || '',
      type: group.group_type || 'cruise',
      owner: `${group.first_name || ''} ${group.last_name || ''}`.trim(),
    },
    cabins: rows.map(shape),
    summary: summarise(rows),
    availability: await availabilityOf(env, group, owner.id, rows),
    signups: await waitingSignups(env, group.id, owner.id),
    ctt: { suggestions },
    bookers: await bookerNames(env, user, rows),
    statuses: CABIN_STATUSES,
  });
}

async function nextOrder(env, groupId, ownerId) {
  const row = await env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS n FROM group_cabins WHERE group_id = ? AND user_id = ?'
  ).bind(groupId, ownerId).first();
  return ((row && row.n) || 0) + 1;
}

async function insertRow(env, group, owner, user, values, extra = {}) {
  const id = uid();
  const ts = now();
  const get = (key, fallback) => (values[key] === undefined ? fallback : FIELDS[key][1](values[key]));
  await env.DB.prepare(
    `INSERT INTO group_cabins (id, group_id, user_id, cabin_no, category, guests, guest_names, booked_by,
       booking_no, status, tc, notes, registration_id, booking_id, booking_source, sort_order, updated_by,
       created_at, updated_at, total_cents, paid_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, group.id, owner.id, get('cabinNo', ''), get('category', ''), get('guests', 0), get('guestNames', ''),
    get('bookedBy', ''), get('bookingNo', ''), get('status', 'held'), get('tc', 0), get('notes', ''),
    extra.registrationId || null, extra.bookingId || null, extra.bookingSource === 'tv' ? 'tv' : 'ctt',
    extra.order || await nextOrder(env, group.id, owner.id),
    user ? user.id : owner.id, ts, ts, get('totalCents', 0), get('paidCents', 0)).run();
  return id;
}

/** POST /api/groups/:id/cabins : a new row, empty or with values. */
export async function handleAddCabin(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM group_cabins WHERE group_id = ? AND user_id = ?')
    .bind(found.group.id, found.owner.id).first();
  if ((count && count.n) >= MAX_ROWS) return badRequest(`A sheet holds at most ${MAX_ROWS} cabins.`);

  const body = await readJson(request);
  const id = await insertRow(env, found.group, found.owner, user, body);
  return json({ ok: true, id }, 201);
}

/** PUT /api/groups/:id/cabins/:cabinId : only the fields the request names. */
export async function handleUpdateCabin(request, env, groupId, cabinId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const body = await readJson(request);
  const row = await env.DB.prepare('SELECT booking_id FROM group_cabins WHERE id = ? AND group_id = ? AND user_id = ?')
    .bind(cabinId, found.group.id, found.owner.id).first();
  if (!row) return notFound('That cabin is not on the sheet.');
  const sets = [];
  const binds = [];
  for (const [key, [column, tidy]] of Object.entries(FIELDS)) {
    if (body[key] === undefined) continue;
    // A reservation's own details are changed on the reservation. What is the group's own, the TC flag and a
    // note, stays editable here.
    if (row.booking_id && key !== 'tc' && key !== 'notes') {
      return badRequest('That comes from the CTT reservation. Change it there and it follows here.');
    }
    sets.push(`${column} = ?`);
    binds.push(tidy(body[key]));
  }
  if (!sets.length) return badRequest('Nothing to change.');
  const res = await env.DB.prepare(
    `UPDATE group_cabins SET ${sets.join(', ')}, updated_by = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?`
  ).bind(...binds, user.id, now(), cabinId, found.group.id, found.owner.id).run();
  if (!res.meta || !res.meta.changes) return notFound('That cabin is not on the sheet.');
  return json({ ok: true });
}

/** DELETE /api/groups/:id/cabins/:cabinId */
export async function handleDeleteCabin(request, env, groupId, cabinId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');
  // A linked cabin is hidden and not deleted, so the next load does not bring it straight back.
  const hid = await env.DB.prepare(
    `UPDATE group_cabins SET hidden = 1, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ? AND booking_id IS NOT NULL`
  ).bind(now(), cabinId, found.group.id, found.owner.id).run();
  if (hid.meta && hid.meta.changes) return json({ ok: true, hidden: true });
  const res = await env.DB.prepare('DELETE FROM group_cabins WHERE id = ? AND group_id = ? AND user_id = ?')
    .bind(cabinId, found.group.id, found.owner.id).run();
  if (!res.meta || !res.meta.changes) return notFound('That cabin is not on the sheet.');
  return json({ ok: true });
}

/** The column each heading a pasted sheet may have means. */
const HEADINGS = [
  [/^cabin|^stateroom|^room( no| number)?$/, 'cabinNo'],
  [/categor|grade|type/, 'category'],
  [/^guests?$|^pax|^people|^number of/, 'guests'],
  [/names?|passenger|traveller|traveler/, 'guestNames'],
  [/booked|agent|agency|advisor/, 'bookedBy'],
  [/booking|reservation|res ?#|confirmation/, 'bookingNo'],
  [/status/, 'status'],
  [/^tc$|tour conductor/, 'tc'],
  [/note|comment/, 'notes'],
];
const DEFAULT_ORDER = ['cabinNo', 'category', 'guests', 'guestNames', 'bookedBy', 'bookingNo', 'status', 'tc', 'notes'];

function splitLine(line) {
  const sep = line.includes('\t') ? '\t' : (line.includes('|') ? '|' : ',');
  if (sep !== ',') return line.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1'));
  // Commas inside quotes belong to the cell, which is how a list of guest names arrives from a spreadsheet saved
  // as CSV.
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i += 1; } else { quoted = !quoted; }
    } else if (ch === ',' && !quoted) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Turns pasted text into rows. A first line of headings is read for what each column is; without one the
 * columns are taken in the order of the sheet. Status words are forgiven (paid in full, deposited).
 */
export function readPasted(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  let order = DEFAULT_ORDER;
  const first = splitLine(lines[0]).map((c) => c.toLowerCase());
  const mapped = first.map((h) => (HEADINGS.find(([re]) => re.test(h)) || [])[1] || null);
  if (mapped.filter(Boolean).length >= 2) { order = mapped; lines.shift(); }
  return lines.map((line) => {
    const cells = splitLine(line);
    const out = {};
    order.forEach((key, i) => { if (key && cells[i] !== undefined && cells[i] !== '') out[key] = cells[i]; });
    if (out.status) {
      const s = String(out.status).toLowerCase();
      out.status = /cancel/.test(s) ? 'cancelled' : /paid|final/.test(s) ? 'paid' : /dep/.test(s) ? 'deposit' : 'held';
    }
    return out;
  }).filter((r) => Object.keys(r).length);
}

/** POST /api/groups/:id/cabins/import { text } : many rows at once, from a pasted sheet. */
export async function handleImportCabins(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const body = await readJson(request);
  const rows = readPasted(body.text);
  if (!rows.length) return badRequest('Nothing to read there. Paste the rows, one cabin a line.');
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM group_cabins WHERE group_id = ? AND user_id = ?')
    .bind(found.group.id, found.owner.id).first();
  if (((count && count.n) || 0) + rows.length > MAX_ROWS) return badRequest(`A sheet holds at most ${MAX_ROWS} cabins.`);

  let order = await nextOrder(env, found.group.id, found.owner.id);
  for (const r of rows) {
    await insertRow(env, found.group, found.owner, user, r, { order });
    order += 1;
  }
  await db.logActivity(env, user.id, 'group.cabins.import', `Pasted ${rows.length} cabins onto a group's sheet`,
    { id: found.group.id });
  return json({ ok: true, added: rows.length }, 201);
}

/** POST /api/groups/:id/cabins/from-signup { registrationId } : a sign-up becomes a row. */
export async function handleCabinFromSignup(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const body = await readJson(request);
  const reg = await env.DB.prepare(
    `SELECT r.id, r.name, r.party_size, rt.room_type AS rate_name
       FROM group_registrations r LEFT JOIN group_rates rt ON rt.id = r.rate_id
      WHERE r.id = ? AND r.group_id = ? AND r.user_id = ?`
  ).bind(clean(body.registrationId, 64), found.group.id, found.owner.id).first();
  if (!reg) return notFound('That sign-up was not found.');
  const already = await env.DB.prepare(
    'SELECT id FROM group_cabins WHERE registration_id = ? AND user_id = ?'
  ).bind(reg.id, found.owner.id).first();
  if (already) return badRequest('That sign-up is already on the sheet.');

  const { results: people } = await env.DB.prepare(
    'SELECT name FROM group_travellers WHERE registration_id = ? AND user_id = ? ORDER BY is_lead DESC, created_at ASC'
  ).bind(reg.id, found.owner.id).all().catch(() => ({ results: [] }));
  const names = (people || []).map((p) => p.name).filter(Boolean);
  const guestNames = names.length ? names.join(', ') : reg.name;
  const guests = Math.min(Math.max(names.length || Number(reg.party_size) || 1, 1), 12);

  const id = await insertRow(env, found.group, found.owner, user, {
    category: reg.rate_name || '', guests, guestNames, notes: 'From the sign-up page.',
  }, { registrationId: reg.id });
  return json({ ok: true, id }, 201);
}

function csvField(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\n]|^\s/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** GET /api/groups/:id/cabins.csv */
export async function handleCabinsCsv(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');
  const rows = await loadRows(env, found.group.id, found.owner.id);
  const unit = isResort(found.group) ? 'Room' : 'Cabin';
  const lines = [[unit, 'Category', 'Guests', 'Guest names', 'Booked by', 'Booking number', 'Status', `TC ${unit.toLowerCase()}`, 'Notes',
    'Total', 'Paid', 'Balance'].join(',')];
  for (const r of rows) {
    lines.push([r.cabin_no, r.category, r.guests, r.guest_names, r.booked_by, r.booking_no, r.status,
      Number(r.tc) === 1 ? 'yes' : '', r.notes,
      (Number(r.total_cents) / 100).toFixed(2), (Number(r.paid_cents) / 100).toFixed(2),
      (Math.max(0, Number(r.total_cents) - Number(r.paid_cents)) / 100).toFixed(2)].map(csvField).join(','));
  }
  const safe = String(found.group.name || 'group').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  return new Response(`${lines.join('\r\n')}\r\n`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safe || 'group'}-${unit.toLowerCase()}s.csv"`,
    },
  });
}

/** POST /api/groups/:id/cabins/from-ctt { bookingId } : one of the offered reservations goes on the sheet. */
export async function handleCabinFromCtt(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const body = await readJson(request);
  const offered = (await suggestionsFor(env, found.group)).find((s) => s.id === clean(body.bookingId, 64));
  if (!offered) return notFound('That reservation is not one this sheet can take.');
  // A Trip Vara cabin arrives described, because its reservation is in the
  // other portal's database and nothing here can read it.
  if (offered.source === 'tv') {
    const id = await insertRow(env, found.group, found.owner, user,
      { ...offered.full, bookedBy: offered.person },
      { bookingId: offered.id, bookingSource: 'tv' });
    return json({ ok: true, id }, 201);
  }
  const b = await bookingOf(env, offered.cttId, offered.id);
  if (!b) return notFound('That reservation is not one this sheet can take.');
  const d = await describe(env, offered.cttId, b);
  const id = await insertRow(env, found.group, found.owner, user, { ...d, bookedBy: offered.person }, { bookingId: offered.id });
  return json({ ok: true, id }, 201);
}

/**
 * POST /api/groups/:id/cabins/:cabinId/to-trip-vara : this cabin, into my own book over there.
 *
 * The other half of the bridge. A cabin typed onto a sheet, or read off an
 * uploaded agent copy, exists only here: the person who booked it still has to
 * enter the same reservation in Trip Vara to track, chase and be paid on it.
 * This does that once, and then links the row to what it made, so from that
 * moment the ordinary refresh keeps the two in step and the cabin updates
 * itself as payments land.
 *
 * It goes into the book of whoever pressed it, never the group owner's.
 * Somebody working on a group that is not theirs is adding their own cabin,
 * and an advisor's book is not a place the desk may put other people's work.
 */
export async function handleCabinToTripVara(request, env, groupId, cabinId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const row = await env.DB.prepare(
    `SELECT id, cabin_no, category, guests, guest_names, booking_no, total_cents, booking_id, booking_source
       FROM group_cabins WHERE id = ? AND group_id = ? AND user_id = ?`
  ).bind(cabinId, groupId, found.owner.id).first();
  if (!row) return notFound('That cabin is not on this sheet.');

  // Already a reservation somewhere. Taking it across again would either make
  // a second one or quietly repoint the row at somebody else's.
  if (row.booking_id) {
    return badRequest('That cabin is already a reservation.');
  }
  if (!clean(row.booking_no, 40)) {
    return badRequest('Put the cruise line\'s booking number on the cabin first. '
      + 'It is what stops the same cabin going across twice.');
  }

  const made = await takeToTripVara(env, user.email, {
    bookingNo: row.booking_no,
    clientName: String(row.guest_names || '').split(',')[0],
    guestNames: row.guest_names,
    productName: found.group.product_name || found.group.vendor,
    cabinNo: row.cabin_no,
    category: row.category,
    guests: row.guests,
    groupNumber: found.group.group_number || found.group.group_code,
    departDate: found.group.depart_date,
    returnDate: found.group.return_date,
    totalCents: row.total_cents,
  });
  if (!made) {
    return json({ error: 'Trip Vara did not answer. Nothing was changed, so try again.' }, 502);
  }

  await env.DB.prepare(
    `UPDATE group_cabins SET booking_id = ?, booking_source = 'tv', updated_by = ?, updated_at = ?
      WHERE id = ? AND group_id = ? AND user_id = ?`
  ).bind(made.id, user.id, now(), cabinId, groupId, found.owner.id).run();

  // The cached answer predates the reservation that was just made, and the
  // sheet is about to be redrawn from it.
  forgetTripVara();
  return json({ ok: true, id: made.id, created: made.created });
}

/** Dec 28, 2026 as 12/28/2026. */
const usDay = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}` : '');

/**
 * POST /api/groups/:id/cabins/confirmation : the cruise line's agent confirmation, as a PDF in the body.
 *
 * Everything on the sheet for that booking comes out of the document: the cabin, its category, who is in it, the
 * booking number, what it costs and what has been paid. A booking already on the sheet, by its number and cabin, is
 * brought up to date instead of added again, so uploading the next confirmation after a payment is all it takes to
 * show the payment. What somebody wrote in the notes and whether it is the TC cabin are left as they were.
 */
export async function handleCabinsFromConfirmation(request, env, groupId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const found = await groupFor(env, user, groupId);
  if (!found) return notFound('Group not found.');

  const buf = await request.arrayBuffer().catch(() => null);
  if (!buf || !buf.byteLength) return badRequest('No file arrived.');
  if (buf.byteLength > 8 * 1024 * 1024) return badRequest('That file is larger than 8MB, which is bigger than any confirmation.');

  const file = await pdfRead(buf);
  const locked = file.encryption === 'password' || file.encryption === 'unsupported';
  if (locked) return badRequest('That PDF is locked, so it cannot be read. Download it again from the booking system.');
  if (file.text.trim().length < 40) {
    return badRequest(file.images > 0
      ? 'That PDF is only a picture of a page, such as a scan, so there is no text to read. Download the confirmation itself.'
      : 'Nothing could be read from that file.');
  }
  const read = parseMasAgentCopy(file.text);
  if (!read.ok) return badRequest(read.reason);
  if (!read.rooms.length) return badRequest('No stateroom could be found in that confirmation.');

  const { group, owner } = found;
  if (group.depart_date && read.departDate && group.depart_date !== read.departDate) {
    return badRequest(`That confirmation is for the ${usDay(read.departDate)} sailing, and this group sails ${usDay(group.depart_date)}. `
      + 'Open the group it belongs to and upload it there.');
  }

  const status = read.cancelled ? 'cancelled'
    : (read.totalCents > 0 && read.dueCents === 0 ? 'paid' : (read.paidCents > 0 ? 'deposit' : 'held'));
  const bookedBy = read.bookedBy || [user.first_name, user.last_name].filter(Boolean).join(' ');
  const rows = [];
  for (let i = 0; i < read.rooms.length; i += 1) {
    const room = read.rooms[i];
    // The booking's money is the booking's, so with more than one stateroom it sits on the first and the rest say so.
    const first = i === 0;
    const values = {
      cabinNo: room.cabin, category: room.category,
      guests: room.guests.length || (read.rooms.length === 1 ? read.guestsTotal : 0) || 1,
      guestNames: room.guests.join(', '), bookedBy, bookingNo: read.bookingId, status,
      totalCents: first ? (read.totalCents || 0) : 0, paidCents: first ? (read.paidCents || 0) : 0,
    };
    const have = await env.DB.prepare(
      `SELECT id FROM group_cabins WHERE group_id = ? AND user_id = ? AND booking_no = ? AND cabin_no = ?
          AND booking_id IS NULL AND hidden = 0`
    ).bind(group.id, owner.id, read.bookingId, room.cabin).first();
    if (have) {
      const sets = [];
      const binds = [];
      for (const [key, [column, tidy]] of Object.entries(FIELDS)) {
        if (values[key] === undefined) continue;
        sets.push(`${column} = ?`);
        binds.push(tidy(values[key]));
      }
      await env.DB.prepare(
        `UPDATE group_cabins SET ${sets.join(', ')}, updated_by = ?, updated_at = ?
          WHERE id = ? AND group_id = ? AND user_id = ?`
      ).bind(...binds, user.id, now(), have.id, group.id, owner.id).run();
      rows.push({ id: have.id, cabin: room.cabin, created: false });
    } else {
      const note = read.rooms.length > 1
        ? (first ? `One booking of ${read.rooms.length} cabins. Payments are shown here.` : 'Part of one booking. Its payments are on the first cabin.')
        : '';
      const id = await insertRow(env, group, owner, user, { ...values, notes: note });
      rows.push({ id, cabin: room.cabin, created: true });
    }
  }
  await db.logActivity(env, user.id, 'group.cabins.confirmation',
    `Read confirmation ${read.bookingId} onto a group's sheet`, { id: group.id });

  return json({
    ok: true,
    read: {
      bookingId: read.bookingId, ship: read.ship, itinerary: read.itinerary, sails: read.departDate, returns: read.returnDate,
      bookedBy, status, totalCents: read.totalCents, paidCents: read.paidCents, dueCents: read.dueCents,
      cabins: read.rooms.map((r) => ({ cabin: r.cabin, category: r.category, guests: r.guests })),
    },
    rows,
    warnings: read.warnings,
  }, 201);
}
