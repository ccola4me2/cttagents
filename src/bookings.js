// Bookings and trips.
//
// This is the one CRM area GoHighLevel cannot model without a pile of custom
// fields: supplier, confirmation number, sail dates, payment deadlines and
// commission. It lives in D1, optionally linked back to the GHL contact and
// opportunity it came from.

import {
  json, badRequest, notFound, forbidden, clean, cleanDate, badDate, toCents, oneOf, readJson, now,
} from './util.js';
import { requireUser, requireAdmin, isAdmin } from './auth.js';
import { tenantFor } from './tenant.js';
import { paymentFormFor } from './brand.js';
import * as db from './db.js';
import { fireTrigger } from './automations.js';
import { applyTemplates } from './tasktemplates.js';
import { PRODUCT_TYPES } from './producttypes.js';
import { buildStatement, statementFingerprint } from './statement.js';
import { resolveVendor } from './vendors.js';
import { listTravellers, listAmenities, passportProblem,
  reconcileTravellerCount } from './travellers.js';
import { PAYMENT_TYPES, releaseCredit, buildSchedule, followBookingDates,
  chaseDateOf, setChaseDate } from './payments.js';
import {
  COMPANY_LEAD, CRUISE_COMPETE, offersCruiseCompete, offTopCents, NO_COMMISSION, COMMISSION_RECEIVED, splitPct, shareOf, UNSPLIT_COMMISSION_KINDS,
} from './split.js';
import { listOptions } from './options.js';
import { listTiers, penaltyToday } from './penalties.js';
import { listDocuments, docsReady, CATEGORIES as DOC_CATEGORIES } from './documents.js';
import { listComponents } from './components.js';
import {
  listPricing, summarise, reconcileBookingTotals, PRICE_KINDS, COMMISSION_KINDS,
} from './pricing.js';
import { settlement } from './reconcile.js';
import { attachPayoutState } from './payouts.js';
import { receiptShown, payDatesFrom, suggestPayDate, todayIso } from './paydates.js';
import { groupGrant, applyGroupTerms } from './groupaccess.js';
import { waiverForBooking } from './waiver.js';

// The taxonomy a travel agency actually reports on. Five buckets could not
// tell a transfer from a tour from travel insurance, which meant "travel by
// type" said almost nothing. Cruise leads because oneOf falls back to the
// first entry and this is a cruise-first agency, so it is the likeliest
// answer rather than an arbitrary one.
// oneOf falls back to the first entry, so this order decides what a
// reservation created without a status becomes. Quoted, not booked: a
// reservation that nobody said was booked should not quietly land in
// production totals and commission owed.
const STATUSES = ['quoted', 'booked', 'travelled', 'cancelled'];
// 'none' is not 'paid' and not 'pending': it is a trip that never earns, and
// saying so stops it sitting in the chase list forever waiting for money
// nobody is going to send. A courtesy booking, a friend at cost, an amenity
// the vendor pays nothing on.
const COMMISSION_STATUSES = ['pending', COMMISSION_RECEIVED, NO_COMMISSION];

// Said the same way on every route that refuses it.
const RECEIVED_BY_AGENCY = 'Only the agency records that commission has arrived. '
  + 'It is marked received when the money is recorded.';
const BOOKING_METHODS = ['direct', 'portal', 'phone', 'group', 'onboard', 'other'];
// 'unknown' leads because oneOf falls back to the first entry, and not having
// asked is the honest default. Recording a decline is a deliberate act.
const INSURANCE_STATUS = ['unknown', 'purchased', 'declined', 'covered_elsewhere', 'purchased_outside', 'quote_requested'];

// Whether a deposit comes back if the trip is cancelled. A deposit has to say which.
const DEPOSIT_KINDS = ['refundable', 'nonrefundable'];
const DEPOSIT_UNSAID = 'Choose whether the deposit is refundable or non refundable.';

// Handed to every page that offers these as a choice. One list, so a form and
// the validator behind it cannot disagree about what a status may be.
const FIELD_OPTIONS = {
  productTypes: PRODUCT_TYPES,
  statuses: STATUSES,
  commissionStatuses: COMMISSION_STATUSES,
  bookingMethods: BOOKING_METHODS,
  insuranceStatuses: INSURANCE_STATUS,
  depositKinds: DEPOSIT_KINDS,
};

/**
 * The group a typed group number belongs to.
 *
 * A reservation with a group number on it is in that group's block, and should count against it: one cabin fewer
 * left. Typing the number used to leave it a bare label, and the group kept saying every cabin was still free.
 * So the number finds the group, among those this person may sell from, by the number the supplier issued or the
 * code the group is filed under. Exactly one match, or nothing: two groups with the same number is a question for
 * a person, not something to guess.
 */
async function groupForNumber(env, user, number) {
  const n = String(number === undefined || number === null ? '' : number).trim().toLowerCase();
  if (!n) return null;
  const admin = user.role === 'admin' ? 1 : 0;
  const { results } = await env.DB.prepare(
    `SELECT g.id, g.name FROM travel_groups g JOIN users u ON u.id = g.user_id
      WHERE g.status = 'open' AND (LOWER(TRIM(g.group_number)) = ? OR LOWER(TRIM(g.group_code)) = ?)
        AND (g.user_id = ? OR (u.agency_id = ? AND (g.selling <> 'private' OR ? = 1)))
      LIMIT 3`
  ).bind(n, n, user.id, user.agency_id || '', admin).all().catch(() => ({ results: [] }));
  if ((results || []).length !== 1) return null;
  return (await groupGrant(env, user.id, results[0].id)) ? results[0] : null;
}

/** Shared parse and validate for create and update. */
function parseBooking(body) {
  const clientName = clean(body.clientName, 120);
  if (!clientName) return { error: 'Client name is required.' };

  const travellers = Math.max(1, Math.min(Number(body.travellers) || 1, 999));

  // A date that was typed and is not a date stops the save.
  //
  // This endpoint writes every column, so a field that fails to parse is
  // written as nothing. That turned one reservation's mistyped departure into
  // no departure at all: a wrong date is at least visible and correctable, and
  // a missing one is neither. Named field by field, because "check your dates"
  // on a form with four of them is not help.
  for (const [key, what] of [['departDate', 'departure date'],
                             ['returnDate', 'return date'],
                             ['depositDue', 'deposit due date'],
                             ['finalPaymentDue', 'final payment date']]) {
    if (badDate(body[key])) {
      return { error: `That ${what} is not a real date. Check the year.` };
    }
  }

  const departDate = cleanDate(body.departDate);
  const returnDate = cleanDate(body.returnDate);
  if (departDate && returnDate && returnDate < departDate) {
    return { error: 'The return date cannot be before the departure date.' };
  }

  const depositDue = cleanDate(body.depositDue);
  const finalPaymentDue = cleanDate(body.finalPaymentDue);
  if (depositDue && finalPaymentDue && finalPaymentDue < depositDue) {
    return { error: 'Final payment cannot be due before the deposit.' };
  }

  const grossCents = toCents(body.gross);
  const commissionCents = toCents(body.commission);
  if (commissionCents > grossCents && grossCents > 0) {
    return { error: 'Commission cannot exceed the gross booking value.' };
  }

  return {
    fields: {
      ghlContactId: clean(body.ghlContactId, 64) || null,
      ghlOpportunityId: clean(body.ghlOpportunityId, 64) || null,
      groupId: clean(body.groupId, 64) || null,
      // A group the agency does not run itself: the name and number off the vendor's
      // or TLN's paperwork, kept on the reservation and nowhere else.
      groupLabel: clean(body.groupLabel, 80) || null,
      groupNumber: clean(body.groupNumber, 60) || null,
      // Chosen, never assumed. Null is "nobody has said", which is every older record.
      depositRefundable: DEPOSIT_KINDS.includes(body.depositRefundable) ? body.depositRefundable : null,
      clientName,
      supplier: clean(body.supplier, 120),
      productType: oneOf(body.productType, PRODUCT_TYPES),
      productName: clean(body.productName, 160),
      destination: clean(body.destination, 160),
      confirmationNumber: clean(body.confirmationNumber, 80),
      cabin: clean(body.cabin, 40),
      cabinCategory: clean(body.cabinCategory, 120),
      itinerary: clean(body.itinerary, 200),
      bookingMethod: oneOf(body.bookingMethod, BOOKING_METHODS),
      // Not a boolean. "Declined" is a different fact from "not asked", and an
      // advisor who recorded the refusal is in a very different position
      // afterwards from one who left it blank.
      insuranceStatus: oneOf(body.insuranceStatus, INSURANCE_STATUS),
      // An advisor's own holiday. Kept out of production and targets, kept in
      // commission, because the money is real even when the sale is not client
      // business.
      personal: body.personal ? 1 : 0,
      advisorSplitPct: body.advisorSplitPct === '' || body.advisorSplitPct == null
        ? null
        : Math.max(0, Math.min(Number(body.advisorSplitPct) || 0, 100)),
      departDate,
      returnDate,
      depositDue,
      finalPaymentDue,
      travellers,
      grossCents,
      depositCents: toCents(body.deposit),
      commissionCents,
      commissionStatus: oneOf(body.commissionStatus, COMMISSION_STATUSES),
      status: oneOf(body.status, STATUSES),
      notes: clean(body.notes, 4000),
    },
  };
}

