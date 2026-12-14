// Client payments to travel suppliers.
//
// The agency never handles this money. A client pays the cruise line or resort
// directly; the advisor posts and tracks those payments so nothing slips past
// a supplier deadline and cancels a booking. "Deposit" is the amount a client
// pays up front to hold a trip, not a bank deposit.
//
// The agency's own revenue is the commission a supplier pays it, which lives
// on the booking and is deliberately kept out of these totals. Mixing the two
// would make it look like the agency turned over the full trip cost.

import { json, badRequest, notFound, forbidden, uid, now, clean, cleanDate, toCents, oneOf, readJson } from './util.js';
import { requireUser } from './auth.js';
import { sendPaymentReminder } from './email.js';
import * as db from './db.js';

const KINDS = ['deposit', 'installment', 'final', 'refund'];
const CLASSES = ['hard', 'soft'];
// 'other' leads because it is the fallback: recording a payment as being on a
// card when nobody said so is inventing a detail, not choosing a default.
const METHODS = ['other', 'card', 'ach', 'check', 'cash', 'transfer'];
// How the client settled it. Future cruise credits and deposits are here
// because a client paying with one is the commonest reason a balance drops
// without money moving, and it links the payment to the credit being spent.
export const PAYMENT_TYPES = [
  'other', 'to_vendor', 'to_agency', 'card', 'check', 'cash', 'ach',
  'future_cruise_credit', 'future_cruise_deposit',
];

const isoDay = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Spending a credit is a ledger move, not a label.
//
// A future cruise credit is money the client has already handed a vendor.
// Spending it on one trip means it cannot be spent on another. Recording only
// the words "paid with a credit" would leave that credit sitting on the
// Credits page as open money, and it would be offered again on the next
// reservation, so the client is told twice that they have money they spent
// once.
//
// A credit is marked used only when the payment is actually posted. A future
// payment that intends to use one is an intention, and marking it spent before
// the money moves is a claim about something that has not happened.
// ---------------------------------------------------------------------------

async function creditForUser(env, userId, creditId) {
  return env.DB.prepare(
    `SELECT id, client_name, vendor, amount_cents, expires_on, used_on, booking_id
       FROM client_credits WHERE id = ? AND user_id = ?`
  ).bind(creditId, userId).first();
}

/** Is some other posted payment already spending this credit? */
async function spentElsewhere(env, userId, creditId, exceptPaymentId) {
  const row = await env.DB.prepare(
    `SELECT id FROM booking_payments
      WHERE credit_id = ? AND user_id = ? AND paid_date IS NOT NULL AND id != ?`
  ).bind(creditId, userId, exceptPaymentId || '').first();
  return Boolean(row);
}

