// What a group asks of people who sign up, beyond the usual, and how a room priced by the stay is paid for.
//
// Kept on the group as one JSON column, signup_json, and empty on every group that has not set it, so their pages are
// unchanged. Answers are kept on the registration in answers_json, and also written into its notes as plain lines so they
// are on the roster card and follow the booking onto the reservation.
//
// A stay priced by the room is a rate with no price per guest and a total: a wedding block at a resort, where the figure is
// for the room and the dates are part of the choice.
//
// Every read tolerates the columns not being there yet, so the code can be deployed before the migration is applied.

import { json, badRequest, notFound, clean, cleanText, cleanDate, readJson, usDate } from './util.js';
import { requireUser } from './auth.js';
import * as db from './db.js';

const cents = (v) => Math.max(0, Math.min(100000000, Math.round(Number(v) || 0)));
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A group's settings tidied, or null when nothing is set. */
export function cleanSignup(input) {
  const x = input && typeof input === 'object' ? input : {};
  const room = x.room && typeof x.room === 'object' ? x.room : {};
  const out = {
    address: Boolean(x.address),
    service: Boolean(x.service),
    rewards: clean(x.rewards, 140) || '',
    insuranceCents: cents(x.insuranceCents),
    namesOnly: Boolean(x.namesOnly),
    note: cleanText(x.note, 1500) || '',
    thanks: cleanText(x.thanks, 300) || '',
    room: {
      deposit: cents(room.deposit),
      midDate: cleanDate(room.midDate) || '',
      midPercent: Math.max(0, Math.min(100, Math.round(Number(room.midPercent) || 0))),
      finalDate: cleanDate(room.finalDate) || '',
    },
  };
  if (!out.room.deposit && !out.room.midDate && !out.room.finalDate) out.room = null;
  const any = out.address || out.service || out.rewards || out.insuranceCents || out.namesOnly || out.note || out.thanks || out.room;
  return any ? out : null;
}

export async function loadSignup(env, groupId, userId) {
  const row = await env.DB.prepare('SELECT signup_json FROM travel_groups WHERE id = ? AND user_id = ?')
    .bind(groupId, userId).first().catch(() => null);
  if (!row || !row.signup_json) return null;
  try { return cleanSignup(JSON.parse(row.signup_json)); } catch { return null; }
}

/** PUT /api/groups/:id/signup */
export async function handleSaveSignup(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'travel_groups', id);
  if (!owner) return notFound('Group not found.');

  const signup = cleanSignup(await readJson(request));
  try {
    await env.DB.prepare('UPDATE travel_groups SET signup_json = ? WHERE id = ? AND user_id = ?')
      .bind(signup ? JSON.stringify(signup) : null, id, owner.id).run();
  } catch {
    return badRequest('These settings cannot be saved yet: the database has not had its update.');
  }
  return json({ ok: true, signup });
}

/** The price of a room sold by the room, or 0 for a rate priced per guest. */
export function roomPrice(rate) {
  if (!rate || Number(rate.per_guest_cents) > 0) return 0;
  return Number(rate.total_cents) || 0;
}

/** What is paid when, for a room of this price. Empty when the group has not said. */
export function roomSchedule(total, signup) {
  const room = signup && signup.room;
  if (!room || !total) return [];
  const deposit = Math.min(room.deposit, total);
  // The middle payment brings what has been paid up to the percentage; the rest is the last one.
  const mid = room.midDate && room.midPercent ? Math.max(0, Math.round((total * room.midPercent) / 100) - deposit) : 0;
  const rest = total - deposit - mid;
  return [
    deposit ? { kind: 'deposit', label: 'Deposit at booking', date: '', cents: deposit } : null,
    mid ? { kind: 'installment', label: `By ${usDate(room.midDate)}`, date: room.midDate, cents: mid } : null,
    rest ? { kind: 'final', label: room.finalDate ? `By ${usDate(room.finalDate)}` : 'Final payment', date: room.finalDate, cents: rest } : null,
  ].filter(Boolean);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The dates written in a stay's name, "7 Nights, Apr 19 to Apr 26, 2028", or null. */
export function stayDates(name) {
  const m = /\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2})\s*(?:to|-)\s*([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}),? (\d{4})\b/.exec(String(name || ''));
  if (!m) return null;
  const a = MONTHS.indexOf(m[1].toLowerCase());
  const b = MONTHS.indexOf(m[3].toLowerCase());
  if (a < 0 || b < 0) return null;
  const iso = (y, mo, d) => `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const year = Number(m[5]);
  // The year is written once, after the second date: a stay over New Year began the year before.
  const departDate = iso(a > b ? year - 1 : year, a, Number(m[2]));
  const returnDate = iso(year, b, Number(m[4]));
  return cleanDate(departDate) && cleanDate(returnDate) ? { departDate, returnDate } : null;
}

const field = (id, label, extra = '') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" name="${id}" ${extra}></div>`;