// What the record keeps when a request does not mention it.
//
// This endpoint saves the whole reservation, so every field it writes is
// written on every save, whether or not the form that posted it carried one.
// That is fine while the form carries all of them and quietly destructive the
// moment it stops. It stopped on 5 September, in f667177, when money moved out
// of the Reservation information form and under the pricing: from then on
// saving a confirmation number wrote zero over the trip total and the
// commission, because toCents(undefined) is 0 and the save writes every
// column. The traveller count, the commission status and the group link have
// never been on that form at all, so those went back to one, to pending, and
// to nothing.
//
// It ran for ten days before anybody noticed, which is the measure of how
// quiet it is: nothing throws, and a reservation with no money on it reads as
// one somebody has not finished entering.
//
// So absent now means unchanged. Present and empty still clears, because that
// is somebody actually emptying a box, and every field on the form is posted
// even when blank.
//
// Each entry is the parsed field, the key the request uses for it, and the
// column to read back off the record. They differ often enough that guessing
// between them is how this gets wrong: gross is gross_cents, deposit is
// deposit_cents, and the traveller count is just travellers.
const KEEP_IF_ABSENT = [
  ['ghlContactId', 'ghlContactId', 'ghl_contact_id'],
  ['ghlOpportunityId', 'ghlOpportunityId', 'ghl_opportunity_id'],
  ['groupId', 'groupId', 'group_id'],
  ['groupLabel', 'groupLabel', 'group_label'],
  ['groupNumber', 'groupNumber', 'group_number'],
  ['depositRefundable', 'depositRefundable', 'deposit_refundable'],
  ['clientName', 'clientName', 'client_name'],
  ['supplier', 'supplier', 'supplier'],
  ['productType', 'productType', 'product_type'],
  ['productName', 'productName', 'product_name'],
  ['destination', 'destination', 'destination'],
  ['confirmationNumber', 'confirmationNumber', 'confirmation_number'],
  ['cabin', 'cabin', 'cabin'],
  ['cabinCategory', 'cabinCategory', 'cabin_category'],
  ['itinerary', 'itinerary', 'itinerary'],
  ['bookingMethod', 'bookingMethod', 'booking_method'],
  ['insuranceStatus', 'insuranceStatus', 'insurance_status'],
  ['personal', 'personal', 'personal'],
  ['departDate', 'departDate', 'depart_date'],
  ['returnDate', 'returnDate', 'return_date'],
  ['depositDue', 'depositDue', 'deposit_due'],
  ['finalPaymentDue', 'finalPaymentDue', 'final_payment_due'],
  ['travellers', 'travellers', 'travellers'],
  ['grossCents', 'gross', 'gross_cents'],
  ['depositCents', 'deposit', 'deposit_cents'],
  ['commissionCents', 'commission', 'commission_cents'],
  ['commissionStatus', 'commissionStatus', 'commission_status'],
  ['status', 'status', 'status'],
  ['notes', 'notes', 'notes'],
  // advisorSplitPct is deliberately not here. It is not the request's to set
  // at all, at any time, and is taken from the record unconditionally below.
];

/**
 * Puts back every field the request stayed silent about.
 *
 * Mutates the parsed fields rather than returning a copy, because the caller
 * goes on to add the resolved client and vendor to the same object.
 */
function keepWhatWasNotSent(fields, body, before) {
  for (const [field, key, column] of KEEP_IF_ABSENT) {
    if (Object.prototype.hasOwnProperty.call(body, key)) continue;
    fields[field] = before[column];
  }
  return fields;
}

/**
 * A copy of a reservation, for the next family on the same sailing.
 *
 * What comes across is what the two bookings share: the vendor, the ship, the dates,
 * the itinerary, the category, the group and the deadlines. What does not is what
 * belongs to one booking: the confirmation number, the cabin, the price, the deposit,
 * the commission, the travellers and the payments. The copy is a quote until somebody
 * has put those in, so it is not counted as sold volume in the meantime.
 *
 * The client is the same one, because a reservation has to have somebody. Changing it
 * is the first thing to do and the page says so.
 *
 * No automations fire and no standard tasks are made: nothing has been taken yet, and
 * a "welcome" email about a trip nobody has booked would be a client reading about a
 * holiday they did not buy.
 */
export async function handleDuplicateBooking(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Reservation not found.');
  const src = await db.getBooking(env, id, owner.id);
  if (!src) return notFound('Reservation not found.');

  const fields = {
    ghlContactId: src.ghl_contact_id,
    ghlOpportunityId: null,
    groupId: src.group_id,
    groupLabel: src.group_label,
    groupNumber: src.group_number,
    clientName: src.client_name,
    clientId: src.client_id,
    vendorId: src.vendor_id,
    supplier: src.supplier,
    productType: src.product_type,
    productName: src.product_name,
    destination: src.destination,
    itinerary: src.itinerary,
    cabinCategory: src.cabin_category,
    bookingMethod: src.booking_method,
    personal: src.personal,
    departDate: src.depart_date,
    returnDate: src.return_date,
    depositDue: src.deposit_due,
    finalPaymentDue: src.final_payment_due,
    insuranceStatus: 'unknown',
    confirmationNumber: null,
    cabin: null,
    travellers: 1,
    grossCents: 0,
    depositCents: 0,
    depositRefundable: null,
    commissionCents: 0,
    commissionStatus: COMMISSION_STATUSES[0],
    status: 'quoted',
    notes: null,
    advisorSplitPct: null,
  };
  const copy = await db.createBooking(env, owner.id, fields);
  await db.logActivity(env, owner.id, 'booking.duplicate',
    db.byHand(`Copied ${src.client_name}'s reservation`, user, owner), { id: copy.id, from: id });
  return json({ ok: true, booking: copy }, 201);
}

export async function handleListBookings(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const url = new URL(request.url);
  const scope = db.scopeFor(env, user, request);
  const filters = db.parseBookingFilters(url.searchParams, STATUSES);
  const found = await db.listBookings(env, scope, {
    ...filters,
    limit: url.searchParams.get('limit'),
    newestFirst: url.searchParams.get('order') === 'newest',
  });
  // One row past the cap came back if there is more behind it, so the page can
  // say the list was cut rather than filtering an answer that is already
  // missing what somebody is looking for.
  const { rows: capped, truncated } = db.capped(found, url.searchParams.get('limit'));
  // An advisor is not told commission has arrived until its pay date is near.
  const bookings = await attachPayoutState(env, scope, await db.maskCommissionStatus(env, user, capped));
  return json({
    bookings,
    truncated,
    cap: db.LIST_CAP,
    stats: await db.bookingStats(env, scope),
    // What the list was narrowed to, echoed so the page shows what it is looking at
    // rather than what it asked for, and the vendors there are to choose from.
    filters,
    suppliers: await db.supplierOptions(env, scope),
    // The same lists the record page gets, so the new reservation form and the
    // validator cannot disagree about what a status may be.
    fieldOptions: { ...FIELD_OPTIONS, cruiseCompete: offersCruiseCompete(user.agency_id) },
    scope: db.scopeLabel(scope, user),
    advisors: await db.advisorOptions(env, user),
  });
}

