// The owners' morning report: what was booked yesterday.
//
// An owner who is not on every reservation has no quick way to see what the agency did the day before, short of
// opening the reservations list and sorting it. This sends it: one email each morning to every active owner, listing
// the reservations made the previous day across their agency, with the trip total and the commission on each and a
// total at the foot, and under them any reservations cancelled that day. A day with neither sends a one line note instead.
//
// "Yesterday" is the calendar day in Eastern time, not UTC, so a booking made at nine at night is on the right day's
// report, and the email goes out at 7:00 am Eastern whatever zone an owner's own account is set to. A reservation counts on the day it was made, and also on the day
// a client said yes to a quote, because that is the day it became a booking.
//
// Runs on the ordinary five minute tick and does almost nothing until seven o'clock Eastern, so it lands within five minutes of 7:00. Once a day per
// owner is kept in app_settings (no table of its own), claimed before the work so an address that bounces fails once.

import { now, json, badRequest, notFound } from './util.js';
import { requireAdmin } from './auth.js';
import { sendOwnerBookingReportEmail } from './email.js';

// One time for every owner, by decision: the report is a 7:00 am Eastern email.
const REPORT_ZONE = 'America/New_York';
const FIRST_LOCAL_HOUR = 7;
const KEY = 'owner_booking_report:';

/** The wall clock in a zone at an instant: { y, m, d, h, min, s }. */
export function zoneParts(zone, ts) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const x of fmt.formatToParts(new Date(ts * 1000))) p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute, s: p.second };
}

const pad = (n) => String(n).padStart(2, '0');
export const isoOf = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;

export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The instant a calendar day begins in a zone, in epoch seconds. Right across a clock change. */
export function dayStart(zone, iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) / 1000;
  const offsetAt = (ts) => {
    const p = zoneParts(zone, ts);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) / 1000 - ts;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t);
  return t;
}

/**
 * One pass. Safe on every tick: it sends nothing before seven o'clock Eastern, nothing twice in a day, and nothing at
 * all when there was nothing new yesterday, and a quiet day sends a short note saying so.
 */
export async function runOwnerBookingReport(env, { at = now(), force = false } = {}) {
  const { results: owners } = await env.DB.prepare(
    `SELECT u.id, u.first_name, u.email, u.notify_email, u.agency_id,
            COALESCE(a.name, u.agency_name) AS agency_name
       FROM users u LEFT JOIN agencies a ON a.id = u.agency_id
      WHERE u.role = 'admin' AND u.status = 'active' AND u.agency_id IS NOT NULL AND u.agency_id <> ''`
  ).all();
  if (!(owners || []).length) return { sent: 0 };

  const { results: stamps } = await env.DB.prepare(
    `SELECT key, value FROM app_settings WHERE key LIKE 'owner_booking_report:%'`
  ).all();
  const done = new Map((stamps || []).map((r) => [r.key, r.value]));

  const out = { sent: 0, owners: 0 };
  for (const o of owners) {
    const zone = REPORT_ZONE;
    const local = zoneParts(zone, at);
    if (!force && local.h < FIRST_LOCAL_HOUR) continue;
    const today = isoOf(local);
    if (!force && done.get(KEY + o.id) === today) continue;

    // Claimed before the work: only the pass that changes the value goes on.
    const claim = await env.DB.prepare(
      `INSERT INTO app_settings (key, value, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE app_settings.value <> excluded.value`
    ).bind(KEY + o.id, today, at, at).run();
    if (!force && !(claim.meta && claim.meta.changes)) continue;

    const to = o.notify_email || o.email;
    if (!to) continue;
    out.owners += 1;
    try {
      await sendReportFor(env, o, today);
      out.sent += 1;
    } catch (e) {
      console.error('owner booking report', o.id, e);
    }
  }
  return out;
}

/**
 * Yesterday's reservations for one owner's agency, emailed to them. The day is the Eastern day before `today`. The loop above
 * and the "send it now" handler both come through here, so what is sent is the same however it was asked for.
 */
