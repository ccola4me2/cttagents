// The owners' morning report: what was booked yesterday.
//
// An owner who is not on every reservation has no quick way to see what the agency did the day before, short of
// opening the reservations list and sorting it. This sends it: one email each morning to every active owner, listing
// the reservations made the previous day across their agency, with the trip total and the commission on each and a
// total at the foot. A day with nothing new sends nothing, except to the platform owner, who gets a one line "no new reservations" note.
//
// "Yesterday" is the calendar day in Eastern time, not UTC, so a booking made at nine at night is on the right day's
// report, and the email goes out at 7:00 am Eastern whatever zone an owner's own account is set to. A reservation counts on the day it was made, and also on the day
// a client said yes to a quote, because that is the day it became a booking.
//
// Runs on the ordinary five minute tick and does almost nothing until seven o'clock Eastern, so it lands within five minutes of 7:00. Once a day per
// owner is kept in app_settings (no table of its own), claimed before the work so an address that bounces fails once.

import { now } from './util.js';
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
 * all when there was nothing new yesterday (the platform owner is told that too).
 */
export async function runOwnerBookingReport(env, { at = now(), force = false } = {}) {
  const { results: owners } = await env.DB.prepare(
    `SELECT id, first_name, email, notify_email, agency_id, agency_name, platform_owner
       FROM users
      WHERE role = 'admin' AND status = 'active' AND agency_id IS NOT NULL AND agency_id <> ''`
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

    const yesterday = addDays(today, -1);
    const from = dayStart(zone, yesterday);
    const until = dayStart(zone, today);

    // The agency's reservations, by whose they are. user_id is named so the statement is plainly bounded to
    // advisors of this owner's agency and nobody else's.
    const { results: rows } = await env.DB.prepare(
      `SELECT b.id, b.user_id, b.client_name, b.supplier, b.product_name, b.destination, b.depart_date,
              b.gross_cents, b.commission_cents, b.personal, b.created_at, b.accepted_at,
              u.first_name AS advisor_first, u.last_name AS advisor_last, u.email AS advisor_email
         FROM bookings b JOIN users u ON u.id = b.user_id
        WHERE u.agency_id = ? AND b.status IN ('booked', 'travelled')
          AND ((b.created_at >= ? AND b.created_at < ?) OR (b.accepted_at >= ? AND b.accepted_at < ?))
        ORDER BY COALESCE(b.accepted_at, b.created_at) ASC
        LIMIT 200`
    ).bind(o.agency_id, from, until, from, until).all();
    // A quiet day sends nothing to most owners, and a short "no new reservations" note to the platform owner, who asked
    // to be told the report ran.
    if (!(rows || []).length && !o.platform_owner) continue;

    const to = o.notify_email || o.email;
    if (!to) continue;
    out.owners += 1;
    try {
      await sendOwnerBookingReportEmail(env, {
        to,
        firstName: o.first_name,
        agencyName: o.agency_name || '',
        dayIso: yesterday,
        rows: rows.map((r) => ({
          id: r.id,
          client: r.client_name,
          trip: [r.supplier, r.product_name].filter(Boolean).join(' ') || r.destination || '',
          departs: r.depart_date || '',
          advisor: [r.advisor_first, r.advisor_last].filter(Boolean).join(' ') || r.advisor_email || '',
          grossCents: r.gross_cents || 0,
          commissionCents: r.commission_cents || 0,
          personal: Boolean(r.personal),
        })),
      });
      out.sent += 1;
    } catch (e) {
      console.error('owner booking report', o.id, e);
    }
  }
  return out;
}