export async function handleGetBooking(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  // Read scope, not write scope: an owner opening an advisor's reservation
  // from search should see it. Editing it still goes through getBooking.
  const found = await db.getBookingInScope(env, id, db.scopeFor(env, user, request));
  if (!found) return notFound('Booking not found.');
  const shown = await db.maskCommissionStatus(env, user, found);
  return json({ booking: await attachPayoutState(env, db.scopeFor(env, user, request), shown) });
}

/** An owner opens a locked reservation to its advisor for a day, or closes it again. */
export async function handleUnlockBooking(request, env, id) {
  const { user, response } = await requireAdmin(request, env);
  if (response) return response;
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Reservation not found.');
  const body = await readJson(request);
  const until = body && body.open === false ? 0 : now() + db.UNLOCK_HOURS * 3600;
  await db.setUnlock(env, id, until);
  await db.logActivity(env, owner.id, 'booking.update',
    db.byHand(until ? `Unlocked a reservation for ${db.UNLOCK_HOURS} hours` : 'Locked a reservation again', user, owner), { id });
  return json({ until: until || null });
}

/**
 * Everything about one reservation on a single screen.
 *
 * Until now a trip was scattered: its payments lived on the Payments page
 * behind a filter, its tasks on the To do page, a credit against it on the
 * Credits page, and the block it was sold from on Groups. Answering "where are
 * we with the Barnabys" meant four screens and holding the answer in your
 * head. This is the screen a CRM exists to have.
 *
 * Each part is fetched independently and allowed to be empty. A reservation
 * with no schedule yet is the normal case, not an error.
 */