async function spendCredit(env, userId, creditId, bookingId, paidDate) {
  await env.DB.prepare(
    `UPDATE client_credits SET used_on = ?, booking_id = ?, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(paidDate, bookingId, now(), creditId, userId).run();
}

/**
 * Puts a credit back when the payment that spent it is deleted, unposted, or
 * repointed at a different credit. A credit left marked used after its payment
 * has gone is money the client owns and nobody can see. The booking link is
 * left alone: the credit is still earmarked for that trip, it just has not
 * been spent yet.
 */
export async function releaseCredit(env, userId, creditId, exceptPaymentId) {
  if (!creditId) return;
  if (await spentElsewhere(env, userId, creditId, exceptPaymentId)) return;
  await env.DB.prepare(
    'UPDATE client_credits SET used_on = NULL, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(now(), creditId, userId).run();
}

/**
 * Checked before the payment is written, so a refused credit does not leave a
 * payment behind claiming to have spent it.
 */
async function creditProblem(env, userId, creditId, exceptPaymentId) {
  if (!creditId) return null;
  const credit = await creditForUser(env, userId, creditId);
  if (!credit) return 'That credit is not yours.';
  if (await spentElsewhere(env, userId, creditId, exceptPaymentId)) {
    return 'That credit has already been applied to another payment.';
  }
  return null;
}

/**
 * Who handed the money over has to be someone actually on the trip.
 *
 * A traveller id from another reservation would show that reservation's
 * passenger as having paid for a trip they are not on.
 */
async function payerProblem(env, userId, bookingId, paidBy) {
  if (!paidBy) return null;
  const row = await env.DB.prepare(
    'SELECT id FROM travellers WHERE id = ? AND booking_id = ? AND user_id = ?'
  ).bind(paidBy, bookingId, userId).first();
  return row ? null : 'That payer is not a traveller on this reservation.';
}

/**
 * Brings the credit ledger into line with a payment that has just been written.
 *
 * One place rather than three, because create, update and mark-posted can all
 * change which credit a payment spends and whether it has been posted yet.
 */
async function settleCredit(env, userId, payment, previousCreditId) {
  const creditId = payment.credit_id || null;
  if (previousCreditId && previousCreditId !== creditId) {
    await releaseCredit(env, userId, previousCreditId, payment.id);
  }
  if (!creditId) return;
  if (payment.paid_date) {
    await spendCredit(env, userId, creditId, payment.booking_id, payment.paid_date);
  } else {
    await releaseCredit(env, userId, creditId, payment.id);
  }
}

export async function handlePayments(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const url = new URL(request.url);
  const state = oneOf(url.searchParams.get('state') || 'all', ['all', 'outstanding', 'paid']);
  const cls = url.searchParams.get('class');
  const scope = db.scopeFor(env, user, request);

  const [payments, stats, balances] = await Promise.all([
    db.listPayments(env, scope, {
      state: state === 'all' ? undefined : state,
      paymentClass: CLASSES.includes(cls) ? cls : undefined,
      query: clean(url.searchParams.get('q'), 80) || undefined,
      limit: url.searchParams.get('limit'),
    }),
    db.paymentStats(env, scope, { today: isoDay(0), soonThrough: isoDay(30) }),
    db.bookingBalances(env, scope),
  ]);

  const { rows: shown, truncated } = db.capped(payments, url.searchParams.get('limit'));
  return json({
    payments: shown,
    truncated,
    cap: db.LIST_CAP,
    stats,
    balances: balances.map((b) => ({
      ...b,
      // What is neither paid nor even scheduled yet. A booking worth $8,000
      // with a $500 deposit and nothing else on the schedule is the common
      // case that quietly goes uncollected.
      unscheduled_cents: Math.max(0, (b.gross_cents || 0) - (b.paid_cents || 0) - (b.scheduled_cents || 0)),
    })),
    today: isoDay(0),
    paymentTypes: PAYMENT_TYPES,
    scope: db.scopeLabel(scope, user),
    advisors: await db.advisorOptions(env, user),
  });
}

function parsePayment(body) {
  const bookingId = clean(body.bookingId, 64);
  if (!bookingId) return { error: 'Pick a booking.' };

  const amountCents = toCents(body.amount);
  if (amountCents <= 0) return { error: 'Enter an amount.' };

  const dueDate = cleanDate(body.dueDate);
  const paidDate = cleanDate(body.paidDate);
  if (!dueDate && !paidDate) {
    return { error: 'A payment needs a due date, a paid date, or both.' };
  }

  return {
    fields: {
      bookingId,
      kind: oneOf(body.kind, KINDS),
      // Hard is the vendor's deadline, soft the advisor's own earlier
      // reminder. Defaulting to hard is the safe way round: treating a real
      // deadline as a reminder is how a reservation gets cancelled.
      paymentClass: oneOf(body.paymentClass, CLASSES),
      amountCents,
      dueDate,
      paidDate,
      method: paidDate ? oneOf(body.method, METHODS) : null,
      // Left null when nobody said. oneOf would otherwise turn silence into
      // the first item in the list, which is a claim about how a client paid.
      paymentType: body.paymentType ? oneOf(body.paymentType, PAYMENT_TYPES) : null,
      // One choice, not two: a traveller on the trip, or somebody else by
      // name. Naming somebody else wins, so a form that sends both cannot
      // leave a payment claiming to be paid by two people.
      paidBy: clean(body.paidByOther, 120) ? null : (clean(body.paidBy, 64) || null),
      paidByOther: clean(body.paidByOther, 120) || null,
      creditId: clean(body.creditId, 64) || null,
      // The last four digits and nothing more. Storing a card number would
      // put this Worker and its database inside PCI scope, which is a serious
      // undertaking for a small tool and answers no question an advisor asks.
      // Digits first, then the last four. Truncating to four characters before
      // stripping would turn a pasted "4111 1111 1111 4242" into "4111": the
      // first four digits of a card, which is exactly the wrong end of it.
      cardLast4: (clean(body.cardLast4, 40) || '').replace(/\D/g, '').slice(-4) || null,
      reference: clean(body.reference, 80),
      notes: clean(body.notes, 500),
    },
  };
}

/**
 * Chase a client about a payment, and remember that you did.
 *
 * Preview first, send second, as two separate requests. An email to a client
 * is not undoable, and a button that sends one on its first click is a button
 * people learn to be afraid of. The preview returns exactly what would be
 * sent, from the same call that sends it.
 */
export async function handlePaymentReminder(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'booking_payments', id);
  if (!owner) return notFound('Payment not found.');

  const payment = await db.getPayment(env, id, owner.id);
  if (!payment) return notFound('Payment not found.');
  if (payment.paid_date) return badRequest('That payment has already been posted.');

  const booking = await db.getBooking(env, payment.booking_id, owner.id);
  if (!booking) return notFound('Reservation not found.');

  const client = booking.client_id
    ? await db.getClient(env, db.selfScope(owner), { id: booking.client_id })
    : await db.getClient(env, db.selfScope(owner), { name: booking.client_name });

  const body = await readJson(request);
  const to = client && client.email;

  const details = {
    to,
    replyTo: owner.email,
    clientName: (client && client.name) || booking.client_name,
    advisorName: [owner.first_name, owner.last_name].filter(Boolean).join(' ') || owner.email,
    agencyName: owner.agency_name || '',
    agencyId: owner.agency_id || null,
    advisorPhone: owner.phone || '',
    amountCents: payment.amount_cents,
    dueDate: payment.due_date,
    hard: payment.payment_class === 'hard',
    kind: payment.kind,
    tripName: booking.product_name || '',
    vendor: booking.supplier || '',
    confirmation: booking.confirmation_number || '',
  };

  if (body.preview) {
    return json({
      preview: true,
      to: to || null,
      // Named rather than left as a failed send: the fix is on the client
      // record, and saying so is more use than an error.
      problem: to ? null : 'That client has no email address on file.',
      clientId: client ? client.id : null,
      details,
      alreadySent: payment.reminded_at || null,
      sentCount: payment.reminder_count || 0,
    });
  }

  if (!to) return badRequest('That client has no email address on file.');

  try {
    await sendPaymentReminder(env, details);
  } catch (e) {
    return badRequest(String((e && e.message) || e).slice(0, 300));
  }

  await env.DB.prepare(
    `UPDATE booking_payments SET reminded_at = ?, reminder_count = reminder_count + 1, updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(now(), now(), id, owner.id).run();

  await db.logActivity(env, owner.id, 'payment.remind',
    db.byHand(
      `Reminded ${details.clientName} about ${details.hard ? 'a vendor deadline' : 'a balance'}`,
      user, owner),
    { paymentId: id, bookingId: booking.id });

  return json({ ok: true, sentTo: to });
}

/**
 * Tick off the to-do that was waiting on a payment.
 *
 * A reservation puts "Deposit due for ..." and "Final payment due for ..." on the task list, and the morning list is made from the
 * task list. Posting the payment used to leave them open, so the morning list went on asking for money that had already been
 * recorded. Once the last unpaid vendor deadline of that kind on the reservation is posted, the matching task is done.
 *
 * A part payment leaves a line still due, so nothing is ticked until the rest arrives. A deposit that is the whole fare has no final
 * balance row at all, so the "Final payment due" task, which would never have a payment of its own, goes with it. Only open tasks on
 * this reservation with those exact openings are touched, and nothing is ever reopened.
 */
async function tickPaymentTasks(env, ownerId, bookingId, kind) {
  if (kind !== 'deposit' && kind !== 'final') return;
  const stillDue = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM booking_payments
      WHERE booking_id = ? AND user_id = ? AND kind = ? AND payment_class = 'hard' AND paid_date IS NULL`
  ).bind(bookingId, ownerId, kind).first().catch(() => null);
  if (!stillDue || stillDue.n > 0) return;
  const openings = [kind === 'deposit' ? 'Deposit due for %' : 'Final payment due for %'];
  if (kind === 'deposit') {
    const finals = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM booking_payments WHERE booking_id = ? AND user_id = ? AND kind = 'final'"
    ).bind(bookingId, ownerId).first().catch(() => null);
    if (finals && finals.n === 0) openings.push('Final payment due for %');
  }
  const ts = now();
  for (const opening of openings) {
    await env.DB.prepare(
      `UPDATE tasks SET done_at = ?, updated_at = ?
        WHERE booking_id = ? AND user_id = ? AND done_at IS NULL AND title LIKE ?`
    ).bind(ts, ts, bookingId, ownerId, opening).run().catch(() => null);
  }
}

export async function handleCreatePayment(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const { fields, error } = parsePayment(await readJson(request));
  if (error) return badRequest(error);

  // Which booking, and therefore whose. The reservation comes from the body
  // here rather than the path, so the check is the same one and it happens
  // after the body has been read. A payment goes on as the advisor whose
  // reservation it is, whoever posted it.
  const owner = await db.writerForBooking(env, user, fields.bookingId);
  if (!owner) return notFound('Booking not found.');

  const booking = await db.getBooking(env, fields.bookingId, owner.id);
  if (!booking) return notFound('Booking not found.');

  const problem = (await creditProblem(env, owner.id, fields.creditId, null))
    || (await payerProblem(env, owner.id, fields.bookingId, fields.paidBy));
  if (problem) return badRequest(problem);

  const payment = await db.createPayment(env, owner.id, fields);
  await settleCredit(env, owner.id, payment, null);
  if (fields.paidDate) await tickPaymentTasks(env, owner.id, fields.bookingId, fields.kind);
  await db.logActivity(env, owner.id, 'payment.create',
    db.byHand(
      `${fields.paidDate ? 'Recorded' : 'Scheduled'} ${fields.kind} for ${booking.client_name}`,
      user, owner),
    { bookingId: fields.bookingId });
  await resizeAutoFinal(env, owner, fields.bookingId);
  const booked = await bookIfQuoted(env, user, owner, fields.bookingId, payment);
  return json({ ok: true, payment, booked }, 201);
}

export async function handleUpdatePayment(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'booking_payments', id);
  if (!owner) return notFound('Payment not found.');

  const body = await readJson(request);
  const { fields, error } = parsePayment(body);
  if (error) return badRequest(error);

  // The payment itself is scoped by owner, but the booking it points at comes
  // from the request. Without this an advisor could move their own payment
  // onto someone else's booking and corrupt that booking's balance. Create
  // already checked this; update did not.
  const booking = await db.getBooking(env, fields.bookingId, owner.id);
  if (!booking) return notFound('Booking not found.');

  // Read before writing, because the credit this payment used to spend has to
  // be put back if it is no longer the one being spent.
  const existing = await db.getPayment(env, id, owner.id);
  if (!existing) return notFound('Payment not found.');

  // An update writes every column, so a form that does not carry these fields
  // would silently erase them. The Payments page edits dates and amounts and
  // knows nothing about who paid or which credit was spent; without this,
  // correcting a typo there would strip a payment of its payer, its card and
  // its credit, and hand the credit back to the client as unspent.
  //
  // The list grew after the same rule was missed on the reservation itself,
  // where a save that did not carry the trip total wrote a zero over it for
  // ten days. Anything a form might reasonably not show is kept: what kind of
  // payment it is, whether it is the vendor's deadline or an advisor's own
  // reminder, when it is due, and the note saying where it came from. Absent
  // is silence; a field sent empty still clears.
  for (const [key, column] of [['paymentType', 'payment_type'],
                               ['creditId', 'credit_id'], ['cardLast4', 'card_last4'],
                               ['kind', 'kind'], ['paymentClass', 'payment_class'],
                               ['dueDate', 'due_date'], ['reference', 'reference'],
                               ['notes', 'notes']]) {
    if (body[key] === undefined) fields[key] = existing[column] || null;
  }
  // The method follows the same rule, except that unposting a payment clears
  // it: a payment nobody has received was not received by any means.
  if (body.method === undefined && fields.paidDate) fields.method = existing.method || null;
  // Who paid is one choice carried by two columns, so it is kept or replaced
  // as a pair. Sending either one restates the whole answer; sending neither
  // leaves it alone.
  if (body.paidBy === undefined && body.paidByOther === undefined) {
    fields.paidBy = existing.paid_by || null;
    fields.paidByOther = existing.paid_by_other || null;
  }

  const problem = (await creditProblem(env, owner.id, fields.creditId, id))
    || (await payerProblem(env, owner.id, fields.bookingId, fields.paidBy));
  if (problem) return badRequest(problem);

  const payment = await db.updatePayment(env, id, owner.id, fields);
  if (!payment) return notFound('Payment not found.');
  await settleCredit(env, owner.id, payment, existing.credit_id || null);
  if (fields.paidDate) await tickPaymentTasks(env, owner.id, fields.bookingId, fields.kind);
  // The same resync Mark paid does. Editing a row to fill in its paid date is
  // the other way money gets recorded, and it left the reminder behind: the
  // vendor's line was settled, its soft twin was not, and the balance went on
  // reading as owed and overdue on a reservation that was paid in full.
  await syncSoftReminder(env, owner, existing.booking_id, existing.kind);
  if (fields.kind !== existing.kind) {
    // A row moved between kinds leaves the reminder for the kind it left.
    await syncSoftReminder(env, owner, existing.booking_id, fields.kind);
  }

  await db.logActivity(env, owner.id, 'payment.update',
    db.byHand('Updated a payment', user, owner), { id });
  await resizeAutoFinal(env, owner, fields.bookingId);
  const booked = await bookIfQuoted(env, user, owner, fields.bookingId, payment);
  return json({ ok: true, payment, booked });
}

/** The one-click action: this money arrived today. */
/**
 * Keep the reminder honest about what is still owed.
 *
 * A final balance is two rows: the vendor's deadline, and a soft line ten days
 * earlier that exists only to make somebody chase it in time. They are one
 * obligation shown twice, which is why every money total counts the hard rows
 * and ignores the soft ones.
 *
 * So once money has moved, the reminder has to be told. Left alone it goes on
 * asking for the original figure after half of it has been paid, which is how
 * a client gets chased for money they already sent.
 */
async function syncSoftReminder(env, user, bookingId, kind) {
  const rows = await db.listPayments(env, db.selfScope(user), { bookingId });
  const mine = rows.filter((r) => r.kind === kind);
  const owed = mine
    .filter((r) => r.payment_class === 'hard' && !r.paid_date)
    .reduce((n, r) => n + (r.amount_cents || 0), 0);
  const reminders = mine
    .filter((r) => r.payment_class === 'soft' && !r.paid_date)
    .sort((a, b) => String(a.due_date || '').localeCompare(String(b.due_date || '')));

  if (owed <= 0) {
    // Nothing left to chase, so there is nothing to be reminded about.
    for (const r of reminders) await db.deletePayment(env, r.id, user.id);
    return;
  }
  // One reminder, for what is actually left. Any others are leftovers from a
  // schedule built more than once.
  const [keep, ...extra] = reminders;
  for (const r of extra) await db.deletePayment(env, r.id, user.id);
  if (keep && (keep.amount_cents || 0) !== owed) {
    await db.updatePayment(env, keep.id, user.id, {
      kind: keep.kind,
      paymentClass: keep.payment_class,
      amountCents: owed,
      dueDate: keep.due_date,
      paidDate: null,
      method: keep.method || null,
      paymentType: keep.payment_type || null,
      paidBy: keep.paid_by || null,
      paidByOther: keep.paid_by_other || null,
      creditId: keep.credit_id || null,
      cardLast4: keep.card_last4 || null,
      reference: keep.reference,
      notes: keep.notes,
    });
  }
}

export async function handleMarkPaid(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'booking_payments', id);
  if (!owner) return notFound('Payment not found.');

  const body = await readJson(request);
  let existing = await db.getPayment(env, id, owner.id);
  if (!existing) return notFound('Payment not found.');

  // You cannot pay a reminder.
  //
  // The soft line is the same money as the vendor deadline it sits ten days in
  // front of, and only the hard rows are counted as paid. Posting against the
  // reminder therefore recorded the payment somewhere no total looks at: the
  // reservation still showed the whole balance outstanding, and the vendor
  // deadline still asked for all of it. So the posting is moved to the row it
  // was really about.
  if (existing.payment_class === 'soft') {
    const siblings = await db.listPayments(env, db.selfScope(owner),
      { bookingId: existing.booking_id });
    const realOne = siblings.find((r) => r.kind === existing.kind
      && r.payment_class === 'hard' && !r.paid_date);
    if (realOne) {
      id = realOne.id;
      existing = realOne;
    }
  }

  // Everything not being posted right now is carried across. An update writes
  // every column, so leaving these out silently erased who paid and how from a
  // payment that already recorded it.
  const creditId = body.creditId === undefined
    ? (existing.credit_id || null) : (clean(body.creditId, 64) || null);
  const sentWho = body.paidBy !== undefined || body.paidByOther !== undefined;
  const paidByOther = sentWho ? (clean(body.paidByOther, 120) || null) : (existing.paid_by_other || null);
  const paidBy = sentWho
    ? (paidByOther ? null : (clean(body.paidBy, 64) || null))
    : (existing.paid_by || null);

  const problem = (await creditProblem(env, owner.id, creditId, id))
    || (await payerProblem(env, owner.id, existing.booking_id, paidBy));
  if (problem) return badRequest(problem);

  // How much actually arrived. Blank or absent means all of it, which is the
  // ordinary case and the one the button posts.
  //
  // A part payment is recorded as two facts rather than one half-finished
  // one: this row becomes what was received, and the remainder becomes its
  // own scheduled line on the same date. Nothing else in the portal has to
  // learn a new idea -- a paid row is paid and a scheduled row is due, which
  // is what every report, reminder and client statement already reads. A
  // "partly paid" column would have meant changing what outstanding means in
  // forty-odd places, and the ledger would read less honestly for it.
  const due = existing.amount_cents || 0;
  // Dollars, like every other amount this module takes. Taking cents as well
  // would mean guessing which one "1000" meant.
  const received = body.amount === undefined || body.amount === null || body.amount === ''
    ? due
    : Math.max(0, Math.min(toCents(body.amount) || 0, due));
  if (received <= 0) return badRequest('Enter how much was received.');
  const remainder = due - received;

  const payment = await db.updatePayment(env, id, owner.id, {
    kind: existing.kind,
    paymentClass: existing.payment_class,
    amountCents: received,
    dueDate: existing.due_date,
    paidDate: cleanDate(body.paidDate) || isoDay(0),
    method: body.method === undefined ? (existing.method || null) : oneOf(body.method, METHODS),
    paymentType: body.paymentType === undefined
      ? (existing.payment_type || null)
      : (body.paymentType ? oneOf(body.paymentType, PAYMENT_TYPES) : null),
    paidBy,
    paidByOther,
    creditId,
    cardLast4: body.cardLast4 === undefined
      ? (existing.card_last4 || null)
      : ((clean(body.cardLast4, 40) || '').replace(/\D/g, '').slice(-4) || null),
    reference: clean(body.reference, 80) || existing.reference,
    notes: existing.notes,
  });
  await settleCredit(env, owner.id, payment, existing.credit_id || null);

  // What is still owed, carried on its own line so the deadline it was due by
  // is not quietly lost with the part that was paid.
  let rest = null;
  if (remainder > 0) {
    rest = await db.createPayment(env, owner.id, {
      bookingId: existing.booking_id,
      kind: existing.kind,
      paymentClass: existing.payment_class,
      amountCents: remainder,
      dueDate: existing.due_date,
      paidDate: null,
      method: null,
      reference: existing.reference,
      notes: existing.notes,
      paymentType: null,
      paidBy: existing.paid_by || null,
      paidByOther: existing.paid_by_other || null,
      creditId: null,
      cardLast4: null,
    });
  }

  await syncSoftReminder(env, owner, existing.booking_id, existing.kind);
  await tickPaymentTasks(env, owner.id, existing.booking_id, existing.kind);

  await db.logActivity(env, owner.id, 'payment.paid',
    db.byHand(remainder > 0
      ? `Recorded a part payment, ${remainder} cents still due`
      : 'Marked a payment received', user, owner),
    { id, received, remainder });
  await resizeAutoFinal(env, owner, existing.booking_id);
  const booked = await bookIfQuoted(env, user, owner, existing.booking_id, payment);
  return json({ ok: true, payment, remainder: rest, booked });
}

export async function handleDeletePayment(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'booking_payments', id);
  if (!owner) return notFound('Payment not found.');
  const existing = await db.getPayment(env, id, owner.id);
  const removed = await db.deletePayment(env, id, owner.id);
  if (!removed) return notFound('Payment not found.');
  // The credit that payment spent goes back to the client.
  if (existing && existing.credit_id) {
    await releaseCredit(env, owner.id, existing.credit_id, id);
  }
  await db.logActivity(env, owner.id, 'payment.delete',
    db.byHand('Removed a payment', user, owner), { id });
  if (existing) await resizeAutoFinal(env, owner, existing.booking_id);
  return json({ ok: true });
}

/**
 * Builds a schedule from what the booking already knows.
 *
 * Most bookings follow the same shape: a deposit to hold it, then the balance
 * by a supplier deadline. Generating that rather than making someone type it
 * twice is the difference between the schedule being kept up and being
 * ignored. Skips anything already scheduled so it is safe to run twice.
 */
/**
 * How far ahead of the vendor's deadline this portal chases.
 *
 * The soft twin of a final payment. Not a vendor rule and not negotiable with
 * one: it is how long the agency wants before the deadline to get the money in.
 */
export const SOFT_DAYS = 10;

/**
 * Keeps an automatic final balance equal to what the rest of the schedule
 * leaves over.
 *
 * The final row is written once, from the trip cost, and used to stay at that
 * figure for ever. A deposit recorded afterwards, or a price that moved, then
 * left the schedule adding up to more than the trip, and the client's page
 * showed a final payment that included money they had already paid.
 *
 * Only rows the portal wrote and nobody has touched (from_booking, unpaid) are
 * moved: an advisor who types an amount takes the row out of this, exactly as
 * they do for its date. The soft reminder follows its twin. Nothing is made,
 * deleted or marked paid, and a balance of nought or less leaves the row alone
 * rather than writing a payment of nothing.
 */
export async function resizeAutoFinal(env, user, bookingId) {
  try {
    const booking = await db.getBooking(env, bookingId, user.id);
    if (!booking || !booking.gross_cents) return;
    const rows = await db.listPayments(env, db.selfScope(user), { bookingId });
    const hard = rows.filter((p) => p.payment_class === 'hard');
    const finals = hard.filter((p) => p.kind === 'final' && !p.paid_date
      && Number(p.from_booking) === 1);
    // One automatic final is the case this is for. Anything stranger was built
    // by hand and is left as it is.
    if (finals.length !== 1) return;
    const final = finals[0];
    const others = hard.filter((p) => p.id !== final.id)
      .reduce((n, p) => n + (p.amount_cents || 0), 0);
    const balance = booking.gross_cents - others;
    if (balance <= 0 || balance === final.amount_cents) return;
    await env.DB.prepare(
      `UPDATE booking_payments SET amount_cents = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND from_booking = 1 AND paid_date IS NULL`
    ).bind(balance, now(), final.id, user.id).run();
    for (const p of rows.filter((x) => x.kind === 'final' && x.payment_class === 'soft'
      && !x.paid_date && Number(x.from_booking) === 1)) {
      await env.DB.prepare(
        `UPDATE booking_payments SET amount_cents = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND from_booking = 1 AND paid_date IS NULL`
      ).bind(balance, now(), p.id, user.id).run();
    }
  } catch (e) {
    console.error('resize final', e);
  }
}

/**
 * Put whatever the schedule does not cover yet onto the reservation's own dates.
 *
 * Shared by the button and by saving a reservation, so pressing Build and
 * simply filling the money in cannot produce different schedules. Writes only
 * rows that are missing, marks nothing paid and emails nobody, which is what
 * makes it safe to run on every save.
 *
 * Rows it writes are stamped from_booking, so they move when the reservation's
 * dates move. See 0077_schedule_follows.sql.
 */
export async function buildSchedule(env, user, booking) {
  await resizeAutoFinal(env, user, booking.id);
  const existing = await db.listPayments(env, db.selfScope(user), { bookingId: booking.id });
  const have = new Set(existing.map((p) => p.kind));
  // What the schedule already accounts for, taken or still to come. Hard rows
  // only, like every other total here: a soft row is this portal's reminder to
  // chase the same money, not a second amount owed.
  let covered = existing
    .filter((p) => p.payment_class === 'hard')
    .reduce((n, p) => n + (p.amount_cents || 0), 0);
  const created = [];

  if (booking.deposit_cents > 0 && booking.deposit_due && !have.has('deposit')) {
    created.push(await db.createPayment(env, user.id, {
      bookingId: booking.id, kind: 'deposit', paymentClass: 'hard',
      amountCents: booking.deposit_cents,
      dueDate: booking.deposit_due, paidDate: null, fromBooking: true,
      notes: 'Vendor deadline, generated from the reservation',
    }));
    covered += booking.deposit_cents;
  }

  // Whatever the schedule does not cover yet, on the vendor's final date.
  //
  // Gross minus the deposit field is what this used to be, and it was wrong in
  // the case that matters most. Inside ninety days of departure a cruise is
  // paid in full at booking, so the whole trip cost sits in the deposit field,
  // and gross minus deposit came to nought. No row was written, the button
  // answered "add a deposit amount and payment dates" although both were
  // already there, and the schedule stayed empty on the largest reservations
  // in the book. An empty schedule is the one thing nothing can chase.
  const balance = (booking.gross_cents || 0) - covered;
  if (balance > 0 && booking.final_payment_due && !have.has('final')) {
    // The vendor's date, and a soft reminder ten days ahead of it.
    //
    // The reminder is the whole point: chasing on the deadline itself is
    // already too late. Ten rather than the seven this used to be, because a
    // client who has to move money needs longer than a weekend, and a cruise
    // final that misses its date is a cancelled reservation rather than a late
    // invoice. Brent's own rule, 2026-09-14.
    created.push(await db.createPayment(env, user.id, {
      bookingId: booking.id, kind: 'final', paymentClass: 'hard', amountCents: balance,
      dueDate: booking.final_payment_due, paidDate: null, fromBooking: true,
      notes: 'Vendor deadline, generated from the reservation',
    }));

    const softDate = softFor(booking.final_payment_due);
    if (softDate > isoDay(0)) {
      created.push(await db.createPayment(env, user.id, {
        bookingId: booking.id, kind: 'final', paymentClass: 'soft', amountCents: balance,
        dueDate: softDate, paidDate: null, fromBooking: true,
        notes: `Internal reminder, ${SOFT_DAYS} days before the vendor deadline`,
      }));
    }
  }

  return { created, covered, short: (booking.gross_cents || 0) - covered, have };
}

/** The chase date for a vendor deadline. Never typed, always this. */
export function softFor(finalDue) {
  return new Date(Date.parse(`${finalDue}T00:00:00`) - SOFT_DAYS * 86400000)
    .toISOString().slice(0, 10);
}

/**
 * The schedule follows the reservation's dates.
 *
 * The trip cost has followed the pricing grid for as long as the grid has
 * existed. The dates never did: they were copied once and then drifted, so the
 * reservations list could say one thing and the payments page another about the
 * same money, and the advisor was left to notice.
 *
 * Only unpaid rows, and only rows this portal wrote. A row somebody edited by
 * hand has said something more specific than the reservation says.
 */
export async function followBookingDates(env, user, before, after) {
  const moved = [];
  const scope = db.selfScope(user);
  const rows = await db.listPayments(env, scope, { bookingId: before.id });

  const movable = (p, kind, cls) => p.kind === kind && p.payment_class === cls
    && !p.paid_date && Number(p.from_booking) === 1;

  const shift = async (p, to, what) => {
    if (!to || p.due_date === to) return;
    await env.DB.prepare(
      `UPDATE booking_payments SET due_date = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND from_booking = 1 AND paid_date IS NULL`
    ).bind(to, now(), p.id, user.id).run();
    moved.push({ what, from: p.due_date, to });
  };

  if (after.deposit_due && after.deposit_due !== before.deposit_due) {
    for (const p of rows) {
      if (movable(p, 'deposit', 'hard')) await shift(p, after.deposit_due, 'the deposit');
    }
  }

  if (after.final_payment_due && after.final_payment_due !== before.final_payment_due) {
    for (const p of rows) {
      if (movable(p, 'final', 'hard')) {
        await shift(p, after.final_payment_due, 'the final balance');
      } else if (movable(p, 'final', 'soft')) {
        // The chase date is never typed and never stored as an independent
        // fact. It is ten days in front of the deadline, so it moves with it.
        await shift(p, softFor(after.final_payment_due), 'the chase date');
      }
    }
  }

  return moved;
}

/**
 * The chase date on a reservation, as a date rather than as a payment row.
 *
 * It is the soft twin of the final balance, and it was invisible: derived when
 * the schedule was built and never shown as a field, so an advisor who wanted
 * to chase earlier than ten days had nowhere to say so. Brent asked for it
 * beside the vendor's date, which is where it belongs, because the two dates
 * are the pair somebody thinks about together.
 */
export function chaseDateOf(payments, booking) {
  const soft = (payments || []).find((p) => p.kind === 'final'
    && p.payment_class === 'soft' && !p.paid_date);
  if (soft) return soft.due_date || '';
  return booking && booking.final_payment_due ? softFor(booking.final_payment_due) : '';
}

/**
 * Put the chase date where somebody asked for it.
 *
 * Typed by hand, so the row stops following the vendor's date: they have said
 * something more specific, and moving it out from under them on the next edit
 * is the behaviour this whole change exists to remove. Blank puts it back to
 * ten days and following.
 */
export async function setChaseDate(env, user, booking, wanted) {
  const rows = await db.listPayments(env, db.selfScope(user), { bookingId: booking.id });
  const soft = rows.find((p) => p.kind === 'final' && p.payment_class === 'soft' && !p.paid_date);
  const auto = booking.final_payment_due ? softFor(booking.final_payment_due) : null;
  const to = wanted || auto;
  if (!to) return null;

  if (!soft) {
    // No reminder yet, which happens on a schedule built before the final date
    // was known. Worth making rather than silently ignoring.
    const hard = rows.find((p) => p.kind === 'final' && p.payment_class === 'hard' && !p.paid_date);
    if (!hard) return null;
    await db.createPayment(env, user.id, {
      bookingId: booking.id, kind: 'final', paymentClass: 'soft',
      amountCents: hard.amount_cents, dueDate: to, paidDate: null,
      fromBooking: wanted ? false : true,
      notes: wanted ? 'Chase date set by hand'
        : `Internal reminder, ${SOFT_DAYS} days before the vendor deadline`,
    });
    return to;
  }

  if (soft.due_date === to) return to;
  await env.DB.prepare(
    `UPDATE booking_payments SET due_date = ?, from_booking = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND paid_date IS NULL`
  ).bind(to, wanted ? 0 : 1, now(), soft.id, user.id).run();
  return to;
}

export async function handleGenerateSchedule(request, env, bookingId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, bookingId);
  if (!owner) return notFound('Booking not found.');

  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking) return notFound('Booking not found.');

  const { created, short, have } = await buildSchedule(env, owner, booking);

  if (!created.length) {
    // Say which of the three reasons it was. "Nothing happened" sent people
    // back to the reservation to look for a field that was already filled in.
    const money = (cents) => `$${(cents / 100).toLocaleString('en-US', {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    })}`;
    let message;
    if (!booking.gross_cents) {
      message = 'Add the trip cost first. There is no amount to build a schedule from.';
    } else if (short <= 0) {
      message = 'The schedule already covers the whole trip cost.';
    } else if (have.has('final')) {
      message = `${money(short)} of the trip cost is on no payment row, and the final `
        + 'payment is already scheduled. Add that amount by hand, or correct the '
        + 'amounts that are there.';
    } else {
      message = `Add a deposit date or a final payment date, and this will put the `
        + `remaining ${money(short)} on the schedule.`;
    }
    return json({ ok: true, created: [], message });
  }

  await db.logActivity(env, owner.id, 'payment.schedule',
    db.byHand(`Built a payment schedule for ${booking.client_name}`, user, owner), { bookingId });
  return json({ ok: true, created }, 201);
}


/**
 * Write a reservation's status and nothing else about it.
 *
 * This save writes every column, so everything the row holds is carried across: a field left out here is
 * a field cleared, which is how a status change once took the cabin, the group link and the client link
 * with it. One place, so a status changed by hand and one changed by a payment cannot differ.
 */
async function saveStatus(env, ownerId, booking, status) {
  const bookingId = booking.id;
  return await db.updateBooking(env, bookingId, ownerId, {
    ghlContactId: booking.ghl_contact_id,
    ghlOpportunityId: booking.ghl_opportunity_id,
    clientName: booking.client_name,
    supplier: booking.supplier,
    productType: booking.product_type,
    productName: booking.product_name,
    destination: booking.destination,
    confirmationNumber: booking.confirmation_number,
    departDate: booking.depart_date,
    returnDate: booking.return_date,
    depositDue: booking.deposit_due,
    finalPaymentDue: booking.final_payment_due,
    travellers: booking.travellers,
    grossCents: booking.gross_cents,
    depositCents: booking.deposit_cents,
    commissionCents: booking.commission_cents,
    commissionStatus: booking.commission_status,
    status,
    notes: booking.notes,
    // Everything else the row holds. This save writes every column, so a field
    // left out here is a field cleared, which is how a status change once took the
    // cabin, the group link and the client link with it.
    groupId: booking.group_id,
    clientId: booking.client_id,
    vendorId: booking.vendor_id,
    cabin: booking.cabin,
    cabinCategory: booking.cabin_category,
    itinerary: booking.itinerary,
    bookingMethod: booking.booking_method,
    insuranceStatus: booking.insurance_status,
    advisorSplitPct: booking.advisor_split_pct === null || booking.advisor_split_pct === undefined
      ? null : Number(booking.advisor_split_pct),
    personal: booking.personal,
    groupLabel: booking.group_label,
    groupNumber: booking.group_number,
    depositRefundable: booking.deposit_refundable,
  });
}

/**
 * A payment posted against a quoted reservation is the client saying yes, so it becomes booked.
 *
 * Only money that has arrived counts: a payment with a paid date, for something, that is not a refund.
 * Returns whether the status changed, so the page can say so rather than leaving the advisor to notice.
 */
export async function bookIfQuoted(env, user, owner, bookingId, payment) {
  if (!payment || !payment.paid_date || payment.kind === 'refund' || !((payment.amount_cents || 0) > 0)) return false;
  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking || booking.status !== 'quoted') return false;
  await saveStatus(env, owner.id, booking, 'booked');
  await db.logActivity(env, owner.id, 'booking.status',
    db.byHand(`Marked ${booking.client_name} booked because a payment was posted`, user, owner),
    { bookingId, status: 'booked' });
  return true;
}

export async function handleSetBookingStatus(request, env, bookingId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, bookingId);
  if (!owner) return notFound('Booking not found.');

  const body = await readJson(request);
  const status = oneOf(body.status, ['booked', 'quoted', 'travelled', 'cancelled']);
  // Booked is where the lock starts, so an advisor cannot walk a booked
  // reservation back to a quote to open it up again.
  if (status === 'quoted' && await db.bookingLocked(env, user, bookingId)) {
    return forbidden(db.LOCKED_MESSAGE);
  }

  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking) return notFound('Booking not found.');

  // Cancelling says why, here as everywhere else a reservation can be cancelled.
  const cancelling = status === 'cancelled' && booking.status !== 'cancelled';
  const cancelReason = db.cleanCancelReason(body.cancelReason);
  if (cancelling && !cancelReason) return badRequest(db.CANCEL_REASON_NEEDED);

  const updated = await saveStatus(env, owner.id, booking, status);
  if (cancelling) await db.logCancelled(env, user, owner, booking, cancelReason);

  await db.logActivity(env, owner.id, 'booking.status',
    db.byHand(`Marked ${booking.client_name} ${status}`, user, owner), { bookingId, status });
  return json({ ok: true, booking: updated });
}

/** Says why an already cancelled reservation was cancelled: for one cancelled before reasons were asked for, or to reword one. */
export async function handleSetCancelReason(request, env, bookingId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const owner = await db.writerForBooking(env, user, bookingId);
  if (!owner) return notFound('Booking not found.');
  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking) return notFound('Booking not found.');
  if (booking.status !== 'cancelled') return badRequest('Only a cancelled reservation has a reason for being cancelled.');
  const body = await readJson(request);
  const reason = db.cleanCancelReason(body.cancelReason);
  if (!reason) return badRequest(db.CANCEL_REASON_NEEDED);
  await db.logCancelReason(env, user, owner, booking, reason);
  return json({ ok: true, cancellation: await db.cancellationOf(env, owner.id, bookingId) });
}
