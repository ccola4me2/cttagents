// Dashboard and reporting.
//
// Every number here comes from D1. It used to blend in a live pipeline from a
// CRM sub-account; that CRM is gone, and the reservation board answers the same
// question from the book of business rather than from a copy of it.
//
// A panel that cannot be built is named in `failed` rather than left blank, so
// an empty panel means there is nothing to do and not that something broke.

import { json, now } from './util.js';
import { owedByAdvisor, paidByAdvisor } from './payouts.js';
import { COMMISSION_RECEIVED, NO_COMMISSION } from './split.js';
import { statusShown } from './paydates.js';
import { tenantFor } from './tenant.js';
import { requireUser, isAdmin } from './auth.js';
import * as db from './db.js';
import { dayInZone, zoneOfUser } from './eventzone.js';
import { readLayout, PANELS } from './prefs.js';
import { dueLeads } from './tasks.js';
import { dueAppointments, zoneOf } from './appointments.js';
import { listTasks } from './tasks.js';
import { documentWatch, upcomingBirthdays, birthdaysBetween } from './travellers.js';
import { listGroups } from './groups.js';
import { listCredits } from './credits.js';
import { migrationHint } from './schema-drift.js';
import { goalProgress } from './goals.js';
import { BUCKETS } from './commissions.js';
import { SOFT_DAYS } from './payments.js';
import { agencyEventsBetween } from './agencyevents.js';