export async function handleBookingRecord(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const scope = db.scopeFor(env, user, request);
  const booking = await db.getBookingInScope(env, id, scope);
  if (!booking) return notFound('Reservation not found.');
  // What the reader may be told about the commission: see paydates.js.
  const hideAfter = scope.hideAfter || null;
  booking.commission_status = (await db.maskCommissionStatus(env, user, booking)).commission_status;

  // Scoped the same way the reservation was, so an owner reading an
  // associate's trip sees its payments too rather than an empty schedule.
  const payScope = db.scopeWhere(scope, 'p.user_id');
  const taskScope = db.scopeWhere(scope, 't.user_id');
  const creditScope = db.scopeWhere(scope, 'c.user_id');

  const [payments, tasks, credits, spendable, group, people, extras, priceLines,
         options, tiers, docs, components] = await Promise.all([
    // Joined rather than looked up in the page, so a payment made with a
    // credit can show the credit's own amount beside it. A $250 credit against
    // a $1,000 payment is a difference worth seeing, not one worth hiding.
    env.DB.prepare(
      `SELECT ${db.PAYMENT_COLUMNS},
              COALESCE(t.name, p.paid_by_other) AS paid_by_name,
              cr.amount_cents AS credit_amount_cents, cr.vendor AS credit_vendor
         FROM booking_payments p
         LEFT JOIN travellers t ON t.id = p.paid_by
         LEFT JOIN client_credits cr ON cr.id = p.credit_id
        WHERE p.booking_id = ? AND ${payScope.sql}
        ORDER BY COALESCE(p.due_date, '9999-12-31') ASC`
    ).bind(id, ...payScope.binds).all().catch(() => ({ results: [] })),

    env.DB.prepare(
      `SELECT t.id, t.title, t.due_date, t.priority, t.kind, t.notes, t.done_at, t.pinned_at
         FROM tasks t WHERE t.booking_id = ? AND ${taskScope.sql}
        ORDER BY t.done_at IS NOT NULL ASC, COALESCE(t.due_date, '9999-12-31') ASC`
    ).bind(id, ...taskScope.binds).all().catch(() => ({ results: [] })),

    env.DB.prepare(
      `SELECT c.id, c.client_name, c.vendor, c.kind, c.amount_cents, c.expires_on, c.used_on
         FROM client_credits c WHERE c.booking_id = ? AND ${creditScope.sql}`
    ).bind(id, ...creditScope.binds).all().catch(() => ({ results: [] })),

    // What this client could pay with: their open credits, plus whatever is
    // already spent on this trip so an existing choice still has a name.
    // Offering a credit that has been spent is how the same money gets counted
    // against two reservations.
    env.DB.prepare(
      `SELECT c.id, c.client_name, c.vendor, c.kind, c.reference, c.amount_cents,
              c.expires_on, c.used_on
         FROM client_credits c
        WHERE ${creditScope.sql}
          AND ((c.used_on IS NULL AND ((c.client_id IS NOT NULL AND c.client_id = ?)
                                       OR c.client_name = ?))
               OR c.id IN (SELECT credit_id FROM booking_payments WHERE booking_id = ?))
        ORDER BY COALESCE(c.expires_on, '9999-12-31') ASC`
    ).bind(...creditScope.binds, booking.client_id || null, booking.client_name, id)
      .all().catch(() => ({ results: [] })),

    booking.group_id
      ? env.DB.prepare(
          'SELECT id, name, group_code, vendor, option_date, cabins_held FROM travel_groups WHERE id = ?'
        ).bind(booking.group_id).first()
      : Promise.resolve(null),
    listTravellers(env, id, scope),
    listAmenities(env, id, scope),
    listPricing(env, id, scope),
    listOptions(env, id, scope),
    listTiers(env, scope, { bookingId: id }),
    listDocuments(env, id, scope),
    listComponents(env, id, scope),
  ]);

  // Looked up the way the statement looks it up. The client's name reaches the
  // document, so a fingerprint taken without them would never match one taken
  // with them, and the invoice would read as stale from the moment it was sent.
  const statementClient = booking.client_id
    ? await db.getClient(env, scope, { id: booking.client_id })
    : await db.getClient(env, scope, { name: booking.client_name });

  // The vendor's own rate, so an expected commission can be worked out and
  // compared with what actually arrived.
  const vendor = booking.vendor_id
    ? await env.DB.prepare('SELECT name, commission_pct FROM vendors WHERE id = ?')
        .bind(booking.vendor_id).first()
    : null;

  // Where there is a breakdown, it is the arithmetic and the two columns on the
  // reservation are a cache of it. Anything that left them stale is put right
  // here, on the way past, rather than waiting for somebody to think of opening
  // the grid and pressing save. `booking` is updated in place so the rest of
  // this payload, and the headline figures the page draws from it, are the
  // corrected pair rather than the one that was just overwritten.
  const summary = priceLines.length
    ? summarise(priceLines, vendor && vendor.commission_pct) : null;
  const mended = await reconcileBookingTotals(env, booking, summary);
  if (mended) {
    booking.gross_cents = mended.grossCents;
    booking.commission_cents = mended.commissionCents;
  }

  // And the headcount, which drifted the same way and for the same ten days.
  // A grid with one column and two people on the reservation leaves the second
  // one with nowhere to be priced, which is half of how a trip ends up with
  // the wrong total in the first place.
  // `people`, not `travellers`. The rows come out of the Promise.all as people
  // and are only turned into `travellers` sixty lines below this, so naming
  // that here reached a const before it existed and threw on every reservation
  // the moment it deployed.
  const counted = await reconcileTravellerCount(env, booking, people);
  if (counted) booking.travellers = counted;

  // Hard rows only. A soft row is a reminder to chase the same balance ten days
  // before its vendor deadline, not a second amount owed, so totalling both
  // reports a $5,000 trip as owing $9,500.
  const owed = (payments.results || []).filter((p) => p.payment_class === 'hard');
  const paid = owed.filter((p) => p.paid_date).reduce((n, p) => n + (p.amount_cents || 0), 0);
  const scheduled = owed.filter((p) => !p.paid_date).reduce((n, p) => n + (p.amount_cents || 0), 0);

  // A passport is checked against the trip's own return date, not today: the
  // six month rule is applied on arrival, so a passport valid now can still be
  // refused at a desk in four months' time.
  const travellers = (people || []).map((t) => ({
    ...t, passportWarning: passportProblem(t, booking.return_date || booking.depart_date),
  }));

  // What the advisor who booked it keeps, and what the agency keeps. Shown
  // on the reservation because that is where the override is set, and a
  // percentage with no money beside it is easy to get backwards.
  // What comes off before the split on a Cruise Compete trip: three per cent of the fare lines.
  const offTop = offTopCents(booking, priceLines.filter((l) => l.kind === 'fare').reduce((n, l) => n + (l.amount_cents || 0), 0));
  const split = (() => {
    const pct = splitPct(booking, booking.default_split_pct, booking.lead_split_pct);
    // A TC credit or a bonus is the advisor's in full, so it comes out of
    // the sum before the percentage is applied and goes back on afterwards.
    const unsplit = priceLines
      .filter((l) => UNSPLIT_COMMISSION_KINDS.includes(l.commission_kind))
      .reduce((n, l) => n + (l.commission_cents || 0), 0);
    return {
      pct,
      // Whether this trip carries its own figure or is following the
      // advisor's standing agreement. The page says which, because "70%"
      // means something different in each case.
      overridden: booking.advisor_split_pct !== null && booking.advisor_split_pct !== undefined,
      defaultPct: booking.default_split_pct === null || booking.default_split_pct === undefined
        ? null : Number(booking.default_split_pct),
      // What the agreement said on the day this reservation was taken, which
      // is the figure it actually follows. The advisor's record may say
      // something else by now; that is the agreement for the next trip, not
      // for this one, and the page says both so the difference is visible
      // rather than a discrepancy somebody finds in a report.
      agreedPct: booking.agreed_split_pct === null || booking.agreed_split_pct === undefined
        ? null : Number(booking.agreed_split_pct),
      agreedLeadPct: booking.agreed_lead_split_pct === null
        || booking.agreed_lead_split_pct === undefined
        ? null : Number(booking.agreed_lead_split_pct),
      // Which of the two agreements this trip is under, and the rate each
      // one carries. The page shows both, because a percentage on its own
      // does not say why it is that number.
      leadSource: [COMPANY_LEAD, CRUISE_COMPETE].includes(booking.lead_source) ? booking.lead_source : 'personal',
      cruiseCompete: booking.lead_source === CRUISE_COMPETE,
      leadPct: booking.lead_split_pct === null || booking.lead_split_pct === undefined
        ? null : Number(booking.lead_split_pct),
      // Only an admin may move a trip between the two, or write a figure
      // over the top of both, and not while acting as somebody: that endpoint
      // goes through requireAdmin, which refuses for the whole of it.
      canChange: isAdmin(user) && !user.acting_as,
      // "No commission" means this trip pays nobody, so both halves are
      // zero rather than the advisor's share of a figure the agency is
      // never going to see. The percentage still shows, because it is the
      // agreement and it has not changed; only the money is nil.
      earns: booking.commission_status !== NO_COMMISSION,
      ...shareOf(booking.commission_status === NO_COMMISSION
        ? 0 : booking.commission_cents, pct, unsplit, offTop),
    };
  })();

  // The money against this reservation, in the order somebody asks about it:
  // what was expected, what turned up, what is still out, and what the
  // advisor is owed out of what turned up.
  //
  // Read as the advisor whose reservation it is, not as whoever is looking.
  // An owner reading an associate's trip is reading that associate's
  // commission, and scoping the receipts to the reader would show them an
  // empty list and a trip that looks unpaid.
  const receipts = await env.DB.prepare(
    `SELECT id, amount_cents, received_on, kind, reference, statement_id, notes, created_at,
            payout_on, check_id
       FROM commission_receipts
      WHERE booking_id = ? AND user_id = ? AND ${receiptShown('commission_receipts', hideAfter)}
      ORDER BY COALESCE(received_on, '0000-00-00') DESC, created_at DESC`
  ).bind(booking.id, booking.user_id).all().catch(() => ({ results: [] }));

  // What the advisor has actually been paid for this trip, from the payouts the owner recorded.
  const paidRow = await env.DB.prepare(
    'SELECT COALESCE(SUM(amount_cents), 0) AS paid FROM advisor_payout_lines WHERE booking_id = ? AND user_id = ?'
  ).bind(booking.id, booking.user_id).first().catch(() => null);
  const paidOutCents = (paidRow && paidRow.paid) || 0;

  const commission = (() => {
    const rows = receipts.results || [];
    // A waived trip pays nobody, which is the rule every other total reads
    // through. Expected is nought rather than the figure still typed in the
    // box, and the box keeps it so a commission that was waived can be seen.
    const earns = booking.commission_status !== NO_COMMISSION;
    const expectedCents = earns ? (booking.commission_cents || 0) : 0;
    const receivedCents = rows.reduce((n, r) => n + (r.amount_cents || 0), 0);
    // The exempt part of what arrived, from the kind on each receipt. A
    // vendor who has paid the base and held the bonus owes the advisor all of
    // the bonus and a share of nothing else, and that only falls out right if
    // the exemption is applied to the money that came rather than the money
    // that was promised.
    const unsplitCents = rows
      .filter((r) => UNSPLIT_COMMISSION_KINDS.includes(r.kind))
      .reduce((n, r) => n + (r.amount_cents || 0), 0);
    // Money against a waived trip is left whole with the agency rather than
    // split or dropped, so the two halves always add back up to what came in.
    const payout = earns
      ? shareOf(receivedCents, split.pct, unsplitCents, offTop)
      : { advisorCents: 0, agencyCents: receivedCents };
    const { state, variance } = settlement(expectedCents, receivedCents);
    // Whether the only part still out is the bonus. A vendor who has paid the
    // base and the package and not yet the bonus has not paid short: the
    // bonus comes later, so the page says so rather than "Paid short".
    const sumKind = (list, kinds, kindField, moneyField) => list
      .filter((x) => kinds.includes(x[kindField])).reduce((n, x) => n + (x[moneyField] || 0), 0);
    const owedOf = (kinds) => sumKind(priceLines, kinds, 'commission_kind', 'commission_cents')
      - sumKind(rows, kinds, 'kind', 'amount_cents');
    const bonusOwed = earns ? owedOf(['bonus', 'bonus_shared']) : 0;
    const bonusOnly = state === 'short' && bonusOwed > 0
      && owedOf(['base']) <= 0 && owedOf(['package']) <= 0;
    return {
      earns,
      bonusOnly,
      bonusOwedCents: bonusOnly ? bonusOwed : 0,
      status: booking.commission_status,
      pct: split.pct,
      // Why the agency takes nothing, when it takes nothing. Their own
      // holiday and nobody having agreed a split are the same figure and
      // two different facts.
      personal: Boolean(booking.personal),
      expectedCents,
      receivedCents,
      outstandingCents: Math.max(expectedCents - receivedCents, 0),
      // Signed: negative is short, positive is more than expected, and both
      // are worth seeing rather than being folded into an absolute.
      varianceCents: variance,
      settlement: state,
      // What to pay the advisor for this trip, and what the agency is left
      // with. Of the money that is in, not of the money that is expected.
      payoutCents: payout.advisorCents,
      paidOutCents,
      agencyCents: payout.agencyCents,
      // What the advisor will have earned once the vendor has paid in full,
      // which is the figure the reservation used to show on its own.
      fullPayoutCents: split.advisorCents,
      receipts: rows,
      kinds: COMMISSION_KINDS,
      // Whether this reader may file one. Filing a receipt resolves the
      // reservation's owner, so an owner's cheque lands on the advisor's book.
      // Recording that commission arrived is the agency's act, so only an owner is
      // offered the form, and the routes behind it refuse anybody else.
      mayRecord: isAdmin(user) && db.mayWrite(user, booking),
      // The pay dates to choose from when recording money, and the one this trip
      // would normally go out with: the first on or after 30 days before sailing.
      payDates: payDatesFrom(todayIso(), 12),
      suggestedPayOn: suggestPayDate({
        receivedOn: todayIso(), returnDate: booking.return_date, departDate: booking.depart_date,
      }),
    };
  })();


  // What the agency keeps is the agency's figure. An advisor is told what they
  // keep and not the other half, so it is left out of what is sent rather than
  // hidden by the page. Not while acting as somebody either: that seat is theirs.
  const ownerView = isAdmin(user) && !user.acting_as;
  const forReader = (o) => {
    if (ownerView) return o;
    const { agencyCents, ...rest } = o;
    return rest;
  };
  return json({
    booking,
    // The choices offered, and which one was taken. Empty for most
    // reservations, which is the normal case rather than a missing feature.
    options,
    // What it costs the client to cancel today, and the schedule it came
    // from. Null when nobody has recorded terms, which is a different answer
    // from nothing to pay.
    penaltyTiers: tiers,
    // The paperwork, and whether there is anywhere to put any. Said plainly
    // rather than showing an upload button that fails.
    documents: docs,
    documentCategories: DOC_CATEGORIES,
    // What the client has said on their own page. Read here rather than on a
    // request of its own: a note nobody sees is the read-only page quietly
    // breaking the promise that telling you is enough.
    messages: await tripMessages(env, booking.id, booking.user_id),
    // Who opened the page and from which link, so "did they see the invoice" has an answer.
    views: await tripViews(env, booking.id, booking.user_id),
    // The travel insurance waiver's link and whether the client has signed it. Made on the first look by
    // anybody who may change the reservation, so every quote and reservation already has its link.
    waiver: await waiverForBooking(env, booking, { make: db.mayWrite(user, booking) }),
    // The agency's card authorization form, when it has one, so the schedule can offer it.
    paymentFormUrl: await paymentFormFor(env, booking.agency_id || user.agency_id),
    // Whether the invoice or quote the client is holding still matches this
    // reservation. Answered here so the page can say "changed since you sent
    // it" without the advisor having to open the preview and compare by eye.
    statementStale: await statementStale(env, booking, {
      // The same inputs the statement itself is built from, under the names
      // this handler happens to use for them. `people` rather than the
      // enriched travellers above: the statement reads only names, and
      // fingerprinting a passport warning would make the client's copy look
      // stale because a passport moved closer to expiring.
      pricing: priceLines, travellers: people || [], amenities: extras || [],
      payments: payments.results || [], options, client: statementClient, user,
    }),
    // The lists the edit form needs, so the page and the validator can never
    // disagree about what a status or a product type may be. The reservations
    // list hardcoded its own copies and drifted from these twice.
    fieldOptions: { ...FIELD_OPTIONS, cruiseCompete: offersCruiseCompete(user.agency_id) },
    documentsReady: docsReady(env),
    // Other vendors, where a trip still carries any. Nothing adds them now,
    // and the page shows what is left so a confirmation number does not go
    // quiet when the feature does.
    components,
    penalty: penaltyToday(booking, tiers, new Date().toISOString().slice(0, 10)),
    pricing: priceLines,
    insurance: db.insuranceBought(booking, priceLines),
    priceKinds: PRICE_KINDS,
    // Null when there is no breakdown: an empty summary reads as zero, and
    // zero is a claim rather than an absence.
    priceSummary: summary,
    vendorRate: vendor ? vendor.commission_pct : null,
    travellers,
    amenities: extras || [],
    payments: payments.results || [],
    tasks: tasks.results || [],
    cancellation: booking.status === 'cancelled' ? await db.cancellationOf(env, booking.user_id, id) : null,
    credits: credits.results || [],
    spendableCredits: spendable.results || [],
    paymentTypes: PAYMENT_TYPES,
    // The chase date as a date, beside the vendor's, because that is the pair
    // an advisor thinks about together. Derived when no reminder exists yet.
    softPaymentDue: chaseDateOf(payments.results || [], booking),
    group,
    // What is neither posted nor even on the schedule. The quiet number: a
    // trip worth $8,000 with a $500 deposit and nothing else planned.
    money: {
      paidCents: paid,
      scheduledCents: scheduled,
      unscheduledCents: Math.max(0, (booking.gross_cents || 0) - paid - scheduled),
    },
    split: forReader(split),
    // What the vendor owes on this trip, what has actually arrived, and what
    // the advisor is owed out of what arrived. Its own block rather than more
    // fields on split, because split is an agreement and this is money.
    commission: forReader(commission),
    // Who this trip could be handed to, for the one reader who may hand it
    // over. Empty for everybody else, so the control is absent rather than
    // present and refused. Not while acting as somebody: moving a reservation
    // between two other people's books is not something to do from inside one
    // of them.
    advisors: isAdmin(user) && !user.acting_as ? await db.advisorOptions(env, user) : [],
    // Whether this reader may change any of it, so the page does not offer
    // buttons that would fail. An owner may correct an advisor's reservation;
    // it stays the advisor's, and the page says whose it is while they do.
    editable: db.mayWrite(user, booking),
    // Booked reservations are fixed for an advisor: see db.bookingLocked.
    locked: await db.bookingLocked(env, user, booking.id),
    // Past its two hours: an owner is offered Unlock on an advisor's reservation, and the advisor is told how long it is open.
    unlock: db.pastLock(booking) ? {
      until: (await db.unlockedUntil(env, booking.id)) || null,
      canUnlock: isAdmin(user) && !user.acting_as && booking.user_id !== user.id,
    } : null,
    // Null when it is the reader's own, so the page has nothing to announce.
    onBehalfOf: booking.user_id === user.id ? null : (booking.advisor_name || 'another advisor'),
    today: new Date().toISOString().slice(0, 10),
  });
}