/** The extra cards on the register form. */
export function signupCards(signup) {
  if (!signup) return '';
  const out = [];
  if (signup.address) {
    out.push('<div class="card"><h2>Mailing address</h2>'
      + field('q_address1', 'Street address <span class="req">*</span>', 'required maxlength="120" autocomplete="address-line1"')
      + field('q_address2', 'Apartment or unit', 'maxlength="120" autocomplete="address-line2"')
      + '<div class="grid2">'
      + field('q_city', 'City <span class="req">*</span>', 'required maxlength="80" autocomplete="address-level2"')
      + field('q_state', 'State <span class="req">*</span>', 'required maxlength="40" autocomplete="address-level1"')
      + field('q_postcode', 'ZIP code <span class="req">*</span>', 'required maxlength="20" autocomplete="postal-code"')
      + '</div></div>');
  }
  const bits = [];
  if (signup.service) {
    bits.push('<div class="check"><input type="checkbox" id="q_service" name="q_service">'
      + '<label for="q_service" style="font-weight:400;margin:0;">A guest is active or retired military, or active law enforcement</label></div>');
  }
  if (signup.rewards) bits.push(field('q_rewards', `${esc(signup.rewards)}, if you have one`, 'maxlength="60" autocomplete="off"'));
  if (bits.length) out.push(`<div class="card"><h2>A few questions</h2>${bits.join('')}</div>`);
  if (signup.insuranceCents) {
    const price = money(signup.insuranceCents);
    out.push('<div class="card"><h2>Trip insurance <span class="req">*</span></h2>'
      + `<div class="check"><input type="radio" id="q_ins_yes" name="q_insurance" value="yes"><label for="q_ins_yes" style="font-weight:400;margin:0;">Add trip insurance, <b>${price}</b> per person</label></div>`
      + '<div class="check"><input type="radio" id="q_ins_no" name="q_insurance" value="no"><label for="q_ins_no" style="font-weight:400;margin:0;">No thank you, I waive trip insurance</label></div>'
      + '</div>');
  }
  return out.join('\n');
}

/** What was answered: { error } when something asked for is missing, otherwise the answers and the lines for the notes. */
export function readAnswers(signup, given) {
  if (!signup) return { answers: null, lines: [] };
  const a = given && typeof given === 'object' ? given : {};
  const answers = {};
  const lines = [];
  if (signup.address) {
    const at = {
      address1: clean(a.address1, 120) || '', address2: clean(a.address2, 120) || '', city: clean(a.city, 80) || '',
      state: clean(a.state, 40) || '', postcode: clean(a.postcode, 20) || '',
    };
    if (!at.address1 || !at.city || !at.state || !at.postcode) return { error: 'Please give your mailing address: street, city, state and ZIP code.' };
    Object.assign(answers, at);
    lines.push(`Address: ${[at.address1, at.address2, at.city, `${at.state} ${at.postcode}`].filter(Boolean).join(', ')}`);
  }
  if (signup.service) {
    answers.service = Boolean(a.service);
    lines.push(`Military or law enforcement: ${answers.service ? 'Yes' : 'No'}`);
  }
  if (signup.rewards) {
    answers.rewards = clean(a.rewards, 60) || '';
    if (answers.rewards) lines.push(`Rewards number: ${answers.rewards}`);
  }
  if (signup.insuranceCents) {
    if (a.insurance !== 'yes' && a.insurance !== 'no') return { error: 'Please choose whether to add trip insurance or waive it.' };
    answers.insurance = a.insurance;
    lines.push(a.insurance === 'yes' ? `Trip insurance: requested (${money(signup.insuranceCents)} per person)` : 'Trip insurance: waived');
  }
  return { answers, lines };
}
