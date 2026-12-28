// An advisor's own books: income and expenses, private to them.
//
// Independent agents run their own business, so what they spend is theirs. This is the one area of the portal that an owner
// cannot read, and that is the whole point of it, so the fence here is stricter than anywhere else:
//
//   * every statement names the signed-in advisor's user_id, and nothing takes a user id from the request;
//   * a session that is working inside somebody else's account is refused outright, so "act as" is not a way in;
//   * nothing is written to the activity log, because an owner reads that, and an expense does not belong in it.
//
// Mileage is logged here too and counted as an expense at the rate the advisor chose for each trip, and an expense that
// repeats (a subscription, a phone plan) is entered once and added on its own dates, caught up whenever the books are opened.
// Nothing runs on a timer, so nothing happens in an advisor's books except while they, and only they, are looking at them.
//
// The commission half is never stored. It is read from the payouts the agency recorded to this advisor, so what an advisor
// sees here and what the agency paid them cannot drift apart. Income is counted on the day it was paid, the cash basis most
// independent agents use.

import { json, badRequest, forbidden, notFound, clean, cleanDate, toCents, uid, now, readJson } from './util.js';
import { requireUser, borrowedSeat } from './auth.js';
import { PAYOUT_METHODS } from './payouts.js';
import {
  occurrence, mileageCents, estimatedTaxDates, nextTaxDate, daysBetween, addDays,
  guessReceipt, vendorFromAddress, isoFromMailDate, readReceipt,
} from './bookdates.js';
import { sniffPicture } from './grouppicture.js';
import { docsReady } from './documents.js';
import { SOURCE_KINDS } from './attribution.js';
import { leavesOf, readableParts } from './mime.js';
import { inviteDomain } from './appointments.js';
import { tokenOf } from './inbound.js';
import { pdfRead } from './pdftext.js';
import { transcribe, toBase64 } from './transcribe.js';
import { SPLIT_PCT_SQL, ADVISOR_SHARE_SQL, UNSPLIT_SQL, OFF_TOP_SQL, EARNED_SQL } from './split.js';

// Sub-accounts: an optional second level under a category, so FAM trip money can be told apart as fare, air, hotel and meals, and
// marketing as web, ads and print. The lists are fixed so every advisor's year adds up the same way. A category with no list here
// simply has none, and a sub-account is always read as belonging to the category it was saved with. The website and its hosting are
// software, so they sit under Software and subscriptions and not under marketing.
const SUB_ACCOUNTS = {
  marketing: [
    ['ads', 'Paid ads'], ['social', 'Social media tools'], ['email', 'Email and text'],
    ['print', 'Print and mailers'], ['photo', 'Photos and video'], ['promo', 'Promotional items'], ['sponsor', 'Events and sponsorships'],
    ['other', 'Other marketing'],
  ],
  fam: [
    ['fare', 'Fare or cabin'], ['air', 'Air'], ['hotel', 'Hotel'], ['meals', 'Meals'], ['ground', 'Ground transport'],
    ['tours', 'Tours and excursions'], ['fees', 'Fees and taxes'], ['other', 'Other'],
  ],
  groups: [
    ['fare', 'Fare or cabin'], ['air', 'Air'], ['hotel', 'Hotel'], ['meals', 'Meals'], ['ground', 'Ground transport'],
    ['tours', 'Tours and excursions'], ['events', 'Group parties and events'], ['gifts', 'Gifts and amenities'],
    ['fees', 'Fees and taxes'], ['other', 'Other'],
  ],
  tradeshow: [
    ['registration', 'Registration'], ['air', 'Air'], ['hotel', 'Hotel'], ['meals', 'Meals'], ['ground', 'Ground transport'],
    ['booth', 'Booth and materials'], ['other', 'Other'],
  ],
  travel: [
    ['air', 'Air'], ['hotel', 'Hotel'], ['meals', 'Meals'], ['ground', 'Car and ground transport'], ['parking', 'Parking and tolls'],
    ['other', 'Other'],
  ],
  meetings: [['venue', 'Venue or room'], ['food', 'Food and drink'], ['materials', 'Materials'], ['other', 'Other']],
  software: [['crm', 'Booking and CRM tools'], ['website', 'Website and domain'], ['design', 'Design and content'], ['other', 'Other']],
  training: [['dues', 'Dues'], ['licences', 'Licences and fees'], ['courses', 'Courses and certifications'], ['other', 'Other']],
  supplies: [['office', 'Office supplies'], ['shipping', 'Shipping supplies'], ['equipment', 'Equipment'], ['other', 'Other']],
  home: [['rent', 'Rent or mortgage share'], ['utilities', 'Utilities'], ['other', 'Other']],
};
const SUB_KEYS = Object.fromEntries(Object.entries(SUB_ACCOUNTS).map(([k, list]) => [k, list.map((x) => x[0])]));
const SUB_LABEL = Object.fromEntries(Object.entries(SUB_ACCOUNTS).map(([k, list]) => [k, Object.fromEntries(list)]));
const subLabel = (category, sub) => (sub && SUB_LABEL[category] && SUB_LABEL[category][sub]) || '';

export const EXPENSE_CATEGORIES = [
  { key: 'marketing', label: 'Marketing and advertising' },
  { key: 'fuel', label: 'Fuel and vehicle' },
  { key: 'supplies', label: 'Supplies' },
  { key: 'software', label: 'Software and subscriptions' },
  { key: 'phone', label: 'Phone and internet' },
  { key: 'fam', label: 'FAM trips' },
  { key: 'groups', label: 'Group cruises' },
  { key: 'tradeshow', label: 'Trade shows and conferences' },
  { key: 'meetings', label: 'Meetings' },
  { key: 'meals', label: 'Meals' },
  { key: 'travel', label: 'Travel' },
  { key: 'training', label: 'Training, dues and licences' },
  { key: 'insurance', label: 'Insurance' },
  { key: 'professional', label: 'Professional fees' },
  { key: 'merchant', label: 'Card and merchant fees' },
  { key: 'postage', label: 'Postage and printing' },
  { key: 'gifts', label: 'Client gifts' },
  { key: 'home', label: 'Home office' },
  { key: 'other', label: 'Other' },
].map((c) => ({ ...c, subs: (SUB_ACCOUNTS[c.key] || []).map(([key, label]) => ({ key, label })) }));
const CATEGORY_KEYS = EXPENSE_CATEGORIES.map((c) => c.key);
const CATEGORY_LABEL = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c.key, c.label]));

export const FREQUENCIES = [
  { key: 'weekly', label: 'Every week' },
  { key: 'monthly', label: 'Every month' },
  { key: 'quarterly', label: 'Every 3 months' },
  { key: 'yearly', label: 'Every year' },
];
const FREQUENCY_KEYS = FREQUENCIES.map((f) => f.key);
const FREQUENCY_LABEL = Object.fromEntries(FREQUENCIES.map((f) => [f.key, f.label]));

// A single entry above this is a typo, not an expense.
const MOST_CENTS = 100000000;
// One drive of more than this is a typo too; a long trip can be entered in legs.
const MOST_MILES_TENTHS = 50000;
// A repeating expense is caught up at most this far in one go, and an advisor keeps a sensible number of them.
const MOST_CATCH_UP = 800;
const MOST_RULES = 200;
const MOST_TRIPS = 200;

// The channels a marketing expense can be spent on: the ones a client's origin is recorded in, less the two that cost nothing to
// buy (the agency handing over a lead, and somebody walking in).
export const MARKETING_CHANNELS = SOURCE_KINDS.filter((k) => k.id !== 'company' && k.id !== 'walk_in');
const CHANNEL_IDS = MARKETING_CHANNELS.map((k) => k.id);

export const TRIP_KINDS = [
  { key: 'fam', label: 'FAM trip' },
  { key: 'group', label: 'Group cruise' },
  { key: 'conference', label: 'Trade show or conference' },
  { key: 'training', label: 'Training' },
  { key: 'client', label: 'Client trip' },
  { key: 'other', label: 'Other' },
];
const TRIP_KIND_KEYS = TRIP_KINDS.map((k) => k.key);
const TRIP_KIND_LABEL = Object.fromEntries(TRIP_KINDS.map((k) => [k.key, k.label]));
// A receipt is a photo or a PDF kept with an expense, in the private bucket and nowhere else.
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
const MOST_RECEIPTS = 6;
const RECEIPT_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf' };
// The most of what is left after expenses that can be asked to be shown as set aside. A figure above this is a slip of the finger.
const MOST_SET_ASIDE_PCT = 60;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isoDay() {
  return new Date().toISOString().slice(0, 10);
}

const pad2 = (n) => String(n).padStart(2, '0');