/**
 * Has the reservation moved since the client's copy was sent?
 *
 * False when nothing has been sent: there is no copy to be out of date. Wrapped
 * because a fingerprint that throws must not cost the whole page.
 */
async function statementStale(env, booking, parts) {
  if (!booking.statement_hash) return false;
  try {
    const built = buildStatement({ booking, ...parts });
    return booking.statement_hash !== (await statementFingerprint(built));
  } catch (e) {
    console.error('statement stale', e);
    return false;
  }
}

/** The visits behind "opened N times", newest first. */
async function tripViews(env, bookingId, userId) {
  const { results } = await env.DB.prepare(
    `SELECT id, source, viewed_at FROM trip_views
      WHERE booking_id = ? AND user_id = ? ORDER BY viewed_at DESC LIMIT 20`
  ).bind(bookingId, userId).all().catch(() => ({ results: [] }));
  return results || [];
}

/** The conversation on the trip page, both sides of it, newest first. */
async function tripMessages(env, bookingId, userId) {
  const { results } = await env.DB.prepare(
    `SELECT id, body, read_at, created_at, from_advisor FROM trip_messages
      WHERE booking_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`
  ).bind(bookingId, userId).all().catch(() => ({ results: [] }));
  return results || [];
}

export async function handleCreateBooking(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Kept, because the chase date is a payment row rather than a column here.
  const raw = await readJson(request);
  const { fields, error } = parseBooking(raw);
  if (error) return badRequest(error);
  if (fields.depositCents > 0 && !fields.depositRefundable) return badRequest(DEPOSIT_UNSAID);

  // A new reservation follows the standing agreement, whatever was posted.
  // Accepting a share here would let an advisor set their own by filing the
  // booking with one attached, which is the same hole as editing it after.
  fields.advisorSplitPct = null;

  // An owner booking an advisor's client files it under that advisor. Filed under the owner it took the commission with it and
  // made a second copy of the client. Whose book it lands on is `owner` from here on; `user` is still who is doing it.
  let owner = user;
  let chosen = null;
  if (raw.forClientId) {
    const id = clean(raw.forClientId, 64);
    owner = await db.writerFor(env, user, 'clients', id);
    if (!owner) return notFound('Client not found.');
    if (owner.id !== user.id) {
      if (owner.status !== 'active') return badRequest('That account is not active, so nothing can be filed under it.');
      chosen = await env.DB.prepare('SELECT id, name FROM clients WHERE id = ? AND user_id = ?').bind(id, owner.id).first();
    }
  } else if (raw.forAdvisorId) {
    // An uploaded confirmation says which advisor, not which record: the party may be theirs and the lead new to everybody.
    owner = await db.advisorFor(env, user, clean(raw.forAdvisorId, 64));
    if (!owner) return notFound('Advisor not found.');
  }

  // A group number typed in with no group chosen finds its group.
  if (!fields.groupId && fields.groupNumber) {
    const found = await groupForNumber(env, owner, fields.groupNumber);
    if (found) {
      fields.groupId = found.id;
      if (!fields.groupLabel) fields.groupLabel = found.name;
    }
  }

  // A group has to be one this advisor may sell from.
  if (fields.groupId && !await groupGrant(env, owner.id, fields.groupId)) {
    return badRequest(owner.id === user.id ? 'You cannot sell from that group, or it has been cancelled.'
      : 'The advisor this is filed under cannot sell from that group, or it has been cancelled.');
  }

  // Whether commission has arrived is recorded by the agency, with the money.
  if (fields.commissionStatus === COMMISSION_RECEIVED && !isAdmin(user)) {
    return forbidden(RECEIVED_BY_AGENCY);
  }

  // The client record is created as a side effect of booking, so nobody has
  // to maintain a separate list of people before they can take a reservation.
  // Looked for before it is made, so a middle initial on a confirmation does not become a second person.
  const who = chosen || await db.resolveBookingClient(env, owner.id, fields.clientName,
    { ghlContactId: fields.ghlContactId, separate: raw.separateClient === true });
  fields.clientId = who.id;
  fields.clientName = who.name;
  fields.vendorId = await resolveVendor(env, owner.id, fields.supplier);
  let booking = await db.createBooking(env, owner.id, fields);
  if (raw.cruiseCompete === true && offersCruiseCompete(owner.agency_id)) {
    await db.setCruiseCompete(env, booking.id, owner.id, true);
    booking = await db.getBooking(env, booking.id, owner.id) || booking;
  }
  if (booking.group_id) {
    await applyGroupTerms(env, owner.id, booking.id, booking.group_id, null);
    booking = await db.getBooking(env, booking.id, owner.id) || booking;
  }
  await db.logActivity(env, owner.id, 'booking.create',
    db.byHand(`Added booking for ${booking.client_name}`, user, owner), { id: booking.id, by: db.whoDidIt(user) });
  await fireTrigger(env, tenantFor(env, owner), 'booking.created', {
    bookingId: booking.id,
    contactId: booking.ghl_contact_id || null,
    name: booking.client_name,
    supplier: booking.supplier || '',
    product: booking.product_name || '',
    depart_date: booking.depart_date || '',
    final_payment_due: booking.final_payment_due || '',
  });
  // The standard tasks that follow this kind of trip. Best effort: a template
  // that cannot work out its date is skipped, and a failure here does not cost
  // the reservation, which would be entirely the wrong way round.
  const tasks = await applyTemplates(env, owner, booking);

  // And its payment schedule, if the form carried enough to build one. The
  // reservation form asks for the cost and both dates now, so the commonest
  // booking arrives complete and never needed a second visit to be chased.
  const built = await buildSchedule(env, owner, booking);
  // The chase date is read straight off the body rather than through the
  // field table or the parser, so it needs the check saying so. A typo here
  // does not store a wrong date: it passes null and takes the reminder off,
  // quietly, during a save about something else entirely.
  if (badDate(raw.softPaymentDue)) {
    return badRequest('That chase date is not a real date. Check the year.');
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'softPaymentDue')) {
    await setChaseDate(env, owner, booking, cleanDate(raw.softPaymentDue));
  }

  return json({
    ok: true, booking, tasksMade: tasks.made,
    scheduled: built.created.filter((p) => p.payment_class === 'hard').length,
  }, 201);
}

