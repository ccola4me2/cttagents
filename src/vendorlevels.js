// One vendor opened up: its reservations over any stretch of time, and the figure the agency is chasing for its next
// commission level. A vendor counts that figure either by when a trip was booked or by when it sails, so both are offered.
//
// An owner sees the whole agency and sets the target. An advisor sees their own reservations and no target, since the target
// and the progress toward it are agency totals. The target is one small record per vendor in app_settings.

import { json, badRequest, clean, cleanDate, toCents, now, readJson } from './util.js';
import { requireUser, requireAdmin } from './auth.js';
import * as db from './db.js';
import { dayInZone, zoneOfUser } from './eventzone.js';

const BASES = ['booked', 'departing'];

const levelKey = (agencyId, vendor) => `vendor_level:${agencyId}:${String(vendor).trim().toLowerCase()}`;

/** Royal counts what has sailed. Everybody else is taken to count what was booked until an owner says otherwise. */
export const usualBasis = (vendor) => (/royal caribbean/i.test(String(vendor)) ? 'departing' : 'booked');

async function readLevel(env, agencyId, vendor) {
  const row = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?').bind(levelKey(agencyId, vendor)).first();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

export async function handleVendorProduction(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const url = new URL(request.url);
  const vendor = clean(url.searchParams.get('vendor'), 200);
  if (!vendor) return badRequest('Say which vendor.');

  const scope = db.visibilityScope(env, user);
  const zone = zoneOfUser(env, user) || 'America/New_York';
  const today = dayInZone(zone, 0);
  const includePersonal = url.searchParams.get('personal') === '1';
  const level = scope.all ? await readLevel(env, user.agency_id, vendor) : null;
  const asked = url.searchParams.get('basis');
  const basis = BASES.includes(asked) ? asked : (level && level.basis) || usualBasis(vendor);
  const from = cleanDate(url.searchParams.get('from'));
  const to = cleanDate(url.searchParams.get('to'));
  const rows = await db.vendorBookings(env, scope, { vendor, basis, from, to, zone, includePersonal });

  // Toward the level: this calendar year on the vendor's own basis, so it starts again at nothing each January 1.
  let progress = null;
  if (level) {
    const year = today.slice(0, 4);
    const counted = await db.vendorBookings(env, scope, {
      vendor, basis: level.basis, from: `${year}-01-01`, to: `${year}-12-31`, zone, includePersonal });
    progress = { year: Number(year), bookings: counted.length, fareCents: counted.reduce((n, r) => n + (r.fare_cents || 0), 0) };
  }

  return json({
    vendor, basis, today, level, progress,
    vendorsAll: scope.all,
    canSetLevel: scope.all && !user.acting_as,
    rows: rows.map((r) => ({
      id: r.id, clientName: r.client_name, confirmation: r.confirmation_number, advisor: r.advisor_name,
      departDate: r.depart_date, bookedOn: dayInZone(zone, 0, Number(r.created_at || 0) * 1000),
      grossCents: r.gross_cents || 0, fareCents: r.fare_cents || 0,
    })),
  });
}

export async function handleSaveVendorLevel(request, env) {
  const { user, response } = await requireAdmin(request, env);
  if (response) return response;
  if (!user.agency_id) return badRequest('There is no agency to set this for.');
  const body = await readJson(request);
  const vendor = clean(body && body.vendor, 200);
  if (!vendor) return badRequest('Say which vendor.');
  const key = levelKey(user.agency_id, vendor);
  const targetCents = toCents(body.target) || 0;
  // No figure means no target.
  if (targetCents <= 0) {
    await env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(key).run();
    return json({ level: null });
  }
  const pct = (v) => {
    const n = Number(v);
    return v === '' || v === null || v === undefined || !Number.isFinite(n) || n < 0 || n > 100 ? null : n;
  };
  const level = {
    targetCents,
    currentPct: pct(body.currentPct),
    nextPct: pct(body.nextPct),
    basis: BASES.includes(body.basis) ? body.basis : usualBasis(vendor),
  };
  const at = now();
  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, JSON.stringify(level), at, at).run();
  return json({ level });
}