function toTenths(value) {
  const n = Number(String(value ?? '').replace(/[,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) : 0;
}

/** The signed-in advisor, and nobody else's seat. */
async function ownBooks(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return { response };
  if (borrowedSeat(user)) {
    return { response: forbidden('These are the advisor\'s own private books. They cannot be opened from inside their account.') };
  }
  return { user };
}

function yearOf(value, today) {
  const asked = Number(value);
  return Number.isInteger(asked) && asked >= 2000 && asked <= 2100 ? asked : Number(today.slice(0, 4));
}

const expenseOut = (r) => ({
  id: r.id, spentOn: r.spent_on, amountCents: r.amount_cents, category: r.category,
  categoryLabel: CATEGORY_LABEL[r.category] || 'Other', vendor: r.vendor || '', note: r.note || '',
  recurringId: r.recurring_id || '', tripId: r.trip_id || '', channel: r.channel || '',
  subcategory: subLabel(r.category, r.subcategory) ? r.subcategory : '', subLabel: subLabel(r.category, r.subcategory),
});

/** What each category's money went on, one level down. Only categories where something was sorted into a sub-account show it. */
function addSpend(subTotals, category, sub, cents) {
  const m = subTotals.get(category) || new Map();
  const k = subLabel(category, sub) ? sub : '';
  m.set(k, (m.get(k) || 0) + cents);
  subTotals.set(category, m);
}
function subBreakdown(subTotals, category) {
  const m = subTotals.get(category);
  const sorted = m ? [...m.entries()].filter(([k]) => k) : [];
  if (!sorted.length) return [];
  const rows = sorted.map(([key, cents]) => ({ key, label: subLabel(category, key), cents })).sort((a, b) => b.cents - a.cents);
  if (m.get('')) rows.push({ key: '', label: 'Not sorted into a sub-account', cents: m.get('') });
  return rows;
}
const incomeOut = (r) => ({
  id: r.id, receivedOn: r.received_on, amountCents: r.amount_cents, source: r.source, note: r.note || '',
});

const mileageOut = (r) => ({
  id: r.id, drivenOn: r.driven_on, miles: r.miles_x10 / 10, rateTenths: r.rate_tenths, rateCents: r.rate_tenths / 10,
  deductionCents: mileageCents(r.miles_x10, r.rate_tenths), purpose: r.purpose, route: r.route || '', tripId: r.trip_id || '',
});

/** The next date a repeating expense falls on after today, or null once it has ended. */
function nextDate(r, today) {
  for (let k = 0; k < 5000; k += 1) {
    const day = occurrence(r.start_on, r.frequency, k);
    if (r.end_on && day > r.end_on) return null;
    if (day > today) return day;
  }
  return null;
}

/**
 * Add the entries a repeating expense has come due for, up to today.
 *
 * Only the dates after the last one made are added, so an entry the advisor deleted stays deleted, and the unique index on
 * (recurring_id, spent_on) means two pages opened at once cannot add the same day twice. It runs under the advisor's own
 * session, so it only ever happens while they are the one looking.
 */
async function catchUp(env, userId, today) {
  const { results: rules } = await env.DB.prepare(
    `SELECT id, category, subcategory, vendor, note, channel, amount_cents, frequency, start_on, end_on, last_made_on
       FROM advisor_recurring_expenses WHERE user_id = ?`
  ).bind(userId).all();
  const ts = now();
  const adds = [];
  let budget = MOST_CATCH_UP;
  for (const r of rules) {
    const stop = r.end_on && r.end_on < today ? r.end_on : today;
    let lastMade = null;
    for (let k = 0; k < 5000 && budget > 0; k += 1) {
      const day = occurrence(r.start_on, r.frequency, k);
      if (day > stop) break;
      if (r.last_made_on && day <= r.last_made_on) continue;
      adds.push(env.DB.prepare(
        `INSERT OR IGNORE INTO advisor_expenses
           (id, user_id, spent_on, amount_cents, category, vendor, note, created_at, updated_at, recurring_id, channel, subcategory)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(uid(), userId, day, r.amount_cents, r.category, r.vendor, r.note, ts, ts, r.id, r.channel || null, r.subcategory || null));
      lastMade = day;
      budget -= 1;
    }
    if (lastMade) {
      adds.push(env.DB.prepare(
        `UPDATE advisor_recurring_expenses SET last_made_on = ?
          WHERE id = ? AND user_id = ? AND (last_made_on IS NULL OR last_made_on < ?)`
      ).bind(lastMade, r.id, userId, lastMade));
    }
  }
  for (let i = 0; i < adds.length; i += 50) await env.DB.batch(adds.slice(i, i + 50));
}

/**
 * Which trip a request names, if any. Left out means leave it as it is, empty means take it off, and anything else has to be one
 * of this advisor's own trips: a trip id from somebody else's books is refused as not found, the same as it would be on a read.
 */
async function resolveTrip(env, user, raw) {
  if (raw === undefined) return { id: undefined };
  if (raw === null || raw === '') return { id: null };
  const row = await env.DB.prepare('SELECT id FROM advisor_trips WHERE id = ? AND user_id = ?').bind(String(raw), user.id).first();
  return row ? { id: row.id } : { error: 'That trip was not found.' };
}

/** What each trip has cost, across every year, since a trip does not stay inside one: expenses, then drives at each drive's own rate. */
async function tripTotals(env, userId) {
  const totals = new Map();
  const of = (id) => {
    if (!totals.has(id)) totals.set(id, { typedCents: 0, mileageCents: 0, entries: 0, receipts: 0, miles: 0 });
    return totals.get(id);
  };
  const { results: spent } = await env.DB.prepare(
    `SELECT trip_id, COUNT(*) AS n, SUM(amount_cents) AS cents FROM advisor_expenses
      WHERE user_id = ? AND trip_id IS NOT NULL GROUP BY trip_id`
  ).bind(userId).all();
  for (const r of spent) { const t = of(r.trip_id); t.typedCents = r.cents || 0; t.entries += r.n || 0; }
  const { results: drives } = await env.DB.prepare(
    'SELECT trip_id, miles_x10, rate_tenths FROM advisor_mileage WHERE user_id = ? AND trip_id IS NOT NULL'
  ).bind(userId).all();
  for (const m of drives) {
    const t = of(m.trip_id);
    t.mileageCents += mileageCents(m.miles_x10, m.rate_tenths);
    t.miles += m.miles_x10 / 10;
    t.entries += 1;
  }
  const { results: files } = await env.DB.prepare(
    `SELECT e.trip_id, COUNT(*) AS n FROM advisor_receipts r
       JOIN advisor_expenses e ON e.id = r.expense_id AND e.user_id = r.user_id
      WHERE r.user_id = ? AND e.trip_id IS NOT NULL GROUP BY e.trip_id`
  ).bind(userId).all();
  for (const r of files) of(r.trip_id).receipts = r.n || 0;
  return totals;
}

const tripOut = (r, t) => {
  const x = t || { typedCents: 0, mileageCents: 0, entries: 0, receipts: 0, miles: 0 };
  return {
    id: r.id, name: r.name, kind: r.kind, kindLabel: TRIP_KIND_LABEL[r.kind] || 'Other',
    startOn: r.start_on || '', endOn: r.end_on || '', place: r.place || '', note: r.note || '',
    typedCents: x.typedCents, mileageCents: x.mileageCents, totalCents: x.typedCents + x.mileageCents,
    entries: x.entries, receipts: x.receipts, miles: x.miles,
  };
};

export async function handleGetBooks(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;

  const today = isoDay();
  const year = yearOf(new URL(request.url).searchParams.get('year'), today);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const methodLabel = Object.fromEntries(PAYOUT_METHODS.map((m) => [m.key, m.label]));

  await catchUp(env, user.id, today);

  const { results: payouts } = await env.DB.prepare(
    `SELECT p.id, p.paid_on, p.amount_cents, p.method, p.reference,
            (SELECT COUNT(*) FROM advisor_payout_lines l WHERE l.payout_id = p.id AND l.user_id = p.user_id) AS trips
       FROM advisor_payouts p
      WHERE p.user_id = ? AND p.paid_on >= ? AND p.paid_on <= ?
      ORDER BY p.paid_on DESC, p.created_at DESC`
  ).bind(user.id, from, to).all();
  const { results: others } = await env.DB.prepare(
    `SELECT id, received_on, amount_cents, source, note FROM advisor_other_income
      WHERE user_id = ? AND received_on >= ? AND received_on <= ?
      ORDER BY received_on DESC, created_at DESC`
  ).bind(user.id, from, to).all();
  const { results: spent } = await env.DB.prepare(
    `SELECT id, spent_on, amount_cents, category, subcategory, vendor, note, recurring_id, trip_id, channel FROM advisor_expenses
      WHERE user_id = ? AND spent_on >= ? AND spent_on <= ?
      ORDER BY spent_on DESC, created_at DESC`
  ).bind(user.id, from, to).all();
  const { results: drives } = await env.DB.prepare(
    `SELECT id, driven_on, miles_x10, rate_tenths, purpose, route, trip_id FROM advisor_mileage
      WHERE user_id = ? AND driven_on >= ? AND driven_on <= ?
      ORDER BY driven_on DESC, created_at DESC`
  ).bind(user.id, from, to).all();
  const lastRate = await env.DB.prepare(
    'SELECT rate_tenths FROM advisor_mileage WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
  ).bind(user.id).first();
  const { results: rules } = await env.DB.prepare(
    `SELECT r.id, r.category, r.subcategory, r.vendor, r.note, r.channel, r.amount_cents, r.frequency, r.start_on, r.end_on,
            (SELECT COUNT(*) FROM advisor_expenses e WHERE e.recurring_id = r.id AND e.user_id = r.user_id) AS made
       FROM advisor_recurring_expenses r WHERE r.user_id = ? ORDER BY r.created_at`
  ).bind(user.id).all();

  const { results: receiptRows } = await env.DB.prepare(
    `SELECT r.id, r.expense_id, r.filename, r.content_type, r.bytes FROM advisor_receipts r
      WHERE r.user_id = ? AND r.expense_id IN
        (SELECT e.id FROM advisor_expenses e WHERE e.user_id = ? AND e.spent_on >= ? AND e.spent_on <= ?)
      ORDER BY r.created_at`
  ).bind(user.id, user.id, from, to).all();
  const receiptsOf = new Map();
  for (const r of receiptRows) {
    const list = receiptsOf.get(r.expense_id) || [];
    list.push({ id: r.id, filename: r.filename || 'Receipt', contentType: r.content_type, bytes: r.bytes });
    receiptsOf.set(r.expense_id, list);
  }
  const setting = await env.DB.prepare(
    'SELECT tax_reminders, set_aside_pct FROM advisor_books_settings WHERE user_id = ?'
  ).bind(user.id).first();

  const { results: tripRows } = await env.DB.prepare(
    'SELECT id, name, kind, start_on, end_on, place, note FROM advisor_trips WHERE user_id = ? ORDER BY COALESCE(start_on, \'\') DESC, created_at DESC'
  ).bind(user.id).all();
  const totalsOfTrips = await tripTotals(env, user.id);
  const tripName = new Map(tripRows.map((t) => [t.id, t.name]));
  const byTrip = new Map();

  const months = Array.from({ length: 12 }, (_, i) => ({
    month: `${year}-${pad2(i + 1)}`, commissionCents: 0, otherCents: 0, expenseCents: 0, mileageCents: 0,
  }));
  const at = (iso) => months[Math.min(11, Math.max(0, Number(String(iso).slice(5, 7)) - 1))];
  let commissionCents = 0;
  let otherCents = 0;
  let typedCents = 0;
  let driveCents = 0;
  let milesTenths = 0;
  const byCategory = new Map();
  const subTotals = new Map();
  for (const p of payouts) { commissionCents += p.amount_cents; at(p.paid_on).commissionCents += p.amount_cents; }
  for (const o of others) { otherCents += o.amount_cents; at(o.received_on).otherCents += o.amount_cents; }
  for (const e of spent) {
    typedCents += e.amount_cents;
    at(e.spent_on).expenseCents += e.amount_cents;
    byCategory.set(e.category, (byCategory.get(e.category) || 0) + e.amount_cents);
    addSpend(subTotals, e.category, e.subcategory, e.amount_cents);
    if (e.trip_id) byTrip.set(e.trip_id, (byTrip.get(e.trip_id) || 0) + e.amount_cents);
  }
  for (const m of drives) {
    const cents = mileageCents(m.miles_x10, m.rate_tenths);
    driveCents += cents;
    milesTenths += m.miles_x10;
    at(m.driven_on).expenseCents += cents;
    at(m.driven_on).mileageCents += cents;
    if (m.trip_id) byTrip.set(m.trip_id, (byTrip.get(m.trip_id) || 0) + cents);
  }
  if (driveCents) byCategory.set('mileage', driveCents);
  for (const m of months) {
    m.incomeCents = m.commissionCents + m.otherCents;
    m.netCents = m.incomeCents - m.expenseCents;
  }
  const expenseCents = typedCents + driveCents;
  const netCents = commissionCents + otherCents - expenseCents;
  const setAsidePct = setting ? setting.set_aside_pct : 0;
  const nextTax = nextTaxDate(today);
  const waitingReceipts = await env.DB.prepare('SELECT COUNT(*) AS n FROM advisor_receipt_inbox WHERE user_id = ?').bind(user.id).first();

  return json({
    year,
    today,
    categories: EXPENSE_CATEGORIES,
    channels: MARKETING_CHANNELS.map((k) => ({ key: k.id, label: k.name })),
    frequencies: FREQUENCIES,
    inboxCount: (waitingReceipts && waitingReceipts.n) || 0,
    tripKinds: TRIP_KINDS,
    trips: tripRows.map((t) => tripOut(t, totalsOfTrips.get(t.id))),
    byTrip: [...byTrip.entries()].map(([id, cents]) => ({ id, name: tripName.get(id) || 'A deleted trip', cents })).sort((a, b) => b.cents - a.cents),
    totals: {
      commissionCents, otherCents, incomeCents: commissionCents + otherCents, expenseCents,
      typedCents, mileageCents: driveCents, miles: milesTenths / 10,
      netCents,
    },
    settings: { taxReminders: Boolean(setting && setting.tax_reminders), setAsidePct },
    // Only what the advisor asked to see: the share of what is left after expenses they chose to put aside, never a rate of our own.
    tax: {
      setAsideCents: Math.floor((Math.max(0, netCents) * setAsidePct) / 100),
      next: nextTax ? { ...nextTax, daysAway: daysBetween(today, nextTax.dueOn) } : null,
      dates: estimatedTaxDates(year).map((d) => ({ ...d, past: d.dueOn < today })),
    },
    months,
    byCategory: [...byCategory.entries()]
      .map(([key, cents]) => ({ key, label: key === 'mileage' ? 'Mileage' : (CATEGORY_LABEL[key] || 'Other'), cents, subs: subBreakdown(subTotals, key) }))
      .sort((a, b) => b.cents - a.cents),
    payouts: payouts.map((p) => ({
      id: p.id, paidOn: p.paid_on, amountCents: p.amount_cents, method: p.method || '',
      methodLabel: methodLabel[p.method] || '', reference: p.reference || '', trips: p.trips || 0,
    })),
    otherIncome: others.map(incomeOut),
    expenses: spent.map((r) => ({ ...expenseOut(r), receipts: receiptsOf.get(r.id) || [] })),
    mileage: drives.map(mileageOut),
    lastRateCents: lastRate ? lastRate.rate_tenths / 10 : null,
    recurring: rules.map((r) => ({
      id: r.id, category: r.category, categoryLabel: CATEGORY_LABEL[r.category] || 'Other', vendor: r.vendor || '',
      subcategory: subLabel(r.category, r.subcategory) ? r.subcategory : '', subLabel: subLabel(r.category, r.subcategory), note: r.note || '', channel: r.channel || '', amountCents: r.amount_cents, frequency: r.frequency,
      frequencyLabel: FREQUENCY_LABEL[r.frequency] || '', startOn: r.start_on, endOn: r.end_on || '',
      nextOn: nextDate(r, today) || '', ended: Boolean(r.end_on && r.end_on < today), made: r.made || 0,
    })),
  });
}

function readExpense(body) {
  const spentOn = cleanDate(body.spentOn);
  if (!spentOn) return { error: 'Choose the day it was spent.' };
  const amount = toCents(body.amount);
  if (!amount) return { error: 'Enter the amount, as a plain number such as 42.50.' };
  if (amount > MOST_CENTS) return { error: 'That amount is too large to be right. Check it.' };
  const category = CATEGORY_KEYS.includes(String(body.category || '')) ? String(body.category) : 'other';
  // Only marketing carries a channel. Anything else has it cleared, and a save that does not mention it leaves it as it was.
  const named = body.channel === undefined ? undefined : (CHANNEL_IDS.includes(String(body.channel)) ? String(body.channel) : null);
  const channelSet = category !== 'marketing' || named !== undefined;
  const channel = category === 'marketing' ? (named || null) : null;
  // A sub-account belongs to its category. One that is not on that category's list is left blank, a category with no list clears it,
  // and a save that does not mention it keeps what was there as long as the category has not changed (the UPDATE statements check).
  const subKeys = SUB_KEYS[category] || [];
  const namedSub = body.subcategory === undefined ? undefined : (subKeys.includes(String(body.subcategory)) ? String(body.subcategory) : null);
  const subcategory = namedSub || null;
  const subSet = namedSub !== undefined || !subKeys.length;
  return {
    value: { spentOn, amount, category, vendor: clean(body.vendor, 120) || null, note: clean(body.note, 500) || null, channel, channelSet, subcategory, subSet },
  };
}

function readIncome(body) {
  const receivedOn = cleanDate(body.receivedOn);
  if (!receivedOn) return { error: 'Choose the day it came in.' };
  const amount = toCents(body.amount);
  if (!amount) return { error: 'Enter the amount, as a plain number such as 250.00.' };
  if (amount > MOST_CENTS) return { error: 'That amount is too large to be right. Check it.' };
  const source = clean(body.source, 120);
  if (!source) return { error: 'Say where it came from, such as a speaking fee or a referral.' };
  return { value: { receivedOn, amount, source, note: clean(body.note, 500) || null } };
}

export async function handleAddExpense(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const body = await readJson(request);
  const { value, error } = readExpense(body);
  if (error) return badRequest(error);
  const trip = await resolveTrip(env, user, body.tripId);
  if (trip.error) return notFound(trip.error);
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_expenses (id, user_id, spent_on, amount_cents, category, subcategory, vendor, note, trip_id, channel, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, value.spentOn, value.amount, value.category, value.subcategory, value.vendor, value.note, trip.id || null, value.channel, ts, ts).run();
  return json({ ok: true, id }, 201);
}

export async function handleUpdateExpense(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const body = await readJson(request);
  const { value, error } = readExpense(body);
  if (error) return badRequest(error);
  const trip = await resolveTrip(env, user, body.tripId);
  if (trip.error) return notFound(trip.error);
  // A save that does not mention the trip leaves it as it was.
  const done = await env.DB.prepare(
    `UPDATE advisor_expenses SET spent_on = ?, amount_cents = ?, category = ?, vendor = ?, note = ?,
            trip_id = CASE WHEN ? = 1 THEN ? ELSE trip_id END,
            channel = CASE WHEN ? = 1 THEN ? ELSE channel END,
            subcategory = CASE WHEN ? = 1 THEN ? WHEN category = ? THEN subcategory ELSE NULL END, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.spentOn, value.amount, value.category, value.vendor, value.note,
    trip.id === undefined ? 0 : 1, trip.id || null, value.channelSet ? 1 : 0, value.channel,
    value.subSet ? 1 : 0, value.subcategory, value.category, now(), id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That expense was not found.');
  return json({ ok: true });
}

export async function handleDeleteExpense(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { results: files } = await env.DB.prepare(
    'SELECT r2_key FROM advisor_receipts WHERE expense_id = ? AND user_id = ?'
  ).bind(id, user.id).all();
  const done = await env.DB.prepare('DELETE FROM advisor_expenses WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That expense was not found.');
  // The receipts go with the expense they belonged to, from the bucket as well as the list.
  if (docsReady(env)) for (const f of files || []) await env.DOCS.delete(f.r2_key).catch(() => {});
  await env.DB.prepare('DELETE FROM advisor_receipts WHERE expense_id = ? AND user_id = ?').bind(id, user.id).run();
  return json({ ok: true });
}

export async function handleAddIncome(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readIncome(await readJson(request));
  if (error) return badRequest(error);
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_other_income (id, user_id, received_on, amount_cents, source, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, value.receivedOn, value.amount, value.source, value.note, ts, ts).run();
  return json({ ok: true, id }, 201);
}

export async function handleUpdateIncome(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readIncome(await readJson(request));
  if (error) return badRequest(error);
  const done = await env.DB.prepare(
    `UPDATE advisor_other_income SET received_on = ?, amount_cents = ?, source = ?, note = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.receivedOn, value.amount, value.source, value.note, now(), id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That income was not found.');
  return json({ ok: true });
}

export async function handleDeleteIncome(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const done = await env.DB.prepare('DELETE FROM advisor_other_income WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That income was not found.');
  return json({ ok: true });
}

function readMileage(body) {
  const drivenOn = cleanDate(body.drivenOn);
  if (!drivenOn) return { error: 'Choose the day you drove.' };
  const miles = toTenths(body.miles);
  if (!miles) return { error: 'Enter the miles driven, such as 12.5.' };
  if (miles > MOST_MILES_TENTHS) return { error: 'That is too many miles for one drive to be right. Enter a long trip in legs.' };
  // Entered as cents per mile, such as 72.5. Anything outside a believable range is the wrong unit, not a rate.
  const rate = Math.round(Number(String(body.rate ?? '').replace(/[,\s]/g, '')) * 10);
  if (!Number.isFinite(rate) || rate < 100 || rate > 3000) {
    return { error: 'Enter the rate in cents per mile, such as 72.5. The IRS publishes it each year.' };
  }
  const purpose = clean(body.purpose, 200);
  if (!purpose) return { error: 'Say what the drive was for. A business purpose is what makes the mileage count.' };
  return { value: { drivenOn, miles, rate, purpose, route: clean(body.route, 200) || null } };
}

export async function handleAddMileage(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const body = await readJson(request);
  const { value, error } = readMileage(body);
  if (error) return badRequest(error);
  const trip = await resolveTrip(env, user, body.tripId);
  if (trip.error) return notFound(trip.error);
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_mileage (id, user_id, driven_on, miles_x10, rate_tenths, purpose, route, trip_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, value.drivenOn, value.miles, value.rate, value.purpose, value.route, trip.id || null, ts, ts).run();
  return json({ ok: true, id }, 201);
}

export async function handleUpdateMileage(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const body = await readJson(request);
  const { value, error } = readMileage(body);
  if (error) return badRequest(error);
  const trip = await resolveTrip(env, user, body.tripId);
  if (trip.error) return notFound(trip.error);
  const done = await env.DB.prepare(
    `UPDATE advisor_mileage SET driven_on = ?, miles_x10 = ?, rate_tenths = ?, purpose = ?, route = ?,
            trip_id = CASE WHEN ? = 1 THEN ? ELSE trip_id END, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.drivenOn, value.miles, value.rate, value.purpose, value.route,
    trip.id === undefined ? 0 : 1, trip.id || null, now(), id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That drive was not found.');
  return json({ ok: true });
}

export async function handleDeleteMileage(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const done = await env.DB.prepare('DELETE FROM advisor_mileage WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That drive was not found.');
  return json({ ok: true });
}

function readRecurring(body, { creating }) {
  const { value, error } = readExpense({ ...body, spentOn: body.startOn || body.spentOn || '2000-01-01' });
  if (error) return { error: error.replace('the day it was spent', 'the day it starts') };
  const endOn = body.endOn ? cleanDate(body.endOn) : null;
  if (body.endOn && !endOn) return { error: 'The end date is not a date.' };
  const out = { amount: value.amount, category: value.category, vendor: value.vendor, note: value.note, endOn, channel: value.channel, channelSet: value.channelSet, subcategory: value.subcategory, subSet: value.subSet };
  if (creating) {
    const startOn = cleanDate(body.startOn);
    if (!startOn) return { error: 'Choose the day it starts.' };
    if (!FREQUENCY_KEYS.includes(String(body.frequency || ''))) return { error: 'Choose how often it repeats.' };
    if (endOn && endOn < startOn) return { error: 'It cannot end before it starts.' };
    out.startOn = startOn;
    out.frequency = String(body.frequency);
  }
  return { value: out };
}

export async function handleAddRecurring(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readRecurring(await readJson(request), { creating: true });
  if (error) return badRequest(error);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM advisor_recurring_expenses WHERE user_id = ?').bind(user.id).first();
  if ((count?.n || 0) >= MOST_RULES) return badRequest('That is a lot of repeating expenses. Delete the ones that have ended first.');
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_recurring_expenses
       (id, user_id, category, subcategory, vendor, note, channel, amount_cents, frequency, start_on, end_on, last_made_on, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
  ).bind(id, user.id, value.category, value.subcategory, value.vendor, value.note, value.channel, value.amount, value.frequency, value.startOn, value.endOn, ts, ts).run();
  return json({ ok: true, id }, 201);
}

/** What it costs, what it is for and when it ends can change. When it starts and how often are the rule itself: make a new one. */
export async function handleUpdateRecurring(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readRecurring(await readJson(request), { creating: false });
  if (error) return badRequest(error);
  const row = await env.DB.prepare('SELECT start_on FROM advisor_recurring_expenses WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!row) return notFound('That repeating expense was not found.');
  if (value.endOn && value.endOn < row.start_on) return badRequest('It cannot end before it starts.');
  await env.DB.prepare(
    `UPDATE advisor_recurring_expenses SET category = ?, vendor = ?, note = ?, amount_cents = ?, end_on = ?,
            channel = CASE WHEN ? = 1 THEN ? ELSE channel END,
            subcategory = CASE WHEN ? = 1 THEN ? WHEN category = ? THEN subcategory ELSE NULL END, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.category, value.vendor, value.note, value.amount, value.endOn, value.channelSet ? 1 : 0, value.channel,
    value.subSet ? 1 : 0, value.subcategory, value.category, now(), id, user.id).run();
  return json({ ok: true });
}

/** The entries already made stay in the books. Only the rule goes, so nothing more is added. */
export async function handleDeleteRecurring(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const done = await env.DB.prepare('DELETE FROM advisor_recurring_expenses WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That repeating expense was not found.');
  await env.DB.prepare('UPDATE advisor_expenses SET recurring_id = NULL WHERE recurring_id = ? AND user_id = ?').bind(id, user.id).run();
  return json({ ok: true });
}

// ------------------------------------------------------------- receipts --

/** What a file is, from its first bytes: one of the four pictures, or a PDF. Null for anything else. */
function sniffReceipt(bytes) {
  const picture = sniffPicture(bytes);
  if (picture) return picture;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
  return null;
}

/** POST /api/books/expenses/:id/receipt : a multipart upload with the receipt as "file". */
export async function handleAddBookReceipt(request, env, expenseId) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const expense = await env.DB.prepare('SELECT id FROM advisor_expenses WHERE id = ? AND user_id = ?').bind(expenseId, user.id).first();
  if (!expense) return notFound('That expense was not found.');
  if (!docsReady(env)) return badRequest('File storage is not set up yet, so a receipt cannot be kept.');

  let form;
  try { form = await request.formData(); } catch { form = null; }
  const file = form && form.get('file');
  if (!file || typeof file === 'string' || !file.arrayBuffer) return badRequest('Choose a photo or a PDF of the receipt.');
  if (!file.size) return badRequest('That file is empty.');
  if (file.size > MAX_RECEIPT_BYTES) {
    return badRequest(`That file is ${(file.size / 1048576).toFixed(1)} MB. The limit is 5 MB.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffReceipt(bytes);
  if (!type) return badRequest('A receipt has to be a JPEG, PNG, WebP or GIF picture, or a PDF.');

  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM advisor_receipts WHERE expense_id = ? AND user_id = ?').bind(expenseId, user.id).first();
  if ((count && count.n) >= MOST_RECEIPTS) return badRequest(`An expense holds ${MOST_RECEIPTS} receipts at most.`);

  const id = uid();
  const key = `${user.id}/books/${expenseId}/${id}.${RECEIPT_EXT[type]}`;
  await env.DOCS.put(key, bytes, { httpMetadata: { contentType: type } });
  await env.DB.prepare(
    `INSERT INTO advisor_receipts (id, user_id, expense_id, r2_key, filename, content_type, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, expenseId, key, clean(file.name, 120) || 'Receipt', type, bytes.length, now()).run();
  return json({ ok: true, id }, 201);
}

/**
 * POST /api/books/read-receipt : a multipart upload with the receipt as "file". What the receipt says about the expense, as suggestions.
 *
 * A PDF is read for its text. A photo is read by Cloudflare's AI inside this portal's own account, which sends back the words and keeps
 * nothing. Nothing is saved here: the page fills what it is told into the form, for the advisor to check, and the file is kept only when
 * the expense is. A receipt that cannot be read is not an error, it is a form that stays as it was.
 */
export async function handleReadBookReceipt(request, env) {
  const { response } = await ownBooks(request, env);
  if (response) return response;
  let form;
  try { form = await request.formData(); } catch { form = null; }
  const file = form && form.get('file');
  if (!file || typeof file === 'string' || !file.arrayBuffer || !file.size) return badRequest('Choose a photo or a PDF of the receipt.');
  if (file.size > MAX_RECEIPT_BYTES) return json({ ok: true, found: {}, note: 'That file is too big to read.' });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffReceipt(bytes);
  if (!type) return badRequest('A receipt has to be a JPEG, PNG, WebP or GIF picture, or a PDF.');
  let text = '';
  let note = '';
  try {
    if (type === 'application/pdf') {
      const read = await pdfRead(bytes);
      text = (read && read.text) || '';
      if (!text.trim()) note = 'That PDF is a picture of a page, so there was nothing to read. Take a photo of the receipt instead.';
    } else if (type === 'image/gif' || !env.AI) {
      note = env.AI ? 'A GIF cannot be read.' : 'Reading photos is not switched on for this portal yet.';
    } else {
      text = await transcribe(env, type, toBase64(bytes));
    }
  } catch (e) {
    console.error('receipt read', e && e.message);
    note = 'That receipt could not be read.';
  }
  const found = {};
  if (text.trim()) {
    const read = readReceipt(text, new Date().toISOString().slice(0, 10));
    if (read.amountCents) found.amount = (read.amountCents / 100).toFixed(2);
    if (read.vendor) found.vendor = read.vendor;
    if (read.spentOn) found.spentOn = read.spentOn;
    if (read.category && EXPENSE_CATEGORIES.some((c) => c.key === read.category)) found.category = read.category;
  }
  return json({ ok: true, found, note: Object.keys(found).length ? '' : (note || 'Nothing on that receipt could be read.') });
}

/** GET /api/books/receipts/:id : the file, to the advisor it belongs to and nobody else. It has no address that works without signing in. */
export async function handleGetBookReceipt(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const row = await env.DB.prepare(
    'SELECT r2_key, filename, content_type FROM advisor_receipts WHERE id = ? AND user_id = ?'
  ).bind(id, user.id).first();
  if (!row || !docsReady(env)) return notFound('That receipt was not found.');
  const object = await env.DOCS.get(row.r2_key);
  if (!object) return notFound('That receipt was not found.');
  const name = String(row.filename || 'receipt').replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  return new Response(object.body, {
    headers: {
      'content-type': row.content_type === 'text/plain' ? 'text/plain; charset=utf-8' : row.content_type,
      'content-disposition': `inline; filename="${name}"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function handleDeleteBookReceipt(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const row = await env.DB.prepare('SELECT r2_key FROM advisor_receipts WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!row) return notFound('That receipt was not found.');
  if (docsReady(env)) await env.DOCS.delete(row.r2_key).catch(() => {});
  await env.DB.prepare('DELETE FROM advisor_receipts WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return json({ ok: true });
}

// ------------------------------------------------------------------ tax --

/** PUT /api/books/settings : whether the bell mentions estimated payment dates, and the share to show as set aside. */
export async function handleSaveBookSettings(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const body = await readJson(request);
  const pct = Math.round(Number(body.setAsidePct));
  const setAside = Number.isFinite(pct) ? Math.max(0, Math.min(MOST_SET_ASIDE_PCT, pct)) : 0;
  const reminders = body.taxReminders === true || body.taxReminders === 'true' || body.taxReminders === 1 || body.taxReminders === '1' ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO advisor_books_settings (user_id, tax_reminders, set_aside_pct, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET tax_reminders = excluded.tax_reminders, set_aside_pct = excluded.set_aside_pct,
       updated_at = excluded.updated_at`
  ).bind(user.id, reminders, setAside, now()).run();
  return json({ ok: true, settings: { taxReminders: Boolean(reminders), setAsidePct: setAside } });
}

const sayDay = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;

/**
 * What the bell says about the next estimated tax payment, for an advisor who asked for it: from two weeks before until the day.
 * Never for somebody working inside their account, so nothing about it reaches anybody else. The bell is built to survive a
 * failing read, so a failure here is a missing reminder and not a missing bell.
 */
export async function taxReminderItems(env, user, today) {
  if (borrowedSeat(user)) return [];
  const row = await env.DB.prepare('SELECT tax_reminders FROM advisor_books_settings WHERE user_id = ?').bind(user.id).first()
    .catch(() => null);
  if (!row || !row.tax_reminders) return [];
  const next = nextTaxDate(today);
  if (!next) return [];
  const away = daysBetween(today, next.dueOn);
  if (away > 14) return [];
  return [{
    id: `tax:${next.dueOn}`,
    kind: 'tax',
    at: Math.floor(Date.parse(`${addDays(next.dueOn, -14)}T00:00:00Z`) / 1000),
    title: `Estimated tax payment date: ${sayDay(next.dueOn)}`,
    detail: away === 0 ? 'Today, if you make estimated payments' : `In ${away} day${away === 1 ? '' : 's'}, if you make estimated payments`,
    late: false,
    href: '/app/books',
  }];
}

// --------------------------------------------------------------- export --

/** A cell that a spreadsheet will not run: anything starting with = + - @ or a control character is made text. */
function cell(value) {
  let t = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
const dollars = (cents) => (cents / 100).toFixed(2);

/** GET /api/books/export?year= : every entry of the year as one CSV for an accountant, income and expense in their own columns. */
export async function handleExportBooks(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const today = isoDay();
  const year = yearOf(new URL(request.url).searchParams.get('year'), today);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const methodLabel = Object.fromEntries(PAYOUT_METHODS.map((m) => [m.key, m.label]));

  const { results: payouts } = await env.DB.prepare(
    `SELECT paid_on, amount_cents, method, reference FROM advisor_payouts
      WHERE user_id = ? AND paid_on >= ? AND paid_on <= ?`
  ).bind(user.id, from, to).all();
  const { results: others } = await env.DB.prepare(
    `SELECT received_on, amount_cents, source, note FROM advisor_other_income
      WHERE user_id = ? AND received_on >= ? AND received_on <= ?`
  ).bind(user.id, from, to).all();
  const { results: tripRows } = await env.DB.prepare('SELECT id, name FROM advisor_trips WHERE user_id = ?').bind(user.id).all();
  const tripName = Object.fromEntries(tripRows.map((t) => [t.id, t.name]));
  const { results: spent } = await env.DB.prepare(
    `SELECT e.spent_on, e.amount_cents, e.category, e.subcategory, e.vendor, e.note, e.trip_id,
            (SELECT COUNT(*) FROM advisor_receipts r WHERE r.expense_id = e.id AND r.user_id = e.user_id) AS receipts
       FROM advisor_expenses e WHERE e.user_id = ? AND e.spent_on >= ? AND e.spent_on <= ?`
  ).bind(user.id, from, to).all();
  const { results: drives } = await env.DB.prepare(
    `SELECT driven_on, miles_x10, rate_tenths, purpose, route, trip_id FROM advisor_mileage
      WHERE user_id = ? AND driven_on >= ? AND driven_on <= ?`
  ).bind(user.id, from, to).all();

  const rows = [];
  for (const p of payouts) {
    rows.push([p.paid_on, 'Commission paid', 'Commission', '', '', [methodLabel[p.method], p.reference].filter(Boolean).join(' '), '', dollars(p.amount_cents), '', '', '']);
  }
  for (const o of others) rows.push([o.received_on, 'Other income', 'Other income', '', '', o.source, o.note || '', dollars(o.amount_cents), '', '', '']);
  for (const e of spent) {
    rows.push([e.spent_on, 'Expense', CATEGORY_LABEL[e.category] || 'Other', subLabel(e.category, e.subcategory), tripName[e.trip_id] || '', e.vendor || '', e.note || '', '', dollars(e.amount_cents), '', e.receipts || '']);
  }
  for (const m of drives) {
    rows.push([m.driven_on, 'Mileage', 'Mileage', '', tripName[m.trip_id] || '', m.purpose, [m.route, `${m.rate_tenths / 10} cents per mile`].filter(Boolean).join(', '),
      '', dollars(mileageCents(m.miles_x10, m.rate_tenths)), m.miles_x10 / 10, '']);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : String(a[1]).localeCompare(String(b[1]))));
  const csv = [['Date', 'Type', 'Category', 'Sub-account', 'Trip', 'Description', 'Note', 'Income', 'Expense', 'Miles', 'Receipts'], ...rows]
    .map((r) => r.map(cell).join(',')).join('\r\n');
  return new Response(`﻿${csv}\r\n`, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="income-and-expenses-${year}.csv"`,
      'cache-control': 'private, no-store',
    },
  });
}

// ---------------------------------------------------------------- trips --

function readTrip(body) {
  const name = clean(body.name, 120);
  if (!name) return { error: 'Give the trip a name, such as Jamaica FAM 2027.' };
  const kind = TRIP_KIND_KEYS.includes(String(body.kind || '')) ? String(body.kind) : 'other';
  const startOn = body.startOn ? cleanDate(body.startOn) : null;
  const endOn = body.endOn ? cleanDate(body.endOn) : null;
  if (body.startOn && !startOn) return { error: 'The first day is not a date.' };
  if (body.endOn && !endOn) return { error: 'The last day is not a date.' };
  if (startOn && endOn && endOn < startOn) return { error: 'The last day is before the first day.' };
  return { value: { name, kind, startOn, endOn, place: clean(body.place, 120) || null, note: clean(body.note, 500) || null } };
}

export async function handleAddBookTrip(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readTrip(await readJson(request));
  if (error) return badRequest(error);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM advisor_trips WHERE user_id = ?').bind(user.id).first();
  if ((count && count.n) >= MOST_TRIPS) return badRequest(`You can keep ${MOST_TRIPS} trips. Delete one you no longer need first.`);
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_trips (id, user_id, name, kind, start_on, end_on, place, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, value.name, value.kind, value.startOn, value.endOn, value.place, value.note, ts, ts).run();
  return json({ ok: true, id }, 201);
}

export async function handleUpdateBookTrip(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readTrip(await readJson(request));
  if (error) return badRequest(error);
  const done = await env.DB.prepare(
    `UPDATE advisor_trips SET name = ?, kind = ?, start_on = ?, end_on = ?, place = ?, note = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.name, value.kind, value.startOn, value.endOn, value.place, value.note, now(), id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That trip was not found.');
  return json({ ok: true });
}

/** Deleting a trip takes the tag off what was tagged with it. The expenses and drives themselves stay. */
export async function handleDeleteBookTrip(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const own = await env.DB.prepare('SELECT id FROM advisor_trips WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!own) return notFound('That trip was not found.');
  await env.DB.batch([
    env.DB.prepare('UPDATE advisor_expenses SET trip_id = NULL WHERE trip_id = ? AND user_id = ?').bind(id, user.id),
    env.DB.prepare('UPDATE advisor_mileage SET trip_id = NULL WHERE trip_id = ? AND user_id = ?').bind(id, user.id),
    env.DB.prepare('DELETE FROM advisor_trips WHERE id = ? AND user_id = ?').bind(id, user.id),
  ]);
  return json({ ok: true });
}

/** GET /api/books/trips/:id : one trip with everything tagged to it, in any year. */
export async function handleGetBookTrip(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const row = await env.DB.prepare(
    'SELECT id, name, kind, start_on, end_on, place, note FROM advisor_trips WHERE id = ? AND user_id = ?'
  ).bind(id, user.id).first();
  if (!row) return notFound('That trip was not found.');
  const { results: spent } = await env.DB.prepare(
    `SELECT id, spent_on, amount_cents, category, subcategory, vendor, note, recurring_id, trip_id, channel FROM advisor_expenses
      WHERE user_id = ? AND trip_id = ? ORDER BY spent_on, created_at`
  ).bind(user.id, id).all();
  const { results: drives } = await env.DB.prepare(
    `SELECT id, driven_on, miles_x10, rate_tenths, purpose, route, trip_id FROM advisor_mileage
      WHERE user_id = ? AND trip_id = ? ORDER BY driven_on, created_at`
  ).bind(user.id, id).all();
  const { results: files } = await env.DB.prepare(
    `SELECT r.id, r.expense_id, r.filename, r.content_type, r.bytes FROM advisor_receipts r
      WHERE r.user_id = ? AND r.expense_id IN (SELECT e.id FROM advisor_expenses e WHERE e.user_id = ? AND e.trip_id = ?)
      ORDER BY r.created_at`
  ).bind(user.id, user.id, id).all();
  const receiptsOf = new Map();
  for (const r of files) {
    const list = receiptsOf.get(r.expense_id) || [];
    list.push({ id: r.id, filename: r.filename || 'Receipt', contentType: r.content_type, bytes: r.bytes });
    receiptsOf.set(r.expense_id, list);
  }
  const byCategory = new Map();
  let typedCents = 0;
  let driveCents = 0;
  let miles = 0;
  const subTotals = new Map();
  for (const e of spent) {
    typedCents += e.amount_cents;
    byCategory.set(e.category, (byCategory.get(e.category) || 0) + e.amount_cents);
    addSpend(subTotals, e.category, e.subcategory, e.amount_cents);
  }
  for (const m of drives) { driveCents += mileageCents(m.miles_x10, m.rate_tenths); miles += m.miles_x10 / 10; }
  if (driveCents) byCategory.set('mileage', driveCents);
  return json({
    trip: tripOut(row, { typedCents, mileageCents: driveCents, entries: spent.length + drives.length, receipts: files.length, miles }),
    expenses: spent.map((e) => ({ ...expenseOut(e), receipts: receiptsOf.get(e.id) || [] })),
    mileage: drives.map(mileageOut),
    byCategory: [...byCategory.entries()]
      .map(([key, cents]) => ({ key, label: key === 'mileage' ? 'Mileage' : (CATEGORY_LABEL[key] || 'Other'), cents, subs: subBreakdown(subTotals, key) }))
      .sort((a, b) => b.cents - a.cents),
  });
}

// ------------------------------------------------------------ marketing --

/**
 * GET /api/books/marketing?year= : what marketing cost, channel by channel, against what clients from that channel went on to book.
 *
 * Two rules keep it honest. The sales side is the same one the attribution report uses, a client has one origin and a reservation
 * belongs to its client's, so nothing here is guessed: a client with no channel recorded is shown as exactly that. And the return is
 * what the advisor keeps, their own share of the commission after the split, counted when the trip was booked and not when the
 * cruise line paid, so it is an expectation and the page says so. Personal travel is left out, as it is everywhere else.
 */
export async function handleGetMarketing(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const today = isoDay();
  const year = yearOf(new URL(request.url).searchParams.get('year'), today);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const yearText = String(year);

  const { results: spend } = await env.DB.prepare(
    `SELECT channel, COUNT(*) AS n, SUM(amount_cents) AS cents FROM advisor_expenses
      WHERE user_id = ? AND category = 'marketing' AND spent_on >= ? AND spent_on <= ? GROUP BY channel`
  ).bind(user.id, from, to).all();

  const earned = EARNED_SQL('b.commission_cents', 'b.commission_status');
  const share = ADVISOR_SHARE_SQL(earned, SPLIT_PCT_SQL(), UNSPLIT_SQL('b.id'), OFF_TOP_SQL('b'));
  const isFirst = `NOT EXISTS (SELECT 1 FROM bookings e
    WHERE e.client_id = b.client_id AND e.status IN ('booked','travelled')
      AND (e.created_at < b.created_at OR (e.created_at = b.created_at AND e.id < b.id)))`;
  const { results: sales } = await env.DB.prepare(
    `SELECT c.source_kind AS kind, COUNT(b.id) AS bookings,
            SUM(CASE WHEN b.client_id IS NOT NULL AND ${isFirst} THEN 1 ELSE 0 END) AS first_bookings,
            COALESCE(SUM(b.gross_cents), 0) AS gross_cents, COALESCE(SUM(${share}), 0) AS share_cents
       FROM bookings b
       LEFT JOIN clients c ON c.id = b.client_id
       LEFT JOIN users u ON u.id = b.user_id
      WHERE b.user_id = ? AND b.status IN ('booked','travelled') AND b.personal = 0
        AND strftime('%Y', b.created_at, 'unixepoch') = ?
      GROUP BY c.source_kind`
  ).bind(user.id, yearText).all();
  const { results: fresh } = await env.DB.prepare(
    `SELECT c.source_kind AS kind, COUNT(*) AS n FROM clients c
      WHERE c.user_id = ? AND strftime('%Y', c.created_at, 'unixepoch') = ? GROUP BY c.source_kind`
  ).bind(user.id, yearText).all();

  const by = new Map();
  const row = (kind) => {
    if (!by.has(kind)) by.set(kind, { kind, spendCents: 0, spendEntries: 0, newContacts: 0, bookings: 0, firstBookings: 0, grossCents: 0, shareCents: 0 });
    return by.get(kind);
  };
  let untagged = { cents: 0, entries: 0 };
  for (const r of spend) {
    if (r.channel && CHANNEL_IDS.includes(r.channel)) { const x = row(r.channel); x.spendCents = r.cents || 0; x.spendEntries = r.n || 0; }
    else untagged = { cents: untagged.cents + (r.cents || 0), entries: untagged.entries + (r.n || 0) };
  }
  let notRecorded = { newContacts: 0, bookings: 0, grossCents: 0, shareCents: 0 };
  for (const r of fresh) {
    if (r.kind) row(r.kind).newContacts = r.n || 0; else notRecorded.newContacts = r.n || 0;
  }
  for (const r of sales) {
    if (r.kind) {
      const x = row(r.kind);
      x.bookings = r.bookings || 0; x.firstBookings = r.first_bookings || 0; x.grossCents = r.gross_cents || 0; x.shareCents = r.share_cents || 0;
    } else {
      notRecorded = { ...notRecorded, bookings: r.bookings || 0, grossCents: r.gross_cents || 0, shareCents: r.share_cents || 0 };
    }
  }
  const nameOf = Object.fromEntries(SOURCE_KINDS.map((k) => [k.id, k.name]));
  const channels = [...by.values()].map((x) => ({
    ...x,
    name: nameOf[x.kind] || 'Something else',
    returnCents: x.shareCents - x.spendCents,
    // Only where something was spent: a multiple of nothing is not a number.
    multiple: x.spendCents > 0 ? Math.round((x.shareCents / x.spendCents) * 10) / 10 : null,
    perContactCents: x.spendCents > 0 && x.newContacts ? Math.round(x.spendCents / x.newContacts) : null,
    perBookingCents: x.spendCents > 0 && x.bookings ? Math.round(x.spendCents / x.bookings) : null,
  })).sort((a, b) => (b.spendCents > 0) - (a.spendCents > 0) || b.shareCents - a.shareCents);

  const spentTagged = channels.reduce((n, c) => n + c.spendCents, 0);
  const paidFor = channels.filter((c) => c.spendCents > 0);
  const earnedFromPaid = paidFor.reduce((n, c) => n + c.shareCents, 0);
  const spentCents = spentTagged + untagged.cents;
  return json({
    year,
    channels,
    untagged,
    notRecorded,
    totals: {
      spentCents,
      earnedCents: earnedFromPaid,
      returnCents: earnedFromPaid - spentCents,
      multiple: spentCents > 0 ? Math.round((earnedFromPaid / spentCents) * 10) / 10 : null,
    },
  });
}

// ----------------------------------------------------------- the inbox --

const MAX_INBOX_WAITING = 60;
const MAX_INBOX_FILES = 4;
const INBOX_KEEP_DAYS = 45;
export const RECEIPT_MAIL_MAX_BYTES = 8 * 1024 * 1024;

/** The address an advisor forwards receipts to, from their secret token. */
const receiptAddress = (env, token) => {
  const domain = inviteDomain(env);
  return token && domain ? `rcpt-${token}@${domain}` : null;
};

/**
 * One forwarded receipt, kept for the advisor it belongs to.
 *
 * The token in the address is the whole permission, as it is for meeting invites, and nothing is written to the activity log: an
 * owner reads that, and what an advisor buys is not theirs to see. A message that cannot be kept is turned away with the reason, so
 * somebody who forwards one and hears nothing is not left guessing. Taking the suggestion off the text is a convenience and never
 * a decision: nothing becomes an expense until the advisor says so.
 */
export async function handleInboundReceipt(env, { to, raw }) {
  const token = tokenOf(to);
  const owner = token
    ? await env.DB.prepare(
      `SELECT s.user_id AS user_id, u.email AS email, u.notify_email AS notify_email
         FROM advisor_books_settings s JOIN users u ON u.id = s.user_id
        WHERE s.receipt_token = ? AND u.status = 'active'`
    ).bind(token).first().catch(() => null)
    : null;
  // The same answer whether the token is wrong or the account is closed.
  if (!owner) return { reject: 'That address does not take receipts.' };
  const userId = owner.user_id;

  const waiting = await env.DB.prepare('SELECT COUNT(*) AS n FROM advisor_receipt_inbox WHERE user_id = ?').bind(userId).first();
  if (((waiting && waiting.n) || 0) >= MAX_INBOX_WAITING) {
    return { reject: `Your receipts inbox is full (${MAX_INBOX_WAITING}). Clear some in Income and expenses and forward it again.` };
  }

  const parts = readableParts(raw);
  const body = (parts.texts.find((t) => t.source === 'html') || parts.texts[0] || { text: '' }).text.slice(0, 20000);
  const files = [];
  for (const leaf of leavesOf(raw)) {
    if (files.length >= MAX_INBOX_FILES) break;
    const kind = sniffReceipt(leaf.bytes);
    if (!kind || leaf.bytes.length > MAX_RECEIPT_BYTES) continue;
    // A signature logo and a tracking pixel are small, and are not a receipt.
    if (kind !== 'application/pdf' && leaf.bytes.length < 8000) continue;
    files.push({ bytes: leaf.bytes, type: kind, filename: clean(leaf.filename || '', 120) || `Receipt.${RECEIPT_EXT[kind]}` });
  }
  if (!body && !files.length) return { reject: 'There was nothing in that message to keep as a receipt.' };
  if (files.length && !docsReady(env)) files.length = 0;

  // What it came to, read from the text, or from a PDF when the email itself says nothing.
  let text = body;
  if (!guessReceipt(text).amountCents) {
    const pdf = files.find((f) => f.type === 'application/pdf');
    if (pdf) {
      try { const read = await pdfRead(pdf.bytes); if (read && read.text) text = `${text}\n${read.text}`; } catch { /* no reading is no suggestion */ }
    }
  }
  const guess = guessReceipt(text);
  const mine = new Set([owner.email, owner.notify_email].filter(Boolean).map((a) => String(a).toLowerCase()));
  const sender = String(parts.headers.get('from') || '');
  const senderAddress = (sender.match(/<([^>]+)>/) || [null, sender])[1].trim().toLowerCase();
  const vendor = guess.vendor || (mine.has(senderAddress) ? null : vendorFromAddress(sender));
  const spentOn = isoFromMailDate(parts.headers.get('date'), isoDay());

  const id = uid();
  const kept = [];
  for (const f of files) {
    const fileId = uid();
    const key = `${userId}/books-inbox/${id}/${fileId}.${RECEIPT_EXT[f.type]}`;
    await env.DOCS.put(key, f.bytes, { httpMetadata: { contentType: f.type } });
    kept.push({ id: fileId, key, ...f });
  }
  const statements = [env.DB.prepare(
    `INSERT INTO advisor_receipt_inbox (id, user_id, from_addr, subject, body_text, guess_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, userId, clean(sender, 200), clean(parts.headers.get('subject') || '', 200), body || null,
    JSON.stringify({ vendor, amountCents: guess.amountCents, spentOn }), now())];
  for (const f of kept) {
    statements.push(env.DB.prepare(
      `INSERT INTO advisor_receipt_inbox_files (id, user_id, inbox_id, r2_key, filename, content_type, bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(f.id, userId, id, f.key, f.filename, f.type, f.bytes.length));
  }
  await env.DB.batch(statements);
  return { id };
}

const inboxOut = (r, files) => {
  let guess = {};
  try { guess = JSON.parse(r.guess_json || '{}'); } catch { guess = {}; }
  return {
    id: r.id, from: r.from_addr || '', subject: r.subject || '', receivedAt: r.created_at,
    text: String(r.body_text || '').slice(0, 1500),
    guess: { vendor: guess.vendor || '', amountCents: guess.amountCents || null, spentOn: guess.spentOn || '' },
    files: files.map((f) => ({ id: f.id, filename: f.filename || 'Receipt', contentType: f.content_type, bytes: f.bytes })),
  };
};

/** GET /api/books/inbox : what is waiting, and the address to forward to if the advisor has made one. */
export async function handleGetReceiptInbox(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { results } = await env.DB.prepare(
    'SELECT id, from_addr, subject, body_text, guess_json, created_at FROM advisor_receipt_inbox WHERE user_id = ? ORDER BY created_at DESC LIMIT 60'
  ).bind(user.id).all();
  const { results: files } = await env.DB.prepare(
    'SELECT id, inbox_id, filename, content_type, bytes FROM advisor_receipt_inbox_files WHERE user_id = ?'
  ).bind(user.id).all();
  const setting = await env.DB.prepare('SELECT receipt_token FROM advisor_books_settings WHERE user_id = ?').bind(user.id).first();
  const domain = inviteDomain(env);
  return json({
    ready: Boolean(domain),
    address: receiptAddress(env, setting && setting.receipt_token),
    why: domain ? null : 'Forwarding is not set up for this portal yet. The office has to point an address at it first.',
    items: results.map((r) => inboxOut(r, files.filter((f) => f.inbox_id === r.id))),
  });
}

/** POST /api/books/inbox/address : makes the address, or with renew makes a new one and the old one stops working. */
export async function handleMakeReceiptAddress(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  if (!inviteDomain(env)) return badRequest('Forwarding is not set up for this portal yet.');
  const body = await readJson(request);
  const fresh = (uid() + uid()).replace(/-/g, '').slice(0, 32);
  const renew = body.renew === true || body.renew === 'true';
  await env.DB.prepare(
    renew
      ? `INSERT INTO advisor_books_settings (user_id, receipt_token, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET receipt_token = excluded.receipt_token, updated_at = excluded.updated_at`
      : `INSERT INTO advisor_books_settings (user_id, receipt_token, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET receipt_token = COALESCE(advisor_books_settings.receipt_token, excluded.receipt_token)`
  ).bind(user.id, fresh, now()).run();
  const row = await env.DB.prepare('SELECT receipt_token FROM advisor_books_settings WHERE user_id = ?').bind(user.id).first();
  return json({ ok: true, address: receiptAddress(env, row && row.receipt_token) });
}

/** GET /api/books/inbox/files/:id : an attachment of a waiting receipt, to the advisor it belongs to. */
export async function handleGetInboxFile(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const row = await env.DB.prepare(
    'SELECT r2_key, filename, content_type FROM advisor_receipt_inbox_files WHERE id = ? AND user_id = ?'
  ).bind(id, user.id).first();
  if (!row || !docsReady(env)) return notFound('That file was not found.');
  const object = await env.DOCS.get(row.r2_key);
  if (!object) return notFound('That file was not found.');
  const name = String(row.filename || 'receipt').replace(/[^\w.\- ]+/g, '_').slice(0, 80);
  return new Response(object.body, {
    headers: {
      'content-type': row.content_type,
      'content-disposition': `inline; filename="${name}"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function dropInboxItem(env, userId, id, { keepFiles }) {
  if (!keepFiles && docsReady(env)) {
    const { results } = await env.DB.prepare('SELECT r2_key FROM advisor_receipt_inbox_files WHERE inbox_id = ? AND user_id = ?').bind(id, userId).all();
    for (const f of results || []) await env.DOCS.delete(f.r2_key).catch(() => {});
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM advisor_receipt_inbox_files WHERE inbox_id = ? AND user_id = ?').bind(id, userId),
    env.DB.prepare('DELETE FROM advisor_receipt_inbox WHERE id = ? AND user_id = ?').bind(id, userId),
  ]);
}

/** DELETE /api/books/inbox/:id : not an expense. The receipt and its files go. */
export async function handleDismissInboxItem(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const own = await env.DB.prepare('SELECT id FROM advisor_receipt_inbox WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!own) return notFound('That receipt is not waiting any more.');
  await dropInboxItem(env, user.id, id, { keepFiles: false });
  return json({ ok: true });
}

/**
 * POST /api/books/inbox/:id/expense : the receipt becomes an expense, filled in and checked by the advisor, and its files become the
 * expense's receipts. When the email had no attachment, the email itself is kept as the receipt.
 */
export async function handleInboxToExpense(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const item = await env.DB.prepare(
    'SELECT id, subject, from_addr, body_text FROM advisor_receipt_inbox WHERE id = ? AND user_id = ?'
  ).bind(id, user.id).first();
  if (!item) return notFound('That receipt is not waiting any more.');
  const body = await readJson(request);
  const { value, error } = readExpense(body);
  if (error) return badRequest(error);
  const trip = await resolveTrip(env, user, body.tripId);
  if (trip.error) return notFound(trip.error);
  const { results: files } = await env.DB.prepare(
    'SELECT id, r2_key, filename, content_type, bytes FROM advisor_receipt_inbox_files WHERE inbox_id = ? AND user_id = ?'
  ).bind(id, user.id).all();

  const expenseId = uid();
  const ts = now();
  const statements = [env.DB.prepare(
    `INSERT INTO advisor_expenses (id, user_id, spent_on, amount_cents, category, subcategory, vendor, note, trip_id, channel, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(expenseId, user.id, value.spentOn, value.amount, value.category, value.subcategory, value.vendor, value.note, trip.id || null, value.channel, ts, ts)];
  const addReceipt = (key, filename, type, bytes) => statements.push(env.DB.prepare(
    `INSERT INTO advisor_receipts (id, user_id, expense_id, r2_key, filename, content_type, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid(), user.id, expenseId, key, filename, type, bytes, ts));
  if (files.length) {
    for (const f of files) addReceipt(f.r2_key, f.filename, f.content_type, f.bytes);
  } else if (item.body_text && docsReady(env)) {
    const text = new TextEncoder().encode(`${item.subject || ''}\nFrom: ${item.from_addr || ''}\n\n${item.body_text}`);
    const key = `${user.id}/books/${expenseId}/${uid()}.txt`;
    await env.DOCS.put(key, text, { httpMetadata: { contentType: 'text/plain' } });
    addReceipt(key, `${clean(item.subject || 'Email receipt', 60) || 'Email receipt'}.txt`, 'text/plain', text.length);
  }
  await env.DB.batch(statements);
  // The files now belong to the expense, so only the waiting row and its list go.
  await dropInboxItem(env, user.id, id, { keepFiles: true });
  return json({ ok: true, id: expenseId }, 201);
}

/**
 * Old ones go, files and all. A receipt is a thing somebody might still turn into an expense, and not one to keep for ever.
 * Done one advisor at a time so every statement names the advisor it touches, as the rest of the books do.
 */
export async function purgeBooksInbox(env) {
  const before = now() - INBOX_KEEP_DAYS * 86400;
  const { results: owners } = await env.DB.prepare(
    'SELECT DISTINCT user_id FROM advisor_receipt_inbox WHERE created_at < ? LIMIT 200'
  ).bind(before).all();
  let removed = 0;
  for (const { user_id: userId } of owners || []) {
    const { results } = await env.DB.prepare(
      `SELECT f.r2_key AS r2_key FROM advisor_receipt_inbox_files f
         JOIN advisor_receipt_inbox i ON i.id = f.inbox_id AND i.user_id = f.user_id
        WHERE f.user_id = ? AND i.created_at < ?`
    ).bind(userId, before).all();
    if (docsReady(env)) for (const f of results || []) await env.DOCS.delete(f.r2_key).catch(() => {});
    await env.DB.prepare(
      'DELETE FROM advisor_receipt_inbox_files WHERE user_id = ? AND inbox_id IN (SELECT id FROM advisor_receipt_inbox WHERE user_id = ? AND created_at < ?)'
    ).bind(userId, userId, before).run();
    const res = await env.DB.prepare('DELETE FROM advisor_receipt_inbox WHERE user_id = ? AND created_at < ?').bind(userId, before).run();
    removed += (res.meta && res.meta.changes) || 0;
  }
  return { removed };
}

/** What the bell says about receipts waiting in the inbox, as one line however many there are. */
export async function receiptBellItems(env, user) {
  if (borrowedSeat(user)) return [];
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM advisor_receipt_inbox WHERE user_id = ?'
  ).bind(user.id).first().catch(() => null);
  if (!row || !row.n) return [];
  return [{
    id: `receipts:${row.latest}`,
    kind: 'receipt',
    at: row.latest,
    title: row.n === 1 ? 'A receipt is waiting in your inbox' : `${row.n} receipts are waiting in your inbox`,
    detail: 'Turn each into an expense, or dismiss it',
    late: false,
    href: '/app/books',
  }];
}