/**
 * Fill in one or two fields without sending the whole reservation back.
 *
 * An import brings in the skeleton a list can carry: client, vendor, ship,
 * departure, confirmation. Everything that matters afterwards, the trip cost,
 * the commission and the vendor's deadline, has to be typed in. Doing that
 * through the full edit dialog is eighty dialogs, which is the sort of task
 * that never gets finished.
 *
 * Only the fields present in the request are touched. A partial update that
 * quietly blanks what it was not told about is worse than no partial update.
 */
const QUICK_FIELDS = {
  gross: ['gross_cents', (v) => toCents(v)],
  commission: ['commission_cents', (v) => toCents(v)],
  deposit: ['deposit_cents', (v) => toCents(v)],
  // The third entry marks a date and names it for the refusal below. Kept
  // beside the field rather than in a list somewhere else, because a list
  // somewhere else is what falls behind when a field is added.
  departDate: ['depart_date', (v) => cleanDate(v), 'departure date'],
  returnDate: ['return_date', (v) => cleanDate(v), 'return date'],
  depositDue: ['deposit_due', (v) => cleanDate(v), 'deposit due date'],
  finalPaymentDue: ['final_payment_due', (v) => cleanDate(v), 'final payment date'],
  confirmationNumber: ['confirmation_number', (v) => clean(v, 80)],
  cabin: ['cabin', (v) => clean(v, 40)],
  cabinCategory: ['cabin_category', (v) => clean(v, 120)],
  itinerary: ['itinerary', (v) => clean(v, 200)],
  bookingMethod: ['booking_method', (v) => oneOf(v, BOOKING_METHODS)],
  insuranceStatus: ['insurance_status', (v) => oneOf(v, INSURANCE_STATUS)],
  supplier: ['supplier', (v) => clean(v, 120)],
  productName: ['product_name', (v) => clean(v, 160)],
  status: ['status', (v) => oneOf(v, STATUSES)],
  productType: ['product_type', (v) => oneOf(v, PRODUCT_TYPES)],
  commissionStatus: ['commission_status', (v) => oneOf(v, COMMISSION_STATUSES)],
  invoiceNotes: ['invoice_notes', (v) => clean(v, 1000)],
  // A group the agency does not run, and whether the deposit comes back. Beside the rest so a
  // set of reservations can be changed at once by the same route as one.
  groupLabel: ['group_label', (v) => clean(v, 80) || null],
  groupNumber: ['group_number', (v) => clean(v, 60) || null],
  depositRefundable: ['deposit_refundable', (v) => (DEPOSIT_KINDS.includes(v) ? v : null)],
  personal: ['personal', (v) => (v ? 1 : 0)],
  // The group in Group space this reservation is sold from. The word none takes it out of its group.
  groupId: ['group_id', (v) => (String(v) === 'none' ? null : clean(v, 64) || null)],
};

// advisor_split_pct and lead_source used to live here and no longer do.
//
// They decide how a commission divides, and this endpoint is scoped to the
// signed-in advisor, which made the person they pay the person who set them:
// any advisor could POST advisorSplitPct 100 against their own reservation
// and keep the lot, one booking at a time.
//
// Guarding them here was the first attempt and was worse than useless. An
// admin cannot reach an advisor's booking through this endpoint at all -- it
// is scoped by user_id -- and an admin working inside an advisor's account is
// an advisor, so the guard refused them too. The fields ended up settable by
// nobody. They live on handleSetBookingSplit in admin.js now, which is
// reachable by the person actually allowed to decide it.

// What a set of reservations may be changed to at once. Each is applied by the same route one
// reservation is, so every check that route makes (a date that is not a date, a commission
// above the cost, an advisor marking commission received) applies to every one of them.
const BULK_FIELDS = ['status', 'cancelReason', 'groupLabel', 'groupNumber', 'depositRefundable', 'finalPaymentDue',
  'depositDue', 'deposit', 'insuranceStatus', 'groupId'];
const BULK_MAX = 60;

/**
 * Change the same things on several reservations at once.
 *
 * Done one at a time through handleQuickUpdate, and not by one statement over all of them: each
 * reservation has its own owner, its own checks and its own schedule that follows its dates, and a
 * set of rows updated together would skip every one of those. A reservation that cannot be changed
 * is named with the reason and the rest still go through, so one bad row does not undo ten.
 */