function isoDay(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

/** Money for a notice, written the way the screen around it writes money. */
function dollars(cents) {
  return `$${(Number(cents || 0) / 100).toLocaleString('en-US',
    { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A dashboard panel that fails without taking the screen with it.
 *
 * Isolating each panel is right: one broken query should not blank a page that
 * answers a dozen questions. Doing it silently is not, because an empty panel
 * and a panel that could not load look identical, and the empty one reads as
 * "nothing to do today". The names of the ones that failed go back with the
 * payload so the page can say so.
 */
/**
 * One panel, and what to say when it will not build.
 *
 * A panel that breaks leaves the rest of the dashboard standing, which is
 * right: one bad query should not take down the screen somebody opens first
 * thing every morning.
 *
 * What was wrong with it, though, is that the reason went to the console and
 * the advisor got "could not be built". Every other page in the portal names
 * the migration to run when a column is missing, because a correct query
 * against a stale database looks exactly like a bug in the code. This one made
 * the person holding the screen do that reasoning themselves.
 */
async function panel(failed, name, work, fallback) {
  try {
    return await work;
  } catch (e) {
    console.error('dashboard panel', name, e);
    const hint = migrationHint(e && e.message);
    failed.push(hint ? { name, hint } : { name });
    return fallback;
  }
}

/**
 * The reservation board, counted.
 *
 * Open is everything still being worked: away and home are outcomes rather
 * than opportunities, and leaving them in would make the pipeline look
 * healthier every time somebody came back from a trip.
 *
 * Closing is deliberately narrow. Won is what has been booked, lost is what
 * was cancelled, and a quote nobody answered is neither: counting silence as
 * a loss makes the rate look decisive when it is only unknown, so it is shown
 * beside the rate and left out of it.
 */
async function pipelineSummary(env, scope, today) {
  const cards = await db.reservationPipeline(env, scope, today);
  const OPEN = new Set(['inquiry', 'quote_sent', 'deposit_due', 'deposit_paid',
    'final_due', 'final_paid']);
  const open = cards.filter((c) => OPEN.has(c.stageId));

  const stages = db.RESERVATION_STAGES
    .filter((st) => OPEN.has(st.id))
    .map((st) => ({ id: st.id, name: st.name,
      count: open.filter((c) => c.stageId === st.id).length }))
    .filter((st) => st.count);

  const year = isoDay(-365);
  const closed = await db.closedSince(env, scope, year).catch(() => null);

  return {
    openCount: open.length,
    openValue: open.reduce((n, c) => n + (c.monetaryValue || 0), 0),
    stages,
    closed,
  };
}

/**
 * The short list a new advisor works down in their first week. Each step is true or not from what is on their books,
 * so nothing has to be ticked by hand, and the panel disappears by itself once the last one is done.
 */
async function setupFor(env, user) {
  const count = (sql, ...binds) => env.DB.prepare(sql).bind(...binds).first().then((r) => (r && r.n) || 0).catch(() => 0);
  const [clients, bookings, quotes, forwarded] = await Promise.all([
    count('SELECT COUNT(*) AS n FROM clients WHERE user_id = ?', user.id),
    count('SELECT COUNT(*) AS n FROM bookings WHERE user_id = ?', user.id),
    count('SELECT COUNT(*) AS n FROM bookings WHERE user_id = ? AND quote_sent_at IS NOT NULL', user.id),
    count("SELECT COUNT(*) AS n FROM activity_log WHERE user_id = ? AND kind IN ('inbox.received', 'inbox.autocreated', 'inbox.imported')", user.id),
  ]);
  const steps = [
    { key: 'client', label: 'Add your first client', hint: 'A name is enough to start', href: '/app/clients', done: clients > 0 },
    { key: 'reservation', label: 'Make your first reservation', hint: 'Import a confirmation and it fills itself in', href: '/app/import', done: bookings > 0 },
    { key: 'forward', label: 'Forward a confirmation to your own address', hint: 'Your address is on the Import page. Forward the email and the reservation is made for you', href: '/app/import', done: forwarded > 0 },
    { key: 'quote', label: 'Send a quote', hint: 'Open a reservation and press Send quote', href: '/app/reservations', done: quotes > 0 },
    { key: 'phone', label: 'Add your phone number', hint: 'Your clients see it on their trip page', href: '/app/settings', done: Boolean(user.phone) },
  ];
  if (isAdmin(user) && user.agency_id) {
    const row = await env.DB.prepare('SELECT trip_emails_since FROM agencies WHERE id = ?').bind(user.agency_id).first().catch(() => null);
    steps.push({ key: 'emails', label: 'Switch on the automatic client emails', hint: 'Booked, payment reminders, documents, check-in, bon voyage and welcome home',
      href: '/admin/client-emails', done: Boolean(row && row.trip_emails_since) });
  }
  return { steps, done: steps.every((s) => s.done), finished: steps.filter((s) => s.done).length };
}

export async function handleDashboard(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const today = isoDay(0);

  const scope = db.scopeFor(env, user, request);

  // Filled in by panel() as it goes, and returned with the payload.
  const failed = [];

  const [stats, payStats, payments, activity, recentAdded, recentModified,
         upcoming, traveling, returned] = await Promise.all([
    db.bookingStats(env, scope),
    // Two windows, because the two dates ask different questions. Hard dates
    // look out a fortnight: that is what could cancel shortly. Soft dates look
    // out a week, because a reminder is only useful while there is still time
    // to act on it. Neither is sixty days, which catches so much that the
    // number stops reading as urgent. The Deadlines panel below still lists
    // sixty, because a list is a horizon and a headline is not.
    db.paymentStats(env, scope, { today, soonThrough: isoDay(14), softThrough: isoDay(7) }),
    db.upcomingPayments(env, scope, isoDay(60)),
    db.recentActivity(env, scope, 8),
    db.recentReservations(env, scope, { by: 'added' }),
    db.recentReservations(env, scope, { by: 'modified' }),
    db.currentReservations(env, scope, { view: 'upcoming', today }),
    db.currentReservations(env, scope, { view: 'traveling', today }),
    db.currentReservations(env, scope, { view: 'returned', today }),
  ]);

  // The CRM pipeline widget is gone with the CRM. The dashboard still has the
  // reservation board, which is the same question answered from the book of
  // business rather than from a copy of it.

  return json({
    user: { name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email },
    stats,
    payStats,
    upcomingPayments: payments,
    activity,
    reservations: { added: recentAdded, modified: recentModified },
    current: { upcoming, traveling, returned },
    today,
    // How far ahead of a vendor deadline this portal chases, so the screen can
    // say it rather than carry its own copy of the number. It was written into
    // the dashboard as "a week", and stayed a week after the rule became ten
    // days, which is the kind of sentence nothing can catch.
    softDays: SOFT_DAYS,
    scope: db.scopeLabel(scope, user),
    advisors: await db.advisorOptions(env, user),
    layout: await readLayout(env, user.id),
    panels: PANELS,
    // Always the reader's own: a checklist for somebody else's first week is not the reader's to work down.
    setup: await panel(failed, 'start', setupFor(env, user), null),
    notices: await noticesFor(env, user, scope),
    trend: await db.productionByMonth(env, scope, isoDay(-365)),
    // The next twelve months, not the last: what you are selling is a
    // forward looking question, and departures are in the future.
    byType: await db.productionBreakdown(env, scope, isoDay(0), 'type'),
    byVendor: await db.productionBreakdown(env, scope, isoDay(0), 'vendor'),
    tasks: await panel(failed, 'tasks', listTasks(env, scope, { state: 'open', limit: 25 }), []),
    // The other two things that are due on a day. They joined the sidebar
    // drawer and the morning email and not this, so the card on the dashboard
    // said nothing needed you while a follow-up was a day late.
    leads: await panel(failed, 'tasks',
      dueLeads(env, scope, { today, until: isoDay(7) }), []),
    appointments: await panel(failed, 'tasks',
      dueAppointments(env, scope, { until: isoDay(7), zone: zoneOf(env, user) }), []),
    // What the CRM widget used to show, from the board that replaced it. The
    // stage is worked out from the reservation rather than dragged, so this
    // cannot drift from the book of business the way a copy did.
    pipeline: await panel(failed, 'deals', pipelineSummary(env, scope, today), null),
    groups: await panel(failed, 'groups', listGroups(env, scope, { status: 'open', limit: 12 }), []),
    rebook: await panel(failed, 'rebook', db.rebookCandidates(env, scope, { today, limit: 12 }), []),
    // Quotes nobody has answered, and quotes nobody has sent. Neither shows up
    // in production, on the to do list, or anywhere else on this screen.
    quotes: await panel(failed, 'quotes', db.quoteFollowUps(env, scope, { limit: 12 }), []),
    // A date of birth collected on every traveller and shown nowhere is a
    // field an advisor fills in for nothing.
    birthdays: await panel(failed, 'birthdays', upcomingBirthdays(env, scope, { today }), []),
    // Back from a trip and not yet rung. The one contact in the whole arc that
    // nothing goes wrong when you skip, which is why it gets skipped.
    welcome: await panel(failed, 'welcome', db.welcomeHomeCandidates(env, scope, { today }), []),
    // Trips where nobody has asked about insurance. Declined is a different
    // fact from not asked, and the difference is the advisor's position if
    // something goes wrong.
    insurance: await panel(failed, 'insurance', db.insuranceExposure(env, scope, { today }), []),
    pinned: await panel(failed, 'pinned', db.listClients(env, scope, { pinnedOnly: true, limit: 12 }), []),
    // The host agency's own scorecard, advisor by advisor. Scoped like
    // everything else, so an advisor reading it sees one row and an owner
    // sees the team.
    associates: await panel(failed, 'associates', db.associateStats(env, scope, {
      agencyId: user.agency_id, yearStart: `${today.slice(0, 4)}-01-01`, today,
    }), []),
    // Always the reader's own target, whatever scope the rest of the screen
    // is showing. A target you did not set is not your target.
    goal: await panel(failed, 'goal',
      goalProgress(env, user, db.selfScope(user), Number(today.slice(0, 4)), today), null),
    commission: await panel(failed, 'commission', commissionSummary(env, scope, today), null),
    credits: await panel(failed, 'credits', listCredits(env, scope, { state: 'open', limit: 25 }), []),
    // The rule that decides whether somebody gets on the plane, applied to
    // every upcoming trip rather than only to the one you happen to have open.
    documents: await panel(failed, 'documents', documentWatch(env, scope, { today }), []),
    // Which panels could not be built. An empty list is the normal answer; a
    // name in it means that panel is blank because it broke, not because
    // there is nothing to do.
    failed,
  });
}

/**
 * A month of everything with a date on it.
 *
 * Its own endpoint rather than part of the dashboard payload, because moving
 * between months should fetch one month rather than the whole dashboard again.
 */
export async function handleMonth(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const url = new URL(request.url);
  const raw = url.searchParams.get('month') || '';
  // yyyy-mm or today's month. Anything else is a typo, not a request.
  const month = /^\d{4}-\d{2}$/.test(raw) ? raw : isoDay(0).slice(0, 7);
  const [y, m] = month.split('-').map(Number);
  const from = `${month}-01`;
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

  const scope = db.scopeFor(env, user, request);
  const events = await db.calendarMonth(env, scope, { from, to });

  // What the agency has arranged: trainings, webinars, meetings. Everybody's, so the advisor picker does not narrow them, and
  // each is read in this person's own time zone. A cancelled one is left off the dashboard, the same as its list.
  const shared = await agencyEventsBetween(env, user, from, to).catch(() => []);
  for (const e of shared) {
    if (e.cancelledAt) continue;
    events.push({
      date: e.onDate, kind: 'agency', at: e.startTime, title: e.title,
      detail: [e.kindLabel, e.vendor].filter(Boolean).join(' · '), href: `/app/calendar?open=${encodeURIComponent(e.id)}&on=${e.onDate}`,
    });
  }
  // Birthdays, which the full calendar shows and this did not: a date that comes round, worked out for the month rather than selected.
  // Last within a day, after everything that has a time.
  const birthdays = await birthdaysBetween(env, scope, { from, to }).catch(() => []);
  for (const b of birthdays) {
    events.push({
      date: b.on, kind: 'birthday',
      title: `${b.name}${b.turning ? ` turns ${b.turning}` : "'s birthday"}`,
      detail: '', href: b.clientId ? `/app/client?id=${encodeURIComponent(b.clientId)}` : '/app/clients',
    });
  }
  // Within a day: what has a time first, then what has none, and birthdays after those.
  const order = (e) => e.date + (e.at || (e.kind === 'birthday' ? '99:99z' : '99:99'));
  events.sort((a, b) => (order(a) < order(b) ? -1 : 1));

  // The month used to end with the CRM calendar's appointments merged in.
  // There is no calendar now, and everything above is the portal's own.

  return json({
    month, from, to, today: isoDay(0),
    events,
    scope: db.scopeLabel(scope, user),
  });
}


export async function handleProduction(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const url = new URL(request.url);
  const months = Math.min(Math.max(Number(url.searchParams.get('months')) || 12, 1), 36);

  // Two dates beat a number of months back from today, which can only answer
  // "the last year" and never "June". Either may be given on its own: a from
  // with no to runs to the end of the book, which is how you ask what is
  // still ahead.
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
  let from = day(url.searchParams.get('from'));
  let to = day(url.searchParams.get('to'));
  // Entered the wrong way round is a slip, not a request for nothing.
  if (from && to && from > to) [from, to] = [to, from];

  const by = url.searchParams.get('by') === 'week' ? 'week' : 'month';
  const since = from || isoDay(-months * 31);
  const until = to;
  // Off unless asked for. An advisor's own holiday earns real commission and
  // is real production, and it is also not the client selling a target is
  // usually about, so the report shows one view at a time and names which.
  const includePersonal = url.searchParams.get('personal') === '1';

  const scope = db.scopeFor(env, user, request);

  const [byMonth, stats, cashflow, payStats, byAdvisor,
         clientCounts, paidOut, stillOwed] = await Promise.all([
    db.productionByMonth(env, scope, since, { includePersonal, until, by }),
    db.bookingStats(env, scope),
    db.paymentsByMonth(env, scope, since, { until, by }),
    db.paymentStats(env, scope, { today: isoDay(0), soonThrough: isoDay(30), urgentThrough: isoDay(14) }),
    // An owner's combined report is only useful if it breaks down. An advisor
    // sees a one row version of this, which is their own line.
    db.productionByAdvisor(env, scope, since, { includePersonal, until }),
    // The book each of them is working, and the two sides of paying them.
    // Separate queries rather than more subselects on the production one:
    // clients and payouts are not reservations, and joining them in would
    // multiply the rows they are summed from.
    db.clientCountsByAdvisor(env, scope, `${new Date().getUTCFullYear()}-01-01`),
    paidByAdvisor(env, scope),
    owedByAdvisor(env, scope),
  ]);

  // One row per advisor, whichever of the four a figure came from.
  const byId = (rows) => new Map((rows || []).map((r) => [r.user_id, r]));
  const books = byId(clientCounts);
  const paid = byId(paidOut);
  const owed = byId(stillOwed);
  // What the agency keeps is for an owner. An advisor's row carries their own half.
  if (!(isAdmin(user) && !user.acting_as)) {
    for (const row of byAdvisor) delete row.agency_share_cents;
  }
  for (const row of byAdvisor) {
    const b = books.get(row.user_id) || {};
    row.clients = b.clients || 0;
    row.new_clients = b.new_clients || 0;
    row.paid_out_cents = (paid.get(row.user_id) || {}).paid_cents || 0;
    row.last_paid_on = (paid.get(row.user_id) || {}).last_paid_on || null;
    row.due_cents = (owed.get(row.user_id) || {}).due_cents || 0;
  }

  // Collection rate: of everything that has already fallen due, how much has
  // actually been posted. A low number here is the early warning that a
  // booking is about to be cancelled by its supplier.
  const dueSoFar = (payStats.postedCents || 0) + (payStats.pastDueCents || 0);
  const collectionRate = dueSoFar > 0
    ? Math.round((payStats.postedCents / dueSoFar) * 1000) / 10
    : null;

  const today = isoDay(0);
  const [comparison, mix] = await Promise.all([
    db.salesComparison(env, scope, today, { includePersonal }),
    db.salesMix(env, scope, { from: `${today.slice(0, 4)}-01-01`, to: today, includePersonal }),
  ]);

  // Each vendor's totals for this sailing year and the next, in the reader's own calendar.
  const vendorZone = zoneOfUser(env, user) || 'America/New_York';
  // A vendor counts a level by the agency, so an owner's vendor cards show the whole agency whoever the picker is on.
  // An advisor's are their own: visibilityScope never widens for them.
  const vendorScope = db.visibilityScope(env, user);
  const vendors = await db.productionByVendorYears(env, vendorScope, {
    today: dayInZone(vendorZone, 0), zone: vendorZone, includePersonal });

  const purchase = await db.productionByVendorPurchase(env, vendorScope, {
    today: dayInZone(vendorZone, 0), zone: vendorZone, includePersonal });

  const fare = await db.cruiseFareByVendorYears(env, vendorScope, {
    today: dayInZone(vendorZone, 0), zone: vendorZone, includePersonal });

  const farePurchase = await db.cruiseFareByVendorPurchase(env, vendorScope, {
    today: dayInZone(vendorZone, 0), zone: vendorZone, includePersonal });

  return json({
    months, since, byMonth, vendors, purchase, fare, farePurchase, vendorsAll: vendorScope.all, stats, cashflow, payments: payStats, collectionRate,
    // What was actually asked for, so the screen can say it rather than
    // keeping its own copy of the range and drifting from it.
    from: since, to: until, by, custom: Boolean(from || to),
    comparison, mix, today,
    byAdvisor,
    scope: db.scopeLabel(scope, user),
    advisors: await db.advisorOptions(env, user),
  });
}

/**
 * Things that need a person to do something.
 *
 * The rule for what belongs here: a notice must be actionable and specific.
 * "Nothing is wrong" is not a notice, and neither is a number you can already
 * read off the panel above. Everything here either blocks work or is quietly
 * costing money, and each one links to the screen where it gets fixed.
 *
 * A failed automation is the reason this panel exists. Until now a run that
 * failed for good was visible only if you happened to open the Automations
 * screen and notice a red count, which meant a revoked API key could go unseen
 * for a week while follow ups silently stopped going out.
 */
/**
 * Details of the advisor's own that a client sees, and that are not filled in.
 *
 * Every one of these lives on the advisor's record, shows on a quote, an
 * itinerary and a statement, and is editable by the advisor at /app/settings.
 * Blank, each is left off rather than guessed at, which is the right behaviour
 * and also a silent one: the quote goes out looking finished and the client
 * simply has no number to ring.
 *
 * A form nobody is sent to is a form nobody fills in, so this says so on the
 * screen they open every morning instead of waiting for a client to notice.
 *
 * One notice naming all of them rather than one each. This is the advisor's own
 * housekeeping and it must not push a passed vendor deadline down the list.
 */
function profileGap(user) {
  const missing = [];
  if (!(user.first_name || user.last_name)) missing.push('your name');
  if (!user.phone) missing.push('your phone number');
  // Florida, California, Washington and Hawaii require this on a client
  // document, which is why its absence is a warning and a missing phone is not.
  if (!user.seller_of_travel) missing.push('your seller of travel registration');
  if (!missing.length) return null;

  const list = missing.length === 1
    ? missing[0]
    : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;

  return {
    tone: user.seller_of_travel ? 'info' : 'warn',
    title: `A client reading what you send does not see ${list}`,
    // Not "your quote" any more. The same record signs the invoice and the
    // footer of a payment reminder, which is the message that tells somebody a
    // booking may be cancelled, and a number to ring is worth most there.
    detail: 'Everything a client needs to reach you comes off your own record: the proposal, '
      + 'the invoice, and the foot of a payment reminder. What is blank is left off rather '
      + 'than guessed at.',
    href: '/app/settings', label: 'Fill them in',
  };
}

async function noticesFor(env, user, scope) {
  const out = [];
  const isOwner = user.role === 'admin';

  const scoped = db.scopeWhere(scope, 'b.user_id');
  const [failed, pending, undated, unscheduled, pastDue] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS n, MAX(r.last_error) AS last_error
         FROM automation_runs r JOIN automations a ON a.id = r.automation_id
        WHERE a.agency_id = ? AND r.status = 'failed'
          AND r.updated_at > ?`
    ).bind(tenantFor(env, user), now() - 7 * 86400).first().catch(() => null),

    isOwner
      ? env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").first().catch(() => null)
      : Promise.resolve(null),

    // A booked trip with no vendor deadline recorded is the quiet one. Nothing
    // will warn anybody, because there is no date to warn about.
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM bookings b
        WHERE ${scoped.sql} AND b.status = 'booked' AND b.final_payment_due IS NULL`
    ).bind(...scoped.binds).first().catch(() => null),

    // The quieter one. A date is recorded, so nothing here complains, but the
    // trip cost sits on no payment row at all: not posted as taken, not due on
    // any date. The reservation page has named this number for a long time,
    // under the words "Nothing will chase what is not on the schedule", and it
    // was true one reservation at a time. Nobody opens every reservation to
    // find the two with an empty schedule.
    //
    // Hard rows only, paid or not. A soft row is this portal's reminder to
    // chase the same money, so counting it would hide a real gap.
    env.DB.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(gap), 0) AS cents FROM (
         SELECT COALESCE(b.gross_cents, 0) - COALESCE((
                  SELECT SUM(p.amount_cents) FROM booking_payments p
                   WHERE p.booking_id = b.id AND p.payment_class = 'hard'), 0) AS gap
           FROM bookings b
          WHERE ${scoped.sql} AND b.status = 'booked'
            AND COALESCE(b.gross_cents, 0) > 0
            -- A trip that has already left is not waiting on a schedule.
            AND COALESCE(b.depart_date, '9999-12-31') >= ?
       ) WHERE gap > 0`
    ).bind(...scoped.binds, isoDay(0)).first().catch(() => null),

    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM booking_payments p
        WHERE ${db.scopeWhere(scope, 'p.user_id').sql}
          AND p.paid_date IS NULL AND p.payment_class = 'hard'
          AND p.due_date IS NOT NULL AND p.due_date < ?
          AND NOT EXISTS (SELECT 1 FROM bookings x
                WHERE x.id = p.booking_id AND x.user_id = p.user_id AND x.status = 'cancelled')`
    ).bind(...db.scopeWhere(scope, 'p.user_id').binds, isoDay(0)).first().catch(() => null),
  ]);

  // A background job that failed on its last run. Nobody reads a Worker's log, and several of these now write to
  // clients, so an owner is told here rather than by the silence of something not arriving. It clears by itself the
  // first time the job runs cleanly.
  if (isOwner) {
    // Advisors the agency has paid this year and holds no W-9 for: the form it will need in January.
    const noW9 = await env.DB.prepare(
      `SELECT COUNT(DISTINCT p.user_id) AS n FROM advisor_payouts p
         LEFT JOIN advisor_tax t ON t.user_id = p.user_id
        WHERE p.user_id IN (SELECT id FROM users WHERE agency_id = ?)
          AND substr(COALESCE(p.paid_on, ''), 1, 4) = ? AND (t.w9_on IS NULL OR t.w9_on = '')`
    ).bind(user.agency_id, isoDay(0).slice(0, 4)).first().catch(() => null);
    if (noW9 && noW9.n) {
      out.push({
        tone: 'warn',
        title: noW9.n + (noW9.n === 1 ? ' advisor has' : ' advisors have') + ' been paid this year with no W-9 on file',
        detail: 'You will need it to report what they were paid in January. It takes a minute to record where it is.',
        href: '/admin/tax', label: 'Open Tax and 1099',
      });
    }
    // Client emails held for the owner to read, when the agency has asked to read them first.
    const heldN = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM trip_emails te
        WHERE te.status = 'held' AND te.user_id IN (SELECT id FROM users WHERE agency_id = ?)`
    ).bind(user.agency_id).first().catch(() => null);
    if (heldN && heldN.n) {
      out.push({
        tone: 'warn',
        title: heldN.n + (heldN.n === 1 ? ' client email is' : ' client emails are') + ' waiting for you to read',
        detail: 'You asked to read each one before it goes. Nothing is sent to the client until you press Send.',
        href: '/admin/client-emails', label: 'Read them',
      });
    }
    // Confirmations forwarded by email that were turned away in the last week. A bounce goes to the sender and nowhere else, so
    // without this an owner hears about it only when somebody complains.
    const bounced = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM activity_log a
        WHERE a.kind = 'inbox.rejected' AND a.created_at > ?
          AND a.user_id IN (SELECT id FROM users WHERE agency_id = ?)`
    ).bind(now() - 7 * 86400, user.agency_id).first().catch(() => null);
    if (bounced && bounced.n) {
      out.push({
        tone: 'warn',
        title: bounced.n + (bounced.n === 1 ? ' forwarded confirmation was' : ' forwarded confirmations were') + ' turned away this week',
        detail: 'The sender was told why. Common causes: a picture of a page with no text, or the wrong address. Ask them to drop it on the Import page instead.',
        href: '/admin/', label: 'Open the health check',
      });
    }
    const failing = await env.DB.prepare(
      `SELECT name, last_error FROM cron_jobs WHERE last_error IS NOT NULL AND last_run_at > ?
        ORDER BY last_run_at DESC LIMIT 5`
    ).bind(now() - 3600).all().catch(() => ({ results: [] }));
    const rows = failing.results || [];
    if (rows.length) {
      out.push({
        tone: 'urgent',
        title: (rows.length === 1 ? 'A background job is failing: ' : 'Background jobs are failing: ') + rows.map((r) => r.name).join(', '),
        detail: String(rows[0].last_error || '').slice(0, 160) || 'Open the health check to see why.',
        href: '/admin/', label: 'Open the health check',
      });
    }
  }

  // People who asked and have not been answered. The board has always shown them, and nobody opens a board to be
  // told they are behind, so this says so where everybody looks first.
  const fresh = db.scopeWhere(scope, 'c.user_id');
  const unanswered = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM clients c
      WHERE ${fresh.sql}
        -- Every new form lead is given a hello step for the next day, so a date does not mean somebody has been dealt
        -- with. Stage is what says that: New has not been answered, whatever date it carries.
        AND (c.lead_stage = 'new'
          OR (c.lead_stage = 'contacted' AND c.lead_next_step_on IS NOT NULL AND c.lead_next_step_on <= ?))
        -- A free guide or deal alert signup is a reader, not somebody who asked to be rung.
        AND COALESCE(c.source, '') NOT LIKE '%free guide%' AND COALESCE(c.source, '') NOT LIKE '%deal alerts%'
        AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.client_id = c.id AND b.status IN ('booked', 'travelled'))`
  ).bind(...fresh.binds, isoDay(0)).first().catch(() => null);
  if (unanswered && unanswered.n) {
    out.push({
      tone: 'warn',
      title: `${unanswered.n} lead${unanswered.n === 1 ? '' : 's'} waiting on you`,
      detail: 'New ones who asked and have not heard back, and ones due a follow-up. It takes a minute each, with the note already written.',
      href: '/app/leads?run=1', label: 'Answer them now',
    });
  }

  if (pastDue && pastDue.n) {
    out.push({
      tone: 'urgent',
      title: `${pastDue.n} vendor deadline${pastDue.n === 1 ? '' : 's'} passed`,
      detail: 'Confirm with the vendor whether the reservation still stands.',
      href: '/app/payments', label: 'Open payments',
    });
  }

  if (failed && failed.n) {
    out.push({
      tone: 'urgent',
      title: `${failed.n} automation run${failed.n === 1 ? '' : 's'} failed this week`,
      detail: failed.last_error || 'Open the automation to see why.',
      href: '/app/automations', label: 'Open automations',
    });
  }

  const releasing = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM travel_groups g
      WHERE ${db.scopeWhere(scope, 'g.user_id').sql} AND g.status = 'open'
        AND g.option_date IS NOT NULL AND g.option_date <= ?
        AND g.cabins_held > (SELECT COUNT(*) FROM bookings b
                              WHERE b.group_id = g.id AND b.status IN ('quoted','booked','travelled'))`
  ).bind(...db.scopeWhere(scope, 'g.user_id').binds, isoDay(21)).first().catch(() => null);

  if (releasing && releasing.n) {
    out.push({
      tone: 'warn',
      title: `${releasing.n} group${releasing.n === 1 ? '' : 's'} releasing unsold space within three weeks`,
      detail: 'Cabins you have not sold go back to the vendor on the option date.',
      href: '/app/groups', label: 'Open group space',
    });
  }

  const lapsing = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM client_credits c
      WHERE ${db.scopeWhere(scope, 'c.user_id').sql} AND c.used_on IS NULL
        AND c.expires_on IS NOT NULL AND c.expires_on <= ? AND c.expires_on >= ?`
  ).bind(...db.scopeWhere(scope, 'c.user_id').binds, isoDay(90), isoDay(0))
   .first().catch(() => null);

  if (lapsing && lapsing.n) {
    out.push({
      tone: 'warn',
      title: `${lapsing.n} client credit${lapsing.n === 1 ? '' : 's'} expiring within 90 days`,
      detail: 'Money your clients have already paid, which the vendor keeps if nobody uses it.',
      href: '/app/credits', label: 'Open credits',
    });
  }

  const staleCommission = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(b.commission_cents), 0) AS cents FROM bookings b
      WHERE ${db.scopeWhere(scope, 'b.user_id').sql}
        AND b.status IN ('booked','travelled')
        -- Not in and not exempt. 'none' is a trip that never earns, and
        -- chasing it forever is what that status exists to stop.
        AND ${statusShown('b', scope.hideAfter)} NOT IN ('${COMMISSION_RECEIVED}', '${NO_COMMISSION}')
        AND b.commission_cents > 0
        AND COALESCE(b.return_date, b.depart_date) IS NOT NULL
        AND COALESCE(b.return_date, b.depart_date) < ?`
  ).bind(...db.scopeWhere(scope, 'b.user_id').binds, isoDay(-90)).first().catch(() => null);

  if (staleCommission && staleCommission.n) {
    out.push({
      tone: 'urgent',
      title: `Commission unpaid on ${staleCommission.n} trip${staleCommission.n === 1 ? '' : 's'} home over 90 days`,
      detail: 'Money the agency has earned and not been paid. Vendors do not chase themselves.',
      href: '/app/commissions', label: 'Open commission',
    });
  }

  if (unscheduled && unscheduled.n) {
    const cents = Number(unscheduled.cents || 0);
    out.push({
      tone: 'warn',
      title: `${unscheduled.n} booked trip${unscheduled.n === 1 ? '' : 's'} with money on no payment schedule`,
      // The amount, because the count alone reads like paperwork. It is the
      // money nothing in this portal is watching. Whole dollars stay clean, the
      // same rule every other figure on the dashboard is written by.
      detail: `${dollars(cents)} of trip cost that is neither posted as taken nor `
        + 'due on any date. Nothing chases what is not on the schedule.',
      href: '/app/complete', label: 'Build the schedules',
    });
  }

  if (undated && undated.n) {
    out.push({
      tone: 'warn',
      title: `${undated.n} booked trip${undated.n === 1 ? '' : 's'} with no final payment date`,
      detail: 'Nothing can warn you about a deadline that was never recorded.',
      // Fill in the gaps, not the full reservation list. It is the screen
      // built for this exact question: the trips missing a date, with the date
      // typed straight into the row. Sending somebody to a list of everything
      // makes them find the ones this notice already counted.
      href: '/app/complete', label: 'Fill in the gaps',
    });
  }

  if (pending && pending.n) {
    out.push({
      tone: 'info',
      title: `${pending.n} advisor${pending.n === 1 ? '' : 's'} waiting for approval`,
      detail: 'They cannot sign in until someone approves them.',
      href: '/admin/', label: 'Review',
    });
  }

  if (isOwner && !env.RESEND_API_KEY) {
    out.push({
      tone: 'warn',
      title: 'Email is not configured',
      // Everything that stops, not a sample of it. The list used to end at
      // automations, which reads as "some background thing is off" rather than
      // "no client will hear from this portal about a payment".
      detail: 'Nothing can be emailed until RESEND_API_KEY is set on the Worker: not advisor '
        + 'invites or password resets, not payment reminders to clients, not quotes or '
        + 'statements, and not automations. A message waiting to go out stays queued rather '
        + 'than failing, so nothing is lost in the meantime.',
      // The admin page, not Settings. The key is a Worker secret and is not on
      // any page of the portal, so Settings was sending whoever read this to
      // the one screen that cannot help. Admin at least says whether Resend
      // accepts the key and whether the sending domain is verified.
      href: '/admin/', label: 'Check email',
    });
  }

  // The supplier specials list was updated in the last week. Said to everybody in the agency; the page
  // itself says what is new, and a browser that has already looked is not told again (see the dashboard).
  if (user.agency_id) {
    const latest = await env.DB.prepare(
      `SELECT id, created_at FROM supplier_special_lists
        WHERE agency_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`
    ).bind(user.agency_id, now() - 7 * 86400).first().catch(() => null);
    if (latest) {
      out.push({
        tone: 'info', key: `specials:${latest.id}`,
        title: 'The supplier specials have been updated',
        detail: 'There are new offers to look at, with their links.',
        href: '/app/supplier-specials', label: 'See the specials',
      });
    }
  }

  // Last, deliberately. A vendor deadline that has passed matters more than
  // an advisor's own phone number, and this one never goes away on its own.
  const gap = profileGap(user);
  if (gap) out.push(gap);

  return out;
}

/**
 * The commission panel's figures, without the row by row detail the page
 * needs. Aged from the return date, because commission is earned when the
 * client travels rather than when they book.
 */
async function commissionSummary(env, scope, today) {
  const scoped = db.scopeWhere(scope, 'b.user_id');
  const { results } = await env.DB.prepare(
    `SELECT b.supplier, b.commission_cents,
            COALESCE(b.return_date, b.depart_date) AS back
       FROM bookings b
      WHERE ${scoped.sql} AND b.status IN ('booked','travelled')
        AND ${statusShown('b', scope.hideAfter)} NOT IN ('${COMMISSION_RECEIVED}', '${NO_COMMISSION}')
        AND b.commission_cents > 0
      LIMIT 1000`
  ).bind(...scoped.binds).all();

  const ageing = Object.fromEntries(BUCKETS.map((b) => [b.key, { cents: 0, count: 0 }]));
  const vendors = {};
  let owed = 0;
  let claimable = 0;

  for (const r of results || []) {
    const days = r.back
      ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${r.back}T00:00:00Z`)) / 86400000)
      : null;
    const key = days === null || days < 0 ? 'travelling'
      : days <= 30 ? 'd30' : days <= 60 ? 'd60' : days <= 90 ? 'd90' : 'older';
    ageing[key].cents += r.commission_cents || 0;
    ageing[key].count += 1;
    owed += r.commission_cents || 0;
    if (key !== 'travelling') claimable += r.commission_cents || 0;

    const vendor = r.supplier || 'Unrecorded vendor';
    vendors[vendor] = vendors[vendor] || { vendor, cents: 0, count: 0 };
    vendors[vendor].cents += r.commission_cents || 0;
    vendors[vendor].count += 1;
  }

  return {
    owedCents: owed,
    claimableCents: claimable,
    ageing,
    buckets: BUCKETS,
    byVendor: Object.values(vendors).sort((a, b) => b.cents - a.cents),
  };
}