async function sendReportFor(env, o, today) {
  const yesterday = addDays(today, -1);
  const from = dayStart(REPORT_ZONE, yesterday);
  const until = dayStart(REPORT_ZONE, today);

  // The agency's reservations, by whose they are. user_id is named so the statement is plainly bounded to
  // advisors of this owner's agency and nobody else's.
  const { results: rows } = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.client_name, b.supplier, b.product_name, b.destination, b.depart_date,
            b.gross_cents, b.commission_cents, b.personal, b.created_at, b.accepted_at,
            u.first_name AS advisor_first, u.last_name AS advisor_last, u.email AS advisor_email,
            (SELECT json_extract(l.meta_json, '$.by') FROM activity_log l
              WHERE l.user_id = b.user_id AND l.kind = 'booking.create' AND json_extract(l.meta_json, '$.id') = b.id
              LIMIT 1) AS did_by,
            (SELECT l.subject FROM activity_log l
              WHERE l.user_id = b.user_id AND l.kind = 'booking.create' AND json_extract(l.meta_json, '$.id') = b.id
              LIMIT 1) AS did_line,
            EXISTS (SELECT 1 FROM activity_log i
              WHERE i.user_id = b.user_id AND i.kind = 'inbox.autocreated'
                AND json_extract(i.meta_json, '$.id') = b.id) AS did_auto
       FROM bookings b JOIN users u ON u.id = b.user_id
      WHERE u.agency_id = ? AND b.status IN ('booked', 'travelled')
        AND ((b.created_at >= ? AND b.created_at < ?) OR (b.accepted_at >= ? AND b.accepted_at < ?))
      ORDER BY COALESCE(b.accepted_at, b.created_at) ASC
      LIMIT 200`
  ).bind(o.agency_id, from, until, from, until).all();

  // What was cancelled the same day, from the log written when a reservation becomes cancelled. A reservation that was
  // cancelled and then put back is not listed, and one cancelled twice in a day is listed once.
  const { results: gone } = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.client_name, b.supplier, b.product_name, b.destination, b.depart_date,
            b.gross_cents, b.commission_cents, b.personal, COALESCE((SELECT json_extract(r.meta_json, '$.reason') FROM activity_log r
                     WHERE r.user_id = a.user_id AND r.kind = 'booking.cancel_reason'
                       AND json_extract(r.meta_json, '$.id') = b.id
                     ORDER BY r.created_at DESC LIMIT 1),
                    json_extract(a.meta_json, '$.reason')) AS cancel_reason,
            json_extract(a.meta_json, '$.by') AS did_by, a.subject AS did_line,
            u.first_name AS advisor_first, u.last_name AS advisor_last, u.email AS advisor_email
       FROM activity_log a
       JOIN bookings b ON b.id = json_extract(a.meta_json, '$.id') AND b.user_id = a.user_id
       JOIN users u ON u.id = b.user_id
      WHERE a.kind = 'booking.cancel' AND u.agency_id = ? AND b.status = 'cancelled'
        AND a.created_at >= ? AND a.created_at < ?
      ORDER BY a.created_at ASC
      LIMIT 200`
  ).bind(o.agency_id, from, until).all();
  // Who did it, as the log has it: the name kept on the entry, or the ", by Name" that older entries carry when it
  // was not the advisor. Nothing is said where the log does not say.
  const named = (r) => r.did_by || (/, by (.+)$/.exec(r.did_line || '') || [])[1] || '';
  const entered = (r) => {
    if (r.accepted_at >= from && r.accepted_at < until) return 'Accepted by the client';
    if (r.did_auto) return 'Entered automatically from a forwarded confirmation';
    return named(r) ? `Entered by ${named(r)}` : '';
  };
  const shape = (r) => ({
    id: r.id,
    client: r.client_name,
    trip: [r.supplier, r.product_name].filter(Boolean).join(' ') || r.destination || '',
    departs: r.depart_date || '',
    advisor: [r.advisor_first, r.advisor_last].filter(Boolean).join(' ') || r.advisor_email || '',
    grossCents: r.gross_cents || 0,
    commissionCents: r.commission_cents || 0,
    personal: Boolean(r.personal),
  });
  const seen = new Set();
  const cancelled = (gone || []).filter((r) => !seen.has(r.id) && seen.add(r.id)).map((r) => ({ ...shape(r), did: named(r) ? `Cancelled by ${named(r)}` : '', reason: r.cancel_reason || '' }));

  // A quiet day still sends a short "no new reservations" note, so a quiet inbox means a quiet day and not a broken report.
  return sendOwnerBookingReportEmail(env, {
    to: o.notify_email || o.email,
    firstName: o.first_name,
    agencyName: o.agency_name || '',
    dayIso: yesterday,
    rows: (rows || []).map((r) => ({ ...shape(r), did: entered(r) })),
    cancelled,
  });
}

/**
 * POST /api/admin/owner-report { email }
 *
 * Sends yesterday's report to one owner now, outside the morning run and without touching its once-a-day record. An owner
 * may send it to an owner of their own agency; the platform owner to any. The same answer for somebody who is not an owner
 * as for somebody who does not exist, so one agency cannot learn who is at another.
 */
export async function handleSendOwnerReport(request, env) {
  const { user, response } = await requireAdmin(request, env);
  if (response) return response;
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const email = String(body.email || '').trim().toLowerCase();
  if (!email) return badRequest('Whose email address should it go to?');
  const target = await env.DB.prepare(
    `SELECT u.id, u.first_name, u.email, u.notify_email, u.agency_id, u.role, u.status,
            COALESCE(a.name, u.agency_name) AS agency_name
       FROM users u LEFT JOIN agencies a ON a.id = u.agency_id
      WHERE lower(u.email) = ? AND u.role = 'admin' AND u.status = 'active'
        AND u.agency_id IS NOT NULL AND u.agency_id <> ''
      ORDER BY u.created_at ASC`
  ).bind(email).all();
  const allowed = (target.results || []).filter((t) => user.platform_owner || t.agency_id === user.agency_id);
  if (!allowed.length) return notFound('There is no owner with that address.');
  const out = [];
  for (const t of allowed) {
    const sent = await sendReportFor(env, t, isoOf(zoneParts(REPORT_ZONE, now())));
    out.push({ agency: t.agency_name || t.agency_id, to: t.notify_email || t.email, sent: !(sent && sent.skipped) });
  }
  return json({ ok: true, sent: out });
}