export async function handleBulkUpdate(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const body = await readJson(request);
  const ids = [...new Set(Array.isArray(body.ids) ? body.ids.map((x) => clean(x, 64)).filter(Boolean) : [])];
  if (!ids.length) return badRequest('Pick the reservations to change.');
  if (ids.length > BULK_MAX) return badRequest(`Change at most ${BULK_MAX} at a time.`);

  const changes = {};
  for (const key of BULK_FIELDS) {
    if (body.changes && Object.prototype.hasOwnProperty.call(body.changes, key)
        && body.changes[key] !== '' && body.changes[key] !== null && body.changes[key] !== undefined) {
      changes[key] = body.changes[key];
    }
  }
  if (!Object.keys(changes).length) return badRequest('Choose something to change.');

  const results = [];
  for (const id of ids) {
    const one = new Request(request.url, {
      method: 'POST', headers: request.headers, body: JSON.stringify(changes),
    });
    const res = await handleQuickUpdate(one, env, id);
    let error = null;
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      error = detail.error || `Not changed (${res.status}).`;
    }
    results.push({ id, ok: res.ok, error });
  }
  const done = results.filter((r) => r.ok).length;
  await db.logActivity(env, user.id, 'booking.bulk',
    `Changed ${done} reservation${done === 1 ? '' : 's'} at once`, { fields: Object.keys(changes), count: done });
  return json({ ok: true, changed: done, results });
}

export async function handleQuickUpdate(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Reservation not found.');

  const body = await readJson(request);
  // An advisor may cancel their own booked reservation, and only cancel it:
  // anything else sent with it is still a change to a locked reservation.
  const cancelOnly = body.status === 'cancelled' && Object.keys(body).every((k) => k === 'status' || k === 'cancelReason');
  if (!cancelOnly && await db.bookingLocked(env, user, id)) return forbidden(db.LOCKED_MESSAGE);
  const sets = [];
  const binds = [];

  for (const [key, [column, coerce, dateLabel]] of Object.entries(QUICK_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    // A date that was typed and is not a date stops the save, the same as on
    // the full form. cleanDate hands back null for a typo and this writes what
    // it is given, so without this a mistyped year quietly becomes no date at
    // all: worse than the wrong one, because the value that would have told
    // you what it should be has gone.
    if (dateLabel && badDate(body[key])) {
      return badRequest(`That ${dateLabel} is not a real date. Check the year.`);
    }
    sets.push(`${column} = ?`);
    binds.push(coerce(body[key]));
  }
  if (!sets.length) return badRequest('Nothing to change.');

  // A group number typed on its own finds the group, as it does on the full form.
  if (Object.prototype.hasOwnProperty.call(body, 'groupNumber')
    && !Object.prototype.hasOwnProperty.call(body, 'groupId')) {
    const found = await groupForNumber(env, owner, body.groupNumber);
    if (found) {
      sets.push('group_id = ?');
      binds.push(found.id);
      body.groupId = found.id;
    }
  }

  // A group it is moved into has to be one this advisor may sell from: their own, or one the agency
  // has opened to them. A group id is not a permission, and pointing a reservation at somebody else's
  // block would count it in their cabins sold.
  if (Object.prototype.hasOwnProperty.call(body, 'groupId') && body.groupId && String(body.groupId) !== 'none') {
    if (!await groupGrant(env, owner.id, clean(body.groupId, 64))) {
      return badRequest('You cannot sell from that group, or it has been cancelled.');
    }
  }

  const before = await db.getBooking(env, id, owner.id);
  if (!before) return notFound('Reservation not found.');

  // Cancelling says why. The reason is kept with the cancellation and read back on the reservation and in the owner's report.
  const cancelling = oneOf(body.status, STATUSES) === 'cancelled' && before.status !== 'cancelled';
  const cancelReason = db.cleanCancelReason(body.cancelReason);
  if (cancelling && !cancelReason) return badRequest(db.CANCEL_REASON_NEEDED);

  if (Object.prototype.hasOwnProperty.call(body, 'commissionStatus')
    && oneOf(body.commissionStatus, COMMISSION_STATUSES) === COMMISSION_RECEIVED
    && before.commission_status !== COMMISSION_RECEIVED && !isAdmin(user)) {
    return forbidden(RECEIVED_BY_AGENCY);
  }

  // Checked against what will actually be stored rather than what was sent,
  // so a commission typed into a row whose value is already recorded is
  // refused the same way the dialog refuses it.
  const gross = Object.prototype.hasOwnProperty.call(body, 'gross')
    ? toCents(body.gross) : (before.gross_cents || 0);
  const commission = Object.prototype.hasOwnProperty.call(body, 'commission')
    ? toCents(body.commission) : (before.commission_cents || 0);
  if (gross > 0 && commission > gross) {
    return badRequest('Commission cannot exceed the trip cost.');
  }

  const depart = Object.prototype.hasOwnProperty.call(body, 'departDate')
    ? cleanDate(body.departDate) : before.depart_date;
  const back = Object.prototype.hasOwnProperty.call(body, 'returnDate')
    ? cleanDate(body.returnDate) : before.return_date;
  if (depart && back && back < depart) {
    return badRequest('The return date cannot be before the departure date.');
  }

  await env.DB.prepare(
    `UPDATE bookings SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`
  ).bind(...binds, Math.floor(Date.now() / 1000), id, owner.id).run();

  // Into or out of a group, the group's share for outside bookings goes on or comes off.
  if (Object.prototype.hasOwnProperty.call(body, 'groupId')) {
    const placed = await db.getBooking(env, id, owner.id);
    await applyGroupTerms(env, owner.id, id, placed ? placed.group_id : null, before.group_id || null);
  }
  const after = await db.getBooking(env, id, owner.id);
  if (after && cancelling && after.status === 'cancelled') await db.logCancelled(env, user, owner, after, cancelReason);

  // The schedule follows the reservation, the way the headline totals already
  // follow the pricing grid. Moving a vendor deadline and leaving the payment
  // row on the old date is how the reservations list and the payments page
  // came to disagree about the same money.
  const moved = await followBookingDates(env, owner, before, after);

  // Typed beside the vendor's date, so it is written after the rows have
  // followed: setting both at once must land on what was asked for, not on
  // what ten days before the new deadline happens to be.
  // The chase date is read straight off the body rather than through the
  // field table or the parser, so it needs the check saying so. A typo here
  // does not store a wrong date: it passes null and takes the reminder off,
  // quietly, during a save about something else entirely.
  if (badDate(body.softPaymentDue)) {
    return badRequest('That chase date is not a real date. Check the year.');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'softPaymentDue')) {
    await setChaseDate(env, owner, after, cleanDate(body.softPaymentDue));
  }

  // And fills itself in. A reservation with a cost and a date has a schedule
  // whether or not anybody remembered to press a button, which is the step
  // quietly missing from every booking taken in a hurry.
  const built = await buildSchedule(env, owner, after);

  return json({
    ok: true,
    booking: await db.getBooking(env, id, owner.id),
    // Said rather than done silently. A date that moves on its own is helpful
    // once it is announced and alarming until then.
    moved,
    scheduled: built.created.filter((p) => p.payment_class === 'hard').length,
  });
}

