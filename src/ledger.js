// An advisor's own books: income and expenses, private to them.
//
// Independent agents run their own business, so what they spend is theirs. This is the one area of the portal that an owner
// cannot read, and that is the whole point of it, so the fence here is stricter than anywhere else:
//
//   * every statement names the signed-in advisor's user_id, and nothing takes a user id from the request;
//   * a session that is working inside somebody else's account is refused outright, so "act as" is not a way in;
//   * nothing is written to the activity log, because an owner reads that, and an expense does not belong in it.
//
// The commission half is never stored. It is read from the payouts the agency recorded to this advisor, so what an advisor
// sees here and what the agency paid them cannot drift apart. Income is counted on the day it was paid, the cash basis most
// independent agents use.

import { json, badRequest, forbidden, notFound, clean, cleanDate, toCents, uid, now, readJson } from './util.js';
import { requireUser, borrowedSeat } from './auth.js';
import { PAYOUT_METHODS } from './payouts.js';

export const EXPENSE_CATEGORIES = [
  { key: 'marketing', label: 'Marketing and advertising' },
  { key: 'fuel', label: 'Fuel and vehicle' },
  { key: 'supplies', label: 'Supplies' },
  { key: 'software', label: 'Software and subscriptions' },
  { key: 'phone', label: 'Phone and internet' },
  { key: 'fam', label: 'FAM trips' },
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
];
const CATEGORY_KEYS = EXPENSE_CATEGORIES.map((c) => c.key);
const CATEGORY_LABEL = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c.key, c.label]));

// A single entry above this is a typo, not an expense.
const MOST_CENTS = 100000000;

function isoDay() {
  return new Date().toISOString().slice(0, 10);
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
});
const incomeOut = (r) => ({
  id: r.id, receivedOn: r.received_on, amountCents: r.amount_cents, source: r.source, note: r.note || '',
});

export async function handleGetBooks(request, env) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;

  const today = isoDay();
  const year = yearOf(new URL(request.url).searchParams.get('year'), today);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const methodLabel = Object.fromEntries(PAYOUT_METHODS.map((m) => [m.key, m.label]));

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
    `SELECT id, spent_on, amount_cents, category, vendor, note FROM advisor_expenses
      WHERE user_id = ? AND spent_on >= ? AND spent_on <= ?
      ORDER BY spent_on DESC, created_at DESC`
  ).bind(user.id, from, to).all();

  const months = Array.from({ length: 12 }, (_, i) => ({
    month: `${year}-${String(i + 1).padStart(2, '0')}`, commissionCents: 0, otherCents: 0, expenseCents: 0,
  }));
  const at = (iso) => months[Math.min(11, Math.max(0, Number(String(iso).slice(5, 7)) - 1))];
  let commissionCents = 0;
  let otherCents = 0;
  let expenseCents = 0;
  const byCategory = new Map();
  for (const p of payouts) { commissionCents += p.amount_cents; at(p.paid_on).commissionCents += p.amount_cents; }
  for (const o of others) { otherCents += o.amount_cents; at(o.received_on).otherCents += o.amount_cents; }
  for (const e of spent) {
    expenseCents += e.amount_cents;
    at(e.spent_on).expenseCents += e.amount_cents;
    byCategory.set(e.category, (byCategory.get(e.category) || 0) + e.amount_cents);
  }
  for (const m of months) {
    m.incomeCents = m.commissionCents + m.otherCents;
    m.netCents = m.incomeCents - m.expenseCents;
  }

  return json({
    year,
    today,
    categories: EXPENSE_CATEGORIES,
    totals: {
      commissionCents, otherCents, incomeCents: commissionCents + otherCents, expenseCents,
      netCents: commissionCents + otherCents - expenseCents,
    },
    months,
    byCategory: [...byCategory.entries()].map(([key, cents]) => ({ key, label: CATEGORY_LABEL[key] || 'Other', cents }))
      .sort((a, b) => b.cents - a.cents),
    payouts: payouts.map((p) => ({
      id: p.id, paidOn: p.paid_on, amountCents: p.amount_cents, method: p.method || '',
      methodLabel: methodLabel[p.method] || '', reference: p.reference || '', trips: p.trips || 0,
    })),
    otherIncome: others.map(incomeOut),
    expenses: spent.map(expenseOut),
  });
}

function readExpense(body) {
  const spentOn = cleanDate(body.spentOn);
  if (!spentOn) return { error: 'Choose the day it was spent.' };
  const amount = toCents(body.amount);
  if (!amount) return { error: 'Enter the amount, as a plain number such as 42.50.' };
  if (amount > MOST_CENTS) return { error: 'That amount is too large to be right. Check it.' };
  const category = CATEGORY_KEYS.includes(String(body.category || '')) ? String(body.category) : 'other';
  return {
    value: { spentOn, amount, category, vendor: clean(body.vendor, 120) || null, note: clean(body.note, 500) || null },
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
  const { value, error } = readExpense(await readJson(request));
  if (error) return badRequest(error);
  const id = uid();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO advisor_expenses (id, user_id, spent_on, amount_cents, category, vendor, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.id, value.spentOn, value.amount, value.category, value.vendor, value.note, ts, ts).run();
  return json({ ok: true, id }, 201);
}

export async function handleUpdateExpense(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const { value, error } = readExpense(await readJson(request));
  if (error) return badRequest(error);
  const done = await env.DB.prepare(
    `UPDATE advisor_expenses SET spent_on = ?, amount_cents = ?, category = ?, vendor = ?, note = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(value.spentOn, value.amount, value.category, value.vendor, value.note, now(), id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That expense was not found.');
  return json({ ok: true });
}

export async function handleDeleteExpense(request, env, id) {
  const { user, response } = await ownBooks(request, env);
  if (response) return response;
  const done = await env.DB.prepare('DELETE FROM advisor_expenses WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  if (!done.meta || !done.meta.changes) return notFound('That expense was not found.');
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