export async function handleUpdateBooking(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Booking not found.');
  if (await db.bookingLocked(env, user, id)) return forbidden(db.LOCKED_MESSAGE);

  // Kept, not consumed. The chase date is not a column on this table, so
  // parseBooking has nothing to say about it and it has to be read from what
  // was actually sent.
  const raw = await readJson(request);
  const { fields, error } = parseBooking(raw);
  if (error) return badRequest(error);
  const cancelReason = db.cleanCancelReason(raw.cancelReason);

  // Whatever share the reservation already carries, it keeps. updateBooking
  // writes this column from the parsed fields, so leaving it to the request
  // would let an advisor clear an agreed override simply by saving the page,
  // and let them set one by posting it.
  const before = await db.getBooking(env, id, owner.id);
  if (!before) return notFound('Booking not found.');
  // Cruise Compete changes what the advisor is paid. An advisor may put it on; only an owner may take it off again, or move a
  // company lead onto it, since either would hand back a higher share.
  const wasCompete = before.lead_source === CRUISE_COMPETE;
  const compete = Object.prototype.hasOwnProperty.call(raw, 'cruiseCompete') && offersCruiseCompete(user.agency_id)
    ? Boolean(raw.cruiseCompete) : wasCompete;
  if (compete !== wasCompete && !isAdmin(user)) {
    if (wasCompete) return forbidden('Only an owner can take Cruise Compete off a reservation.');
    if (before.lead_source === COMPANY_LEAD) return forbidden('The agency gave you this lead. Ask the owner to change where it came from.');
  }
  if (fields.status === 'cancelled' && before.status !== 'cancelled' && !cancelReason) return badRequest(db.CANCEL_REASON_NEEDED);
  fields.advisorSplitPct = before.advisor_split_pct === null
    || before.advisor_split_pct === undefined ? null : Number(before.advisor_split_pct);

  // And every other field this request did not mention. See KEEP_IF_ABSENT:
  // the status fix that used to sit here on its own was one instance of it,
  // and the trip total and the commission were two more that nothing had
  // noticed yet.
  keepWhatWasNotSent(fields, raw, before);
  // A group number newly typed, with no group chosen, finds its group, and takes the reservation into its count.
  if (!fields.groupId && fields.groupNumber && fields.groupNumber !== before.group_number) {
    const found = await groupForNumber(env, owner, fields.groupNumber);
    if (found) {
      fields.groupId = found.id;
      if (!fields.groupLabel) fields.groupLabel = found.name;
    }
  }
  if (fields.groupId && fields.groupId !== before.group_id
    && !await groupGrant(env, owner.id, fields.groupId)) {
    return badRequest('You cannot sell from that group, or it has been cancelled.');
  }
  if (fields.depositCents > 0 && !fields.depositRefundable) return badRequest(DEPOSIT_UNSAID);
  // Saving the page back with a status it already had is fine; moving a trip to
  // received is the agency recording money, and an advisor does not.
  if (fields.commissionStatus === COMMISSION_RECEIVED
    && before.commission_status !== COMMISSION_RECEIVED && !isAdmin(user)) {
    return forbidden(RECEIVED_BY_AGENCY);
  }

  // Only a changed name is looked for again. Uploading a confirmation onto a reservation changes it, to the confirmation's spelling.
  const who = await db.resolveBookingClient(env, owner.id, fields.clientName,
    { ghlContactId: fields.ghlContactId, separate: fields.clientName === before.client_name || raw.separateClient === true });
  fields.clientId = who.id;
  fields.clientName = who.name;
  fields.vendorId = await resolveVendor(env, owner.id, fields.supplier);
  const booking = await db.updateBooking(env, id, owner.id, fields);
  if (compete !== wasCompete) {
    await db.setCruiseCompete(env, id, owner.id, compete);
    booking.lead_source = compete ? CRUISE_COMPETE : 'personal';
  }
  if (!booking) return notFound('Booking not found.');
  if ((booking.group_id || null) !== (before.group_id || null)) {
    await applyGroupTerms(env, owner.id, id, booking.group_id || null, before.group_id || null);
  }
  await db.logActivity(env, owner.id, 'booking.update',
    db.byHand(`Updated booking for ${booking.client_name}`, user, owner), { id });
  if (before.status !== 'cancelled' && booking.status === 'cancelled') await db.logCancelled(env, user, owner, booking, cancelReason);

  // The same two rules the quick save follows, so editing a date on the full
  // form and editing it on the money block cannot end up doing different things.
  const moved = await followBookingDates(env, owner, before, booking);
  // The chase date is read straight off the body rather than through the
  // field table or the parser, so it needs the check saying so. A typo here
  // does not store a wrong date: it passes null and takes the reminder off,
  // quietly, during a save about something else entirely.
  if (badDate(raw.softPaymentDue)) {
    return badRequest('That chase date is not a real date. Check the year.');
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'softPaymentDue')) {
    await setChaseDate(env, owner, booking, cleanDate(raw.softPaymentDue));
  }
  const built = await buildSchedule(env, owner, booking);

  return json({
    ok: true, booking, moved,
    scheduled: built.created.filter((p) => p.payment_class === 'hard').length,
  });
}

/**
 * Records that somebody rang them after the trip.
 *
 * A date, not a tick, because "have they been rung" and "when" are different
 * questions and only the second one tells you whether it is worth ringing
 * again. Sent as false to undo, which is what happens when the wrong row was
 * clicked, and that is more common than a client un-travelling.
 */
export async function handleWelcomed(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Reservation not found.');

  const booking = await db.getBooking(env, id, owner.id);
  if (!booking) return notFound('Reservation not found.');

  const body = await readJson(request);
  // Seconds, like every other timestamp in this database. A Date.now() here
  // would read as fifty thousand years from now to anything that compared it,
  // and the page would say the client was rung some time in the year 57000.
  const done = body.welcomed === false ? null : now();

  await env.DB.prepare(
    'UPDATE bookings SET welcomed_at = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(done, now(), id, owner.id).run();

  await db.logActivity(env, owner.id, 'booking.welcomed',
    db.byHand(done ? `Rang ${booking.client_name} after their trip`
                   : `Cleared the welcome home note for ${booking.client_name}`, user, owner),
    { bookingId: id });
  return json({ ok: true, welcomedAt: done });
}

export async function handleDeleteBooking(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // An administrator's act, not an advisor's.
  //
  // Cancelling keeps the record and is what almost every "this trip is not
  // happening" actually means: the deposit that was taken, the penalty the
  // vendor charged, the commission owed anyway, and the fact that this client
  // cancelled once are all worth keeping. Deleting says it never existed.
  //
  // Checked here rather than by hiding the button, because a hidden button is
  // still a control and this endpoint was reachable by any advisor who owned
  // the reservation.
  if (user.role !== 'admin') {
    return forbidden('Only an administrator can delete a reservation. '
      + 'Set its status to cancelled instead, which keeps the money and the '
      + 'history against the client.');
  }

  // Whose record this is: see db.writerFor. An administrator reaches their own
  // agency's reservations and no further.
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Booking not found.');

  // Read before deleting: the payments go with the reservation, and with them
  // any record of which credits they spent.
  const spent = await env.DB.prepare(
    `SELECT DISTINCT credit_id FROM booking_payments
      WHERE booking_id = ? AND user_id = ? AND credit_id IS NOT NULL`
  ).bind(id, owner.id).all().catch(() => ({ results: [] }));

  // The files before the rows that name them, which is the order
  // handleDeleteDocument uses one document at a time and for the same reason.
  // Best effort on each: an object already gone, or a bucket not bound on this
  // deployment, is not a reason to leave the reservation standing.
  if (env.DOCS) {
    const files = await env.DB.prepare(
      'SELECT object_key FROM documents WHERE booking_id = ? AND user_id = ?'
    ).bind(id, owner.id).all().catch(() => ({ results: [] }));
    for (const f of files.results || []) {
      if (f.object_key) await env.DOCS.delete(f.object_key).catch(() => null);
    }
  }

  const removed = await db.deleteBooking(env, id, owner.id);
  if (!removed) return notFound('Booking not found.');

  // A credit spent on a trip that no longer exists was spent on nothing, so it
  // goes back to the client. Released after the delete, so the check for
  // another payment still spending it sees only the payments that survived.
  for (const row of spent.results || []) {
    await releaseCredit(env, owner.id, row.credit_id, null);
  }
  // And nothing keeps pointing at a reservation that has gone.
  await env.DB.prepare(
    'UPDATE client_credits SET booking_id = NULL, updated_at = ? WHERE booking_id = ? AND user_id = ?'
    // Seconds, like every other timestamp. This wrote milliseconds, which
    // sorts and compares as a date ~55,000 years from now.
  ).bind(now(), id, owner.id).run();

  await db.logActivity(env, owner.id, 'booking.delete',
    db.byHand('Deleted a booking', user, owner), { id });
  return json({ ok: true });
}
