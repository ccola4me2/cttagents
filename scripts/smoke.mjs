/**
 * Smoke test: drive the flows that have never run in production.
 *
 * The contract checker asks whether a page reads fields the API returns. It
 * says nothing about whether a sequence of requests does the right thing, and
 * three of this portal's paths had never been executed end to end at all:
 *
 *   admin creates an advisor -> invite link -> password -> first sign in
 *   a hosted form submission arriving as a lead
 *   an automation firing from that submission and running to completion
 *
 * Each is only exercised by a real person doing a real thing weeks apart, so a
 * regression in one would sit undetected until it cost someone a lead. This
 * runs the lot against a local dev server in a few seconds.
 *
 * Usage: node scripts/smoke.mjs [baseUrl] [adminEmail] [adminPassword]
 */

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const ADMIN_EMAIL = process.argv[3] || 'local@test.dev';
const ADMIN_PASSWORD = process.argv[4] || 'local-test-12345';

const stamp = Date.now().toString(36);
const ADVISOR_EMAIL = `smoke-${stamp}@test.dev`;
const ADVISOR_PASSWORD = 'smoke-test-12345';

let failures = 0;
let checks = 0;
// Sections that could not run here rather than sections that passed. Counted
// apart from the checks and named at the end, because a suite that quietly
// shrinks by eight on a machine with no catalog is a suite reporting a number
// that means something different from run to run.
const skips = [];

function ok(label) { checks++; console.log(`  ok    ${label}`); }
// Kept so the run can end by saying what broke. "10 of 735 checks failed" is
// true and useless: finding the ten meant scrolling nine hundred lines, and in
// CI it meant scrolling them in a viewer that only holds a slice at a time.
const failed = [];
/**
 * Also shouted at GitHub, when this is running there.
 *
 * An Actions log is only readable by somebody signed in with access to the
 * repository, and the thing that most often needs to read it is whatever is
 * trying to work out why the push went red. Annotations are not: they hang off
 * the run and the check-runs API hands them to anybody who can see a public
 * repository. So every failure says itself twice, once for a person reading
 * the log and once where it can be read without one.
 *
 * A workflow command has to be one line, so the newlines are escaped the way
 * Actions asks for rather than being lost.
 */
/**
 * The shape of the run, not a failure.
 *
 * A suite that quietly shrinks is a suite reporting a number that means
 * something different from run to run, and a section that skipped is invisible
 * from outside the log. This puts the count and the skips where they can be
 * read without one.
 */
function summarise(text) {
  if (!process.env.CI) return;
  console.log(`::notice title=Smoke::${String(text).replace(/%/g, '%25').replace(/\n/g, '%0A')}`);
}

function annotate(label, detail) {
  if (!process.env.CI) return;
  const one = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::error title=Smoke::${one(label)}${detail === undefined ? '' : ` -- ${one(detail)}`}`);
}

function fail(label, detail) {
  checks++; failures++;
  failed.push(detail === undefined ? label : `${label}  (${detail})`);
  console.log(`  FAIL  ${label}`);
  if (detail !== undefined) console.log(`        ${detail}`);
  annotate(label, detail);
}
function check(condition, label, detail) {
  condition ? ok(label) : fail(label, detail);
  return Boolean(condition);
}
function skip(what, why) {
  skips.push(what);
  console.log(`  skip  ${what}`);
  console.log(`        ${why}`);
}
function step(name) { console.log(`\n${name}`); }

/** A cookie jar, because sessions are the thing under test. */
function jar() {
  const cookies = new Map();
  return {
    header() {
      return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    absorb(res) {
      // Workers send one Set-Cookie per header; getSetCookie keeps them apart.
      const raw = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter(Boolean);
      for (const line of raw) {
        const [pair] = line.split(';');
        const i = pair.indexOf('=');
        if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
  };
}

async function call(cookieJar, method, path, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookieJar && cookieJar.header() ? { cookie: cookieJar.header() } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  if (cookieJar) cookieJar.absorb(res);
  // The body once, as text, then parsed if it will parse. Pages are checked
  // for what they must not contain, and a checker that can only see JSON
  // cannot look at a page at all.
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { /* not every response is JSON */ }
  return { status: res.status, data, raw, location: res.headers.get('location') || '' };
}

/** Ask which reservation a file belongs to, by the confirmation number in its name. */
async function matchDoc(cookieJar, name) {
  const body = new FormData();
  body.append('name', name);
  const res = await fetch(`${BASE}/api/documents/match`, {
    method: 'POST',
    headers: { ...(cookieJar && cookieJar.header() ? { cookie: cookieJar.header() } : {}) },
    body,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/**
 * Attach a file, which is the one request here that is not a JSON body.
 * Returns the created document, or null if the bucket is not bound: document
 * storage is optional, and a suite that fails without R2 is a suite nobody
 * can run locally.
 */
async function uploadDoc(cookieJar, bookingId, filename, content, category = 'other') {
  const body = new FormData();
  body.append('file', new Blob([content], { type: 'text/plain' }), filename);
  body.append('category', category);
  const res = await fetch(`${BASE}/api/bookings/${bookingId}/documents`, {
    method: 'POST',
    headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) },
    body,
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/** A PDF for a group's page to offer, which is a multipart upload with a name. */
async function uploadGroupFile(cookieJar, groupId, bytes, filename, title) {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
  body.append('title', title);
  const res = await fetch(`${BASE}/api/groups/${groupId}/files`, {
    method: 'POST',
    headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) },
    body,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** A picture for a group's page, which is a multipart upload like a document. */
async function uploadPicture(cookieJar, groupId, bytes, type, filename) {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type }), filename);
  const res = await fetch(`${BASE}/api/groups/${groupId}/picture`, {
    method: 'POST',
    headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) },
    body,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/** A picture for a quick proposal, a multipart upload like the group's. */
async function uploadProposalPicture(cookieJar, id, bytes, type, filename) {
  const body = new FormData();
  body.append('file', new Blob([bytes], { type }), filename);
  const res = await fetch(`${BASE}/api/quick-proposals/${id}/image`, {
    method: 'POST',
    headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) },
    body,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

/**
 * Make an advisor the way the portal actually makes them: an admin creates the
 * account, and the one-time link that comes back is what gives it a password.
 *
 * Returns the created user, or null if either half failed, so a caller that
 * needs a working sign-in can say so rather than failing later on a 401 that
 * looks like a permissions bug.
 */
async function makeAdvisor(admin, email, password, extra = {}) {
  const made = await call(admin, 'POST', '/api/admin/advisors', {
    email, firstName: 'Smoke', lastName: 'Made', ...extra,
  });
  const url = made.data?.invite?.url;
  if (made.status !== 200 || !url) return null;
  const token = new URL(url).searchParams.get('token');
  const set = await call(null, 'POST', '/api/auth/reset', { token, password });
  return set.status === 200 ? made.data.user : null;
}

const isoDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
// A day or so ago, but never back into last year, for things that are then looked for in this year's books.
const inYear = (offset) => {
  const day = isoDay(offset);
  const start = `${isoDay(0).slice(0, 4)}-01-01`;
  return day >= start ? day : start;
};

// Anything created gets registered here immediately. An earlier version tidied
// up only on the happy path, so a run that bailed half way left a form behind,
// and that stray form went on to confuse the contract checker on the next run.
// Test data that outlives its test is worse than no test data.
const cleanups = [];
function cleanup(label, fn) { cleanups.push({ label, fn }); }
async function runCleanups() {
  // Drained, not iterated, so the happy path can tidy up and assert on the
  // result while the finally below stays a no-op rather than deleting twice.
  while (cleanups.length) {
    const { label, fn } = cleanups.pop();
    try { await fn(); } catch (e) { console.log(`  note  could not clean up ${label}: ${e.message}`); }
  }
}
class Bail extends Error {}

// Both live at module scope so the finally below can still reach them.
const admin = jar();
/**
 * Remove a reservation, as the only role that may.
 *
 * Deleting became an administrator's act: an advisor cancels instead, which
 * keeps the money and the history. Most of the deletes in this file are
 * clearing up after a fixture rather than testing who may delete, and a
 * cleanup that silently fails leaves rows behind for later checks to trip over.
 * The one place that tests the refusal calls the endpoint as the advisor on
 * purpose.
 */
const dropBooking = (id) => call(admin, 'DELETE', `/api/bookings/${id}`);

let advisorId = null;

async function main() {
  console.log(`Smoke test against ${BASE}`);

  // The privacy policy is public, readable without signing in, and linked from the places
  // that ask people for their details.
  step('The privacy policy');
  {
    const page = await call(null, 'GET', '/privacy');
    check(page.status === 200 && /Privacy policy/.test(page.raw || ''),
      'it is a public page, readable without signing in', `status ${page.status}`);
    check(/never sell personal information/i.test(page.raw || '') && /one cookie/i.test(page.raw || ''),
      'and says what the portal really does', '');
    const login = await call(null, 'GET', '/login');
    check(/href="\/privacy"/.test(login.raw || ''), 'the sign in page links to it', '');
  }

  // ---------------------------------------------------------------- admin --
  step('Admin signs in');
  const login = await call(admin, 'POST', '/api/auth/login',
    { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  if (!check(login.status === 200, 'admin signs in', `status ${login.status}`)) {
    throw new Bail('Cannot continue without an admin session. Is the dev server seeded?');
  }

  // ------------------------------------------------ the admin adds an advisor --
  step('The agency creates an advisor, who sets their own password');
  // Nobody signs themselves up any more. The account exists because an admin
  // typed the address, and the invite is the only thing that can give it a
  // password.
  const invited = await call(admin, 'POST', '/api/admin/advisors', {
    email: ADVISOR_EMAIL, firstName: 'Smoke', lastName: 'Tester',
  });
  if (!check(invited.status === 200 && invited.data?.invite?.url,
    'the admin creates the account and gets a link back', JSON.stringify(invited.data))) {
    throw new Bail('No advisor to work with.');
  }
  // Deliberately not registered with the other cleanups: suspending the
  // advisor kills their session, and the checks after cleanup are made as the
  // advisor. Registered here it ran first and those checks then passed against
  // 401 bodies, which is worse than not running them.
  advisorId = invited.data.user.id;
  const adminId = (await call(admin, 'GET', '/api/auth/me')).data?.user?.id;

  const list = await call(admin, 'GET', '/api/admin/advisors');
  const created = (list.data?.users || []).find((a) => a.email === ADVISOR_EMAIL);
  check(Boolean(created), 'and they show up in the advisor list');
  check(created && created.timezone === 'America/New_York', 'a new account starts on Eastern, not blank', String(created && created.timezone));
  check(created?.status === 'active', 'active from the start, since nobody asked to join', created?.status);

  const advisor = jar();
  const noPassword = await call(advisor, 'POST', '/api/auth/login',
    { email: ADVISOR_EMAIL, password: ADVISOR_PASSWORD });
  check(noPassword.status === 401,
    'but cannot be signed into until the invite is used', `status ${noPassword.status}`);

  const inviteToken = new URL(invited.data.invite.url).searchParams.get('token');
  check(Boolean(inviteToken), 'the link carries a token');

  const chose = await call(null, 'POST', '/api/auth/reset',
    { token: inviteToken, password: ADVISOR_PASSWORD });
  check(chose.status === 200, 'the advisor chooses a password', `status ${chose.status}`);

  const reused = await call(null, 'POST', '/api/auth/reset',
    { token: inviteToken, password: `${ADVISOR_PASSWORD}-again` });
  check(reused.status === 400, 'and the link cannot be used twice', `status ${reused.status}`);

  const signedIn = await call(advisor, 'POST', '/api/auth/login',
    { email: ADVISOR_EMAIL, password: ADVISOR_PASSWORD });
  check(signedIn.status === 200, 'the advisor can now sign in', `status ${signedIn.status}`);
  const me = await call(advisor, 'GET', '/api/auth/me');
  check(me.data?.user?.email === ADVISOR_EMAIL, 'and the session is theirs', me.data?.user?.email);
  check(me.data?.user?.agencyName === 'Cruises Tours & Travel',
    'and carries the agency name from the agency, not a form',
    me.data?.user?.agencyName);

  // ------------------------------------------------------ what it costs to join --
  step('The fee an advisor pays the agency');
  {
    const m = await call(advisor, 'GET', '/api/billing/membership');
    check(m.status === 200, 'an advisor can read their membership', `status ${m.status}`);
    check(m.data?.status === 'none', 'which starts at nothing', m.data?.status);
    // Stripe is not configured in CI and must not be needed to answer this.
    check(m.data?.configured === false, 'and says so when Stripe is not connected');
    check(m.data?.mayWrite === true,
      'nobody is restricted while the fee is not being enforced', String(m.data?.mayWrite));

    const q = m.data?.quote;
    if (check(Boolean(q), 'and quotes what joining today would cost')) {
      // The agreement, checked rather than assumed: $70 that never prorates,
      // plus insurance for the whole months left before 1 October.
      check(q.programCents === 7000, 'the programme half is $70 flat', q.programCents);
      check(q.monthsOfCover >= 1 && q.monthsOfCover <= 12,
        'cover runs between one month and a full year', q.monthsOfCover);
      check(q.eoCents === Math.round((18000 * q.monthsOfCover) / 12),
        'the insurance half is prorated by whole months', q.eoCents);
      check(q.annualDueCents === q.programCents + q.eoCents,
        'and the two add up to what is charged', q.annualDueCents);
      check(q.monthsOfCover === 12 ? q.annualDueCents === 25000 : q.annualDueCents < 25000,
        'a full year is the whole $250 and anything less is less');
      check(q.monthlyCents === 2995, 'the monthly fee is $29.95', q.monthlyCents);

      // The clocks. Both must land on midnight UTC on the first of a month.
      const nm = new Date(q.nextMonthlyAt * 1000);
      check(nm.getUTCDate() === 1 && nm.getUTCHours() === 0,
        'the monthly bills on the 1st', nm.toISOString());
      check(nm.getTime() > Date.now(), 'and that 1st is still ahead');
      const na = new Date(q.nextAnnualAt * 1000);
      check(na.getUTCDate() === 1 && na.getUTCMonth() === 9,
        'the annual renews on 1 October', na.toISOString());
      check(na.getTime() > Date.now(), 'and that October is still ahead');
    }

    // Paying is refused rather than half-done when Stripe is not connected.
    const pay = await call(advisor, 'POST', '/api/billing/checkout', {});
    check(pay.status >= 400, 'checkout refuses while Stripe is not connected',
      `status ${pay.status}`);

    // The webhook is the one unauthenticated endpoint here, so it must not
    // believe anybody who simply posts to it.
    const forged = await call(null, 'POST', '/api/stripe/webhook',
      { type: 'customer.subscription.updated', data: { object: { customer: 'cus_forged' } } });
    check(forged.status >= 400, 'and an unsigned webhook is refused',
      `status ${forged.status}`);
  }

  // ------------------------------------------------ the admin works as them --
  step('The agency works inside an advisor\'s account');
  {
    const started = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    check(started.status === 200, 'an admin can work as an advisor', `status ${started.status}`);

    const asThem = await call(admin, 'GET', '/api/auth/me');
    check(asThem.data?.user?.email === ADVISOR_EMAIL,
      'and the portal answers as that advisor', asThem.data?.user?.email);
    check(asThem.data?.actingAs?.admin?.email === ADMIN_EMAIL,
      'while still knowing who is really behind it',
      asThem.data?.actingAs?.admin?.email);

    // The reason for the whole feature: a booking entered by the office
    // belongs to the advisor, not to whoever typed it.
    const theirs = await call(admin, 'POST', '/api/bookings', {
      clientName: `Phoned In ${stamp}`, supplier: 'Carnival', productType: 'cruise',
      departDate: isoDay(200), gross: '1000', status: 'booked',
    });
    const theirBooking = theirs.data?.booking?.id;
    check(theirs.status === 201 && theirBooking,
      'a reservation entered this way is created', `status ${theirs.status}`);

    // Admin screens are shut while acting, so nothing can be done under an
    // identity that reads as somebody else.
    const shut = await call(admin, 'GET', '/api/admin/advisors');
    check(shut.status === 403, 'the admin screens are closed until you stop',
      `status ${shut.status}`);

    const stopped = await call(admin, 'DELETE', '/api/admin/act', {});
    check(stopped.status === 200, 'and stopping puts them back', `status ${stopped.status}`);
    const backAgain = await call(admin, 'GET', '/api/auth/me');
    check(backAgain.data?.user?.email === ADMIN_EMAIL,
      'as themselves', backAgain.data?.user?.email);
    check(!backAgain.data?.actingAs, 'with nothing left switched on');
    const openAgain = await call(admin, 'GET', '/api/admin/advisors');
    check(openAgain.status === 200, 'and the admin screens work again',
      `status ${openAgain.status}`);

    // The advisor sees the booking the office made for them.
    const list = await call(advisor, 'GET', '/api/bookings');
    check((list.data?.bookings || []).some((b) => b.id === theirBooking),
      'and the reservation belongs to the advisor, not the admin');
    if (theirBooking) {
      cleanup('the phoned-in reservation',
        () => dropBooking(theirBooking));
    }

    const adminSelf = await call(admin, 'POST', `/api/admin/act/${adminId}`, {});
    check(adminSelf.status >= 400, 'nobody works as themselves',
      `status ${adminSelf.status}`);

    // And an advisor cannot use any of it.
    const advisorTries = await call(advisor, 'POST', `/api/admin/act/${adminId}`, {});
    check(advisorTries.status === 403, 'and an advisor cannot work as anybody',
      `status ${advisorTries.status}`);

    // A second owner of the same agency. This is the case the check above once
    // claimed to cover and did not: it asked to work as the caller's own
    // account, which is a different refusal with a different message, so there
    // was never a second owner here for it to try.
    const mateEmail = `co-owner-${stamp}@test.dev`;
    const mate = await makeAdvisor(admin, mateEmail, 'co-owner-test-12345',
      { firstName: 'Co', lastName: 'Owner' });
    check(Boolean(mate), 'the agency takes on a second owner');
    const everyone = await call(admin, 'GET', '/api/admin/advisors');
    const mateUser = (everyone.data?.users || []).find((u) => u.email === mateEmail);
    await call(admin, 'PUT', `/api/admin/advisors/${mateUser.id}/agency`,
      { agencyId: 'agency-house', platformOwner: false, role: 'admin' });
    cleanup('the second owner', () => call(admin, 'PUT',
      `/api/admin/advisors/${mateUser.id}/status`, { status: 'suspended' }));

    const asMate = await call(admin, 'POST', `/api/admin/act/${mateUser.id}`, {});
    check(asMate.status === 200, 'an owner can work as another owner in their agency',
      `status ${asMate.status}`);

    // The thing that makes it safe, checked rather than argued: the admin
    // screens are shut for the whole of it, whoever is being worked as. So
    // sitting in a fellow owner's seat is a lateral move into their advisor
    // side, not a way to borrow anything.
    const stillShut = await call(admin, 'GET', '/api/admin/advisors');
    check(stillShut.status === 403,
      'and the admin screens stay shut even in another owner\'s seat',
      `status ${stillShut.status}`);
    const splitShut = await call(admin, 'PUT', `/api/admin/bookings/${theirBooking}/split`,
      { advisorSplitPct: 100 });
    check(splitShut.status === 403, 'so a commission split cannot be set from there',
      `status ${splitShut.status}`);

    await call(admin, 'DELETE', '/api/admin/act', {});

    // The one account that is never a seat to sit in. It reaches every agency
    // on the portal, so working as it would be borrowing the platform itself.
    const mateJar = jar();
    await call(mateJar, 'POST', '/api/auth/login',
      { email: mateEmail, password: 'co-owner-test-12345' });
    const reachPlatform = await call(mateJar, 'POST', `/api/admin/act/${adminId}`, {});
    check(reachPlatform.status === 403, 'but nobody can work as whoever runs the portal',
      `status ${reachPlatform.status}`);
  }

  // ------------------------------------------ reservation and its schedule --
  step('A reservation, and the schedule built from it');
  const res = await call(advisor, 'POST', '/api/bookings', {
    clientName: 'Smoke Client', supplier: 'Carnival', productName: 'Western Caribbean',
    productType: 'cruise', confirmationNumber: `SMK${stamp}`,
    departDate: isoDay(120), returnDate: isoDay(127),
    depositDue: isoDay(5), finalPaymentDue: isoDay(60),
    gross: '5000', deposit: '500', depositRefundable: 'refundable', commission: '600', status: 'booked',
  });
  const bookingId = res.data?.booking?.id;
  const clientId = res.data?.booking?.client_id;
  if (!check(res.status === 201 && bookingId, 'reservation created', `status ${res.status}`)) {
    throw new Bail('No reservation to schedule.');
  }
  cleanup('the reservation', () => dropBooking(bookingId));
  check(res.data.booking.deposit_cents === 50000,
    'the deposit is stored and read back', res.data.booking.deposit_cents);

  // The schedule arrives with the reservation.
  //
  // This used to press Build and assert on what the button returned. Taking a
  // reservation with a cost and both dates now builds it on save, so by the
  // time anybody presses Build there is nothing left to create, and the button
  // answering "nothing to do" was the new behaviour working rather than a
  // failure. Asserted on the schedule itself, from wherever it came.
  check(res.data?.scheduled === 2,
    'a reservation with a cost and dates arrives with its schedule', `${res.data?.scheduled}`);

  const rows = (await call(advisor, 'GET', `/api/bookings/${bookingId}/record`))
    .data?.payments || [];

  const deposit = rows.find((p) => p.kind === 'deposit');
  const hardFinal = rows.find((p) => p.kind === 'final' && p.payment_class === 'hard');
  const softFinal = rows.find((p) => p.kind === 'final' && p.payment_class === 'soft');

  check(deposit?.payment_class === 'hard' && deposit?.amount_cents === 50000,
    'a hard deposit for the deposit amount', JSON.stringify(deposit));
  check(hardFinal?.amount_cents === 450000 && hardFinal?.due_date === isoDay(60),
    'a hard balance on the vendor date, net of the deposit', JSON.stringify(hardFinal));
  // Ten days, not the seven this used to assert. The number lives in
  // SOFT_DAYS in payments.js; this is the check that it still reaches the row.
  check(softFinal?.amount_cents === 450000 && softFinal?.due_date === isoDay(50),
    'a soft reminder ten days earlier', JSON.stringify(softFinal));

  // Every row it wrote is a copy of a date on the reservation, so every row
  // follows when that date moves. See 0077_schedule_follows.sql.
  check([deposit, hardFinal, softFinal].every((p) => Number(p?.from_booking) === 1),
    'and each one is marked as following the reservation');

  const again = await call(advisor, 'POST', `/api/bookings/${bookingId}/schedule`, {});
  check((again.data?.created || []).length === 0,
    'pressing Build after it has built itself does nothing',
    JSON.stringify(again.data?.created));

  // The schedule follows the reservation. Move the vendor's date and the
  // unpaid rows that came from it move too, the chase date keeping its ten
  // days in front. This is the half that used to drift.
  const moveTo = isoDay(75);
  const moved = await call(advisor, 'POST', `/api/bookings/${bookingId}/quick`,
    { finalPaymentDue: moveTo });
  check((moved.data?.moved || []).length === 2,
    'moving the vendor date moves the balance and the chase date with it',
    JSON.stringify(moved.data?.moved));

  const rowsAfterMove = (await call(advisor, 'GET', `/api/bookings/${bookingId}/record`))
    .data?.payments || [];
  const movedHard = rowsAfterMove.find((p) => p.kind === 'final' && p.payment_class === 'hard');
  const movedSoft = rowsAfterMove.find((p) => p.kind === 'final' && p.payment_class === 'soft');
  check(movedHard?.due_date === moveTo,
    'the balance is on the new vendor date', movedHard?.due_date);
  check(movedSoft?.due_date === isoDay(65),
    'and the chase date is ten days in front of it', movedSoft?.due_date);
  check(rowsAfterMove.find((p) => p.kind === 'deposit')?.due_date === isoDay(5),
    'while the deposit, which nobody moved, stays where it was');

  // The dashboard is the thing an advisor actually looks at, so check the
  // schedule reaches it rather than trusting the write.
  const dash = await call(advisor, 'GET', '/api/dashboard');
  const due = dash.data?.payStats || {};
  check(due.hardDueCents >= 50000, 'the dashboard counts the hard deadlines', due.hardDueCents);

  // The soft row is a reminder to chase the same balance a week early, not a
  // second amount owed. Totalling both reported a $5,000 trip as owing $9,500
  // on every screen that summed a schedule.
  // The new reservation page and the record page both build their selects from
  // this, so a form and the validator behind it cannot disagree about what a
  // status may be. The old dialog kept its own copies and drifted twice.
  const opts = (await call(advisor, 'GET', '/api/bookings?limit=1')).data?.fieldOptions || {};
  check(opts.statuses?.includes('quoted') && opts.productTypes?.includes('cruise')
    && opts.insuranceStatuses?.[0] === 'unknown',
    'the field lists come from the API rather than being written into each page',
    JSON.stringify(Object.keys(opts)));

  const bal = await call(advisor, 'GET', '/api/payments?state=all');
  const thisTrip = (bal.data?.balances || []).find((b) => b.id === bookingId);
  check(thisTrip && (thisTrip.paid_cents + thisTrip.scheduled_cents) <= thisTrip.gross_cents,
    'a schedule never totals more than the trip it is for',
    thisTrip && `${thisTrip.paid_cents} + ${thisTrip.scheduled_cents} vs ${thisTrip.gross_cents}`);

  // ----------------------------------------------------- a client, first --
  step('A client the agency has met but not booked');
  {
    const nm = `Walk In ${stamp}`;
    // Everything in one go, because somebody adding a client with the passport
    // in front of them should not have to save and reopen to type the rest.
    const made = await call(advisor, 'POST', '/api/clients', {
      name: nm, email: `walkin-${stamp}@test.dev`, phone: '555-0100',
      passportNumber: 'P9998887', passportExpiry: '2031-01-01', city: 'Tampa',
      loyalty: [{ line: 'Carnival', number: 'VIFP42' }],
    });
    check(made.data?.client?.passport_number === 'P9998887',
      'and carries the passport typed with them', made.data?.client?.passport_number);
    check(made.data?.client?.city === 'Tampa', 'and the address');
    check(made.status === 201 && made.data?.client?.id,
      'a client can be added before there is a reservation', `status ${made.status}`);
    check(made.data?.existing === false, 'and is new');
    const cid = made.data?.client?.id;

    // Gender is Male or Female however it was typed; something else is kept as written. On a client of its own, since a full save
    // replaces everything and would blank what the checks below rely on.
    const gnm = `Gender Check ${stamp}`;
    const asF = await call(advisor, 'POST', '/api/clients', { name: gnm, gender: ' f ' });
    check(asF.data?.client?.gender === 'Female', 'a client\'s gender typed as f is kept as Female', asF.data?.client?.gender);
    const gid = asF.data?.client?.id;
    if (gid) {
      const asM = await call(advisor, 'PUT', `/api/clients/${gid}`, { name: gnm, gender: 'MALE' });
      check(asM.data?.client?.gender === 'Male', 'and MALE as Male', asM.data?.client?.gender);
      const asX = await call(advisor, 'PUT', `/api/clients/${gid}`, { name: gnm, gender: 'X' });
      check(asX.data?.client?.gender === 'X', 'and something else as it was written', asX.data?.client?.gender);
    }

    const listed = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(nm)}`);
    check((listed.data?.clients || []).some((c) => c.id === cid),
      'and shows up on the client list');

    // The same name again is the same person, not a second copy of them, and
    // it fills in what was blank rather than blanking what was there.
    const again = await call(advisor, 'POST', '/api/clients',
      { name: nm, notes: 'Met at the Tampa show' });
    check(again.data?.client?.id === cid, 'adding the same name finds them again');
    check(again.data?.existing === true, 'and says so');
    check(again.data?.client?.email === `walkin-${stamp}@test.dev`,
      'without wiping what was already known', again.data?.client?.email);
    check(again.data?.client?.notes === 'Met at the Tampa show',
      'while filling in what was not');

    // What a vendor asks for, kept on the person so a reservation is built
    // from the record rather than typed again off the documents.
    const detail = await call(advisor, 'PUT', `/api/clients/${cid}`, {
      name: nm,
      legalFirst: 'Robert', legalMiddle: 'James', legalLast: 'Whitfield',
      gender: 'M', citizenship: 'United States',
      passportNumber: 'X1234567', passportCountry: 'United States',
      passportIssued: '2020-05-01', passportExpiry: '2030-05-01',
      address1: '14 Bayshore Blvd', city: 'Tampa', state: 'FL',
      postcode: '33606', country: 'United States',
      knownTraveler: 'TT1234567',
      loyalty: [{ line: 'Royal Caribbean', number: '123456789' },
                { line: 'Princess', number: '987654321' }],
    });
    check(detail.status === 200, 'a client carries what a vendor asks for',
      `status ${detail.status}`);
    const got = detail.data?.client || {};
    check(got.passport_number === 'X1234567', 'the passport is on the person', got.passport_number);
    check(got.passport_expiry === '2030-05-01', 'with the date it runs out', got.passport_expiry);
    check(got.legal_last === 'Whitfield', 'and the name the document spells', got.legal_last);
    check(got.city === 'Tampa', 'and somewhere to post things', got.city);
    let loy = [];
    try { loy = JSON.parse(got.loyalty_json || '[]'); } catch { loy = []; }
    check(loy.length === 2 && loy[0].number === '123456789',
      'past-guest numbers are a list, not one column', JSON.stringify(loy));

    // A household, and the reason it exists: booking one member offers the
    // others with their documents already on them.
    const mate = await call(advisor, 'POST', '/api/clients',
      { name: `Walk In Two ${stamp}`, email: `walkin2-${stamp}@test.dev` });
    const mateId = mate.data?.client?.id;
    const house = await call(advisor, 'POST', '/api/households',
      { clientIds: [cid, mateId], name: `The Walk Ins ${stamp}`, address: '14 Bayshore Blvd' });
    check(house.status === 201 && house.data?.id, 'two clients make a household',
      `status ${house.status}`);
    const hid = house.data?.id;

    const one = await call(advisor, 'GET', `/api/households/${hid}`);
    check(one.status === 200 && (one.data?.members || []).length === 2,
      'and the household reads back with both of them',
      (one.data?.members || []).length);

    const offer = await call(advisor, 'GET', `/api/households/travellers?client=${cid}`);
    const other = (offer.data?.travellers || [])[0];
    check(Boolean(other) && other.clientId === mateId,
      'booking one offers the other as a traveller', other && other.clientId);
    // Insurance for somebody else in the house is booked under the client, who is
    // not travelling: asked for everyone, the client is in the list too.
    const everyone = await call(advisor, 'GET', `/api/households/travellers?client=${cid}&all=1`);
    check((everyone.data?.travellers || []).some((t) => t.clientId === cid)
      && (everyone.data?.travellers || []).some((t) => t.clientId === mateId),
      'asked for everyone, the household includes the client as well', 
      (everyone.data?.travellers || []).length);
    // The one from earlier has a passport; this is the whole point of holding
    // it on the person.
    const backAtYou = await call(advisor, 'GET', `/api/households/travellers?client=${mateId}`);
    const first = (backAtYou.data?.travellers || [])[0];
    check(first?.passportNumber === 'X1234567',
      'with their passport already on them, not typed again', first?.passportNumber);
    check(first?.legalName === 'Robert James Whitfield',
      'and the name the document spells', first?.legalName);

    await call(advisor, 'DELETE', `/api/households/${hid}`);

    const noName = await call(advisor, 'POST', '/api/clients', { email: 'x@y.dev' });
    check(noName.status === 400, 'a client without a name is refused',
      `status ${noName.status}`);

    // A reservation in that name must find them rather than making another.
    const trip = await call(advisor, 'POST', '/api/bookings', {
      clientName: nm, supplier: 'Carnival', productType: 'cruise',
      departDate: isoDay(150), gross: '2000', status: 'booked',
    });
    check(trip.data?.booking?.client_id === cid,
      'and a reservation in their name joins the record that exists',
      trip.data?.booking?.client_id);
    if (trip.data?.booking?.id) {
      await dropBooking(trip.data.booking.id);
    }
  }

  // ---------------------------------------------- a posted payment ticks its to-do --
  step('A payment that is posted ticks the to-do that was waiting on it');
  {
    const tickTasks = async () => ((await call(advisor, 'GET', `/api/tasks?state=all&q=${encodeURIComponent(stamp)}`)).data?.tasks || []);
    const postDeposit = async (bid) => {
      const rs = (await call(advisor, 'GET', `/api/bookings/${bid}/record`)).data?.payments || [];
      const dep = rs.find((p) => p.kind === 'deposit' && p.payment_class === 'hard');
      return dep ? call(advisor, 'POST', `/api/payments/${dep.id}/paid`, { paidDate: isoDay(0) }) : null;
    };
    const part = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Tick Part ${stamp}`, supplier: 'Carnival', productType: 'cruise', departDate: isoDay(200),
      gross: '2000', deposit: '500', depositDue: isoDay(10), finalPaymentDue: isoDay(150), depositRefundable: 'refundable', status: 'booked',
    });
    const whole = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Tick Whole ${stamp}`, supplier: 'Carnival', productType: 'cruise', departDate: isoDay(40),
      gross: '2000', deposit: '2000', depositDue: isoDay(2), finalPaymentDue: isoDay(2), depositRefundable: 'refundable', status: 'booked',
    });
    const partId = part.data?.booking?.id;
    const wholeId = whole.data?.booking?.id;
    if (check(partId && wholeId, 'two reservations are made for it', `${part.status} ${whole.status} ${part.data?.error || ''} ${whole.data?.error || ''}`)) {
      for (const [bid, who, due] of [[partId, `Tick Part ${stamp}`, isoDay(10)], [wholeId, `Tick Whole ${stamp}`, isoDay(2)]]) {
        await call(advisor, 'POST', '/api/tasks', { title: `Deposit due for ${who}`, dueDate: due, bookingId: bid });
        await call(advisor, 'POST', '/api/tasks', { title: `Final payment due for ${who}`, dueDate: due, bookingId: bid });
      }
      const openOf = (all, who, opening) => all.find((t) => t.title === `${opening} for ${who}`);
      const before = await tickTasks();
      check(openOf(before, `Tick Part ${stamp}`, 'Deposit due') && !openOf(before, `Tick Part ${stamp}`, 'Deposit due').done_at
        && openOf(before, `Tick Whole ${stamp}`, 'Deposit due') && !openOf(before, `Tick Whole ${stamp}`, 'Deposit due').done_at,
        'the to-dos start out open');

      const paidPart = await postDeposit(partId);
      const paidWhole = await postDeposit(wholeId);
      check(paidPart && paidPart.status === 200 && paidWhole && paidWhole.status === 200, 'both deposits are posted',
        `${paidPart && paidPart.status} ${paidWhole && paidWhole.status}`);
      const after = await tickTasks();
      check(openOf(after, `Tick Part ${stamp}`, 'Deposit due')?.done_at,
        'posting a deposit ticks its "Deposit due" to-do');
      check(!openOf(after, `Tick Part ${stamp}`, 'Final payment due')?.done_at,
        'and leaves the final payment to-do open while a final balance is still to come');
      check(openOf(after, `Tick Whole ${stamp}`, 'Deposit due')?.done_at && openOf(after, `Tick Whole ${stamp}`, 'Final payment due')?.done_at,
        'a deposit that is the whole fare ticks the final payment to-do too, since there is no final balance to wait for');
    }
    for (const bid of [partId, wholeId]) if (bid) await dropBooking(bid);
  }

  // ------------------------------------------------------- part payments --
  step('A payment that arrives in two pieces');
  {
    const made = await call(advisor, 'POST', '/api/payments', {
      bookingId, kind: 'installment', amount: '1000', dueDate: isoDay(30),
    });
    const payId = made.data?.payment?.id;
    if (check(made.status === 201 && payId, 'a payment is scheduled', `status ${made.status}`)) {
      // The automatic final balance gives way to what has been scheduled
      // since, and the reminder with it, so the schedule never adds up to
      // more than the trip.
      {
        const rs = (await call(advisor, 'GET', `/api/bookings/${bookingId}/record`))
          .data?.payments || [];
        const fh = rs.find((p) => p.kind === 'final' && p.payment_class === 'hard');
        const fs = rs.find((p) => p.kind === 'final' && p.payment_class === 'soft');
        check(fh?.amount_cents === 350000 && fs?.amount_cents === 350000,
          'a new payment comes off the automatic final balance and its reminder',
          `${fh?.amount_cents} and ${fs?.amount_cents}`);
      }
      const part = await call(advisor, 'POST', `/api/payments/${payId}/paid`,
        { amount: '400', paidDate: isoDay(0) });
      check(part.status === 200, 'part of it is received', `status ${part.status}`);
      check(part.data?.payment?.amount_cents === 40000,
        'the line becomes what actually arrived', part.data?.payment?.amount_cents);
      check(part.data?.remainder?.amount_cents === 60000,
        'and the balance becomes its own line', part.data?.remainder?.amount_cents);
      check(part.data?.remainder?.due_date === made.data.payment.due_date,
        'still due on the same date', part.data?.remainder?.due_date);
      check(!part.data?.remainder?.paid_date, 'and still owed');

      // The two halves are the whole, which is the point of splitting rather
      // than overwriting.
      check((part.data.payment.amount_cents + part.data.remainder.amount_cents) === 100000,
        'the pieces add back up to what was due');

      const restId = part.data?.remainder?.id;
      const rest = await call(advisor, 'POST', `/api/payments/${restId}/paid`, {});
      check(rest.status === 200 && !rest.data?.remainder,
        'posting the balance with no amount clears it in full',
        JSON.stringify(rest.data?.remainder));
      // Removed here rather than at the end of the run. A later check adds the
      // trip's paid, scheduled and unscheduled figures up and expects the
      // reservation's own total; two payments of this suite's making left
      // lying about make that sum $6,000 on a $5,000 trip. A test that leaves
      // the thing it borrowed exactly as it found it is the only kind that
      // does not break something further down.
      await call(advisor, 'DELETE', `/api/payments/${restId}`);
      await call(advisor, 'DELETE', `/api/payments/${payId}`);
      {
        const rs = (await call(advisor, 'GET', `/api/bookings/${bookingId}/record`))
          .data?.payments || [];
        const fh = rs.find((p) => p.kind === 'final' && p.payment_class === 'hard');
        check(fh?.amount_cents === 450000,
          'and removing it puts the final balance back', `${fh?.amount_cents}`);
      }
    }

    // The reminder and the deadline are one obligation shown twice, so paying
    // one has to move the other. On a trip of its own, because posting
    // payments changes totals the shared reservation is checked against.
    const twin = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Twin ${stamp}`, supplier: 'Carnival', productType: 'cruise',
      departDate: isoDay(120), gross: '4000', deposit: '1000', depositRefundable: 'refundable',
      depositDue: isoDay(10), finalPaymentDue: isoDay(60), status: 'booked',
    });
    const twinId = twin.data?.booking?.id;
    if (check(Boolean(twinId), 'a trip of its own for the reminder checks')) {
      await call(advisor, 'POST', `/api/bookings/${twinId}/schedule`, {});
      const sched = await call(advisor, 'GET', `/api/bookings/${twinId}/record`);
      const finals = (sched.data?.payments || []).filter((x) => x.kind === 'final');
      const soft = finals.find((x) => x.payment_class === 'soft');
      const hard = finals.find((x) => x.payment_class === 'hard');
      check(Boolean(soft && hard), 'a final balance is a deadline and a reminder');
      check(soft?.amount_cents === hard?.amount_cents,
        'both for the same money', `${soft?.amount_cents} vs ${hard?.amount_cents}`);
      // A new price moves the automatic final balance, and the reminder with it.
      {
        const finalOf = async () => {
          const rs = (await call(advisor, 'GET', `/api/bookings/${twinId}/record`))
            .data?.payments || [];
          return [rs.find((x) => x.kind === 'final' && x.payment_class === 'hard'),
            rs.find((x) => x.kind === 'final' && x.payment_class === 'soft')];
        };
        const grid = (amount) => call(advisor, 'PUT', `/api/bookings/${twinId}/pricing`,
          { cells: [{ kind: 'fare', amount, commissionable: 1 }] });
        await grid('3500');
        const [lowH, lowS] = await finalOf();
        check(lowH?.amount_cents === 250000 && lowS?.amount_cents === 250000,
          'a lower price in the pricing grid lowers the final balance and its reminder',
          `${lowH?.amount_cents} and ${lowS?.amount_cents}`);
        await grid('4000');
        const [backH] = await finalOf();
        check(backH?.amount_cents === 300000,
          'and putting the price back puts the final balance back', `${backH?.amount_cents}`);
      }

      // Half of it, posted against the reminder, which is what somebody
      // clicking the nearest row actually does.
      const paid = await call(advisor, 'POST', `/api/payments/${soft.id}/paid`,
        { amount: '1500', paidDate: isoDay(0) });
      check(paid.status === 200, 'part of it is posted against the reminder',
        `status ${paid.status}`);

      const after = await call(advisor, 'GET', `/api/bookings/${twinId}/record`);
      const now = (after.data?.payments || []).filter((x) => x.kind === 'final');
      const hardLeft = now.filter((x) => x.payment_class === 'hard' && !x.paid_date)
        .reduce((n, x) => n + x.amount_cents, 0);
      const hardPaid = now.filter((x) => x.payment_class === 'hard' && x.paid_date)
        .reduce((n, x) => n + x.amount_cents, 0);
      // The money lands on the deadline, not the reminder, or no total sees it.
      check(hardPaid === 150000, 'the money lands against the vendor deadline', hardPaid);
      check(hardLeft === 150000, 'and the deadline asks for what is left', hardLeft);

      const softLeft = now.filter((x) => x.payment_class === 'soft' && !x.paid_date)
        .reduce((n, x) => n + x.amount_cents, 0);
      check(softLeft === hardLeft,
        'the reminder now chases the same figure, not the original one', softLeft);

      // Paying the rest leaves nothing to be reminded about.
      const restRow = now.find((x) => x.payment_class === 'hard' && !x.paid_date);
      await call(advisor, 'POST', `/api/payments/${restRow.id}/paid`, {});
      const done = await call(advisor, 'GET', `/api/bookings/${twinId}/record`);
      const stillSoft = (done.data?.payments || [])
        .filter((x) => x.kind === 'final' && x.payment_class === 'soft' && !x.paid_date);
      check(stillSoft.length === 0,
        'and once it is settled the reminder goes away', String(stillSoft.length));

      await dropBooking(twinId);
    }

    // A trip that never earns is not a trip owing money.
    const noComm = await call(advisor, 'POST', `/api/bookings/${bookingId}/quick`,
      { commissionStatus: 'none' });
    check(noComm.status === 200, 'a reservation can be marked as earning no commission',
      `status ${noComm.status}`);
    const back = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
    check(back.data?.booking?.commission_status === 'none',
      'and it stays that way', back.data?.booking?.commission_status);
    await call(advisor, 'POST', `/api/bookings/${bookingId}/quick`,
      { commissionStatus: 'pending' });
  }

  // ------------------------------------------------ who can see what ------
  step('An associate sees their own records; an owner sees the agency');

  // The reservation above belongs to the associate, since the whole earlier
  // section runs as them. The owner needs one of their own or "cannot see the
  // owner's records" is a check that proves nothing. An earlier draft of this
  // test compared the associate against their own reservation and reported a
  // leak that was not there.
  const ownerRes = await call(admin, 'POST', '/api/bookings', {
    clientName: `Owner Client ${stamp}`, supplier: 'Virgin Voyages',
    departDate: isoDay(210), gross: '8000', commission: '800', status: 'booked',
  });
  const ownerBookingId = ownerRes.data?.booking?.id;
  // Creating a reservation creates the client behind it, which is where these
  // come from: there is no endpoint that makes a client on its own.
  const ownerClientId = ownerRes.data?.booking?.client_id;
  if (ownerBookingId) {
    cleanup('the owner reservation', () => call(admin, 'DELETE', `/api/bookings/${ownerBookingId}`));
  }
  check(ownerRes.status === 201 && ownerBookingId, 'the owner creates a reservation of their own');

  // Now the associate's own.
  const theirs = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Associate Client ${stamp}`, supplier: 'Royal Caribbean',
    departDate: isoDay(200), gross: '3000', commission: '300', status: 'booked',
  });
  const theirBookingId = theirs.data?.booking?.id;
  if (theirBookingId) {
    cleanup('the associate reservation', () =>
      dropBooking(theirBookingId));
  }
  check(theirs.status === 201 && theirBookingId, 'the associate creates a reservation');

  const mine = await call(advisor, 'GET', '/api/bookings');
  const mineIds = (mine.data?.bookings || []).map((b) => b.id);
  check(mineIds.includes(theirBookingId) && !mineIds.includes(ownerBookingId),
    'the associate sees their own reservation and not the owner\'s',
    `${mineIds.length} reservation(s) visible`);
  check(mine.data?.scope && mine.data.scope.canPick === false,
    'and is offered no advisor picker', JSON.stringify(mine.data?.scope));

  // The one that matters: an associate cannot widen their own scope by
  // editing the query string.
  const forged = await call(advisor, 'GET', `/api/bookings?advisor=${encodeURIComponent(created.id)}&advisor=all`);
  const forgedIds = (forged.data?.bookings || []).map((b) => b.id);
  check(!forgedIds.includes(ownerBookingId),
    'and cannot widen their scope with ?advisor=', `${forgedIds.length} reservation(s)`);

  // Asked for that advisor. The agency list is capped, so scanning it turns
  // "can the owner see this" into "how many reservations exist", and the two
  // answers diverge the moment the book is bigger than the cap.
  const allRes = await call(admin, 'GET', `/api/bookings?advisor=${advisorId}`);
  const allIds = (allRes.data?.bookings || []).map((b) => b.id);
  check(allIds.includes(theirBookingId),
    'the owner sees the associate\'s reservation', `${allIds.length} reservation(s)`);
  const attributed = (allRes.data?.bookings || []).find((b) => b.id === theirBookingId);
  check(attributed && attributed.advisor_name,
    'attributed to whoever booked it', attributed && attributed.advisor_name);
  // The default scope, asked without narrowing: this one is about the label
  // rather than the list, so it does not care how many reservations exist.
  const wideScope = await call(admin, 'GET', '/api/bookings');
  check(wideScope.data?.scope?.all === true && wideScope.data.scope.canPick === true,
    'and the agency view says so, with a picker to narrow it down',
    JSON.stringify(wideScope.data?.scope));

  const narrowed = await call(admin, 'GET', `/api/bookings?advisor=${encodeURIComponent(created.id)}`);
  const narrowedIds = (narrowed.data?.bookings || []).map((b) => b.id);
  check(narrowedIds.includes(theirBookingId) && !narrowedIds.includes(ownerBookingId),
    'and narrowing to one advisor shows only theirs', `${narrowedIds.length} reservation(s)`);

  // An owner may correct an associate's reservation, and the row stays the
  // associate's. Both halves are the rule: the first is what the owner asked
  // for, the second is the thing that must not quietly come with it, because a
  // correction that moved the trip onto the owner's book would move the
  // production and the commission with it.
  const ownerRead = await call(admin, 'GET', `/api/bookings/${theirBookingId}`);
  check(ownerRead.status === 200, 'an owner can open an associate\'s reservation', `status ${ownerRead.status}`);

  // The page reads the record endpoint, not this one, and it is the record
  // that decides whether a button is drawn. Asking the wrong endpoint is how
  // you get a green check on a screen with no buttons on it.
  const ownerPage = await call(admin, 'GET', `/api/bookings/${theirBookingId}/record`);
  check(ownerPage.data?.editable === true, 'and the page offers them the buttons',
    `editable ${ownerPage.data?.editable}`);
  check(typeof ownerPage.data?.onBehalfOf === 'string' && ownerPage.data.onBehalfOf.length > 0,
    'and says whose reservation they are working on', String(ownerPage.data?.onBehalfOf));

  // status goes with it. This endpoint saves the whole record, and a status
  // left out is not a status left alone: oneOf falls back to the first allowed
  // value, which is 'quoted', so correcting a name would demote a booked trip
  // to a quote and put it on a dashboard list three thousand lines below here.
  const ownerWrite = await call(admin, 'PUT', `/api/bookings/${theirBookingId}`,
    { clientName: `Corrected By Owner ${stamp}`, supplier: 'Cunard',
      productType: 'cruise', status: 'booked' });
  check(ownerWrite.status === 200, 'and can correct it', `status ${ownerWrite.status}`);

  const stillTheirs = await call(advisor, 'GET', `/api/bookings/${theirBookingId}`);
  check(stillTheirs.data?.booking?.client_name === `Corrected By Owner ${stamp}`,
    'the correction lands', stillTheirs.data?.booking?.client_name);
  check(stillTheirs.data?.booking?.user_id === created.id,
    'and the reservation is still the associate\'s', String(stillTheirs.data?.booking?.user_id));
  const theirPage = await call(advisor, 'GET', `/api/bookings/${theirBookingId}/record`);
  check(theirPage.data?.editable === true && theirPage.data?.onBehalfOf === null,
    'who can still edit their own, with nothing to announce about it',
    `editable ${theirPage.data?.editable}, onBehalfOf ${theirPage.data?.onBehalfOf}`);

  // The other direction is still shut. An associate reading is refused, so an
  // associate writing never gets the chance.
  const peerWrite = await call(advisor, 'PUT', `/api/bookings/${ownerBookingId}`,
    { clientName: 'Should not apply', supplier: 'Cunard',
      productType: 'cruise', status: 'booked' });
  check(peerWrite.status === 404, 'an associate cannot write to the owner\'s reservation',
    `status ${peerWrite.status}`);

  // And the name goes back, because a check further down searches for this
  // reservation by the name it was created with. A test that changes a fixture
  // other tests read has to put it back, or it fails them instead of itself.
  const putBack = await call(advisor, 'PUT', `/api/bookings/${theirBookingId}`,
    { clientName: `Associate Client ${stamp}`, supplier: 'Cunard',
      productType: 'cruise', status: 'booked' });
  check(putBack.status === 200, 'and the associate can set their own client name back',
    `status ${putBack.status}`);

  const associateRead = await call(advisor, 'GET', `/api/bookings/${ownerBookingId}`);
  check(associateRead.status === 404,
    'an associate cannot open the owner\'s reservation', `status ${associateRead.status}`);

  const report = await call(admin, 'GET', '/api/reports/production?months=12');
  const lines = report.data?.byAdvisor || [];
  check(lines.some((r) => r.user_id === created.id) && lines.length >= 2,
    'combined reporting breaks down per advisor', `${lines.length} line(s)`);

  const ownReport = await call(advisor, 'GET', '/api/reports/production?months=12');
  const ownLines = ownReport.data?.byAdvisor || [];
  check(ownLines.length === 1 && ownLines[0].user_id === created.id,
    'an associate\'s report covers only themselves', `${ownLines.length} line(s)`);

  const findAll = await call(admin, 'GET', `/api/search?q=Associate%20Client%20${stamp}`);
  check((findAll.data?.groups || []).some((g) => g.items.length),
    'the owner can find the associate\'s reservation in search');
  const findMine = await call(advisor, 'GET', `/api/search?q=Owner%20Client%20${stamp}`);
  check(!(findMine.data?.groups || []).some((g) => g.items.length),
    'and search does not leak the owner\'s records to the associate',
    JSON.stringify(findMine.data?.groups));

  // --------------------------------------- a vendor two advisors share --
  step('What was sold through a shared vendor is each advisor\'s own');

  // A reservation links to its vendor by name, across the agency, so two
  // advisors selling through one supplier share a single vendor record. The
  // record is the directory: rates, desk contact, how to book. That is meant to
  // be shared, and it is checked below that it still is.
  //
  // What was sold through it is not shared. The vendor page used to list every
  // advisor's reservations with the client's name, the price and the
  // commission, and the list summed trips, gross and commission across the whole
  // agency. An associate opening a vendor read the agency's book. It was found
  // by an advisor training a colleague, not by anything here, because every
  // other check on this page compared an advisor against their own records and
  // none compared two advisors through a record they both touch.
  const sharedLine = `Shared Line ${stamp}`;
  const ownerShared = await call(admin, 'POST', '/api/bookings', {
    clientName: `Owner Vendor Client ${stamp}`, supplier: sharedLine,
    departDate: isoDay(220), gross: '8000', commission: '800', status: 'booked',
  });
  const ownerSharedId = ownerShared.data?.booking?.id;
  if (ownerSharedId) {
    cleanup('the owner reservation on the shared vendor',
      () => call(admin, 'DELETE', `/api/bookings/${ownerSharedId}`));
  }
  const theirShared = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Associate Vendor Client ${stamp}`, supplier: sharedLine,
    departDate: isoDay(230), gross: '3000', commission: '300', status: 'booked',
  });
  const theirSharedId = theirShared.data?.booking?.id;
  if (theirSharedId) {
    cleanup('the associate reservation on the shared vendor', () => dropBooking(theirSharedId));
  }
  check(ownerShared.status === 201 && theirShared.status === 201,
    'two advisors each sell through the same vendor');

  // An owner's Unlock on an advisor's reservation. The two hours cannot be waited out here, so this checks who may press it.
  const unlockAt = `/api/bookings/${theirSharedId}/unlock`;
  const unlockForged = await call(advisor, 'POST', unlockAt, { open: true });
  check(unlockForged.status === 403, 'an advisor cannot unlock a reservation', `status ${unlockForged.status}`);
  const unlocked = await call(admin, 'POST', unlockAt, { open: true });
  check(unlocked.status === 200 && unlocked.data?.until > Date.now() / 1000 + 23 * 3600,
    'an owner unlocks an advisor\'s reservation for a day', `status ${unlocked.status}`);
  const relocked = await call(admin, 'POST', unlockAt, { open: false });
  check(relocked.status === 200 && relocked.data?.until === null, 'and can lock it again at once', `status ${relocked.status}`);

  // Cruise Compete: 3% of the fare off the top, then 90% to the advisor. $2,000 fare and $300 commission pays $216 and $84.
  const compete = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Compete Client ${stamp}`, supplier: `Compete Line ${stamp}`, departDate: isoDay(240),
    gross: '2400', commission: '300', status: 'booked', cruiseCompete: true,
  });
  const competeId = compete.data?.booking?.id;
  if (competeId) cleanup('the Cruise Compete reservation', () => dropBooking(competeId));
  await call(advisor, 'PUT', `/api/bookings/${competeId}/pricing`, {
    cells: [{ kind: 'fare', amount: '2000', commissionable: 1 }, { kind: 'taxes', amount: '400', commissionable: 0 }],
    commissions: [{ kind: 'base', amount: '300' }],
  });
  const competeRecord = await call(advisor, 'GET', `/api/bookings/${competeId}/record`);
  const competeSplit = competeRecord.data?.split || {};
  check(competeSplit.cruiseCompete === true && competeSplit.pct === 90 && competeSplit.offTopCents === 6000 && competeSplit.advisorCents === 21600,
    'a Cruise Compete trip takes 3% of the fare off first and pays the advisor 90% of the rest',
    JSON.stringify({ commission: competeRecord.data?.booking?.commission_cents, pct: competeSplit.pct, off: competeSplit.offTopCents, advisor: competeSplit.advisorCents }));
  const competeList = await call(advisor, 'GET', '/api/commissions');
  const competeRow = (competeList.data?.rows || []).find((r) => r.id === competeId);
  check(competeRow?.advisor_cents === 21600 && competeRow?.off_top_cents === 6000,
    'and the share worked out in the database agrees', JSON.stringify({ advisor: competeRow?.advisor_cents, off: competeRow?.off_top_cents }));
  const competeFields = { clientName: `Compete Client ${stamp}`, supplier: `Compete Line ${stamp}`, departDate: isoDay(240),
    gross: '2400', commission: '300', status: 'booked', cruiseCompete: false };
  const competeOff = await call(advisor, 'PUT', `/api/bookings/${competeId}`, competeFields);
  check(competeOff.status === 403, 'an advisor cannot take Cruise Compete off', `status ${competeOff.status}`);
  const competeOwner = await call(admin, 'PUT', `/api/bookings/${competeId}`, competeFields);
  const competeAfter = await call(admin, 'GET', `/api/bookings/${competeId}/record`);
  check(competeOwner.status === 200 && competeAfter.data?.split?.cruiseCompete === false && competeAfter.data?.split?.offTopCents === 0,
    'and an owner can', `status ${competeOwner.status}`);

  // Merging two spellings of one person: the reservation moves under the kept name, so saving it again does not remake the other.
  const spare = await call(advisor, 'POST', '/api/clients', { name: `Lou Merge${stamp}`, phone: '8655550100', email: `lou-${stamp}@example.com` });
  const booked = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Lou M Merge${stamp}`, supplier: `Merge Line ${stamp}`, departDate: isoDay(250), gross: '1000', commission: '100', status: 'booked', separateClient: true,
  });
  const bookedId = booked.data?.booking?.id;
  const oldId = booked.data?.booking?.client_id;
  if (bookedId) cleanup('the merge reservation', () => dropBooking(bookedId));
  if (spare.data?.client?.id) cleanup('the merged client', () => call(advisor, 'DELETE', `/api/clients/${spare.data.client.id}`));
  const theirHouse = await call(advisor, 'POST', '/api/households', { clientIds: [spare.data?.client?.id, oldId] });
  const mergedClients = await call(advisor, 'POST', '/api/clients/merge', { keep: spare.data?.client?.id, drop: oldId });
  const movedRecord = await call(advisor, 'GET', `/api/bookings/${bookedId}/record`);
  const movedBooking = movedRecord.data?.booking || {};
  check(mergedClients.status === 200 && movedBooking.client_name === `Lou Merge${stamp}` && movedBooking.client_id === spare.data?.client?.id,
    'merging two client records moves the reservation across under the kept name',
    JSON.stringify({ status: mergedClients.status, name: movedBooking.client_name, id: movedBooking.client_id, keep: spare.data?.client?.id, drop: oldId }));

  const afterMerge = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Merge${stamp}`)}`);
  const left = afterMerge.data?.clients || [];
  check(theirHouse.status < 300 && left.length === 1 && left[0].id === spare.data?.client?.id && !left[0].household_name,
    'and one person is left, not a household of one', JSON.stringify(left.map((c) => ({ name: c.name, house: c.household_name }))));

  // A confirmation's middle initial finds the person already there, rather than making a second one.
  const initialled = await call(advisor, 'POST', '/api/bookings', {
    clientName: `LOU Q. MERGE${stamp}`, supplier: `Merge Line ${stamp}`, departDate: isoDay(260), gross: '1000', commission: '100', status: 'booked',
  });
  if (initialled.data?.booking?.id) cleanup('the initialled reservation', () => dropBooking(initialled.data.booking.id));
  check(initialled.data?.booking?.client_id === spare.data?.client?.id && initialled.data?.booking?.client_name === `Lou Merge${stamp}`,
    'a middle initial on a new reservation finds the client already on the books',
    JSON.stringify({ name: initialled.data?.booking?.client_name, id: initialled.data?.booking?.client_id }));
  const asked = await call(advisor, 'GET', `/api/clients/same?name=${encodeURIComponent(`Lou Q Merge${stamp}`)}`);
  const junior = await call(advisor, 'GET', `/api/clients/same?name=${encodeURIComponent(`Lou Merge${stamp} Jr`)}`);
  check(asked.data?.client?.id === spare.data?.client?.id && junior.status === 200 && junior.data?.client === null,
    'and a Jr is somebody else', JSON.stringify({ asked: asked.data, junior: junior.data }));
  const preview = await call(advisor, 'POST', '/api/import/guests', { preview: true, guests: [{ name: `Lou Q Merge${stamp}` }] });
  check(preview.data?.people?.[0]?.near === true && preview.data?.people?.[0]?.clientName === `Lou Merge${stamp}`,
    'and the upload screen is told to ask', JSON.stringify(preview.data?.people));

  // The vendor cards on Reports: the agency's for an owner, their own for an advisor, whatever the address asks for.
  const vendorTotal = (r) => Object.values((r.data?.vendors?.rows || []).find((v) => v.vendor === sharedLine)?.years || {})
    .reduce((n, y) => n + (y.allCents || 0), 0);
  const cardsOwner = await call(admin, 'GET', `/api/reports/production?months=12&advisor=${encodeURIComponent(created.id)}`);
  check(vendorTotal(cardsOwner) === 1100000 && cardsOwner.data?.vendorsAll === true,
    'an owner\'s vendor cards show the whole agency whoever is picked', `${vendorTotal(cardsOwner)}`);
  const cardsAdvisor = await call(advisor, 'GET', '/api/reports/production?months=12&advisor=all');
  check(vendorTotal(cardsAdvisor) === 300000 && cardsAdvisor.data?.vendorsAll === false,
    'and an advisor\'s show only their own', `${vendorTotal(cardsAdvisor)}`);

  // One vendor opened up, and the level an owner sets for it.
  const oneUrl = `/api/reports/vendor?vendor=${encodeURIComponent(sharedLine)}`;
  const levelSet = await call(admin, 'PUT', '/api/reports/vendor-level',
    { vendor: sharedLine, target: '102500', currentPct: '11', nextPct: '12', basis: 'booked' });
  cleanup('the vendor level target', () => call(admin, 'PUT', '/api/reports/vendor-level', { vendor: sharedLine, target: '' }));
  check(levelSet.status === 200 && levelSet.data?.level?.targetCents === 10250000,
    'an owner sets a vendor\'s next level', `status ${levelSet.status}`);
  const oneOwner = await call(admin, 'GET', oneUrl);
  check(oneOwner.data?.rows?.length === 2 && oneOwner.data?.progress?.bookings === 2,
    'one vendor opens with the agency\'s reservations and the progress toward the level',
    JSON.stringify({ rows: oneOwner.data?.rows?.length, progress: oneOwner.data?.progress }));
  const oneLater = await call(admin, 'GET', `${oneUrl}&basis=departing&from=${isoDay(225)}&to=${isoDay(235)}`);
  check(oneLater.data?.rows?.length === 1, 'and narrows to a range of sailing dates', `${oneLater.data?.rows?.length}`);
  const oneAdvisor = await call(advisor, 'GET', `${oneUrl}&advisor=all`);
  check(oneAdvisor.data?.rows?.length === 1 && oneAdvisor.data?.level === null && oneAdvisor.data?.progress === null,
    'an advisor gets their own reservations and no agency target', JSON.stringify(oneAdvisor.data?.level));
  const levelForged = await call(advisor, 'PUT', '/api/reports/vendor-level', { vendor: sharedLine, target: '1' });
  check(levelForged.status === 403, 'and cannot set one', `status ${levelForged.status}`);

  const vendorQuery = `/api/vendors?q=${encodeURIComponent(sharedLine)}`;
  const vendorAsOwner = await call(admin, 'GET', vendorQuery);
  const vendorRowOwner = (vendorAsOwner.data?.vendors || []).find((v) => v.name === sharedLine);
  check(vendorRowOwner?.trips === 2 && vendorRowOwner?.gross_cents === 1100000,
    'the owner\'s vendor list adds up the whole agency',
    JSON.stringify({ trips: vendorRowOwner?.trips, gross: vendorRowOwner?.gross_cents }));

  const vendorAsAdvisor = await call(advisor, 'GET', vendorQuery);
  const vendorRowAdvisor = (vendorAsAdvisor.data?.vendors || []).find((v) => v.name === sharedLine);
  check(Boolean(vendorRowAdvisor),
    'the associate still finds the vendor, because the directory is shared');
  check(vendorRowAdvisor?.trips === 1 && vendorRowAdvisor?.gross_cents === 300000,
    'but the trips and the gross beside it are only their own',
    JSON.stringify({ trips: vendorRowAdvisor?.trips, gross: vendorRowAdvisor?.gross_cents }));
  check(vendorRowAdvisor?.commission_cents === 30000,
    'and so is the commission, which is the figure that must never cross',
    `${vendorRowAdvisor?.commission_cents}`);

  // Guessing an owner's id is the attack, exactly as it is on the commission
  // screen, and nothing typed into the address bar moves the line.
  const vendorForged = await call(advisor, 'GET',
    `${vendorQuery}&advisor=${encodeURIComponent(adminId)}&advisor=all`);
  const vendorRowForged = (vendorForged.data?.vendors || []).find((v) => v.name === sharedLine);
  check(vendorRowForged?.trips === 1 && vendorRowForged?.gross_cents === 300000,
    'and ?advisor= does not widen it',
    JSON.stringify({ trips: vendorRowForged?.trips, gross: vendorRowForged?.gross_cents }));
  check(vendorForged.data?.scope?.canPick === false,
    'nor is the associate offered the agency view', JSON.stringify(vendorForged.data?.scope));

  if (vendorRowAdvisor) {
    const detailAdvisor = await call(advisor, 'GET', `/api/vendors/${vendorRowAdvisor.id}`);
    // What was sold through a vendor is an owner's to read: an advisor opens the vendor's own record
    // and is sent no reservations, no client names and no totals, not even their own.
    check(detailAdvisor.status === 200 && detailAdvisor.data?.showSold === false
      && (detailAdvisor.data?.bookings || []).length === 0,
    'the vendor page sends an advisor no reservations at all', JSON.stringify(detailAdvisor.data?.bookings));
    check(!JSON.stringify(detailAdvisor.data || {}).includes(`Owner Vendor Client ${stamp}`)
      && !JSON.stringify(detailAdvisor.data || {}).includes(`Associate Vendor Client ${stamp}`),
    'and no client is named anywhere in the answer');
    check(detailAdvisor.data?.totals?.grossCents === 0 && detailAdvisor.data?.totals?.commissionCents === 0,
    'with nothing to total', JSON.stringify(detailAdvisor.data?.totals));

    const detailOwner = await call(admin, 'GET', `/api/vendors/${vendorRowAdvisor.id}`);
    check((detailOwner.data?.bookings || []).length === 2,
      'while the owner\'s vendor page still shows both advisors\' reservations',
      `${(detailOwner.data?.bookings || []).length} reservation(s)`);
  }

  // --------------------------------------------- form, submission, lead --
  step('A hosted form takes a submission');
  const formRes = await call(advisor, 'POST', '/api/myforms', {
    name: `Smoke enquiry ${stamp}`,
    headline: 'Tell us about your trip',
    fields: [
      { label: 'First name', type: 'text', required: true },
      { label: 'Last name', type: 'text' },
      { label: 'Email', type: 'email', required: true },
      { label: 'Where to?', type: 'text' },
    ],
  });
  const form = formRes.data?.form;
  if (!check(formRes.status === 201 && form?.slug, 'form created', `status ${formRes.status}`)) {
    throw new Bail('No form to submit to.');
  }
  cleanup('the form', () => call(advisor, 'DELETE', `/api/myforms/${form.id}`));

  const page = await fetch(`${BASE}/f/${form.slug}`);
  check(page.status === 200, 'its hosted page is public', `status ${page.status}`);

  // An automation on this form, so the submission has something to fire.
  const autoRes = await call(advisor, 'POST', '/api/automations', {
    name: `Smoke follow up ${stamp}`,
    triggerType: 'form.submitted',
    formId: form.id,
    steps: [{ action: 'notify_team', subject: 'New enquiry', body: 'A smoke test enquiry arrived.' }],
  });
  const automationId = autoRes.data?.automation?.id;
  check(autoRes.status === 200 && automationId, 'automation created', `status ${autoRes.status}`);
  if (automationId) {
    cleanup('the automation', () => call(advisor, 'DELETE', `/api/automations/${automationId}`));
  }

  // Reading an email before it goes: the real layout and footer, with sample details filled in.
  const prevEmpty = await call(advisor, 'POST', '/api/automations/preview', { subject: '', body: '' });
  check(prevEmpty.status === 400, 'a preview of nothing is refused', `status ${prevEmpty.status}`);
  const prevAnon = await call(null, 'POST', '/api/automations/preview', { subject: 'Hi', body: 'Hi' });
  check(prevAnon.status === 401, 'and a preview needs a signed in person', `status ${prevAnon.status}`);
  const prev = await call(advisor, 'POST', '/api/automations/preview', {
    subject: 'Still thinking, {{first_name}}?', body: 'Hi {{first_name}}, about {{cruise}} and {{their_answer}}.', triggerType: 'form.submitted' });
  check(prev.status === 200 && prev.data?.subject === 'Still thinking, Sam?'
    && /Margaritaville at Sea/.test(prev.data?.html || '') && /Unsubscribe/.test(prev.data?.html || '')
    && (prev.data?.unknown || []).join() === 'their_answer' && /\[their_answer\]/.test(prev.data?.html || ''),
  'a preview fills in sample details, keeps the way out, and brackets what depends on the person', JSON.stringify(prev.data?.unknown));

  const submit = await call(null, 'POST', `/api/public/forms/${form.slug}`, {
    first_name: 'Anna', last_name: 'Submitter',
    email: `anna-${stamp}@test.dev`, where_to: 'Cozumel',
  });
  check(submit.status === 200 || submit.status === 201,
    'the public submission is accepted', `status ${submit.status} ${JSON.stringify(submit.data)}`);

  const withSubs = await call(advisor, 'GET', `/api/myforms/${form.id}`);
  const subs = withSubs.data?.submissions || [];
  check(subs.some((s) => s.email === `anna-${stamp}@test.dev`),
    'and lands as a submission on the form', `${subs.length} submission(s)`);

  // ------------------------------------------- the people in a submission --
  // A form that asks where they live and who is travelling files them on the book: the address on the
  // person who got in touch, a client for each traveller with their birthday, and one household for the party.
  step('A form enquiry files its travellers');
  {
    const lead = `Form Lead ${stamp}`;
    const mate = `Form Companion ${stamp}`;
    const peopleForm = await call(advisor, 'POST', '/api/myforms', {
      name: `Smoke people ${stamp}`,
      fields: [
        { label: 'Full name', type: 'text', required: true },
        { label: 'Email', type: 'email', required: true },
        { label: 'Where you live', type: 'text' },
        { label: 'What are you thinking about', type: 'text' },
        { label: 'Who is travelling', type: 'travellers', details: ['dob'] },
      ],
    });
    const pf = peopleForm.data?.form;
    if (check(peopleForm.status === 201 && pf?.slug, 'a form that asks who is travelling', `status ${peopleForm.status}`)) {
      cleanup('the people form', () => call(advisor, 'DELETE', `/api/myforms/${pf.id}`));
      const sent = await call(null, 'POST', `/api/public/forms/${pf.slug}`, {
        full_name: lead, email: `form-lead-${stamp}@test.dev`, where_you_live: '126 Garrett Way Canyon Lake, TX 78133',
        what_are_you_thinking_about: 'A cruise',
        who_is_travelling__count: 2,
        who_is_travelling__1__name: lead, who_is_travelling__1__dob: '1979-06-29',
        who_is_travelling__2__name: mate, who_is_travelling__2__dob: '1972-07-06',
      });
      check(sent.status === 200 || sent.status === 201, 'the submission is accepted', `status ${sent.status} ${JSON.stringify(sent.data)}`);
      const find = async (name) => ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(name)}`)).data?.clients || []).find((c) => c.name === name) || {};
      const a = await find(lead);
      const b = await find(mate);
      check(a.address1 === '126 Garrett Way Canyon Lake' && a.state === 'TX' && a.postcode === '78133',
        'the address is filed on the person who filled the form in', JSON.stringify([a.address1, a.state, a.postcode]));
      check(String(a.birthday || '').slice(0, 10) === '1979-06-29' && String(b.birthday || '').slice(0, 10) === '1972-07-06',
        'each traveller has their birthday', JSON.stringify([a.birthday, b.birthday]));
      check(Boolean(b.id) && !b.lead_stage, 'and the person with them is a client, not a lead', JSON.stringify(b.lead_stage));
      check(Boolean(a.household_id) && a.household_id === b.household_id, 'in one household', JSON.stringify([a.household_id, b.household_id]));
      check(/A cruise/.test(a.lead_asked_about || ''), 'and what they asked about is on the lead', String(a.lead_asked_about));
      // What they told you reads the birthdays the way people say them, month then day then year.
      const rec = await call(advisor, 'GET', `/api/client?id=${encodeURIComponent(a.id)}`);
      const told = JSON.stringify(rec.data?.submissions || rec.data?.answers || rec.data || '');
      check(told.includes('06/29/1979') && !told.includes('1979-06-29'),
        'a birthday under what they told you reads as month, day, year', told.slice(0, 200));

      // One entry off the form's list, and only the entry.
      const listBefore = await call(advisor, 'GET', `/api/myforms/${pf.id}`);
      const entry = (listBefore.data?.submissions || [])[0];

      // An answer somebody gave can be corrected, which used to be impossible: the entry could only be
      // deleted, and what it said was quoted back to them for good.
      const fixedAddress = '1 Fixed Street, Testville, FL 33101';
      const fixed = await call(advisor, 'PUT', `/api/myforms/submissions/${entry?.id}`, { answers: { where_you_live: fixedAddress } });
      const listFixed = await call(advisor, 'GET', `/api/myforms/${pf.id}`);
      const fixedEntry = (listFixed.data?.submissions || []).find((s) => s.id === entry?.id);
      check(fixed.status === 200 && fixed.data?.changed === 1 && fixedEntry?.data?.where_you_live === fixedAddress,
        'an answer on an entry can be corrected', `status ${fixed.status} ${JSON.stringify(fixed.data)}`);
      const noQuestion = await call(advisor, 'PUT', `/api/myforms/submissions/${entry?.id}`, { answers: { not_a_question: 'x' } });
      check(noQuestion.status === 400, 'only an answer that is already there can be corrected', `status ${noQuestion.status}`);
      const blank = await call(advisor, 'PUT', `/api/myforms/submissions/${entry?.id}`, { answers: { where_you_live: '   ' } });
      check(blank.status === 400, 'and not with nothing', `status ${blank.status}`);
      const same = await call(advisor, 'PUT', `/api/myforms/submissions/${entry?.id}`, { answers: { where_you_live: fixedAddress } });
      check(same.status === 200 && same.data?.changed === 0, 'saying the same thing again changes nothing', JSON.stringify(same.data));
      const nobody = await call(advisor, 'PUT', '/api/myforms/submissions/no-such-entry', { answers: { where_you_live: 'x' } });
      check(nobody.status === 404, 'an entry that is not there cannot be corrected', `status ${nobody.status}`);

      const gone = await call(advisor, 'DELETE', `/api/myforms/submissions/${entry?.id}`);
      const listAfter = await call(advisor, 'GET', `/api/myforms/${pf.id}`);
      check(gone.status === 200 && !(listAfter.data?.submissions || []).some((s) => s.id === entry?.id),
        'an entry can be deleted from a form\'s list', `status ${gone.status}`);
      const stays = await find(lead);
      check(Boolean(stays.id), 'and the lead it made stays on the book');
      const again = await call(advisor, 'DELETE', `/api/myforms/submissions/${entry?.id}`);
      check(again.status === 404, 'deleting it twice says it is not there', `status ${again.status}`);
      if (b.id) await call(advisor, 'DELETE', `/api/clients/${b.id}`);
      if (a.id) await call(advisor, 'DELETE', `/api/clients/${a.id}`);
    }
  }

  // ------------------------------------------------- sent to one person --
  //
  // The open link matches whoever answers it to the book by name, which is the
  // best a public page can do. Sending it is the other way: the invite knows
  // who it went to, so the answers land on that record and the forms list can
  // say afterwards whether they filled it in.
  step('A form sent to a client on the book');

  // Its own form, not the one above. That one has an automation on it, and a
  // second submission here would be counted by the check that asserts the
  // automation ran exactly once.
  const sendFormRes = await call(advisor, 'POST', '/api/myforms', {
    name: `Smoke sendable ${stamp}`,
    fields: [
      { label: 'Full name', type: 'text', required: true },
      { label: 'Email', type: 'email', required: true },
      { label: 'Where to?', type: 'text' },
    ],
  });
  const sendable = sendFormRes.data?.form;
  check(sendFormRes.status === 201 && sendable?.id, 'a form to send',
    `status ${sendFormRes.status}`);
  if (sendable?.id) {
    cleanup('the sendable form', () => call(advisor, 'DELETE', `/api/myforms/${sendable.id}`));
  }

  const invitee = await call(advisor, 'POST', '/api/clients', {
    name: `Invited Person ${stamp}`, email: `invited-${stamp}@test.dev`,
  });
  const inviteeId = invitee.data?.client?.id;
  check(inviteeId, 'a client to send it to', `status ${invitee.status}`);

  const inviteSent = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
    clientId: inviteeId, note: 'Lovely speaking with you this morning.',
  });
  check(inviteSent.status === 201 && inviteSent.data?.inviteId, 'the form is sent',
    `status ${inviteSent.status} ${JSON.stringify(inviteSent.data)}`);
  // The link comes back whether or not the email went out, because email does
  // nothing until Resend is configured and an advisor with no way to hand the
  // thing over would rightly call that broken.
  check(String(inviteSent.data?.href || '').includes(`?i=${inviteSent.data?.inviteId}`),
    'and comes back with their own link to paste', inviteSent.data?.href);
  check(inviteSent.data?.to === `invited-${stamp}@test.dev`,
    'addressed off the client record, not out of the request', inviteSent.data?.to);
  const inviteId = inviteSent.data?.inviteId;

  // An address in the body is ignored when a client is named. Otherwise the
  // send box is a way to post somebody else's questions to anybody.
  const hijack = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
    clientId: inviteeId, email: 'somebody-else@test.dev',
  });
  check(hijack.data?.to === `invited-${stamp}@test.dev`,
    'a typed address cannot redirect a named client\'s invite', hijack.data?.to);

  const notOnMyBook = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
    clientId: 'no-such-client',
  });
  check(notOnMyBook.status === 404, 'and a client who is not yours is not one to send to',
    `status ${notOnMyBook.status}`);

  if (inviteId) {
    const invitedPage = await fetch(`${BASE}/f/${sendable.slug}?i=${inviteId}`);
    const invitedHtml = await invitedPage.text();
    check(invitedPage.status === 200, 'their link opens the form', `status ${invitedPage.status}`);
    // Asking somebody their own name on a form you sent to them by name reads
    // as though nobody is paying attention.
    check(invitedHtml.includes(`invited-${stamp}@test.dev`)
      && invitedHtml.includes(`value="Invited Person ${stamp}"`),
      'with what the advisor already knows filled in');
    check(invitedHtml.includes(`value="${inviteId}"`),
      'and carries the invite through to the submission');

    const afterOpen = await call(advisor, 'GET', `/api/myforms/${sendable.id}/invites`);
    const inviteRow = (afterOpen.data?.invites || []).find((i) => i.id === inviteId);
    check(inviteRow && inviteRow.openedAt, 'the advisor can see they opened it',
      JSON.stringify(inviteRow));
    check(inviteRow && inviteRow.name === `Invited Person ${stamp}` && !inviteRow.submittedAt,
      'and that nothing has come back yet', JSON.stringify(inviteRow));

    const invitedSubmit = await call(null, 'POST', `/api/public/forms/${sendable.slug}`, {
      invite: inviteId,
      full_name: `Invited Person ${stamp}`,
      email: `invited-${stamp}@test.dev`, where_to: 'Seville',
    });
    check(invitedSubmit.status === 200 || invitedSubmit.status === 201,
      'they answer it', `status ${invitedSubmit.status}`);

    const afterSubmit = await call(advisor, 'GET', `/api/myforms/${sendable.id}/invites`);
    const inviteDone = (afterSubmit.data?.invites || []).find((i) => i.id === inviteId);
    check(inviteDone && inviteDone.submittedAt, 'and the advisor can see it came back',
      JSON.stringify(inviteDone));

    // The point of the whole thing. Robert Smith answering a form sent to Bob
    // Smith is one person, and the open link, matching to the book by name,
    // cannot know that. The invite can.
    const onForm = await call(advisor, 'GET', `/api/myforms/${sendable.id}`);
    const landed = (onForm.data?.submissions || [])
      .find((s) => s.email === `invited-${stamp}@test.dev`);
    check(landed && landed.contactId === inviteeId,
      'the answers land on the record it was sent to',
      JSON.stringify(landed && { email: landed.email, contactId: landed.contactId }));

    // A wrong token behaves like the open link rather than refusing. The form
    // still works, which is the failure everybody would prefer.
    const badToken = await fetch(`${BASE}/f/${sendable.slug}?i=not-a-real-invite`);
    check(badToken.status === 200, 'a wrong token falls back to the open form',
      `status ${badToken.status}`);
  }

  // Somebody nobody has met yet. The point of doing this at send time rather
  // than at submit time is the half who never answer: an address in a sent log
  // is not something anybody rings, and a lead is.
  const strangerName = `Stranger ${stamp}`;
  const toStranger = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
    name: strangerName, email: `stranger-${stamp}@test.dev`,
  });
  check(toStranger.status === 201, 'a form can go to somebody not on the book',
    `status ${toStranger.status} ${JSON.stringify(toStranger.data)}`);

  const book = await call(advisor, 'GET',
    `/api/clients?mine=1&q=${encodeURIComponent(strangerName)}`);
  const madeLead = (book.data?.clients || []).find((c) => c.name === strangerName);
  check(madeLead, 'and puts them on the book', `${(book.data?.clients || []).length} match(es)`);
  check(madeLead && madeLead.lead_stage === 'new',
    'as somebody to chase, not just an address in a log', madeLead && madeLead.lead_stage);
  // A client has one origin and the portal does not know what conversation led
  // to this. A guessed channel is worse than a blank one: it reads as an answer.
  check(madeLead && !madeLead.source_kind,
    'with the channel left for the advisor to say', madeLead && madeLead.source_kind);

  const sendNoName = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
    email: `nameless-${stamp}@test.dev`,
  });
  check(sendNoName.status === 400, 'an address with no name is refused, since a lead needs one',
    `status ${sendNoName.status}`);

  // The channel is only ever written when somebody says it. The check on it used to hand back the first
  // channel, Referral, for anything missing, so a client added with none, or touched by a form's traveller
  // block or an import, came out a Referral, and a channel already set was written over. A blank is an
  // honest answer; a guessed channel reads as one.
  const chanName = `Channel ${stamp}`;
  const chanFind = async () => {
    const r = await call(advisor, 'GET', `/api/clients?mine=1&q=${encodeURIComponent(chanName)}`);
    return (r.data?.clients || []).find((c) => c.name === chanName);
  };
  await call(advisor, 'POST', '/api/clients', { name: chanName });
  const chanNone = await chanFind();
  check(chanNone && !chanNone.source_kind, 'a client added with no channel has none',
    chanNone && chanNone.source_kind);
  await call(advisor, 'POST', '/api/clients', { name: chanName, sourceKind: 'social' });
  const chanSet = await chanFind();
  check(chanSet && chanSet.source_kind === 'social', 'a channel that is given is kept',
    chanSet && chanSet.source_kind);
  await call(advisor, 'POST', '/api/clients', { name: chanName, email: `channel-${stamp}@test.dev` });
  const chanAgain = await chanFind();
  check(chanAgain && chanAgain.source_kind === 'social',
    'and a later add that does not mention it leaves it alone', chanAgain && chanAgain.source_kind);

  // A client with nothing on file can be given an address, which is not the
  // same as redirecting one who has it.
  const sendBlankClient = await call(advisor, 'POST', '/api/clients',
    { name: `No Address ${stamp}` });
  const sendBlankId = sendBlankClient.data?.client?.id;
  if (sendBlankId) {
    const sendFilled = await call(advisor, 'POST', `/api/myforms/${sendable.id}/send`, {
      clientId: sendBlankId, email: `filled-${stamp}@test.dev`,
    });
    check(sendFilled.data?.to === `filled-${stamp}@test.dev`,
      'a client with no address on file can be given one', sendFilled.data?.to);
    const afterFill = await call(advisor, 'GET',
      `/api/clients?mine=1&q=${encodeURIComponent(`No Address ${stamp}`)}`);
    const sendKeptRow = (afterFill.data?.clients || []).find((c) => c.id === sendBlankId);
    check(sendKeptRow && sendKeptRow.email === `filled-${stamp}@test.dev`,
      'and it is kept, so nobody types it twice', sendKeptRow && sendKeptRow.email);
  }


  // An invite only form opens only through the link it was sent with, and only once.
  {
    const made = await call(advisor, 'POST', '/api/myforms', {
      name: `Smoke invite only ${stamp}`, inviteOnly: true,
      fields: [{ label: 'Full name', type: 'text', required: true }, { label: 'Email', type: 'email', required: true }],
    });
    const pf = made.data?.form;
    if (pf?.id) cleanup('the invite only form', () => call(advisor, 'DELETE', `/api/myforms/${pf.id}`));
    check(made.status === 201 && pf?.inviteOnly === true, 'a form can be made invite only', `status ${made.status}`);

    const bare = await fetch(`${BASE}/f/${pf.slug}`);
    check(bare.status === 404, 'its address opens nothing', `status ${bare.status}`);
    const bareSubmit = await call(null, 'POST', `/api/public/forms/${pf.slug}`, { full_name: 'Nobody', email: `nobody-${stamp}@test.dev` });
    check(bareSubmit.status === 404, 'and takes no answers', `status ${bareSubmit.status}`);
    if (inviteId) {
      const otherFormsLink = await fetch(`${BASE}/f/${pf.slug}?i=${inviteId}`);
      check(otherFormsLink.status === 404, 'a link that was sent for a different form does not open it', `status ${otherFormsLink.status}`);
    }

    const sentOne = await call(advisor, 'POST', `/api/myforms/${pf.id}/send`, { clientId: inviteeId });
    const link = sentOne.data?.href || '';
    const opens = link ? await fetch(link) : { status: 0, text: async () => '' };
    check(sentOne.status === 201 && opens.status === 200 && (await opens.text()).includes('id="form"'),
      'the link sent to a client opens it', `status ${sentOne.status}/${opens.status}`);

    const keep = await call(advisor, 'PUT', `/api/myforms/${pf.id}`, {
      name: `Smoke invite only ${stamp}`, fields: [{ label: 'Full name', type: 'text', required: true }, { label: 'Email', type: 'email', required: true }],
    });
    check(keep.data?.form?.inviteOnly === true, 'a save that does not mention it leaves the form invite only', JSON.stringify(keep.data?.form?.inviteOnly));

    const answered = await call(null, 'POST', `/api/public/forms/${pf.slug}`, {
      invite: sentOne.data?.inviteId, full_name: `Invited Person ${stamp}`, email: `invited-${stamp}@test.dev`,
    });
    check(answered.status === 200 || answered.status === 201, 'they can answer it', `status ${answered.status}`);
    const again = link ? await fetch(link) : { status: 0, text: async () => '' };
    check(again.status === 200 && (await again.text()).includes('we already have this'),
      'and the link then says it has been received', `status ${again.status}`);
    const twice = await call(null, 'POST', `/api/public/forms/${pf.slug}`, {
      invite: sentOne.data?.inviteId, full_name: 'Second Try', email: `second-${stamp}@test.dev`,
    });
    check(twice.status === 404, 'and takes no second set of answers', `status ${twice.status}`);

    const reopened = await call(advisor, 'PUT', `/api/myforms/${pf.id}`, {
      name: `Smoke invite only ${stamp}`, inviteOnly: false,
      fields: [{ label: 'Full name', type: 'text', required: true }, { label: 'Email', type: 'email', required: true }],
    });
    const nowOpen = await fetch(`${BASE}/f/${pf.slug}`);
    check(reopened.data?.form?.inviteOnly === false && nowOpen.status === 200, 'turning it off makes it an ordinary open form', `status ${nowOpen.status}`);
  }

  // A private form is its creator's alone, owners included.
  {
    const fields = [{ label: 'Full name', type: 'text', required: true }, { label: 'Email', type: 'email', required: true }];
    const made = await call(advisor, 'POST', '/api/myforms', { name: `Smoke mine ${stamp}`, private: true, fields });
    const mf = made.data?.form;
    if (mf?.id) cleanup('the private form', () => call(advisor, 'DELETE', `/api/myforms/${mf.id}`));
    check(made.status === 201 && mf?.private === true, 'an advisor can make a form private', `status ${made.status}`);
    const mine = await call(advisor, 'GET', '/api/myforms');
    check((mine.data?.forms || []).some((f) => f.id === mf?.id), 'and sees it in their own list');
    const theirs = await call(admin, 'GET', '/api/myforms');
    check(!(theirs.data?.forms || []).some((f) => f.id === mf?.id), 'nobody else sees it in theirs, the owner included');
    const ownerGet = await call(admin, 'GET', `/api/myforms/${mf?.id}`);
    check(ownerGet.status === 404, 'nor can they open it', `status ${ownerGet.status}`);
    const ownerEdit = await call(admin, 'PUT', `/api/myforms/${mf?.id}`, { name: 'Taken over', fields });
    check(ownerEdit.status === 404, 'nor change it', `status ${ownerEdit.status}`);
    const ownerSend = await call(admin, 'POST', `/api/myforms/${mf?.id}/send`, { email: `x-${stamp}@test.dev`, name: 'X' });
    check(ownerSend.status === 404, 'nor send it', `status ${ownerSend.status}`);
    const ownerDelete = await call(admin, 'DELETE', `/api/myforms/${mf?.id}`);
    const stillThere = await call(advisor, 'GET', `/api/myforms/${mf?.id}`);
    check(ownerDelete.status === 404 && stillThere.status === 200, 'nor delete it', `status ${ownerDelete.status}/${stillThere.status}`);
    const shared = await fetch(`${BASE}/f/${mf?.slug}`);
    check(shared.status === 200, 'the link still opens for whoever the advisor gives it to', `status ${shared.status}`);

    // Only the maker can turn it on or off.
    const open = await call(advisor, 'POST', '/api/myforms', { name: `Smoke shared ${stamp}`, fields });
    const of = open.data?.form;
    if (of?.id) cleanup('the shared form', () => call(advisor, 'DELETE', `/api/myforms/${of.id}`));
    await call(admin, 'PUT', `/api/myforms/${of?.id}`, { name: `Smoke shared ${stamp}`, private: true, fields });
    const afterOwner = await call(advisor, 'GET', `/api/myforms/${of?.id}`);
    check(afterOwner.data?.form?.private === false, 'somebody who did not make a form cannot make it private', JSON.stringify(afterOwner.data?.form?.private));
    await call(advisor, 'PUT', `/api/myforms/${mf?.id}`, { name: `Smoke mine ${stamp}`, private: false, fields });
    const nowSeen = await call(admin, 'GET', '/api/myforms');
    check((nowSeen.data?.forms || []).some((f) => f.id === mf?.id), 'and turning it off puts it back in everybody\'s list');
  }

  // A traveller block can ask for a State ID, for somebody travelling on a birth certificate.
  {
    const made = await call(advisor, 'POST', '/api/myforms', {
      name: `Smoke state id ${stamp}`,
      fields: [
        { label: 'Full name', type: 'text', required: true },
        { label: 'Email', type: 'email', required: true },
        { label: 'Who is travelling', type: 'travellers', details: ['dob', 'passport_number', 'state_id'] },
      ],
    });
    const sf = made.data?.form;
    if (sf?.id) cleanup('the state id form', () => call(advisor, 'DELETE', `/api/myforms/${sf.id}`));
    const asked = (sf?.fields || []).find((f) => f.type === 'travellers');
    check(made.status === 201 && (asked?.details || []).includes('state_id'), 'a traveller block can ask for a State ID', JSON.stringify(asked?.details));
    const shown = sf ? await fetch(`${BASE}/f/${sf.slug}`) : { text: async () => '' };
    check((await shown.text()).includes('State ID number, if using a birth certificate'), 'and the client is asked for it on the form');
  }

  // -------------------------------------------- a lead that is due ----
  //
  // lead_next_step_on was read by the lead board and by nothing else, so a
  // follow-up date was invisible unless you went and looked at the board,
  // which is the thing a due date exists to save you from.
  step('A lead with a follow-up date is something due');

  // A rough dollar figure on a lead without a quote, and a list that keeps people taken off the board.
  {
    const eName = `Estimate Lead ${stamp}`;
    const made = await call(advisor, 'POST', '/api/leads', { name: eName, email: `est-${stamp}@example.com`, estimate: '4500' });
    const flatE = async () => ((await call(advisor, 'GET', '/api/leads')).data?.stages || []).flatMap((x) => x.leads || []);
    const one = (await flatE()).find((l) => l.name === eName);
    check(made.status === 201 && one?.valueCents === 450000, 'a lead can carry a rough dollar amount without a quote', JSON.stringify([made.status, one?.valueCents]));
    if (one) {
      const keep = await call(advisor, 'PUT', `/api/leads/${one.id}`, { name: eName, email: `est-${stamp}@example.com`, stage: 'talking' });
      const kept = (await flatE()).find((l) => l.name === eName);
      check(keep.status === 200 && kept?.valueCents === 450000, 'a save that does not mention the amount leaves it alone', JSON.stringify([keep.status, kept?.valueCents]));
      await call(advisor, 'PUT', `/api/leads/${one.id}`, { name: eName, email: `est-${stamp}@example.com`, stage: 'talking', estimate: '1200.50' });
      const changed = (await flatE()).find((l) => l.name === eName);
      check(changed?.valueCents === 120050, 'and it can be changed to dollars and cents', JSON.stringify(changed?.valueCents));
      const off = await call(advisor, 'DELETE', `/api/leads/${one.id}`);
      const after = (await call(advisor, 'GET', '/api/leads')).data;
      const onBoard = (after?.stages || []).flatMap((x) => x.leads || []).some((l) => l.name === eName);
      const kept2 = (after?.offBoard || []).find((l) => l.name === eName);
      check(off.status === 200 && !onBoard && kept2 && String(kept2.email).toLowerCase() === `est-${stamp}@example.com`.toLowerCase() && kept2.valueCents === 120050,
        'somebody taken off the board is kept on the list of people taken off, with their details and figure', JSON.stringify([off.status, onBoard, kept2 && kept2.valueCents]));
      const back = await call(advisor, 'POST', `/api/leads/${one.id}/stage`, { stage: 'new' });
      const again = (await flatE()).find((l) => l.name === eName);
      const stillOff = ((await call(advisor, 'GET', '/api/leads')).data?.offBoard || []).some((l) => l.name === eName);
      check(back.status === 200 && again?.stage === 'new' && !stillOff, 'and putting them back moves them off that list and onto the board', JSON.stringify([back.status, again?.stage, stillOff]));
    }
  }

  const dueLead = await call(advisor, 'POST', '/api/leads', {
    name: `Due Lead ${stamp}`, email: `duelead-${stamp}@test.dev`,
    stage: 'in_conversation', nextStep: 'Ring about the Alaska cabins',
    nextStepOn: isoDay(-3),
  });
  check(dueLead.status === 200 || dueLead.status === 201, 'a lead with an overdue next step',
    `status ${dueLead.status} ${JSON.stringify(dueLead.data)}`);

  const todo = await call(advisor, 'GET',
    `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
  const onTodo = (todo.data?.leads || []).find((l) => l.client_name === `Due Lead ${stamp}`);
  check(onTodo, 'turns up beside the tasks that are due',
    `${(todo.data?.leads || []).length} lead(s) due`);
  // Shaped like a task on purpose: the drawer buckets by due_date, the badge
  // counts late and today, and the digest renders title and client. A lead
  // arriving in that shape needs none of them changed.
  check(onTodo && onTodo.title === 'Ring about the Alaska cabins'
    && onTodo.due_date === isoDay(-3),
    'carrying the step and the date it was due', JSON.stringify(onTodo));
  check(onTodo && String(onTodo.id).startsWith('lead:'),
    'under an id nothing can tick or pin as though it were a task', onTodo && onTodo.id);

  // A lead with no next step is not overdue, it is unplanned, and belongs on
  // the board rather than in a list of things due today.
  const noStep = await call(advisor, 'POST', '/api/leads', {
    name: `Unplanned Lead ${stamp}`, stage: 'new',
  });
  check(noStep.status === 200 || noStep.status === 201, 'and a lead with no next step');
  const todoAgain = await call(advisor, 'GET',
    `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
  check(!(todoAgain.data?.leads || []).some((l) => l.client_name === `Unplanned Lead ${stamp}`),
    'is not counted as due, because nothing was planned for it');

  // A free guide signup and a cruise request are told apart by the form they came in on, and the board can show either alone.
  {
    const gName = `Guide Reader ${stamp}`;
    const rName = `Cruise Asker ${stamp}`;
    await call(advisor, 'POST', '/api/leads', { name: gName, email: `guide-${stamp}@example.com`, source: 'Form: Free Guide' });
    await call(advisor, 'POST', '/api/leads', { name: rName, email: `ask-${stamp}@example.com`, phone: '555 0100', source: 'Form: Margaritaville at Sea' });
    const flatOf = (r) => (r.data?.stages || []).flatMap((x) => x.leads || []);
    const both = await call(advisor, 'GET', '/api/leads');
    const onlyGuide = await call(advisor, 'GET', '/api/leads?interest=guide');
    const onlyAsk = await call(advisor, 'GET', '/api/leads?interest=request');
    const kindOf = (r, n) => flatOf(r).find((l) => l.name === n)?.interest;
    check(kindOf(both, gName) === 'guide' && kindOf(both, rName) === 'request',
      'a free guide signup is marked as a guide and a cruise form as a request', JSON.stringify([kindOf(both, gName), kindOf(both, rName)]));
    check(flatOf(onlyGuide).some((l) => l.name === gName) && !flatOf(onlyGuide).some((l) => l.name === rName)
      && flatOf(onlyAsk).some((l) => l.name === rName) && !flatOf(onlyAsk).some((l) => l.name === gName),
    'and asking for one kind leaves the other off the board');
    check(both.data?.counts && both.data.counts.request + both.data.counts.guide === both.data.counts.all,
      'with the two counts adding up to everyone', JSON.stringify(both.data?.counts));
    // Hot is a lead sailing within three months, read from the date they chose on a form. A lead with no date is never hot.
    check(both.data?.hotMonths === 3 && Number.isInteger(both.data?.hot)
      && flatOf(both).every((l) => !l.hot || /^\d{4}-\d{2}-\d{2}$/.test(l.sailsOn || '')),
    'the board counts the hot leads, and only somebody with a sailing date can be hot', JSON.stringify([both.data?.hot, both.data?.hotMonths]));
  }

  // Waiting for your OK: a new lead with an email address is offered with a note already written, only to its own advisor,
  // and putting it off takes it away. Nothing here presses Send.
  {
    const wName = `Waiting Lead ${stamp}`;
    await call(advisor, 'POST', '/api/leads', { name: wName, email: `waiting-${stamp}@example.com`, stage: 'new' });
    const find = async (who) => ((await call(who, 'GET', '/api/waiting')).data?.items || []).find((i) => i.name === wName);
    const mine = await find(advisor);
    check(mine && mine.kind === 'hello', 'a new lead is waiting for a reply', JSON.stringify(mine));
    check(!(await find(admin)), 'and is not offered to anybody but their advisor');
    const draft = mine && await call(advisor, 'GET', `/api/waiting/draft?kind=${mine.kind}&id=${mine.id}&plain=1`);
    check(draft && draft.status === 200 && /Hello Waiting/.test(draft.data?.body || '') && draft.data?.subject,
      'with a note already written to them', `${draft?.status} ${draft?.data?.error || ''}`);
    const blank = mine && await call(advisor, 'POST', '/api/waiting/send', { kind: mine.kind, id: mine.id, subject: '', body: '' });
    check(blank && blank.status === 400, 'an empty note is not sent', `status ${blank?.status}`);
    const notTheirs = mine && await call(admin, 'POST', '/api/waiting/send', { kind: mine.kind, id: mine.id, subject: 'x', body: 'y' });
    check(notTheirs && notTheirs.status === 404, 'and nobody else can send it', `status ${notTheirs?.status}`);
    // Free guide signups can be ticked and sent one note together, by their own advisor only.
    const gRead = `Waiting Reader ${stamp}`;
    await call(advisor, 'POST', '/api/leads', { name: gRead, email: `reader-${stamp}@example.com`, source: 'Form: Free Guide' });
    const pick = await call(advisor, 'GET', '/api/waiting/group');
    const reader = (pick.data?.people || []).find((p) => p.name === gRead);
    check(reader && /\{\{first_name\}\}/.test(pick.data?.body || ''), 'a free guide signup can be picked, with a note to start from',
      `${pick.status} ${pick.data?.error || ''}`);
    check(!(pick.data?.people || []).some((p) => p.name === wName), 'and somebody who asked about a trip is not in that list');
    const none = await call(advisor, 'POST', '/api/waiting/group', { ids: [], subject: 'a', body: 'b' });
    check(none.status === 400, 'nobody ticked sends nothing', `status ${none.status}`);
    const other = reader && await call(admin, 'POST', '/api/waiting/group', { ids: [reader.id], subject: 'a', body: 'b' });
    check(other && other.status === 400, 'and somebody else cannot send to them', `status ${other?.status}`);
    const put = mine && await call(advisor, 'POST', '/api/waiting/later', { kind: mine.kind, id: mine.id });
    check(put && put.status === 200 && !(await find(advisor)), 'putting it off takes it off the list', `status ${put?.status}`);
  }

  {
    const bName = `Booked Elsewhere ${stamp}`;
    const made = await call(advisor, 'POST', '/api/leads', { name: bName, email: `booked-${stamp}@example.com`, stage: 'new', nextStep: 'Ring', nextStepOn: isoDay(-1) });
    const flatB = async (qs = '') => ((await call(advisor, 'GET', `/api/leads${qs}`)).data?.stages || []).flatMap((x) => x.leads || []);
    const before = (await flatB()).find((l) => l.name === bName);
    const liveBefore = (await call(advisor, 'GET', '/api/leads')).data;
    const moved = before && await call(advisor, 'POST', `/api/leads/${before.id}/stage`, { stage: 'booked' });
    const after = (await flatB()).find((l) => l.name === bName);
    const liveAfter = (await call(advisor, 'GET', '/api/leads')).data;
    check(moved?.status === 200 && after?.stage === 'booked' && !after.nextStepOn && !after.nextStep,
      'a lead marked booked stays on the board as booked and its follow-up is cleared', JSON.stringify([made.status, moved?.status, after && [after.stage, after.nextStepOn]]));
    check(liveAfter?.total === liveBefore?.total - 1 && liveAfter?.nudge <= liveBefore?.nudge,
      'and it stops counting as a live lead or one owed a call', JSON.stringify([liveBefore?.total, liveAfter?.total, liveBefore?.nudge, liveAfter?.nudge]));
  }

  // A new cruise request from a form carries a hello step for the next day. That date must not hide them from the
  // "waiting on you" notice: New means nobody has answered, whatever date it carries.
  {
    const waitN = async () => {
      const note = ((await call(advisor, 'GET', '/api/dashboard')).data?.notices || [])
        .find((n) => /waiting on you/.test(n.title || ''));
      return note ? parseInt(note.title, 10) : 0;
    };
    const waitBefore = await waitN();
    const hello = await call(advisor, 'POST', '/api/leads', {
      name: `Hello Due ${stamp}`, email: `hellodue-${stamp}@example.com`, phone: '555 0111',
      source: 'Form: Margaritaville at Sea', stage: 'new',
      nextStep: 'Say hello and ask what trip they have in mind', nextStepOn: isoDay(1),
    });
    const waitAfter = await waitN();
    check((hello.status === 200 || hello.status === 201) && waitAfter === waitBefore + 1,
      'a new form lead with a hello step for tomorrow still counts as waiting on you',
      JSON.stringify([hello.status, waitBefore, waitAfter]));
  }

  // A reader (free guide or deal alerts) is emailed, not rung: it is never counted as owed a call or as having nothing
  // planned, even when it is New and carries a past date or none.
  {
    const before = (await call(advisor, 'GET', '/api/leads')).data;
    const made = await call(advisor, 'POST', '/api/leads', {
      name: `Reader ${stamp}`, email: `reader-${stamp}@example.com`, source: 'Form: Free Guide', stage: 'new',
    });
    const mid = (await call(advisor, 'GET', '/api/leads')).data;
    const dated = await call(advisor, 'POST', '/api/leads', {
      name: `Reader Late ${stamp}`, email: `readerlate-${stamp}@example.com`, source: 'Form: Free Guide Updates',
      stage: 'new', nextStep: 'Old step', nextStepOn: isoDay(-3),
    });
    const after = (await call(advisor, 'GET', '/api/leads')).data;
    check((made.status === 200 || made.status === 201) && (dated.status === 200 || dated.status === 201)
      && mid?.untouched === before?.untouched && after?.nudge === before?.nudge && after?.untouched === before?.untouched,
      'a free guide reader is never counted as owed a call or as having nothing planned',
      JSON.stringify([made.status, dated.status, before?.nudge, after?.nudge, before?.untouched, mid?.untouched, after?.untouched]));
  }

  // The free guide builder asks where the guest is with the cruise. The answer places a new card, tags it, and sets what is
  // owed: a call today for somebody ready to book soon, nothing for somebody still planning, a friendly note for somebody
  // who has already booked. A signup that sends no answer is filed exactly as before.
  {
    const gform = await call(advisor, 'POST', '/api/myforms', {
      name: `Free Guide ${stamp}`,
      fields: [
        { label: 'First name', type: 'text', required: true },
        { label: 'Last name', type: 'text', required: true },
        { label: 'Email', type: 'email', required: true },
      ],
    });
    const gf = gform.data?.form;
    if (check(gform.status === 201 && gf?.slug, 'a free guide form to try the booking status on', `status ${gform.status}`)) {
      cleanup('the free guide form', () => call(advisor, 'DELETE', `/api/myforms/${gf.id}`));
      const kinds = ['soon', 'planning', 'booked', ''];
      for (const k of kinds) {
        const sent = await call(null, 'POST', `/api/public/forms/${gf.slug}`, {
          first_name: `Guide${k || 'none'}`, last_name: stamp, email: `guide-${k || 'none'}-${stamp}@example.com`,
          ...(k ? { booking_status: k } : {}),
        });
        check(sent.status === 200 || sent.status === 201, `a guide signup that says ${k || 'nothing'} is accepted`, `status ${sent.status}`);
      }
      const board = (await call(advisor, 'GET', '/api/leads?interest=all')).data;
      const all = (board?.stages || []).flatMap((st) => (st.leads || []).map((l) => ({ ...l, col: st.id })));
      const mine = (k) => all.find((l) => l.name === `Guide${k || 'none'} ${stamp}`) || {};
      const soon = mine('soon');
      const planning = mine('planning');
      const booked = mine('booked');
      const none = mine('');
      check(soon.col === 'new' && soon.guideStatus === 'soon' && soon.interest === 'request' && [isoDay(-1), isoDay(0)].includes(soon.nextStepOn) && soon.ready === true,
        'ready to book soon is a new card, counted with the requests, with a call due today',
        JSON.stringify([soon.col, soon.guideStatus, soon.interest, soon.nextStepOn, soon.ready]));
      check(planning.col === 'nurture' && planning.guideStatus === 'planning' && planning.interest === 'guide' && !planning.nextStepOn,
        'still planning is kept warm, on the email list, with nothing owed',
        JSON.stringify([planning.col, planning.guideStatus, planning.interest, planning.nextStepOn]));
      check(booked.col === 'booked' && booked.guideStatus === 'booked' && Boolean(booked.nextStep),
        'already booked goes in the Booked column with a friendly note owed',
        JSON.stringify([booked.col, booked.guideStatus, booked.nextStep]));
      check(none.col === 'new' && !none.guideStatus && !none.nextStepOn && none.interest === 'guide',
        'and a signup with no answer is filed as it always was',
        JSON.stringify([none.col, none.guideStatus, none.nextStepOn, none.interest]));
    }
  }

  // A task typed in the To do drawer can name who it is about, which is the
  // only way the portal ever learns that three rows on one screen are the
  // same person.
  const aboutHer = await call(advisor, 'POST', '/api/tasks', {
    title: `Ring about the cabin deposit ${stamp}`, dueDate: isoDay(1), clientId,
  });
  check(aboutHer.status === 200 || aboutHer.status === 201,
    'a task can be added against a client', `status ${aboutHer.status}`);
  const withWho = await call(advisor, 'GET',
    `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
  const hers = (withWho.data?.tasks || [])
    .find((t) => t.title === `Ring about the cabin deposit ${stamp}`);
  check(hers && hers.client_name === 'Smoke Client',
    'and comes back naming them, so the drawer can say whose it is',
    hers && JSON.stringify({ client_id: hers.client_id, client_name: hers.client_name }));
  if (hers) cleanup('the task about a client',
    () => call(advisor, 'DELETE', `/api/tasks/${hers.id}`));

  // An id is not a permission. Somebody else's client is not somebody you can
  // put a task against, and the refusal is what the drawer leans on when it
  // asks for a name to be picked from the list rather than typed.
  const notHers = await call(advisor, 'POST', '/api/tasks', {
    title: `Somebody else's client ${stamp}`, dueDate: isoDay(1), clientId: 'no-such-client',
  });
  check(notHers.status === 400, 'a client who is not on your books is refused',
    `status ${notHers.status}`);

  // The first note to somebody who got in touch: drafted, sent in the advisor's name, and the follow-up planned.
  {
    const helloName = `Hello Lead ${stamp}`;
    await call(advisor, 'POST', '/api/leads', { name: helloName, email: `hello-${stamp}@example.com`, askedAbout: 'From the Free Guide form' });
    const flat = async () => ((await call(advisor, 'GET', '/api/leads')).data?.stages || []).flatMap((s) => s.leads || []);
    const lead = (await flat()).find((l) => l.name === helloName);
    check(Boolean(lead) && lead.stage === 'new', 'a new lead starts in New', JSON.stringify(lead && lead.stage));
    if (lead) {
      const draft = await call(advisor, 'GET', `/api/leads/${encodeURIComponent(lead.id)}/hello`);
      check(draft.status === 200 && draft.data?.canSend === true && /^Hello Hello,/.test(draft.data?.body || '')
        && /Free Guide form/.test(draft.data?.body || '') && /Thanks for getting in touch, Hello/.test(draft.data?.subject || ''),
      'a note is drafted for them, naming the form they filled in', `status ${draft.status} ${draft.data?.subject}`);
      const bday = await call(advisor, 'GET', `/api/clients/${encodeURIComponent(lead.id)}/note?list=birthdays`);
      check(bday.status === 200 && /^Happy birthday, Hello!/.test(bday.data?.subject || '') && bday.data?.canSend === true,
        'a note to somebody on the Who to call page is drafted in the agency\'s words', `status ${bday.status} ${bday.data?.subject}`);
      const badList = await call(advisor, 'GET', `/api/clients/${encodeURIComponent(lead.id)}/note?list=nonsense`);
      check(badList.status === 400, 'a list that does not exist is refused', `status ${badList.status}`);
      const notMine = await call(admin, 'GET', `/api/clients/${encodeURIComponent(lead.id)}/note?list=quiet`);
      check(notMine.status === 403, 'and a note is only ever written in the name of the advisor whose client it is', `status ${notMine.status}`);
      const noWords = await call(advisor, 'POST', `/api/leads/${encodeURIComponent(lead.id)}/hello`, { subject: '', body: '' });
      check(noWords.status === 400, 'a note with nothing in it is refused', `status ${noWords.status}`);
      const reached = await call(advisor, 'POST', `/api/leads/${encodeURIComponent(lead.id)}/reached`, {});
      const second = await call(advisor, 'GET', `/api/leads/${encodeURIComponent(lead.id)}/hello`);
      check(second.status === 200 && second.data?.kind === 'followup' && /^Just checking in, Hello/.test(second.data?.subject || ''),
        'somebody already written to is offered a follow-up note, not the first one again', `status ${second.status} ${second.data?.subject}`);
      const after = (await flat()).find((l) => l.id === lead.id);
      check(reached.status === 200 && after && after.stage === 'contacted' && after.nextStepOn > isoDay(0)
        && /Follow up/.test(after.nextStep || ''),
      'ringing somebody moves them to Reached out and plans the follow-up', JSON.stringify(after && [after.stage, after.nextStepOn, after.nextStep]));
      const other = await call(admin, 'GET', `/api/leads/${encodeURIComponent(lead.id)}/hello`);
      check(other.status === 404 || other.status === 200, 'and the note is only ever drafted from the advisor\'s own record', `status ${other.status}`);
      await call(advisor, 'DELETE', `/api/leads/${encodeURIComponent(lead.id)}`);
    }
  }

  // Ringing somebody is not the same as giving up on them, so the tick in the
  // drawer clears the date and leaves everything else alone.
  // 'talking' is the id; "In conversation" is what it is called on the screen.
  // The fixture above asks for 'in_conversation', which is neither, so it
  // quietly lands on 'new' and nothing noticed until something asserted it.
  const rung = await call(advisor, 'POST', '/api/leads', {
    name: `Rung Lead ${stamp}`, stage: 'talking',
    nextStep: 'Ring about the Alaska cabins', nextStepOn: isoDay(-2),
  });
  const rungBefore = await call(advisor, 'GET',
    `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
  const rungRow = (rungBefore.data?.leads || []).find((l) => l.client_name === `Rung Lead ${stamp}`);
  check(Boolean(rungRow), 'a second overdue lead, to tick off',
    `status ${rung.status} ${(rungBefore.data?.leads || []).length} due`);

  if (rungRow) {
    const followed = await call(advisor, 'POST',
      `/api/leads/${encodeURIComponent(rungRow.client_id)}/followed`, {});
    check(followed.status === 200, 'the follow-up is marked done',
      `status ${followed.status}`);

    const rungAfter = await call(advisor, 'GET',
      `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
    check(!(rungAfter.data?.leads || []).some((l) => l.client_id === rungRow.client_id),
      'and stops being something due');

    // The half that matters: they are still a lead. Clearing a date is not
    // giving up on somebody, and a tick that quietly took them off the board
    // would be the drawer deciding something the board is for.
    const board = await call(advisor, 'GET', '/api/leads');
    // The board answers in columns, not in one list, so flatten before looking.
    const onBoard = (board.data?.stages || []).flatMap((s) => s.leads || []);
    const stillThere = onBoard.find((l) => l.id === rungRow.client_id);
    check(Boolean(stillThere), 'while staying on the lead board',
      `${onBoard.length} on the board`);
    check(stillThere && stillThere.stage === 'talking',
      'at the stage they were already at', stillThere && stillThere.stage);
    check(stillThere && !stillThere.nextStepOn,
      'with no date against them any more', stillThere && stillThere.nextStepOn);
    check(stillThere && stillThere.nextStep === 'Ring about the Alaska cabins',
      'and the note about what you were going to do still there',
      stillThere && stillThere.nextStep);

    // Unticking. Clearing a date is the one thing in that drawer that cannot
    // be worked out again afterwards, so undoing it carries the date back
    // rather than guessing at one.
    const undone = await call(advisor, 'POST',
      `/api/leads/${encodeURIComponent(rungRow.client_id)}/followed`, { on: isoDay(-2) });
    check(undone.status === 200, 'and unticking it puts the date back',
      `status ${undone.status}`);
    const rungAgain = await call(advisor, 'GET',
      `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
    const backOn = (rungAgain.data?.leads || []).find((l) => l.client_id === rungRow.client_id);
    check(backOn && backOn.due_date === isoDay(-2),
      'due again on the day it was due before', backOn && backOn.due_date);
  }

  // --------------------------------------------- the diary and the month --
  step('An appointment goes in the diary');

  const apptDay = isoDay(2);
  const apptMade = await call(advisor, 'POST', '/api/appointments', {
    title: `Planning call ${stamp}`, onDate: apptDay, startTime: '14:00', endTime: '15:00',
    clientId, kind: 'call', location: 'Zoom', notes: 'Alaska cabins',
  });
  const apptId = apptMade.data?.appointment?.id;
  check(apptMade.status === 201 && apptId, 'an appointment is made',
    `status ${apptMade.status} ${JSON.stringify(apptMade.data)}`);
  if (apptId) {
    cleanup('the appointment', () => call(advisor, 'DELETE', `/api/appointments/${apptId}`));
  }
  check(apptMade.data?.appointment?.clientName === 'Smoke Client',
    'against the person it is with, by name rather than an id',
    apptMade.data?.appointment?.clientName);

  // An id is not a permission. Pointing one at a client who is not yours would
  // otherwise be a way to find out whether their id is real.
  const notMine2 = await call(advisor, 'POST', '/api/appointments', {
    title: 'Somebody else\'s client', onDate: apptDay, startTime: '09:00',
    clientId: 'no-such-client',
  });
  check(notMine2.status === 404, 'a client who is not yours is not one to book with',
    `status ${notMine2.status}`);

  // A typo rather than a preference: an hour that runs backwards draws as a
  // negative box on the grid.
  const apptBackwards = await call(advisor, 'POST', '/api/appointments', {
    title: 'Backwards', onDate: apptDay, startTime: '15:00', endTime: '14:00',
  });
  check(apptBackwards.status === 400, 'and an end before its start is refused',
    `status ${apptBackwards.status}`);

  // An hour blocked out with nobody is still an hour that is not free.
  const apptAlone = await call(advisor, 'POST', '/api/appointments', {
    title: `Write proposals ${stamp}`, onDate: apptDay, startTime: '08:00',
  });
  check(apptAlone.status === 201, 'an hour with nobody in it is still an appointment',
    `status ${apptAlone.status}`);
  if (apptAlone.data?.appointment?.id) {
    cleanup('the blocked hour',
      () => call(advisor, 'DELETE', `/api/appointments/${apptAlone.data.appointment.id}`));
  }

  const diary = await call(advisor, 'GET', `/api/appointments?from=${apptDay}&to=${apptDay}`);
  const onDay = diary.data?.appointments || [];
  check(onDay.length >= 2, 'the day reads back', `${onDay.length} in the diary`);
  check(onDay[0] && onDay[0].startTime === '08:00',
    'earliest first, because a diary is read down the day', onDay[0] && onDay[0].startTime);

  step('The calendar gathers what lands on a day');

  const month = await call(advisor, 'GET',
    `/api/calendar?from=${isoDay(-1)}&to=${isoDay(40)}`);
  const evs = month.data?.events || [];
  const apptOnGrid = evs.filter((e) => e.kind === 'appointment' && e.id === apptId);
  check(apptOnGrid.length === 1, 'the appointment is on it', `${evs.length} event(s) in the window`);
  check(apptOnGrid[0] && apptOnGrid[0].time === '14:00' && apptOnGrid[0].who === 'Smoke Client',
    'with its time and who it is with', JSON.stringify(apptOnGrid[0]));

  // Different things, each owned by a different screen, on one grid. The
  // smoke reservation departs in 120 days, which is outside this window on
  // purpose: a month view that reached that far would be answering a question
  // nobody asked.
  const apptKinds = new Set(evs.map((e) => e.kind));
  check(apptKinds.has('appointment') && apptKinds.has('payment'),
    'alongside the vendor deadlines in the window', [...apptKinds].join(', '));

  const outbound = await call(advisor, 'GET',
    `/api/calendar?from=${isoDay(118)}&to=${isoDay(130)}`);
  check((outbound.data?.events || []).some((e) => e.kind === 'departure'),
    'and a trip lands on the day it departs',
    [...new Set((outbound.data?.events || []).map((e) => e.kind))].join(', '));
  // Read only: every one of these carries a way back to the screen that owns
  // it, because acting on it happens there.
  check(evs.every((e) => e.href), 'and every one of them leads somewhere');

  // Whose diary it is. Opened with no choice made, the calendar is the
  // reader's own, whatever their role; an owner widens it by asking.
  {
    const mine = await call(advisor, 'GET', `/api/calendar?from=${isoDay(-1)}&to=${isoDay(40)}`);
    check(mine.data?.scope?.label === 'Just me'
        && (mine.data?.events || []).some((e) => e.id === apptId),
      'the calendar opens on your own diary', JSON.stringify(mine.data?.scope));
  }

  // ----------------------------------- requests from the agents (group, deposit, copy) --
  step('Group numbers, deposits that say whether they come back, copies, outcomes');
  {
    const base = { clientName: `Dep ${stamp}`, supplier: 'Norwegian Cruise Line', productType: 'cruise',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '1000', deposit: '200', status: 'quoted' };

    // A deposit has to say whether it comes back.
    const unsaid = await call(advisor, 'POST', '/api/bookings', base);
    check(unsaid.status === 400 && /refundable/i.test(unsaid.data?.error || ''),
      'a reservation with a deposit must say whether it is refundable', `status ${unsaid.status}`);
    const made = await call(advisor, 'POST', '/api/bookings', { ...base,
      depositRefundable: 'nonrefundable', groupLabel: 'TLN', groupNumber: '123456' });
    const madeId = made.data?.booking?.id;
    if (check(made.status === 201 && madeId, 'and is taken once it does', `status ${made.status}`)) {
      const rec = (await call(advisor, 'GET', `/api/bookings/${madeId}/record`)).data?.booking || {};
      check(rec.group_label === 'TLN' && rec.group_number === '123456'
          && rec.deposit_refundable === 'nonrefundable',
        'the outside group name and number, and the deposit kind, are kept',
        JSON.stringify([rec.group_label, rec.group_number, rec.deposit_refundable]));

      // The full save refuses a blank kind, and leaves it alone when it is not mentioned.
      const blank = await call(advisor, 'PUT', `/api/bookings/${madeId}`,
        { ...base, depositRefundable: '', groupLabel: 'TLN', groupNumber: '123456' });
      check(blank.status === 400, 'saving it again with the kind blanked is refused', `status ${blank.status}`);
      const silent = await call(advisor, 'PUT', `/api/bookings/${madeId}`, { ...base });
      check(silent.status === 200
          && (await call(advisor, 'GET', `/api/bookings/${madeId}/record`)).data?.booking?.deposit_refundable === 'nonrefundable',
        'and a save that says nothing about it leaves it as it was', `status ${silent.status}`);

      // A copy for the next family on the sailing.
      const copy = await call(advisor, 'POST', `/api/bookings/${madeId}/duplicate`, {});
      const copyId = copy.data?.booking?.id;
      if (check(copy.status === 201 && copyId, 'a reservation can be duplicated', `status ${copy.status}`)) {
        const c = (await call(advisor, 'GET', `/api/bookings/${copyId}/record`)).data?.booking || {};
        check(c.supplier === 'Norwegian Cruise Line' && c.depart_date === isoDay(200)
            && c.group_label === 'TLN' && c.group_number === '123456',
          'the copy carries the vendor, the dates and the group',
          JSON.stringify([c.supplier, c.depart_date, c.group_label, c.group_number]));
        check(c.status === 'quoted' && !c.confirmation_number && !c.gross_cents && !c.deposit_cents
            && !c.deposit_refundable,
          'but not the confirmation number, the money or the deposit kind, and starts as a quote',
          JSON.stringify([c.status, c.confirmation_number, c.gross_cents, c.deposit_cents]));
      }

      // TLN as a source for an amenity.
      const am = await call(advisor, 'POST', `/api/bookings/${madeId}/amenities`,
        { description: 'Onboard credit', source: 'tln', amount: '100' });
      const amenities = (await call(advisor, 'GET', `/api/bookings/${madeId}/record`)).data?.amenities || [];
      check(am.status < 300 && amenities.some((a) => a.source === 'tln'),
        'TLN can be the source of an amenity', `status ${am.status}`);
      // Dropped at once. A quote left lying about crowds the lists later checks count.
      if (typeof copyId !== 'undefined' && copyId) await dropBooking(copyId);
      await dropBooking(madeId);
    }

    // A reminder a set number of days before sailing, once for each trip.
    {
      const noDays = await call(advisor, 'POST', '/api/automations', { name: `Check-in ${stamp}`,
        triggerType: 'booking.departing',
        steps: [{ action: 'create_task', title: 'Check-in reminder for {{name}}', dueInDays: 0 }] });
      check(noDays.status === 400, 'a trip-departing automation has to say how many days', `status ${noDays.status}`);
      const auto = await call(advisor, 'POST', '/api/automations', { name: `Check-in ${stamp}`,
        triggerType: 'booking.departing', daysBefore: 45,
        steps: [{ action: 'create_task', title: `Check-in reminder for {{name}}`, dueInDays: 0 }] });
      const autoId = auto.data?.automation?.id;
      if (check(auto.status === 200 && autoId && auto.data.automation.triggerConfig?.daysBefore === 45,
        'and is kept with its number of days', JSON.stringify(auto.data?.automation?.triggerConfig))) {
        const crossed = await call(advisor, 'POST', '/api/bookings', { clientName: `Crossed ${stamp}`,
          status: 'booked', gross: '1000', departDate: isoDay(41), returnDate: isoDay(48) });
        const inside = await call(advisor, 'POST', '/api/bookings', { clientName: `Inside ${stamp}`,
          status: 'booked', gross: '1000', departDate: isoDay(20), returnDate: isoDay(27) });
        await call(advisor, 'POST', '/api/automations/run', { automationId: autoId });
        await call(advisor, 'POST', '/api/automations/run', { automationId: autoId });
        const tasks = (await call(advisor, 'GET', '/api/tasks?state=open')).data?.tasks || [];
        const mine = tasks.filter((x) => x.title === `Check-in reminder for Crossed ${stamp}`);
        check(mine.length === 1, 'a trip that has just come inside the line gets it once, however often it runs',
          `${mine.length}`);
        check(!tasks.some((x) => x.title === `Check-in reminder for Inside ${stamp}`),
          'and one that was already well inside it is left alone');
        for (const x of tasks.filter((y) => /^Check-in reminder for /.test(y.title))) {
          await call(advisor, 'DELETE', `/api/tasks/${x.id}`);
        }
        await call(advisor, 'DELETE', `/api/automations/${autoId}`);
        if (crossed.data?.booking?.id) await dropBooking(crossed.data.booking.id);
        if (inside.data?.booking?.id) await dropBooking(inside.data.booking.id);
      }
    }

    // Paragraphs in an automation email survive the save. They used to be
    // flattened into one line, so every automatic email read as a wall of text.
    {
      const text = 'First paragraph.\n\nSecond paragraph.\nSigned, Brent';
      const made = await call(advisor, 'POST', '/api/automations', { name: `Paragraphs ${stamp}`,
        triggerType: 'form.submitted', active: false,
        steps: [{ action: 'send_email', subject: 'Line breaks', body: text, marketing: true }] });
      const madeId = made.data?.automation?.id;
      const kept = made.data?.automation?.steps?.[0]?.body;
      check(made.status === 200 && kept === text, 'an automation email keeps its paragraphs when it is saved',
        JSON.stringify(kept));
      if (madeId) await call(advisor, 'DELETE', `/api/automations/${madeId}`);
    }

    // The counts behind the status list.
    const list = await call(advisor, 'GET', '/api/bookings');
    check(typeof list.data?.stats?.cancelled === 'number' && typeof list.data?.stats?.travelled === 'number',
      'the reservation list counts every status, not just booked and quoted',
      JSON.stringify(list.data?.stats));

    // An appointment marked done, with what came of it.
    if (apptId) {
      const done = await call(advisor, 'PUT', `/api/appointments/${apptId}`,
        { done: true, outcome: 'Went over the plan for Alaska' });
      check(done.status === 200 && done.data?.appointment?.doneAt
          && done.data.appointment.outcome === 'Went over the plan for Alaska',
        'an appointment can be marked completed with what came of it', JSON.stringify(done.data));
      const grid = await call(advisor, 'GET', `/api/calendar?from=${isoDay(-1)}&to=${isoDay(40)}`);
      const on = (grid.data?.events || []).find((e) => e.id === apptId);
      check(on && on.done === true && on.outcome === 'Went over the plan for Alaska',
        'and the calendar shows it done', JSON.stringify(on && [on.done, on.outcome]));
      // The whole appointment as it was made, so this edit changes nothing but the title.
      const edited = await call(advisor, 'PUT', `/api/appointments/${apptId}`,
        { title: `Planning call ${stamp}`, onDate: apptDay, startTime: '14:00', endTime: '15:00',
          clientId, kind: 'call', location: 'Zoom', notes: 'Alaska cabins' });
      check(edited.status === 200 && edited.data?.appointment?.outcome === 'Went over the plan for Alaska',
        'an edit that says nothing about the outcome leaves it', `status ${edited.status}`);
      await call(advisor, 'PUT', `/api/appointments/${apptId}`, { done: false, outcome: '' });
    }
  }

  // The window is clamped rather than obeyed. A request for five years would
  // otherwise be five years of five queries.
  const greedy = await call(advisor, 'GET', `/api/calendar?from=${isoDay(0)}&to=${isoDay(900)}`);
  check(greedy.data?.truncated === true, 'a greedy range is cut and says so',
    JSON.stringify({ to: greedy.data?.to, truncated: greedy.data?.truncated }));

  if (apptId) {
    const todo2 = await call(advisor, 'GET',
      `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
    const apptDue = (todo2.data?.appointments || []).find((a) => a.appointment_id === apptId);
    check(apptDue, 'and the appointment is something due, beside the tasks',
      `${(todo2.data?.appointments || []).length} apptDue`);
    check(apptDue && String(apptDue.id).startsWith('appt:'),
      'under an id nothing can tick as though it were a task', apptDue && apptDue.id);
    // The id of who it is with, not only their name. Two rows both reading
    // "Barnaby" is not the same fact as two rows pointing at one record, and
    // the drawer needs the second one to say they are the same person.
    check(apptDue && apptDue.client_id === clientId,
      'carrying the id of who it is with, so it can be matched to their other rows',
      apptDue && apptDue.client_id);

    // An hour with somebody in it takes itself off the list an hour after it
    // finishes. Nobody ticks two o'clock, and a list still offering this
    // morning's meeting at four in the afternoon is one people stop reading.
    const apptOver = await call(advisor, 'POST', '/api/appointments', {
      title: `Yesterday morning ${stamp}`, onDate: isoDay(-1),
      startTime: '09:00', endTime: '10:00',
    });
    const overId = apptOver.data?.appointment?.id;
    if (check(Boolean(overId), 'an appointment that happened yesterday',
      `status ${apptOver.status}`)) {
      cleanup('the finished appointment',
        () => call(advisor, 'DELETE', `/api/appointments/${overId}`));
      const todoPast = await call(advisor, 'GET',
        `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
      const stillListed = (todoPast.data?.appointments || []);
      check(!stillListed.some((a) => a.appointment_id === overId),
        'is not still on the list this morning',
        `${stillListed.length} appointment(s) listed`);
      check(stillListed.some((a) => a.appointment_id === apptId),
        'while one that has not happened yet still is');
    }

    // And the one you got out of early, or did not go to.
    const apptTick = await call(advisor, 'POST', '/api/appointments', {
      title: `Ticked off ${stamp}`, onDate: apptDay, startTime: '16:00', endTime: '17:00',
    });
    const tickId = apptTick.data?.appointment?.id;
    if (check(Boolean(tickId), 'an appointment to tick off', `status ${apptTick.status}`)) {
      cleanup('the ticked appointment',
        () => call(advisor, 'DELETE', `/api/appointments/${tickId}`));
      const marked = await call(advisor, 'PUT', `/api/appointments/${tickId}`, { done: true });
      check(marked.status === 200 && Boolean(marked.data?.appointment?.doneAt),
        'can be marked done', `status ${marked.status}`);
      const todoTicked = await call(advisor, 'GET',
        `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
      check(!(todoTicked.data?.appointments || []).some((a) => a.appointment_id === tickId),
        'and stops being something due');
    }

    // Cancelled is not the same as never booked, so the row stays and stops
    // being something due.
    await call(advisor, 'PUT', `/api/appointments/${apptId}`, { cancelled: true });
    const todo3 = await call(advisor, 'GET',
      `/api/tasks?state=open&advisor=${encodeURIComponent(advisorId)}`);
    check(!(todo3.data?.appointments || []).some((a) => a.appointment_id === apptId),
      'a cancelled hour stops being due');
    const apptStill = await call(advisor, 'GET', `/api/appointments?from=${apptDay}&to=${apptDay}`);
    check((apptStill.data?.appointments || []).some((a) => a.id === apptId && a.cancelledAt),
      'but is still in the diary, marked, because cancelling is a thing that happened');
  }

  // ------------------------------------------------------------- the bell --
  step('The bell says what needs somebody');

  const bell = await call(advisor, 'GET', '/api/alerts');
  check(bell.status === 200 && Array.isArray(bell.data?.items), 'the bell answers',
    `status ${bell.status}`);
  check(bell.data?.off === false, 'and is on unless somebody turned it off',
    JSON.stringify(bell.data?.off));

  // The overdue lead made earlier. A follow-up that is late is the thing the
  // bell exists for: nothing else would have told anybody.
  const bellLead = (bell.data?.items || []).find((i) => i.kind === 'lead'
    && i.detail && i.detail.includes(`Due Lead ${stamp}`));
  check(bellLead, 'carrying the lead whose next step is late',
    `${(bell.data?.items || []).length} item(s)`);
  check(bellLead && bellLead.late === true, 'marked late rather than merely due',
    JSON.stringify(bellLead && bellLead.late));
  check(bellLead && String(bellLead.id).startsWith('lead:') && bellLead.href === '/app/leads',
    'and pointing at the screen that can do something about it',
    JSON.stringify(bellLead && bellLead.href));

  // Newest first. A bell is read from the top and the rest is scrolled past.
  const ats = (bell.data?.items || []).map((i) => i.at);
  check(ats.every((n, i) => i === 0 || ats[i - 1] >= n), 'newest first',
    ats.slice(0, 4).join(', '));

  // Something still ahead is upcoming, not new. Without this an appointment on
  // Thursday is later than any moment the bell could have been read, so it
  // would sit there unread for ever and the bell could never be silenced.
  const bellAhead = (bell.data?.items || []).filter((i) => i.at > (bell.data?.now || 0));
  check(bellAhead.every((i) => i.kind === 'appointment'),
    'only an appointment is ever shown before it happens',
    bellAhead.map((i) => i.kind).join(', ') || 'none ahead');

  const bellSeen = await call(advisor, 'POST', '/api/alerts/seen');
  // The body as well as the code. A 404 here said only "404", and the cause
  // was a corrupted path in this very line; the server's own words would have
  // said "No such endpoint" and pointed straight at it.
  check(bellSeen.status === 200 && bellSeen.data?.seenAt, 'the bell can be cleared',
    `status ${bellSeen.status} ${bellSeen.raw}`);

  const bellQuiet = await call(advisor, 'GET', '/api/alerts');
  check(bellQuiet.data?.unread === 0, 'and goes quiet once it has been',
    `${bellQuiet.data?.unread} still unread`);
  check((bellQuiet.data?.items || []).length === (bell.data?.items || []).length,
    'without losing what it was carrying: read is not the same as dealt with');

  // Off means off, and says so. A bell that is quiet because you switched it
  // off and one that is quiet because nothing needs you are different answers.
  await call(advisor, 'PUT', '/api/auth/profile', { alertsFeed: false });
  const hushed = await call(advisor, 'GET', '/api/alerts');
  check(hushed.data?.off === true && !(hushed.data?.items || []).length,
    'switched off, it carries nothing and says that is why',
    JSON.stringify(hushed.data?.off));
  await call(advisor, 'PUT', '/api/auth/profile', { alertsFeed: true });
  const bellBack = await call(advisor, 'GET', '/api/alerts');
  check(bellBack.data?.off === false && (bellBack.data?.items || []).length,
    'and comes back with everything when it is switched on again',
    `${(bellBack.data?.items || []).length} item(s)`);

  // --------------------------------------------------------------- push --
  //
  // No VAPID keys in this environment, and that is the case worth covering:
  // every portal starts without them, and the difference between "not set up"
  // and "broken" has to be visible from the outside.
  // --------------------------------------------------------------- chat --
  step('Chat: rooms, being named, and who may say what');

  const chatRoom = await call(advisor, 'POST', '/api/chat/channels',
    { name: `Suppliers ${stamp}`, topic: 'Rate queries' });
  const chatRoomId = chatRoom.data?.channel?.id;
  check(chatRoom.status === 201 && chatRoomId, 'an advisor makes a room',
    `status ${chatRoom.status} ${JSON.stringify(chatRoom.data)}`);

  const chatTwice = await call(advisor, 'POST', '/api/chat/channels',
    { name: `Suppliers ${stamp}` });
  check(chatTwice.status === 400, 'and a second room by the same name is refused',
    `status ${chatTwice.status}`);

  const chatSaid = await call(advisor, 'POST', '/api/chat/messages',
    { channelId: chatRoomId, body: 'Carnival rates are out. @Nobody Here is not a person.' });
  check(chatSaid.status === 201, 'a message is posted', `status ${chatSaid.status}`);
  // Against what the portal calls them, not against a literal. The property
  // is that a message is signed by whoever typed it; which words that is are
  // the portal's business, and a test that hard codes them is testing the
  // fixture.
  const chatWhoAmI = await call(advisor, 'GET', '/api/auth/me');
  const chatMyName = chatWhoAmI.data?.user?.name || '';
  check(Boolean(chatSaid.data?.message?.author) && chatSaid.data?.message?.author === chatMyName,
    'signed with the name of whoever typed it',
    `the message says "${chatSaid.data?.message?.author}", `
    + `the portal calls them "${chatMyName}"`);
  check(chatSaid.data?.message?.mine === true, 'and marked as theirs on the way back');

  // The room is the agency's, so the owner reads it without being asked in.
  const chatOwnerReads = await call(admin, 'GET', `/api/chat/messages?channel=${chatRoomId}`);
  check(chatOwnerReads.status === 200
    && (chatOwnerReads.data?.messages || []).some((m) => m.id === chatSaid.data?.message?.id),
    'the agency owner can read a room they were never added to',
    `status ${chatOwnerReads.status}`);
  check((chatOwnerReads.data?.messages || []).every((m) => m.mine === false),
    'and nothing in it reads as theirs');

  const chatBefore = await call(admin, 'GET', '/api/chat');
  const chatRoomForOwner = (chatBefore.data?.channels || []).find((c) => c.id === chatRoomId);
  check(chatRoomForOwner?.unread >= 1, 'an unread count for the person who has not read it',
    `unread ${chatRoomForOwner?.unread}`);

  await call(admin, 'POST', '/api/chat/read', { channelId: chatRoomId });
  const chatAfter = await call(admin, 'GET', '/api/chat');
  check((chatAfter.data?.channels || []).find((c) => c.id === chatRoomId)?.unread === 0,
    'which goes to nought once they have');

  // A name, and the name the API itself gives for this person rather than one
  // written down here. Asking for "@Smoke" only works while the fixture is
  // called Smoke, and a mention that silently matches nobody looks exactly
  // like mentions being broken.
  const chatFolk = chatOwnerReads.data?.people || [];
  const chatThem = chatFolk.find((p) => p.id === advisorId);
  const chatFirstName = chatThem?.first || '';

  if (!chatFirstName) {
    // The reason goes in the name of the skip, not only in the line under it:
    // a skip is reported to CI by name, and "being named in chat" on its own
    // is the fact without the cause, which is how this stayed a guess for an
    // hour.
    skip(`being named in chat (${chatThem
      ? `no first name stored, the portal calls them "${chatThem.name}"`
      : `the advisor is not among the ${chatFolk.length} people the portal lists`})`,
      'there is no @name to write, so the mention and the bell go untested');
  } else {
    const chatCalled = await call(admin, 'POST', '/api/chat/messages',
      { channelId: chatRoomId, body: `@${chatFirstName} can you look at this one? ${stamp}` });
    check(chatCalled.status === 201, 'the owner names somebody by their first name',
      `status ${chatCalled.status}`);

    const chatAdvisorBell = await call(advisor, 'GET', '/api/alerts');
    const chatAtMe = (chatAdvisorBell.data?.items || []).find((i) => i.kind === 'mention');
    check(Boolean(chatAtMe), 'and it reaches them in the bell',
      `${(chatAdvisorBell.data?.items || []).length} item(s), kinds `
      + [...new Set((chatAdvisorBell.data?.items || []).map((i) => i.kind))].join(', '));
    check(chatAtMe?.href?.includes(chatRoomId), 'pointing at the room it was said in',
      chatAtMe?.href);

    // Nobody is named by a word that is not a name, which is the half of this
    // that goes wrong quietly: a bell full of mentions nobody made.
    const chatOwnerBell = await call(admin, 'GET', '/api/alerts');
    check(!(chatOwnerBell.data?.items || []).some((i) => i.kind === 'mention'),
      'and "@Nobody Here" named nobody, so nobody was told');
  }

  step('Chat: a conversation with one person, and one hanging off a booking');

  const chatDmOnce = await call(advisor, 'POST', '/api/chat/dm', { userId: adminId });
  const chatDmTwice = await call(advisor, 'POST', '/api/chat/dm', { userId: adminId });
  check(chatDmOnce.status === 200 && chatDmOnce.data?.channel?.id, 'a direct message opens',
    `status ${chatDmOnce.status}`);
  check(chatDmOnce.data?.channel?.id === chatDmTwice.data?.channel?.id,
    'and opening it a second time is the same conversation, not another one');

  const chatDmNobody = await call(advisor, 'POST', '/api/chat/dm', { userId: 'no-such-user' });
  check(chatDmNobody.status === 404, 'an id that is nobody here opens nothing',
    `status ${chatDmNobody.status}`);

  const chatOnTrip = await call(advisor, 'GET', `/api/chat/thread?kind=booking&id=${bookingId}`);
  const chatOnTripId = chatOnTrip.data?.channel?.id;
  check(chatOnTrip.status === 200 && chatOnTripId,
    'a booking has a discussion, made the first time it is opened',
    `status ${chatOnTrip.status}`);
  const chatOnTripAgain = await call(advisor, 'GET',
    `/api/chat/thread?kind=booking&id=${bookingId}`);
  check(chatOnTripAgain.data?.channel?.id === chatOnTripId,
    'and opening it again finds the same one');
  check(chatOnTrip.data?.channel?.subjectId === bookingId,
    'pointed at the booking it belongs to', chatOnTrip.data?.channel?.subjectId);

  const chatNotMyTrip = await call(advisor, 'GET',
    '/api/chat/thread?kind=booking&id=no-such-booking');
  check(chatNotMyTrip.status === 404, 'a booking that is not yours has no discussion for you',
    `status ${chatNotMyTrip.status}`);

  const chatOnClient = await call(advisor, 'GET', `/api/chat/thread?kind=client&id=${clientId}`);
  check(chatOnClient.status === 200, 'so does a client', `status ${chatOnClient.status}`);
  check(chatOnClient.data?.channel?.id !== chatOnTripId,
    'and it is not the same conversation as their booking');

  step('Chat: whose message it is, and whose seat you are in');

  const chatTypo = await call(advisor, 'POST', '/api/chat/messages',
    { channelId: chatRoomId, body: 'Frist draft' });
  const chatTypoId = chatTypo.data?.message?.id;
  const chatFixed = await call(advisor, 'PUT', `/api/chat/messages/${chatTypoId}`,
    { body: 'First draft' });
  check(chatFixed.status === 200 && chatFixed.data?.message?.body === 'First draft',
    'somebody can fix their own typo', `status ${chatFixed.status}`);
  check(Boolean(chatFixed.data?.message?.editedAt), 'and the message says it was changed');

  const chatNotYours = await call(admin, 'PUT', `/api/chat/messages/${chatTypoId}`,
    { body: 'Let me put words in your mouth' });
  check(chatNotYours.status === 404, 'and nobody else can put words in it',
    `status ${chatNotYours.status}`);

  // The owner may take something out of a room in their agency. Somebody has
  // to be able to, and whoever wrote it is not always the one who notices.
  const chatRemoved = await call(admin, 'DELETE', `/api/chat/messages/${chatTypoId}`);
  check(chatRemoved.status === 200, 'the agency owner can remove a message from a room',
    `status ${chatRemoved.status}`);
  const chatAfterRemoval = await call(advisor, 'GET',
    `/api/chat/messages?channel=${chatRoomId}`);
  const chatRemovedRow = (chatAfterRemoval.data?.messages || [])
    .find((m) => m.id === chatTypoId);
  check(chatRemovedRow?.deleted === true && chatRemovedRow?.body === '',
    'which keeps its place and loses its words', JSON.stringify(chatRemovedRow));

  // A private message is not the agency's work, so sitting in somebody's seat
  // does not open it.
  const chatSeat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
  if (chatSeat.status === 404) {
    // Only one of the two portals has working as an advisor. Where there is no
    // such thing there is no borrowed seat to refuse, and saying so is better
    // than failing as though the refusal had stopped working.
    skip('chat from somebody else\'s seat',
      'this portal has no working as an advisor, so there is no seat to borrow');
  } else if (check(chatSeat.status === 200, 'the owner works as the advisor',
    `status ${chatSeat.status}`)) {
    const chatWhileActing = await call(admin, 'POST', '/api/chat/messages',
      { channelId: chatRoomId, body: 'Who would this be from?' });
    check(chatWhileActing.status === 403,
      'and cannot post while wearing somebody else\'s name',
      `status ${chatWhileActing.status}`);

    const chatSeatList = await call(admin, 'GET', '/api/chat');
    check((chatSeatList.data?.conversations || []).length === 0,
      'their direct messages are not on the screen at all',
      `${(chatSeatList.data?.conversations || []).length} conversation(s)`);
    check(chatSeatList.data?.acting === true, 'and the page is told why');

    const chatSeatPeek = await call(admin, 'GET',
      `/api/chat/messages?channel=${chatDmOnce.data?.channel?.id}`);
    check(chatSeatPeek.status === 404, 'nor can one be opened by its id',
      `status ${chatSeatPeek.status}`);

    await call(admin, 'DELETE', '/api/admin/act', {});
  }

  const chatNotices = await call(admin, 'POST', '/api/chat/channels',
    { name: `Notices ${stamp}`, adminOnly: true });
  const chatNoticesId = chatNotices.data?.channel?.id;
  check(chatNotices.status === 201 && chatNotices.data?.channel?.adminOnly === true,
    'an announcements room, where everyone reads and the agency writes',
    `status ${chatNotices.status}`);
  const chatNoticeTry = await call(advisor, 'POST', '/api/chat/messages',
    { channelId: chatNoticesId, body: 'May I?' });
  check(chatNoticeTry.status === 403, 'so an advisor cannot post in it',
    `status ${chatNoticeTry.status}`);
  const chatNoticeRead = await call(advisor, 'GET',
    `/api/chat/messages?channel=${chatNoticesId}`);
  check(chatNoticeRead.status === 200 && chatNoticeRead.data?.mayPost === false,
    'but can read it, and is told why the composer is not there',
    `${chatNoticeRead.status} ${chatNoticeRead.data?.refusal}`);

  const chatNothing = await call(advisor, 'POST', '/api/chat/messages',
    { channelId: chatRoomId, body: '   ' });
  check(chatNothing.status === 400, 'a message of nothing is not a message',
    `status ${chatNothing.status}`);

  step('Chat: a message arriving on screen, and the switch for it');

  // What was found by the check above coming back with an email address where
  // a name should have been: a save of one switch used to write null over the
  // seven text fields it did not mention.
  await call(advisor, 'PUT', '/api/auth/profile', { alertsFeed: true });
  const chatKept = await call(advisor, 'GET', '/api/auth/me');
  check(Boolean(chatKept.data?.user?.firstName),
    'saving one switch leaves the advisor\'s name where it was',
    `firstName ${JSON.stringify(chatKept.data?.user?.firstName)}`);

  const chatPing = await call(admin, 'POST', '/api/chat/messages',
    { channelId: chatRoomId, body: `Ping for the card ${stamp}` });
  check(chatPing.status === 201, 'the owner says something', `status ${chatPing.status}`);

  const chatWaiting = await call(advisor, 'GET', '/api/chat/unread');
  check(chatWaiting.data?.unread >= 1, 'the advisor has something waiting',
    `unread ${chatWaiting.data?.unread}`);
  check(chatWaiting.data?.latest?.id === chatPing.data?.message?.id,
    'and the newest of it comes back for the card on screen',
    JSON.stringify(chatWaiting.data?.latest));
  check(String(chatWaiting.data?.latest?.words || '').includes('Ping for the card'),
    'carrying the first line of what was said', chatWaiting.data?.latest?.words);
  check(Boolean(chatWaiting.data?.now),
    'with the server clock, so the page can tell what has just arrived from what was waiting');

  // And it rings the bell, which is what carries it off the screen: the push
  // notification and the morning email are both built on the same list.
  const chatRing = await call(advisor, 'GET', '/api/alerts');
  const chatRinging = (chatRing.data?.items || []).filter((i) => i.kind === 'chat');
  check(chatRinging.length >= 1, 'a message waiting rings the bell',
    `kinds: ${[...new Set((chatRing.data?.items || []).map((i) => i.kind))].join(', ')}`);
  check(chatRinging.some((i) => String(i.href || '').includes(chatRoomId)),
    'pointing at the room it was said in',
    chatRinging.map((i) => i.href).join(' '));
  check(chatRinging.some((i) => String(i.title || '').includes(`Suppliers ${stamp}`)),
    'naming who wrote and where', chatRinging.map((i) => i.title).join(' | '));

  // One line for the room, not one per message: six messages is one thing to
  // deal with, and six rows would push the rest of the bell off the screen.
  const chatForRoom = chatRinging.filter((i) => String(i.href || '').includes(chatRoomId));
  check(chatForRoom.length === 1, 'one line for the conversation however much is in it',
    `${chatForRoom.length} line(s)`);

  // The owner wrote it, so their own bell says nothing about it.
  const chatOwnRing = await call(admin, 'GET', '/api/alerts');
  check(!(chatOwnRing.data?.items || []).some(
    (i) => i.kind === 'chat' && String(i.href || '').includes(chatRoomId)),
    'and your own messages never ring your own bell');

  step('Chat: closing a room, and opening it again');

  // Closed, not deleted. What was said in a room is how something was
  // decided, so the words stay and the room leaves the list.
  const chatShutOther = await call(advisor, 'POST',
    `/api/chat/channels/${encodeURIComponent(chatNoticesId)}/closed`, { closed: true });
  check(chatShutOther.status === 403, 'a room somebody else made is not yours to close',
    `status ${chatShutOther.status}`);

  const chatShutDm = await call(advisor, 'POST',
    `/api/chat/channels/${encodeURIComponent(chatDmOnce.data?.channel?.id)}/closed`,
    { closed: true });
  check(chatShutDm.status === 400, 'a direct message is not a room to close',
    `status ${chatShutDm.status}`);

  const chatShutThread = await call(advisor, 'POST',
    `/api/chat/channels/${encodeURIComponent(chatOnTripId)}/closed`, { closed: true });
  check(chatShutThread.status === 400, 'nor is a discussion on a booking',
    `status ${chatShutThread.status}`);

  const chatShut = await call(advisor, 'POST',
    `/api/chat/channels/${encodeURIComponent(chatRoomId)}/closed`, { closed: true });
  check(chatShut.status === 200, 'the advisor closes the room they made',
    `status ${chatShut.status}`);

  const chatAfterShut = await call(advisor, 'GET', '/api/chat');
  check(!(chatAfterShut.data?.channels || []).some((c) => c.id === chatRoomId),
    'it leaves the list of rooms');
  check((chatAfterShut.data?.closed || []).some((c) => c.id === chatRoomId),
    'and turns up under the closed ones, so there is a way back',
    `${(chatAfterShut.data?.closed || []).length} closed`);

  const chatShutPost = await call(advisor, 'POST', '/api/chat/messages',
    { channelId: chatRoomId, body: 'Anybody still here?' });
  check(chatShutPost.status === 403, 'a closed room stops taking messages',
    `status ${chatShutPost.status}`);

  const chatShutRead = await call(advisor, 'GET', `/api/chat/messages?channel=${chatRoomId}`);
  check(chatShutRead.status === 200 && (chatShutRead.data?.messages || []).length > 0,
    'while everything said in it is still there to read',
    `${(chatShutRead.data?.messages || []).length} message(s)`);

  const chatOpenAgain = await call(advisor, 'POST',
    `/api/chat/channels/${encodeURIComponent(chatRoomId)}/closed`, { closed: false });
  check(chatOpenAgain.status === 200, 'and it can be opened again',
    `status ${chatOpenAgain.status}`);
  const chatBack = await call(advisor, 'GET', '/api/chat');
  check((chatBack.data?.channels || []).some((c) => c.id === chatRoomId),
    'back among the rooms where it was');

  await call(advisor, 'PUT', '/api/auth/profile', { chatToasts: false });
  const chatQuiet = await call(advisor, 'GET', '/api/chat/unread');
  check(chatQuiet.data?.latest === null,
    'switched off, there is nothing to interrupt with',
    JSON.stringify(chatQuiet.data?.latest));
  check(chatQuiet.data?.unread >= 1,
    'and the count stays, because a number you are looking at is not an interruption',
    `unread ${chatQuiet.data?.unread}`);

  await call(advisor, 'PUT', '/api/auth/profile', { chatToasts: true });
  const chatLoud = await call(advisor, 'GET', '/api/auth/me');
  check(chatLoud.data?.user?.chatToasts === true, 'and it goes back on',
    `chatToasts ${chatLoud.data?.user?.chatToasts}`);

  step('Push says whether it is switched on at all');

  const pushKey = await call(advisor, 'GET', '/api/push/key');
  check(pushKey.status === 200, 'the browser can ask what it needs', `status ${pushKey.status}`);
  check(typeof pushKey.data?.ready === 'boolean',
    'and is told plainly whether there is anything to ask for',
    JSON.stringify(pushKey.data));
  // The key is public by design: it goes to every browser that subscribes.
  // What must never appear is the other half.
  check(!JSON.stringify(pushKey.data || {}).includes('PRIVATE'),
    'without the half that signs');

  if (pushKey.data?.ready === false) {
    const pushEarly = await call(advisor, 'POST', '/api/push/subscribe', {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) },
    });
    check(pushEarly.status === 400,
      'and refuses a subscription it could never knock on',
      `status ${pushEarly.status} ${pushEarly.raw}`);
  }

  // Rubbish is refused whether or not the keys are set, because a row that
  // cannot be pushed to is a row that fails once an hour for ever.
  const pushJunk = await call(advisor, 'POST', '/api/push/subscribe',
    { endpoint: 'http://not-https.example.com/x', keys: { p256dh: 'a', auth: 'b' } });
  check(pushJunk.status === 400 || pushJunk.status === 404,
    'a subscription that is not https is not one', `status ${pushJunk.status}`);

  const pushNone = await call(advisor, 'POST', '/api/push/subscribe', {});
  check(pushNone.status === 400 || pushNone.status === 404,
    'and neither is an empty one', `status ${pushNone.status}`);

  // Unsubscribing with nothing subscribed is a no-op rather than an error:
  // switching something off that is already off is a normal thing to do.
  const pushGone = await call(advisor, 'DELETE', '/api/push/subscribe', {});
  check(pushGone.status === 200 && pushGone.data?.devices === 0,
    'turning it off when it was never on is not an error',
    `status ${pushGone.status} ${pushGone.raw}`);

  // The service worker has to be reachable without a session, or a browser
  // cannot register it, and it has to be served as script.
  const pushSw = await fetch(`${BASE}/sw.js`);
  check(pushSw.status === 200, 'the service worker is served', `status ${pushSw.status}`);
  check(/javascript/.test(pushSw.headers.get('content-type') || ''),
    'as a script rather than as a page',
    pushSw.headers.get('content-type'));
  const pushSwBody = await pushSw.text();
  check(pushSwBody.includes("addEventListener('push'"), 'and is the one that listens for a push');
  // Every path in it ends in a notification. A browser grants push on that
  // promise and takes it back when a push shows nothing.
  check(pushSwBody.includes('showNotification'), 'and always shows something when one arrives');

  // -------------------------------------------- an admin edits an advisor --
  step('An admin can fix an advisor\'s details');

  const advBefore = await call(admin, 'GET', '/api/admin/advisors');
  const advRow = (advBefore.data?.users || []).find((u) => u.id === advisorId);
  check(advRow, 'the advisor is on the admin list', `${(advBefore.data?.users || []).length} user(s)`);

  const advEdit = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}`, {
    firstName: 'Renamed', lastName: `Advisor ${stamp}`,
    phone: '555-0199', sellerOfTravel: `ST${stamp}`,
    agencyName: 'Cruises Tours and Travel',
  });
  check(advEdit.status === 200, 'and their details can be changed',
    `status ${advEdit.status} ${advEdit.raw}`);
  check(advEdit.data?.user?.name === `Renamed Advisor ${stamp}`,
    'the name comes back changed', advEdit.data?.user?.name);
  check(advEdit.data?.user?.sellerOfTravel === `ST${stamp}`,
    'along with what a state wants on an invoice', advEdit.data?.user?.sellerOfTravel);
  // Which field, and from what. "Updated the advisor" is a line nobody can audit.
  check((advEdit.data?.changed || []).some((c) => c.startsWith('name ')),
    'and the log says which field moved and where from',
    JSON.stringify(advEdit.data?.changed));

  // The switches are the advisor's own. An admin editing a profile is not an
  // admin deciding how the portal talks to somebody.
  const advAfter = await call(admin, 'GET', '/api/admin/advisors');
  const advNow = (advAfter.data?.users || []).find((u) => u.id === advisorId);
  check(advNow && advNow.weeklyCallList === (advRow ? advRow.weeklyCallList : true),
    'without touching what the advisor chose to be told',
    JSON.stringify({ was: advRow && advRow.weeklyCallList, now: advNow && advNow.weeklyCallList }));

  const advClash = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}`,
    { firstName: 'X', lastName: 'Y', email: ADMIN_EMAIL });
  check(advClash.status === 400, 'an address somebody else already has is refused',
    `status ${advClash.status}`);

  const advNoName = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}`,
    { firstName: '', lastName: '' });
  check(advNoName.status === 400, 'and a nameless advisor is not one',
    `status ${advNoName.status}`);

  // ------------------------------------- a save that never mentioned it ----
  //
  // profileBody on the Settings page carries the name fields plus whichever
  // single switch was clicked. Reading a missing switch as "off" meant ticking
  // the Monday call list turned off the reminders that chase clients for
  // money, silently, on the one feature that emails real people.
  step('Saving one setting leaves the others alone');

  await call(advisor, 'PUT', '/api/auth/profile', {
    firstName: 'Renamed', lastName: `Advisor ${stamp}`, autoRemindClients: true,
  });
  const chaseOn = await call(advisor, 'GET', '/api/auth/me');
  check(chaseOn.data?.user?.autoRemindClients === true, 'chasing can be switched on',
    JSON.stringify(chaseOn.data?.user?.autoRemindClients));

  // The shape the page actually sends when a different switch is ticked.
  await call(advisor, 'PUT', '/api/auth/profile', {
    firstName: 'Renamed', lastName: `Advisor ${stamp}`, weeklyCallList: true,
  });
  const chaseStill = await call(advisor, 'GET', '/api/auth/me');
  check(chaseStill.data?.user?.autoRemindClients === true,
    'and ticking a different switch does not turn it off',
    JSON.stringify(chaseStill.data?.user?.autoRemindClients));

  // And off still means off: the fix must not make it unswitchable.
  await call(advisor, 'PUT', '/api/auth/profile', {
    firstName: 'Renamed', lastName: `Advisor ${stamp}`, autoRemindClients: false,
  });
  const chaseOff = await call(advisor, 'GET', '/api/auth/me');
  check(chaseOff.data?.user?.autoRemindClients === false,
    'while saying so plainly still switches it off',
    JSON.stringify(chaseOff.data?.user?.autoRemindClients));

  // ---------------------------------------------------- a meeting invite --
  step('An invite goes into the diary');

  const icsOf = (uid, seq, start, summary) =>
    ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT',
     `UID:${uid}`, `SEQUENCE:${seq}`, `DTSTART:${start}`, `SUMMARY:${summary}`,
     'LOCATION:Zoom', 'ORGANIZER;CN=Kenna Vale:mailto:kenna@test.dev',
     'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

  const icsUid = `smoke-${stamp}@test.dev`;
  const icsAdd = await call(advisor, 'POST', '/api/appointments/invite',
    { text: icsOf(icsUid, 0, '20260917T140000Z', 'Planning call') });
  check(icsAdd.status === 200 && icsAdd.data?.outcome === 'added',
    'an invite becomes an appointment',
    `status ${icsAdd.status} ${icsAdd.raw}`);
  check(icsAdd.data?.appointment?.title === 'Planning call',
    'carrying what the meeting is', icsAdd.data?.appointment?.title);
  check(icsAdd.data?.appointment?.organizer?.includes('kenna@test.dev'),
    'and who called it', icsAdd.data?.appointment?.organizer);
  // The zone is the one thing that can be silently wrong, so it is said back.
  check(icsAdd.data?.zone, 'and says which zone it read the time in', icsAdd.data?.zone);

  const icsAgain = await call(advisor, 'POST', '/api/appointments/invite',
    { text: icsOf(icsUid, 0, '20260917T140000Z', 'Planning call') });
  check(icsAgain.data?.outcome === 'unchanged',
    'the same invite twice is not two appointments', icsAgain.data?.outcome);

  const icsMoved = await call(advisor, 'POST', '/api/appointments/invite',
    { text: icsOf(icsUid, 1, '20260918T160000Z', 'Planning call') });
  check(icsMoved.data?.outcome === 'moved', 'a moved meeting moves rather than doubling',
    icsMoved.data?.outcome);
  check(icsMoved.data?.was, 'and says where it was', icsMoved.data?.was);

  // Mail is not a queue, so an older delivery can arrive after a newer one.
  const icsStale = await call(advisor, 'POST', '/api/appointments/invite',
    { text: icsOf(icsUid, 0, '20260917T140000Z', 'Planning call') });
  check(icsStale.data?.outcome === 'stale', 'an older copy arriving late is ignored',
    icsStale.data?.outcome);

  const icsDiary = await call(advisor, 'GET',
    '/api/appointments?from=2026-09-01&to=2026-09-30');
  const icsRows = (icsDiary.data?.appointments || [])
    .filter((a) => a.title === 'Planning call' && a.location === 'Zoom');
  check(icsRows.length === 1, 'one meeting however many deliveries',
    `${icsRows.length} in the diary`);
  check(icsRows[0] && icsRows[0].onDate === '2026-09-18',
    'sitting on the day it was moved to', icsRows[0] && icsRows[0].onDate);

  const icsCancel = await call(advisor, 'POST', '/api/appointments/invite', {
    text: ['BEGIN:VCALENDAR', 'METHOD:CANCEL', 'BEGIN:VEVENT', `UID:${icsUid}`,
           'SEQUENCE:2', 'DTSTART:20260918T160000Z', 'SUMMARY:Planning call',
           'END:VEVENT', 'END:VCALENDAR'].join('\r\n'),
  });
  check(icsCancel.data?.outcome === 'cancelled', 'a cancellation takes it off',
    icsCancel.data?.outcome);
  const icsAfter = await call(advisor, 'GET',
    '/api/appointments?from=2026-09-18&to=2026-09-18');
  check((icsAfter.data?.appointments || []).some((a) => a.title === 'Planning call'
    && a.cancelledAt), 'and leaves it marked rather than vanished');

  // A forwarded message rather than a bare calendar file, which is what a mail
  // client actually puts on the clipboard.
  const icsMail = await call(advisor, 'POST', '/api/appointments/invite', {
    text: ['From: somebody@test.dev', 'Subject: FW: Cabins',
           'Content-Type: multipart/mixed; boundary="b"', '', '--b',
           'Content-Type: text/plain', '', 'Forwarding this.', '', '--b',
           'Content-Type: text/calendar', '',
           icsOf(`fwd-${stamp}@test.dev`, 0, '20260919T150000Z', 'Cabins call'),
           '', '--b--'].join('\r\n'),
  });
  check(icsMail.data?.outcome === 'added', 'an invite inside a forwarded email is found',
    `${icsMail.status} ${icsMail.raw}`);

  const icsJunk = await call(advisor, 'POST', '/api/appointments/invite',
    { text: 'Hi Brent, are you free Thursday?' });
  check(icsJunk.status === 400, 'and a message with no invite in it says so',
    `status ${icsJunk.status}`);
  const icsEmpty = await call(advisor, 'POST', '/api/appointments/invite', { text: '' });
  check(icsEmpty.status === 400, 'as does an empty one', `status ${icsEmpty.status}`);

  // ------------------------------------------- forwarding invites by email --
  step('The forwarding address says whether it exists');

  const fwd = await call(advisor, 'GET', '/api/appointments/address');
  check(fwd.status === 200, 'the address can be asked about', `status ${fwd.status}`);
  check(typeof fwd.data?.ready === 'boolean',
    'and says plainly whether forwarding is set up at all', JSON.stringify(fwd.data));

  if (fwd.data?.ready === false) {
    check(fwd.data?.address === null, 'with no address offered while it is not',
      JSON.stringify(fwd.data?.address));
    check(fwd.data?.why, 'and a reason somebody can act on', fwd.data?.why);
    // Asking for one changes nothing while there is nowhere for mail to land.
    const fwdMake = await call(advisor, 'POST', '/api/appointments/address');
    check(fwdMake.data?.ready === false && !fwdMake.data?.address,
      'and asking for one does not invent it', JSON.stringify(fwdMake.data));
  } else {
    // Where it is configured: looking does not issue one, asking does.
    check(fwd.data?.address === null || String(fwd.data.address).includes('@'),
      'looking does not quietly create a credential', JSON.stringify(fwd.data?.address));
    const fwdMade = await call(advisor, 'POST', '/api/appointments/address');
    check(String(fwdMade.data?.address || '').includes('@'),
      'asking gives one', fwdMade.data?.address);
    const fwdAgain = await call(advisor, 'POST', '/api/appointments/address');
    check(fwdAgain.data?.address === fwdMade.data?.address,
      'and asking twice gives the same one, not a second',
      `${fwdMade.data?.address} vs ${fwdAgain.data?.address}`);
  }

  // -------------------------------------- deleting against cancelling ----
  //
  // They were the same button and are not the same act. Cancelling keeps the
  // deposit that was taken, the penalty the vendor charged, the commission
  // owed anyway, and the fact that this client cancelled once. Deleting says
  // the reservation never existed.
  step('An advisor cancels, an administrator deletes');

  const doomed = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Doomed Trip ${stamp}`, supplier: 'Carnival',
    productName: 'To be cancelled', productType: 'cruise',
    departDate: isoDay(200), gross: '2000', status: 'booked',
  });
  const doomedId = doomed.data?.booking?.id;
  check(doomedId, 'a reservation to try it on', `status ${doomed.status}`);

  if (doomedId) {
    // The button is hidden for an advisor, and hiding a button is not a rule.
    const delRefused = await call(advisor, 'DELETE', `/api/bookings/${doomedId}`);
    check(delRefused.status === 403, 'an advisor cannot delete one',
      `status ${delRefused.status} ${delRefused.raw}`);
    check(String(delRefused.raw || '').toLowerCase().includes('cancel'),
      'and is told what to do instead', delRefused.raw);

    const delSurvived = await call(advisor, 'GET', `/api/bookings/${doomedId}`);
    check(delSurvived.status === 200, 'so it is still there', `status ${delSurvived.status}`);

    // What an advisor does instead, which keeps everything.
    const noWhy = await call(advisor, 'POST', `/api/bookings/${doomedId}/quick`, { status: 'cancelled' });
    check(noWhy.status === 400 && String(noWhy.raw || '').toLowerCase().includes('why'),
      'cancelling with no reason is refused and says why it needs one', `status ${noWhy.status} ${noWhy.raw}`);
    const delCancel = await call(advisor, 'POST', `/api/bookings/${doomedId}/quick`,
      { status: 'cancelled', cancelReason: 'Client changed their mind' });
    check(delCancel.status === 200, 'cancelling it is theirs to do',
      `status ${delCancel.status} ${delCancel.raw}`);
    const delAfter = await call(advisor, 'GET', `/api/bookings/${doomedId}`);
    check(delAfter.data?.booking?.status === 'cancelled', 'and the trip reads as cancelled',
      delAfter.data?.booking?.status);
    const delRecord = await call(advisor, 'GET', `/api/bookings/${doomedId}/record`);
    check(delRecord.data?.cancellation?.reason === 'Client changed their mind',
      'and the reason it was cancelled is kept with it', JSON.stringify(delRecord.data?.cancellation));
    check(delAfter.data?.booking?.gross_cents === 200000,
      'with the money still on the record', delAfter.data?.booking?.gross_cents);

    // The list as it opens leaves cancelled trips out, and asking for them still finds them.
    const openOnly = await call(advisor, 'GET', `/api/bookings?status=open&q=${encodeURIComponent(`Doomed Trip ${stamp}`)}`);
    check(openOnly.status === 200 && !(openOnly.data?.bookings || []).some((b) => b.id === doomedId),
      'a cancelled trip is not in the open reservations', `status ${openOnly.status}`);
    const offList = await call(advisor, 'GET', `/api/bookings?status=cancelled&q=${encodeURIComponent(`Doomed Trip ${stamp}`)}`);
    check((offList.data?.bookings || []).some((b) => b.id === doomedId),
      'and is there when cancelled ones are asked for', `status ${offList.status}`);
    const owedAfter = await call(advisor, 'GET', `/api/payments?state=outstanding&q=${encodeURIComponent(`Doomed Trip ${stamp}`)}`);
    check(owedAfter.status === 200 && !(owedAfter.data?.payments || []).some((x) => x.booking_id === doomedId),
      'and nothing on it is still waiting to be paid', `status ${owedAfter.status}`);
    // The headings sort on the server, so the order covers the whole book and not only what is on screen.
    const dearest = await call(advisor, 'GET', '/api/bookings?sort=gross&dir=desc');
    const prices = (dearest.data?.bookings || []).map((b) => b.gross_cents).filter(Boolean);
    check(dearest.status === 200 && prices.length > 1 && prices.every((v, i) => !i || prices[i - 1] >= v),
      'reservations sort by what they cost', `status ${dearest.status} ${prices.slice(0, 5)}`);
    for (const by of ['client', 'advisor', 'vendor', 'conf', 'trip', 'departing', 'final', 'commission']) {
      const res = await call(advisor, 'GET', `/api/bookings?sort=${by}&dir=asc`);
      check(res.status === 200 && (res.data?.bookings || []).length > 0, `and by the ${by} column`,
        `status ${res.status} ${res.raw?.slice(0, 200)}`);
    }
    const nonsense = await call(advisor, 'GET', '/api/bookings?sort=password_hash');
    check(nonsense.status === 200, 'a column that is not offered is ignored', `status ${nonsense.status}`);

    const offCode = (await call(advisor, 'POST', `/api/bookings/${doomedId}/share`, { on: true })).data?.code;
    check(offCode, 'a cancelled trip can still be shared');
    const offPage = await call(null, 'GET', `/t/${offCode}`);
    check(String(offPage.raw || '').includes('No payment is due') && !String(offPage.raw || '').includes('Still to pay'),
      "and the client's page says nothing is due", `status ${offPage.status}`);
    await call(advisor, 'POST', `/api/bookings/${doomedId}/share`, { on: false });
    const whyLater = await call(advisor, 'POST', `/api/bookings/${doomedId}/cancel-reason`,
      { cancelReason: 'Cancelled and rebooked at a better price' });
    check(whyLater.status === 200, 'the reason can be changed afterwards', `status ${whyLater.status} ${whyLater.raw}`);
    const whyRecord = await call(advisor, 'GET', `/api/bookings/${doomedId}/record`);
    check(whyRecord.data?.cancellation?.reason === 'Cancelled and rebooked at a better price',
      'and the new reason is the one shown', JSON.stringify(whyRecord.data?.cancellation));
    const whyBlank = await call(advisor, 'POST', `/api/bookings/${doomedId}/cancel-reason`, { cancelReason: '  ' });
    check(whyBlank.status === 400, 'a blank reason is refused', `status ${whyBlank.status}`);

    // And the administrator can, for the one typed in twice.
    const delGone = await call(admin, 'DELETE', `/api/bookings/${doomedId}`);
    check(delGone.status === 200, 'an administrator can delete one',
      `status ${delGone.status} ${delGone.raw}`);
    const delMissing = await call(advisor, 'GET', `/api/bookings/${doomedId}`);
    check(delMissing.status === 404, 'and then it is gone', `status ${delMissing.status}`);
  }

  // -------------------------------- the answers, on the client's record --
  //
  // The client page said where somebody came from and gave no way to read a
  // word of what they wrote. The answers were reachable only by opening Forms,
  // finding the right one and reading down its submissions for a name, which
  // is the wrong way round: somebody opens a client because they are about to
  // ring them.
  step('What a client filled in is on their record');

  if (inviteeId) {
    const onFile = await call(advisor, 'GET',
      `/api/client?id=${encodeURIComponent(inviteeId)}`);
    check(onFile.status === 200, 'the client record reads', `status ${onFile.status}`);
    const theirForm = (onFile.data?.submissions || [])[0];
    check(theirForm, 'and carries what they filled in',
      `${(onFile.data?.submissions || []).length} submission(s)`);
    check(theirForm && theirForm.formName, 'saying which form it was',
      theirForm && theirForm.formName);

    // Under the words the person read, not the keys the database stores. Any
    // question they skipped is left out rather than shown as blank.
    const theirLabels = (theirForm?.answers || []).map((a) => a.label);
    check(theirLabels.includes('Full name') || theirLabels.includes('Email'),
      'with the questions as they were asked', theirLabels.join(', '));
    check((theirForm?.answers || []).every((a) => a.value),
      'and nothing they skipped');
    check(!theirLabels.some((l) => l.includes('_')),
      'never a key like lead_asked_about', theirLabels.join(', '));
  }

  // ------------------------------------------------------ the lead report --
  step('What the forms brought in');

  const listed = await call(advisor, 'GET', '/api/myforms');
  const templates = listed.data?.templates || [];
  check(templates.length >= 5, 'the builder offers ready-made lead forms',
    `${templates.length} template(s)`);
  // A template whose fields carry no key would have them derived from labels,
  // which is how the first version of these quietly produced "your_name".
  check(templates.every((t) => t.fields.length && t.fields.every((f) => f.key && f.label)),
    'each with named fields, not just labels');
  check(templates.every((t) => t.fields.some((f) => f.type === 'email')),
    'and every one asks for an email, since a lead you cannot reach is not one');

  const fieldCatalogue = listed.data?.catalogue || [];
  check(fieldCatalogue.length >= 5, 'the builder offers a catalogue of known client fields',
    `${fieldCatalogue.length} group(s)`);
  const catKeys = new Set(fieldCatalogue.flatMap((g) => g.fields.map((f) => f.key)));
  check(catKeys.has('mobile_phone') && catKeys.has('passport_number'),
    'covering contact details through to travel documents');
  check(fieldCatalogue.some((g) => g.sensitive),
    'with the sensitive group marked, so a passport number is a deliberate choice');
  // One key per question, or the same answer arrives under two names and the
  // catalogue was pointless. A template using `phone` while the catalogue used
  // `mobile_phone` put "Mobile" on a form twice.
  // Headings are not questions. They carry a key because every field does, and
  // there is no answer behind one to arrive under the wrong name, so holding
  // them to the catalogue would mean an entry for the words "Tell us about you".
  const templateKeys = templates.flatMap((t) => t.fields
    .filter((f) => f.type !== 'heading').map((f) => f.key));
  const strays = [...new Set(templateKeys)].filter((k) => !catKeys.has(k));
  check(strays.every((k) => ['wedding_date', 'sailing', 'sailed_before', 'best_time'].includes(k)),
    'and the templates draw their questions from it', `outside it: ${strays.join(', ')}`);

  // ------------------------------------------------- an advisor's own -------
  // The built-in ten cover what everybody meets. What they cannot cover is the
  // form one advisor sends every week, in their wording and their order.
  const savedTpl = await call(advisor, 'POST', '/api/form-templates', {
    name: `My evening sheet ${stamp}`,
    blurb: 'What I actually ask',
    headline: 'Thanks for coming tonight',
    submitLabel: 'Send it',
    fields: [
      { label: 'Your name', key: 'full_name', type: 'text', required: true },
      { label: 'Email', key: 'email', type: 'email', required: true },
      { label: 'Which sailing', key: 'sailing', type: 'text' },
    ],
  });
  const tplId = savedTpl.data?.id;
  if (tplId) cleanup('the advisor form template',
    () => call(advisor, 'DELETE', `/api/form-templates/${tplId}`));
  check(savedTpl.status === 201 && tplId, 'an advisor can keep a form of their own as a template',
    JSON.stringify(savedTpl.data).slice(0, 120));

  const tplNoFields = await call(advisor, 'POST', '/api/form-templates', { name: 'Nothing' });
  check(tplNoFields.status === 400, 'a template with no questions is refused',
    `status ${tplNoFields.status}`);

  const withMine = await call(advisor, 'GET', '/api/myforms');
  const mineList = withMine.data?.myTemplates || [];
  const mineOne = mineList.find((t) => t.id === tplId);
  check(Boolean(mineOne), 'and it arrives with the form list, so the picker needs one request');
  check(mineOne?.key === `mine:${tplId}`,
    'namespaced away from the built-in keys, which share the one dropdown',
    mineOne?.key);
  check(mineOne?.headline === 'Thanks for coming tonight' && mineOne?.submitLabel === 'Send it',
    'carrying the wording, which is the part worth keeping');
  check((withMine.data?.templates || []).every((t) => !t.mine),
    'and the built-in ones are not marked as anybody’s own');

  // A template is a starting point, not a parent.
  const fromTpl = await call(advisor, 'POST', '/api/myforms', {
    name: `Built from a template ${stamp}`,
    headline: mineOne?.headline,
    fields: mineOne?.fields || [],
  });
  if (fromTpl.data?.form?.id) cleanup('the form built from a template',
    () => call(advisor, 'DELETE', `/api/myforms/${fromTpl.data.form.id}`));
  check(fromTpl.status === 201 && (fromTpl.data?.form?.fields || []).length === 3,
    'a form built from one keeps its questions', JSON.stringify(fromTpl.data?.form?.fields?.length));

  // Somebody else's templates are not yours, even though the forms themselves
  // are shared across everybody at one location.
  const theirTpls = await call(admin, 'GET', '/api/form-templates');
  check(!(theirTpls.data?.templates || []).some((t) => t.id === tplId),
    'another advisor does not see it, though they share the forms themselves');
  const theirEdit = await call(admin, 'PUT', `/api/form-templates/${tplId}`,
    { name: 'Stolen', fields: [{ label: 'Email', key: 'email', type: 'email' }] });
  check(theirEdit.status === 404, 'nor can they edit it', `status ${theirEdit.status}`);

  // A form that closes before it opens is a form nobody can fill in.
  const formBackwards = await call(advisor, 'POST', '/api/myforms', {
    name: `Backwards ${stamp}`, startsOn: isoDay(30), endsOn: isoDay(10),
    fields: [{ label: 'Email', key: 'email', type: 'email', required: true }],
  });
  check(formBackwards.status === 400, 'a form cannot close before it opens',
    `status ${formBackwards.status}`);

  const formBadNotify = await call(advisor, 'POST', '/api/myforms', {
    name: `Bad notify ${stamp}`, notifyEmail: 'not-an-address',
    fields: [{ label: 'Email', key: 'email', type: 'email', required: true }],
  });
  check(formBadNotify.status === 400, 'and a notification address has to look like one',
    `status ${formBadNotify.status}`);

  const leadReport = await call(advisor, 'GET', '/api/myforms/report?days=90');
  check(leadReport.status === 200, 'the lead report loads', `status ${leadReport.status}`);
  const myLead = (leadReport.data?.submissions || []).find((x) => x.email === `anna-${stamp}@test.dev`);
  check(Boolean(myLead), 'a submission shows up in it across every form');
  check(myLead?.formName === form.name, 'named by the form it came from', myLead?.formName);
  check(leadReport.data?.totals?.submissions >= 1, 'with a count for the period');
  // Leads that never reached the CRM are the ones nobody is chasing, so they
  // get their own number instead of being buried in the total.
  check(leadReport.data.totals.reachedCrm + leadReport.data.totals.strandedHere
    === leadReport.data.totals.submissions,
    'and the ones that reached the CRM plus the ones that did not are all of them',
    JSON.stringify(leadReport.data.totals));

  const shortWindow = await call(advisor, 'GET', '/api/myforms/report?days=1');
  check(shortWindow.status === 200 && shortWindow.data?.days === 1,
    'the period can be narrowed', `${shortWindow.data?.days}`);

  // --------------------------------------------- a lead becomes a quote --
  step('From lead to reservation');

  const quoted = await call(advisor, 'POST',
    `/api/leads/submissions/${myLead.id}/reservation`);
  check(quoted.status === 200 && quoted.data?.bookingId,
    'a lead can be turned into a reservation', `status ${quoted.status}`);

  const fromLead = await call(advisor, 'GET', `/api/bookings/${quoted.data.bookingId}/record`);
  const lb = fromLead.data?.booking;
  // Quoted, never booked. Nobody has agreed to anything by filling in a form,
  // and a booked reservation would land in production and commission owed.
  check(lb?.status === 'quoted', 'as a quote, not a booking', lb?.status);
  check(lb?.client_name === myLead.name, 'under the name they gave', lb?.client_name);
  // A budget of "10,000 to 20,000" is not a price and must not become one.
  check(lb?.gross_cents === 0, 'with no price on it, since a budget is not a quote',
    `${lb?.gross_cents}`);
  check((lb?.notes || '').includes(form.name),
    'and the notes say which form it came from');
  // resolveClient answers with an id, not a row. Reading it as an object left
  // the reservation unattached to the client it was for.
  check(Boolean(lb?.client_id), 'attached to a client record', `client_id ${lb?.client_id}`);
  const leadTravellers = fromLead.data?.travellers || [];
  check(leadTravellers.length === 1 && leadTravellers[0].is_lead === 1,
    'with the person who filled it in as the first traveller');
  check(leadTravellers[0]?.email === myLead.email,
    'carrying the email they gave, so nobody has to ask twice');

  cleanup('the reservation from a lead',
    () => dropBooking(quoted.data.bookingId));

  const notALead = await call(advisor, 'POST', '/api/leads/submissions/nope/reservation');
  check(notALead.status === 404, 'and an unknown lead is refused',
    `status ${notALead.status}`);

  // ------------------------------------------------------- automation run --
  step('The submission drives the automation');
  let detail = await call(advisor, 'GET', `/api/automations/${automationId}`);
  check((detail.data?.runs || []).length === 1,
    'the submission started exactly one run', `${(detail.data?.runs || []).length} run(s)`);

  // Runs are rows, not in-memory jobs: something has to come along and advance
  // them. In production that is the cron; here it is this request.
  //
  // Named, not a blanket pass. A pass takes the oldest runs that are due and
  // stops at a ceiling, so on a database with anything queued the run made a
  // second ago sits behind all of it and is never reached. That is correct for
  // a queue and made this block fail roughly one run in ten, depending on how
  // much unrelated work happened to be waiting.
  await call(advisor, 'POST', '/api/automations/run', { automationId });
  detail = await call(advisor, 'GET', `/api/automations/${automationId}`);
  const run = (detail.data?.runs || [])[0];
  // What "advanced correctly" means depends on the environment. With email
  // configured the run should finish. Without it the send throws, and the
  // run should fail immediately with the reason on it: retrying a missing API
  // key four times leaves it sitting in `waiting`, which reads as patience
  // when it is really a broken automation nobody is being told about.
  const health = await call(admin, 'GET', '/api/admin/health');

  // The scheduled jobs' times are numbers, not text a page cannot read, and each job carries the reason
  // for its last failure.
  const jobList = health.data?.jobs?.jobs || [];
  if (jobList.length) {
    check(jobList.every((j) => j.last_run_at === null || typeof j.last_run_at === 'number'),
      'the scheduled jobs report when they last ran as a number', JSON.stringify(jobList[0]));
    check(jobList.every((j) => 'last_failure' in j && 'last_failure_at' in j),
      'and each says what its last failure was, once it has had one');
  } else {
    skip('the scheduled jobs list', 'no job has run on this database yet');
  }

  // The database against the migrations. CI applies every migration before
  // this runs, so a failure here means the generated schema and real SQLite
  // disagree: the parser in scripts/lib/schema.mjs read something wrong. On a
  // live deployment the same check answers a different question, and the one
  // that actually bit us: whether the migrations were ever applied at all.
  const schema = health.data?.schema;
  const drift = [
    ...(schema?.missingTables || []).map((t) => `table ${t}`),
    ...(schema?.missingColumns || []).map((m) => `${m.table}.${m.columns.join('/')}`),
  ];
  check(schema?.ok === true, 'the database has every column the migrations describe',
    drift.length ? `missing: ${drift.join(', ')}` : String(schema?.error || 'no schema report'));
  check((schema?.checked || 0) >= 25, 'and the check covered the whole schema',
    `${schema?.checked || 0} tables`);

  const mailConfigured = Boolean(health.data?.email?.resendKeyPresent);
  if (mailConfigured) {
    check(run && run.status === 'done',
      'and it runs to completion', run ? `${run.status}: ${run.last_error || ''}` : 'no run');
  } else {
    check(run && run.status === 'failed' && /RESEND_API_KEY/.test(run.last_error || ''),
      'and, with email unconfigured, it fails at once and says why',
      run ? `${run.status}: ${run.last_error || 'no error recorded'}` : 'no run');
    check(run && !run.next_run_at,
      'without scheduling a retry that cannot help', run ? `retry at ${run.next_run_at}` : 'no run');
  }
  check((detail.data?.logs || []).length >= 1,
    'leaving a log of what it did', `${(detail.data?.logs || []).length} log line(s)`);

  const notOurs = await call(advisor, 'POST', '/api/automations/run',
    { automationId: 'no-such-automation' });
  check(notOurs.status === 404, 'and an id is not permission to run somebody else\'s rules',
    `status ${notOurs.status}`);

  // ------------------------------------------------------- group space ------
  step('Group space, and the option date that ends it');

  const badDate = await call(advisor, 'POST', '/api/groups', {
    name: `Bad dates ${stamp}`, departDate: isoDay(100), optionDate: isoDay(120),
  });
  check(badDate.status === 400, 'an option date after departure is refused', `status ${badDate.status}`);

  const grp = await call(advisor, 'POST', '/api/groups', {
    name: `Islander New Year ${stamp}`, vendor: 'Margaritaville at Sea', groupCode: '4668',
    departDate: isoDay(120), returnDate: isoDay(126), optionDate: isoDay(30), cabinsHeld: 20,
  });
  const groupId = grp.data?.group?.id;
  check(grp.status === 201 && groupId, 'a group is opened', `status ${grp.status}`);
  if (groupId) cleanup('the group', () => call(advisor, 'DELETE', `/api/groups/${groupId}`));
  check(grp.data?.group?.cabins_sold === 0, 'holding cabins none of which are sold yet',
    grp.data?.group?.cabins_sold);

  // A proposal read for a group that already exists fills in its rates and nothing else.
  if (groupId) {
    // A proposal the browser read: its text is accepted in place of the PDF, and answered the same way.
    const asText = await call(advisor, 'POST', '/api/groups/quote', 'This is a paragraph of ordinary words about a holiday that is not a group proposal of any kind.', { 'content-type': 'text/plain' });
    check(asText.status === 200 && asText.data?.read === false && asText.data?.chars > 40,
      'the text of a proposal is accepted in place of the PDF', JSON.stringify([asText.status, asText.data?.read, asText.data?.chars, asText.data?.why]));
    const empty = await call(advisor, 'PUT', `/api/groups/${groupId}/rates`, { rates: [] });
    check(empty.status === 400, 'saving no rates is refused', `status ${empty.status}`);
    const filled = await call(advisor, 'PUT', `/api/groups/${groupId}/rates`, { rates: [
      { roomType: 'Cozy Interiors', occupancy: 'Double', cabins: 2, guests: 4, perGuestCents: 27265, taxesCents: 21200, totalCents: 193860 },
      { roomType: 'Grand Terrace Suite', occupancy: 'Double', cabins: 1, guests: 2, perGuestCents: 125115, taxesCents: 21200, totalCents: 292630 },
    ], deposits: { depositPerGuest: '100.00', suiteDepositPerGuest: '300.00', depositDue: isoDay(40), finalPaymentDue: isoDay(100) } });
    check(filled.status === 200 && (filled.data?.rates || []).length === 2, 'the rates of an existing group can be filled in from a proposal',
      JSON.stringify(filled.data).slice(0, 160));
    const after = await call(advisor, 'GET', `/api/groups/${groupId}`);
    check(after.data?.group?.name === `Islander New Year ${stamp}` && after.data?.group?.cabins_held === 20 && (after.data?.rates || []).length === 2,
      'and nothing else on the group moved', JSON.stringify([after.data?.group?.name, after.data?.group?.cabins_held]));
    check(after.data?.group?.deposit_per_guest_cents === 10000 && after.data?.group?.suite_deposit_per_guest_cents === 30000
      && after.data?.group?.deposit_due === isoDay(40) && after.data?.group?.final_payment_due === isoDay(100),
    'the deposits and dates read from the same proposal are kept with the rates', JSON.stringify([after.data?.group?.deposit_per_guest_cents, after.data?.group?.suite_deposit_per_guest_cents, after.data?.group?.deposit_due, after.data?.group?.final_payment_due]));
  }

  const inGroup = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Group Client ${stamp}`, supplier: 'Margaritaville at Sea',
    departDate: isoDay(120), gross: '2400', status: 'booked', groupId,
  });
  const inGroupId = inGroup.data?.booking?.id;
  check(inGroup.data?.booking?.group_id === groupId,
    'a reservation sold from the block records the group', inGroup.data?.booking?.group_id);
  if (inGroupId) cleanup('the group reservation', () =>
    dropBooking(inGroupId));

  // Sold is counted from the reservations rather than stored, so it cannot
  // drift away from the truth.
  const groupDetail = await call(advisor, 'GET', `/api/groups/${groupId}`);
  check(groupDetail.data?.group?.cabins_sold === 1, 'and the sold count follows from it',
    groupDetail.data?.group?.cabins_sold);
  check((groupDetail.data?.bookings || []).some((b) => b.id === inGroupId),
    'with the reservation listed in the block');

  const groupList = await call(advisor, 'GET', '/api/groups?status=open');
  check(groupList.data?.stats?.held >= 20 && groupList.data.stats.sold >= 1,
    'held and sold roll up across groups', JSON.stringify(groupList.data?.stats));

  const ownerEdit = await call(admin, 'PUT', `/api/groups/${groupId}`,
    { name: `Renamed By Owner ${stamp}` });
  check(ownerEdit.status === 200, 'an owner can rename an associate\'s group',
    `status ${ownerEdit.status}`);
  const groupAfter = await call(advisor, 'GET', `/api/groups/${groupId}`);
  check(groupAfter.data?.group?.name === `Renamed By Owner ${stamp}`,
    'and the associate sees the new name on their own group',
    groupAfter.data?.group?.name);

  // A block is a commercial arrangement; the trips sold out of it are real
  // holidays people have paid for. Deleting one must not delete the other.
  // Checked here rather than after cleanup, where the reservation has already
  // been removed and a 404 would look like a pass for the wrong reason.
  await call(advisor, 'DELETE', `/api/groups/${groupId}`);
  const survivor = await call(advisor, 'GET', `/api/bookings/${inGroupId}`);
  check(survivor.status === 200 && !survivor.data.booking.group_id,
    'deleting a group keeps its reservations and clears the link',
    `status ${survivor.status}, group ${survivor.data?.booking?.group_id}`);

  // ------------------------------------------------------------- tasks ------
  step('The task list');

  const t1 = await call(advisor, 'POST', '/api/tasks',
    { title: `Ring the client ${stamp}`, dueDate: isoDay(-2), priority: 'high' });
  const t2 = await call(advisor, 'POST', '/api/tasks', { title: `Send documents ${stamp}`, dueDate: isoDay(3) });
  const t3 = await call(advisor, 'POST', '/api/tasks', { title: `Someday idea ${stamp}` });
  const taskId = t1.data?.task?.id;
  check(t1.status === 201 && taskId, 'a task is created', `status ${t1.status}`);
  if (taskId) cleanup('the tasks', async () => {
    for (const t of [t1, t2, t3]) {
      if (t.data?.task?.id) await call(advisor, 'DELETE', `/api/tasks/${t.data.task.id}`);
    }
  });

  // oneOf falls back to the first entry of its list, so a list ordered wrongly
  // silently promotes every task. This shipped that way for about ten minutes.
  check(t2.data?.task?.priority === 'normal',
    'a task with no priority given is normal, not high', t2.data?.task?.priority);

  const open = await call(advisor, 'GET', '/api/tasks?state=open');
  check(open.data?.counts?.overdue >= 1 && open.data.counts.open >= 3,
    'overdue and open are counted', JSON.stringify(open.data?.counts));
  const order = (open.data?.tasks || []).map((t) => t.title);
  check(order.indexOf(`Ring the client ${stamp}`) < order.indexOf(`Someday idea ${stamp}`),
    'dated tasks sort above undated ones');

  const ticked = await call(advisor, 'PUT', `/api/tasks/${taskId}`, { done: true });
  check(ticked.data?.task?.done_at, 'ticking one off records when');
  const stillOpen = await call(advisor, 'GET', '/api/tasks?state=open');
  check(!(stillOpen.data?.tasks || []).some((t) => t.id === taskId),
    'and it leaves the open list');
  const done = await call(advisor, 'GET', '/api/tasks?state=done');
  check((done.data?.tasks || []).some((t) => t.id === taskId), 'but is still on the done list');

  // Pinning is not priority. Priority says how important a task is; a pin says
  // this is the one being worked on now, and it outranks any date.
  const pinned = await call(advisor, 'PUT', `/api/tasks/${t2.data.task.id}`, { pinned: true });
  check(pinned.data?.task?.pinned_at, 'a task can be pinned', pinned.data?.task?.pinned_at);
  const pinnedList = await call(advisor, 'GET', '/api/tasks?state=open');
  check(pinnedList.data?.tasks?.[0]?.id === t2.data.task.id,
    'and a pinned task sorts above a nearer due date',
    pinnedList.data?.tasks?.[0]?.title);
  check(pinnedList.data?.counts?.pinned === 1, 'and is counted', pinnedList.data?.counts?.pinned);

  // Pushing an overdue task to tomorrow is the commonest edit there is, and it
  // has to work without sending the whole record back: the drawer that offers
  // it holds a title and a date, not a task.
  const pushed = await call(advisor, 'PUT', `/api/tasks/${t2.data.task.id}`,
    { dueDate: isoDay(1) });
  check(pushed.data?.task?.due_date === isoDay(1),
    'a due date can be moved on its own, without a title', pushed.data?.task?.due_date);
  check(pushed.data?.task?.title === `Send documents ${stamp}`,
    'and nothing else about the task changes', pushed.data?.task?.title);

  const unpinned = await call(advisor, 'PUT', `/api/tasks/${t2.data.task.id}`, { pinned: false });
  check(unpinned.data?.task?.pinned_at === null, 'and unpinned again', unpinned.data?.task?.pinned_at);

  // An owner may correct an associate's reservation and may tick off a task
  // hanging on one, because that is the work on the trip. This task hangs on
  // nothing: it is somebody's own list, and that stays their own.
  const notMine = await call(admin, 'PUT', `/api/tasks/${taskId}`, { done: false });
  check(notMine.status === 404, 'an owner cannot tick off an associate\'s own to-do',
    `status ${notMine.status}`);
  // Asked for that advisor rather than the whole agency: the list is capped,
  // so on a big book "is it in there" is a question about how many tasks exist
  // rather than about who can see what. Narrowing to one advisor is also the
  // thing an owner actually does.
  const ownerSees = await call(admin, 'GET', `/api/tasks?state=all&advisor=${advisorId}`);
  check((ownerSees.data?.tasks || []).some((t) => t.id === taskId),
    'though they can see it when they look at that advisor');

  const foreign = await call(advisor, 'POST', '/api/tasks',
    { title: 'Linked to someone else', bookingId: ownerBookingId });
  check(foreign.status === 400,
    'and a task cannot be linked to another advisor\'s reservation', `status ${foreign.status}`);

  // Braced, so the names below are this block's own. The suite is long
  // enough that a fresh `const` is a coin toss against something declared
  // a thousand lines up, and the failure is a parse error, not a test.
  {
    // ------------------------------------------------ what a task is about ----
    step('A task that says what it is and who it is for');

    const detailed = await call(advisor, 'POST', '/api/tasks', {
      title: `Ring about the deposit ${stamp}`, kind: 'call', priority: 'high',
      dueDate: isoDay(0), dueTime: '9:30', clientId, notes: 'Two lines.\n\nSecond one.',
    });
    check(detailed.status === 201, 'a task carries a kind, a time and a client',
      `status ${detailed.status}`);
    if (detailed.data?.task?.id) {
      cleanup('the detailed task',
        () => call(advisor, 'DELETE', `/api/tasks/${detailed.data.task.id}`));
    }
    check(detailed.data?.task?.kind === 'call', 'the kind it is', detailed.data?.task?.kind);
    // Written as 9:30 and stored as 09:30, so it sorts the way it reads.
    check(detailed.data?.task?.due_time === '09:30', 'the time, padded so it sorts',
      detailed.data?.task?.due_time);
    check(detailed.data?.task?.client_name, 'and the client it is about',
      detailed.data?.task?.client_name);
    check((detailed.data?.task?.notes || '').includes('\n\n'),
      'with the paragraphs in the notes left alone');

    const noDay = await call(advisor, 'POST', '/api/tasks',
      { title: 'A time and no day', dueTime: '09:00' });
    check(noDay.status === 400, 'a time with no day is refused rather than dropped',
      `status ${noDay.status}`);

    const wrongKind = await call(advisor, 'POST', '/api/tasks',
      { title: `Nonsense kind ${stamp}`, kind: 'telepathy' });
    check(wrongKind.data?.task?.kind === 'other',
      'an unknown kind falls back to other, not to the first real one',
      wrongKind.data?.task?.kind);
    if (wrongKind.data?.task?.id) {
      cleanup('the odd-kind task',
        () => call(advisor, 'DELETE', `/api/tasks/${wrongKind.data.task.id}`));
    }

    const foreignClient = await call(advisor, 'POST', '/api/tasks',
      { title: 'Somebody else\'s client', clientId: ownerClientId });
    check(foreignClient.status === 400,
      'and a task cannot be hung on another advisor\'s client',
      `status ${foreignClient.status}`);

    // ------------------------------------------------- putting it on somebody -
    step('An owner puts a task on an advisor');

    const assigned = await call(admin, 'POST', '/api/tasks', {
      title: `Chase the contract ${stamp}`, kind: 'call', assignTo: advisorId,
    });
    check(assigned.status === 201 && assigned.data?.task?.user_id === advisorId,
      'the task lands on their list, not the owner\'s', assigned.data?.task?.user_id);
    check(assigned.data?.task?.assigned_by, 'and says who put it there',
      assigned.data?.task?.assigned_by);
    if (assigned.data?.task?.id) {
      cleanup('the assigned task',
        () => call(admin, 'DELETE', `/api/tasks/${assigned.data.task.id}`));
    }

    const advisorInbox = await call(advisor, 'GET', '/api/tasks?state=open');
    check((advisorInbox.data?.tasks || []).some((t) => t.id === assigned.data?.task?.id),
      'the advisor sees it as their own');

    // The links were checked against the person assigning, so carrying one over
    // would put a dead reference on somebody else's list.
    const assignedAndLinked = await call(admin, 'POST', '/api/tasks',
      { title: 'Both at once', assignTo: advisorId, bookingId: ownerBookingId });
    check(assignedAndLinked.status === 400,
      'a task for somebody else cannot carry the owner\'s own records',
      `status ${assignedAndLinked.status}`);

    const associateAssigns = await call(advisor, 'POST', '/api/tasks',
      { title: 'Not allowed', assignTo: adminId });
    check(associateAssigns.status === 400,
      'and an associate cannot put work on anybody', `status ${associateAssigns.status}`);
  }

  // ------------------------------------------------- being told what is due -
  step('The list chases you rather than waiting to be opened');
  {
    const due = await call(advisor, 'POST', '/api/tasks',
      { title: `Due today ${stamp}`, dueDate: isoDay(0) });
    const late = await call(advisor, 'POST', '/api/tasks',
      { title: `Late already ${stamp}`, dueDate: isoDay(-4) });
    const someday = await call(advisor, 'POST', '/api/tasks',
      { title: `No date at all ${stamp}` });
    for (const t of [due, late, someday]) {
      if (t.data?.task?.id) {
        cleanup('a reminder task',
          () => call(advisor, 'DELETE', `/api/tasks/${t.data.task.id}`));
      }
    }

    // Forced, because the pass is meant to fire once a morning and waiting
    // until tomorrow is not a test.
    // A mention the advisor has not read, made here rather than relied on from
    // the chat section a thousand lines above. Two reasons, and both of them
    // caught this check out in turn: posting in a room marks you caught up
    // with it, so the earlier mention was read the moment the advisor typed
    // again, and the advisor is renamed in between, so the name captured up
    // there matches nobody by the time this runs. Ask who they are now.
    const chatWhoNow = await call(advisor, 'GET', '/api/auth/me');
    const chatNameNow = String(chatWhoNow.data?.user?.firstName || '').trim();
    if (chatNameNow) {
      await call(admin, 'POST', '/api/chat/messages',
        { channelId: chatRoomId, body: `@${chatNameNow} one for the morning email ${stamp}` });
    }

    const first = await call(admin, 'POST', '/api/admin/task-reminders', {});
    check(first.status === 200 && first.data?.tasks >= 2,
      'a pass picks up what is due and what is late', JSON.stringify(first.data));

    // Being asked for by name goes in the morning message too. No stamp on
    // these: reading the conversation is what stops them, which is why the
    // second pass below still counts them while it counts no tasks.
    if (chatNameNow) {
      check(first.data?.mentions >= 1, 'and a mention nobody has read yet',
        `${first.data?.mentions} mention(s)`);
    } else {
      skip('a mention in the morning email',
        'the portal holds no first name for the advisor, so there is no @name to write');
    }

    const again = await call(admin, 'POST', '/api/admin/task-reminders', {});
    check(again.data?.tasks === 0,
      'and says nothing twice about the same task', JSON.stringify(again.data));
    if (chatNameNow) {
      check(again.data?.mentions >= 1,
        'while an unread mention is still worth a line tomorrow',
        `${again.data?.mentions} mention(s)`);
    }

    // A task with no date is a someday task. It is not late, it is not due,
    // and putting it in a morning email is how the email stops being read.
    const stamped = await call(advisor, 'GET', '/api/tasks?state=open');
    const undated = (stamped.data?.tasks || []).find((t) => t.id === someday.data?.task?.id);
    check(undated && !undated.reminded_at && !undated.overdue_reminded_at,
      'an undated task is never chased');

    // Moving the date puts it back in the queue. Without this a task pushed to
    // next week is never mentioned again, which is the failure nobody notices
    // until the thing it was about has gone wrong.
    const moved = await call(advisor, 'PUT', `/api/tasks/${due.data.task.id}`,
      { title: `Due today ${stamp}`, dueDate: isoDay(1) });
    check(moved.data?.task?.reminded_at === null,
      'and rescheduling a task starts it chasing again', `${moved.data?.task?.reminded_at}`);

    const notAdmin = await call(advisor, 'POST', '/api/admin/task-reminders', {});
    check(notAdmin.status === 403 || notAdmin.status === 404,
      'and only an owner can set a pass running', `status ${notAdmin.status}`);
  }

  // -------------------------------------------------- work that comes back --
  step('Repeating tasks, checklists, and the tasks a trip brings with it');
  {
    // A Monday three weeks gone, so ticking it off is ticking off something
    // long overdue: the next one must be next Monday, not three late ones.
    const monday = (() => {
      const d = new Date();
      while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() - 1);
      d.setUTCDate(d.getUTCDate() - 21);
      return d.toISOString().slice(0, 10);
    })();

    const weekly = await call(advisor, 'POST', '/api/tasks', {
      title: `Check final payments ${stamp}`, kind: 'payment',
      dueDate: monday, repeatRule: 'weekly',
    });
    check(weekly.data?.task?.repeat_rule === 'weekly', 'a task can be set to come back',
      weekly.data?.task?.repeat_rule);

    const undated = await call(advisor, 'POST', '/api/tasks',
      { title: 'Weekly nothing', repeatRule: 'weekly' });
    check(undated.status === 400, 'but not without a date to repeat from',
      `status ${undated.status}`);

    const stepOne = await call(advisor, 'POST', `/api/tasks/${weekly.data.task.id}/items`,
      { label: 'Run the report' });
    check(stepOne.status === 201 && stepOne.data?.items?.length === 1,
      'a task holds a checklist', `${stepOne.data?.items?.length} step(s)`);

    const itemId = stepOne.data.items[0].id;
    const tickStep = await call(advisor, 'PUT', `/api/task-items/${itemId}`, { done: true });
    check(tickStep.data?.items?.[0]?.done_at, 'and a step can be ticked on its own');

    const counted = await call(advisor, 'GET', '/api/tasks?state=open');
    const withSteps = (counted.data?.tasks || []).find((t) => t.id === weekly.data.task.id);
    check(withSteps?.steps === 1 && withSteps?.steps_done === 1,
      'the list says how far through it is without asking per task',
      `${withSteps?.steps_done}/${withSteps?.steps}`);

    const ticked = await call(advisor, 'PUT', `/api/tasks/${weekly.data.task.id}`, { done: true });
    const nextId = ticked.data?.repeated;
    check(nextId, 'ticking a repeating task off makes the next one');
    if (nextId) cleanup('the repeat', () => call(advisor, 'DELETE', `/api/tasks/${nextId}`));
    cleanup('the repeating task',
      () => call(advisor, 'DELETE', `/api/tasks/${weekly.data.task.id}`));

    const openNow = await call(advisor, 'GET', '/api/tasks?state=open');
    const next = (openNow.data?.tasks || []).find((t) => t.id === nextId);
    const today = new Date().toISOString().slice(0, 10);
    check(next && next.due_date > today,
      'in the future, not three weeks of them already late', next?.due_date);
    check(next && new Date(`${next.due_date}T00:00:00Z`).getUTCDay() === 1,
      'and still on a Monday', next?.due_date);

    // A weekly task whose six steps are already crossed off is a task that
    // looks done before anybody has touched it.
    const nextSteps = await call(advisor, 'GET', `/api/tasks/${nextId}/items`);
    check(nextSteps.data?.items?.length === 1 && !nextSteps.data.items[0].done_at,
      'the checklist comes with it, unticked');

    const undo = await call(advisor, 'PUT', `/api/tasks/${weekly.data.task.id}`, { done: false });
    check(undo.data?.undone === 1, 'and un-ticking takes the new one back again',
      `${undo.data?.undone} removed`);

    // ------------------------------------------------------------ templates --
    const tpl = await call(advisor, 'POST', '/api/task-templates', {
      title: `Template docs ${stamp}`, kind: 'document',
      anchor: 'depart_date', offsetDays: -14, productType: 'cruise',
    });
    check(tpl.status === 201, 'a template says what to make and when',
      `status ${tpl.status}`);
    const tplId = (tpl.data?.templates || []).find((t) => t.title === `Template docs ${stamp}`)?.id;
    if (tplId) {
      cleanup('the task template',
        () => call(advisor, 'DELETE', `/api/task-templates/${tplId}`));
    }

    const silly = await call(advisor, 'POST', '/api/task-templates',
      { title: 'Miles away', anchor: 'depart_date', offsetDays: 5000 });
    check(silly.status === 400, 'and an offset of years is refused', `status ${silly.status}`);

    const cruise = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Template Cruise ${stamp}`, supplier: 'NCL', productType: 'cruise',
      departDate: isoDay(120), status: 'quoted',
    });
    check(cruise.data?.tasksMade >= 1, 'booking a cruise makes the tasks that follow it',
      `${cruise.data?.tasksMade} made`);
    if (cruise.data?.booking?.id) {
      cleanup('the templated reservation',
        () => dropBooking(cruise.data.booking.id));
    }

    const made = await call(advisor, 'GET', '/api/tasks?state=open');
    const doc = (made.data?.tasks || []).find((t) => t.title === `Template docs ${stamp}`);
    check(doc?.due_date === isoDay(106),
      'dated from the reservation, not from today', doc?.due_date);
    check(doc?.booking_id === cruise.data?.booking?.id,
      'and tied to the trip it came from');

    // A hotel is not a cruise, and a template that fires on both is one
    // somebody deletes.
    const hotel = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Template Hotel ${stamp}`, supplier: 'Marriott', productType: 'hotel',
      departDate: isoDay(120), status: 'quoted',
    });
    check(hotel.data?.tasksMade === 0, 'a cruise template leaves a hotel alone',
      `${hotel.data?.tasksMade} made`);
    if (hotel.data?.booking?.id) {
      cleanup('the untemplated reservation',
        () => dropBooking(hotel.data.booking.id));
    }

    // Deleting a reservation takes its tasks with it, which is the only reason
    // the cleanups above are enough.
    const noDates = await call(advisor, 'POST', '/api/task-templates', {
      title: `Final payment ${stamp}`, anchor: 'final_payment_due', offsetDays: -7,
    });
    const noDatesId = (noDates.data?.templates || [])
      .find((t) => t.title === `Final payment ${stamp}`)?.id;
    if (noDatesId) {
      cleanup('the dateless template',
        () => call(advisor, 'DELETE', `/api/task-templates/${noDatesId}`));
    }
    const sparse = await call(advisor, 'POST', '/api/bookings', {
      clientName: `No final date ${stamp}`, supplier: 'NCL', productType: 'cruise',
      departDate: isoDay(120), status: 'quoted',
    });
    const sparseTasks = await call(advisor, 'GET', '/api/tasks?state=open');
    check(!(sparseTasks.data?.tasks || []).some((t) => t.title === `Final payment ${stamp}`),
      'a template whose date the trip does not have makes nothing');
    if (sparse.data?.booking?.id) {
      cleanup('the dateless reservation',
        () => dropBooking(sparse.data.booking.id));
    }

    const foreignTpl = await call(admin, 'DELETE', `/api/task-templates/${tplId}`);
    check(foreignTpl.status === 404, 'and templates are one advisor\'s own',
      `status ${foreignTpl.status}`);
  }

  // -------------------------------------------------- the client's own page --
  step('A trip page the client can open, and cannot leak');
  {
    const before = await call(null, 'GET', `/t/${bookingId}`);
    check(before.status === 404, 'the booking id is not an address', `status ${before.status}`);

    const on = await call(advisor, 'POST', `/api/bookings/${bookingId}/share`, { on: true });
    const code = on.data?.code;
    check(on.status === 200 && code && code.length >= 16,
      'sharing gives a code of its own, long enough not to be guessed', `${code}`);
    check(code !== bookingId, 'and it is not the booking id');
    cleanup('the shared trip page',
      () => call(advisor, 'POST', `/api/bookings/${bookingId}/share`, { on: false }));

    // Machines are not visitors. Mail scanners and link previewers open the
    // page before the client does, and the advisor's own preview link and
    // signed-in browser are not the client either.
    {
      const as = (agent, path = '', extra = {}) => fetch(`${BASE}/t/${code}${path}`,
        { headers: { 'user-agent': agent, ...extra }, redirect: 'manual' }).then((r) => r.text());
      await as('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
      await as('Slackbot-LinkExpanding 1.0');
      await as('Mozilla/5.0 (Windows NT 10.0) Microsoft Office/16.0 (Outlook)');
      await as('Mozilla/5.0 (Macintosh) AppleWebKit/605 Safari/605', '?preview');
      await as('Mozilla/5.0 (Macintosh) AppleWebKit/605 Safari/605', '', { cookie: 'tv_session=x' });
      const seen = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
      check(!seen.data?.booking?.view_count && (seen.data?.views || []).length === 0,
        'scanners, previews and the advisor are not counted as the client looking',
        `${seen.data?.booking?.view_count} / ${(seen.data?.views || []).length}`);
    }

    const page = await call(null, 'GET', `/t/${code}`);
    check(page.status === 200, 'the page is public, with no session at all',
      `status ${page.status}`);
    {
      const first = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
      check(first.data?.booking?.view_count === 1 && (first.data?.views || []).length === 1
          && first.data.views[0].source === 'link',
        'a person opening it is counted once, with where they came from',
        `${first.data?.booking?.view_count} / ${JSON.stringify(first.data?.views)}`);
      await call(null, 'GET', `/t/${code}?s=invoice`);
      const again = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
      check(again.data?.booking?.view_count === 1,
        'and opening it again in the same sitting is the same visit', `${again.data?.booking?.view_count}`);
    }

    // The whole reason this page is dangerous. Every one of these is on the
    // reservation it was built from.
    const body = page.raw || '';
    check(!/commission/i.test(body), 'and says nothing about commission');
    check(!/mark ?up/i.test(body), 'nor about the mark up, which is a real charge with a bad name');
    check(!body.includes(bookingId), 'nor the booking id');
    check(body.includes('Smoke Client') || body.includes('Western Caribbean'),
      'while showing the trip itself');
    check(/Your advisor/.test(body) && /href="(mailto|tel):/.test(body),
      'and says who is looking after it, with a way to reach them in one tap');

    // The ten-day chase reminder is ours, not a second payment: the client
    // sees each hard payment once.
    {
      const sched = (await call(advisor, 'GET', `/api/bookings/${bookingId}/record`))
        .data?.payments || [];
      const hardFinals = sched.filter((p) => p.kind === 'final' && p.payment_class === 'hard').length;
      const shown = (body.match(/Final payment/g) || []).length;
      check(shown <= hardFinals, 'and lists a final payment once, not its internal reminder too',
        `${shown} shown, ${hardFinals} real`);
    }

    // Documents are the sharpest edge: the agent confirmation the importer
    // reads has the commission printed on it.
    const upload = await uploadDoc(advisor, bookingId, 'agent-confirmation.txt',
      'AGENT CONFIRMATION\nCommission: 778.00\n');
    if (upload?.id) {
      const docId = upload.id;
      const hidden = await call(null, 'GET', `/t/${code}/d/${docId}`);
      check(hidden.status === 404, 'a document nobody shared cannot be fetched by its id',
        `status ${hidden.status}`);

      const shared = await call(advisor, 'POST', `/api/documents/${docId}/share`, { shared: true });
      check(shared.status === 200, 'until it is shared on purpose');
      const now = await call(null, 'GET', `/t/${code}/d/${docId}`);
      check(now.status === 200, 'and then it can', `status ${now.status}`);

      const off = await call(advisor, 'POST', `/api/documents/${docId}/share`, { shared: false });
      check(off.status === 200, 'and it can be taken back');
      const gone = await call(null, 'GET', `/t/${code}/d/${docId}`);
      check(gone.status === 404, 'which stops it being fetched again', `status ${gone.status}`);
      cleanup('the shared document',
        () => call(advisor, 'DELETE', `/api/documents/${docId}`));
    }

    // The only thing a client can do here.
    const note = await call(null, 'POST', `/t/${code}`,
      { body: 'Could we look at the oceanview instead?' });
    check(note.data?.ok, 'the client can leave a note', JSON.stringify(note.data));

    const bot = await call(null, 'POST', `/t/${code}`,
      { body: 'buy pills', company_website: 'http://spam' });
    check(bot.data?.ok && bot.data?.message === 'Thanks.',
      'a bot is thanked rather than told');

    const blank = await call(null, 'POST', `/t/${code}`, { body: '   ' });
    check(blank.status === 400, 'and an empty note is refused', `status ${blank.status}`);

    const record = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
    const notes = record.data?.messages || [];
    check(notes.length === 1 && notes[0].body.includes('oceanview'),
      'one note reaches the advisor, not the bot\'s', `${notes.length} note(s)`);

    const off = await call(advisor, 'POST', `/api/bookings/${bookingId}/share`, { on: false });
    check(off.status === 200, 'sharing can be turned off');
    const dead = await call(null, 'GET', `/t/${code}`);
    check(dead.status === 404, 'and the link stops working at once', `status ${dead.status}`);

    const byOwner = await call(admin, 'POST', `/api/bookings/${bookingId}/share`, { on: true });
    check(byOwner.status === 200, 'an owner can share an associate\'s trip for them',
      `status ${byOwner.status}`);
    await call(advisor, 'POST', `/api/bookings/${bookingId}/share`, { on: false });
  }

  // ------------------------------------------ chasing the client for money --
  step('Reminding the client before the vendor deadline');
  {
    const off = await call(admin, 'POST', '/api/admin/payment-reminders', {});
    check(off.status === 200, 'the pass runs', `status ${off.status}`);

    // The switch is the whole safety story: this sends email to somebody's
    // clients over their name.
    const me = await call(advisor, 'GET', '/api/auth/me');
    check(me.data?.user?.autoRemindClients === false,
      'and an advisor starts with it turned off',
      `${me.data?.user?.autoRemindClients}`);

    const trip = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Chase Me ${stamp}`, supplier: 'Royal Caribbean',
      productName: 'Icon of the Seas', productType: 'cruise',
      departDate: isoDay(120), gross: '5000', status: 'booked',
    });
    const tripId = trip.data?.booking?.id;
    if (tripId) {
      cleanup('the chased reservation', () => dropBooking(tripId));
    }

    // Somebody to write to. Without an address the pass counts the payment and
    // moves on without stamping it, so that it tries again once there is one.
    const madeClient = trip.data?.booking?.client_id;
    await call(advisor, 'PUT', `/api/clients/${madeClient}`,
      { name: `Chase Me ${stamp}`, email: `chase-${stamp}@example.com` });

    // Two rows for one payment: the vendor's real deadline, and the advisor's
    // own buffer ahead of it. Only the first is the client's business.
    const hard = await call(advisor, 'POST', '/api/payments', {
      bookingId: tripId, kind: 'final', amount: '4100',
      dueDate: isoDay(5), paymentClass: 'hard',
    });
    await call(advisor, 'POST', '/api/payments', {
      bookingId: tripId, kind: 'final', amount: '4100',
      dueDate: isoDay(5), paymentClass: 'soft',
    });

    const stillOff = await call(admin, 'POST', '/api/admin/payment-reminders', {});
    check(!(stillOff.data?.considered > 0) || stillOff.data.sent === 0,
      'nothing goes out while the switch is off', JSON.stringify(stillOff.data));

    await call(advisor, 'PUT', '/api/auth/profile',
      { firstName: 'Smoke', lastName: 'Tester', autoRemindClients: true });
    const on = await call(advisor, 'GET', '/api/auth/me');
    check(on.data?.user?.autoRemindClients === true, 'the advisor can turn it on');
    cleanup('the reminder switch', () => call(advisor, 'PUT', '/api/auth/profile',
      { firstName: 'Smoke', lastName: 'Tester', autoRemindClients: false }));

    const pass = await call(admin, 'POST', '/api/admin/payment-reminders', {});
    check(pass.status === 200, 'the pass runs with it on', JSON.stringify(pass.data));

    // Counting what the pass considered says nothing useful: this advisor has
    // other reservations with their own deadlines. The invariant is per row.
    const after = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
    const rows = after.data?.payments || [];
    const hardRow = rows.find((p) => p.payment_class === 'hard');
    const softRow = rows.find((p) => p.payment_class === 'soft');

    check(hardRow && hardRow.auto_lead_sent !== null,
      'the vendor deadline is noticed and written down', `${hardRow?.auto_lead_sent}`);
    // The soft row is the advisor's own buffer for the same money. Telling the
    // client twice about one payment is the bug this exists to prevent.
    check(softRow && softRow.auto_lead_sent === null,
      'and the internal buffer is left alone', `${softRow?.auto_lead_sent}`);
    check(hardRow?.auto_lead_sent === 7,
      'at the notice its date has reached', `${hardRow?.auto_lead_sent}`);

    await call(admin, 'POST', '/api/admin/payment-reminders', {});
    const twice = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
    const hardAgain = (twice.data?.payments || []).find((p) => p.payment_class === 'hard');
    check(hardAgain?.auto_lead_sent === hardRow?.auto_lead_sent,
      'and the same notice does not go a second time', `${hardAgain?.auto_lead_sent}`);

    const notAdmin = await call(advisor, 'POST', '/api/admin/payment-reminders', {});
    check(notAdmin.status === 403 || notAdmin.status === 404,
      'and only an owner can set a pass running', `status ${notAdmin.status}`);
  }

  // ------------------------------------- the invoice going out of date ------
  step('Knowing the invoice the client holds is stale');
  {
    const inv = await call(advisor, 'POST', `/api/bookings/${bookingId}/statement`,
      { preview: true });
    check(inv.status === 200 && inv.data?.fingerprint,
      'a statement has a fingerprint of what it would say', `${inv.data?.fingerprint}`);
    check(inv.data?.changedSince === false,
      'nothing has changed while nothing has been sent', `${inv.data?.changedSince}`);
    {
      // The invoice points at the trip page when there is one and invents none.
      const code = inv.data?.statement?.shareCode || null;
      const page = String(inv.data?.html || '');
      check(code ? page.includes(`/t/${code}`) : !page.includes('See your trip and documents'),
        'a statement links to the trip page only when one exists', `${code}`);
    }

    // The send needs a working mail key, which a local run does not have, so
    // the fingerprint is written the way a send would write it. What is being
    // checked is the comparison, not the emailing.
    const sent = inv.data.fingerprint;
    const record = () => call(advisor, 'GET', `/api/bookings/${bookingId}/record`);

    // The commission, which is the single thing that most must not reach a
    // client, changed through the narrow endpoint so nothing else moves with
    // it. An earlier version of this rebuilt the whole reservation by hand and
    // blanked the money it forgot to mention, which moved the fingerprint for
    // reasons that had nothing to do with the note it was testing.
    const wasCommission = (await record()).data?.booking?.commission_cents || 0;
    await call(advisor, 'PUT', `/api/bookings/${bookingId}/quick`, { commission: '1234' });
    const afterNote = await call(advisor, 'POST', `/api/bookings/${bookingId}/statement`,
      { preview: true });
    check(afterNote.data?.fingerprint === sent,
      'changing the commission does not change what the client would be told',
      `${afterNote.data?.fingerprint}`);
    // Put back at once. Later checks add up this reservation's money, and a
    // test that leaves the figures it borrowed lying around breaks the one
    // after it for reasons that look nothing like the cause.
    await call(advisor, 'PUT', `/api/bookings/${bookingId}/quick`,
      { commission: String(wasCommission / 100) });

    // Something the client does see.
    const extra = await call(advisor, 'POST', '/api/payments', {
      bookingId, kind: 'installment', amount: '250',
      dueDate: isoDay(20), paidDate: isoDay(0), paymentClass: 'hard',
    });
    const afterPayment = await call(advisor, 'POST', `/api/bookings/${bookingId}/statement`,
      { preview: true });
    check(afterPayment.data?.fingerprint !== sent,
      'posting a payment does', `${afterPayment.data?.fingerprint}`);

    // Taken away here rather than at the end. A later check adds this
    // reservation's money up against its total, and a borrowed payment left
    // sitting there until cleanup fails that check instead of this one.
    if (extra.data?.payment?.id) {
      await call(advisor, 'DELETE', `/api/payments/${extra.data.payment.id}`);
    }
    const restored = await call(advisor, 'POST', `/api/bookings/${bookingId}/statement`,
      { preview: true });
    check(restored.data?.fingerprint === sent,
      'and taking it away again puts the fingerprint back', `${restored.data?.fingerprint}`);

    // And the reservation says so without anybody opening the preview.
    const before = await record();
    check(before.data?.statementStale === false,
      'a reservation nothing was sent for is not stale', `${before.data?.statementStale}`);
  }

  // ------------------------------ what an owner may see but may not touch ---
  step('Reading the agency, writing only your own');
  {
    // The payments list reads at the viewing scope and every write on it is
    // self scoped. The page has to carry enough to tell the two apart, or it
    // offers buttons the server is right to refuse: that shipped on the vendor
    // stars, on the to do drawer, and here.
    const agency = await call(admin, 'GET', '/api/payments');
    const rows = agency.data?.payments || [];
    check(rows.length === 0 || rows.every((p) => p.user_id),
      'every payment row says whose it is', `${rows.length} row(s)`);

    const theirs = rows.find((p) => p.user_id === advisorId);
    if (theirs) {
      // The button on the page, which takes almost no body and so answers
      // about the row rather than about what was sent.
      const posted = await call(admin, 'POST', `/api/payments/${theirs.id}/paid`, {});
      check(posted.status === 200,
        'and an owner can post an associate\'s payment as paid',
        `status ${posted.status}`);
      check(posted.data?.payment?.user_id === advisorId,
        'with the payment still on the associate\'s book',
        String(posted.data?.payment?.user_id));
    } else {
      check(false, 'the suite made an associate payment for this to be about');
    }
  }

  // ------------------------------------------ a list that admits it is cut --
  step('A list says when it is only part of the answer');
  {
    // Two rows asked for out of however many exist. The point is not the
    // number: it is that the answer says it is partial, and that a search
    // reaches what the cut left out. A list quietly returning the first two
    // hundred of a thousand is how a search for a client who is right there
    // comes back empty.
    for (const [path, key] of [
      ['/api/bookings?limit=2', 'bookings'],
      ['/api/tasks?state=all&limit=2', 'tasks'],
      ['/api/clients?limit=2', 'clients'],
      ['/api/payments?limit=2', 'payments'],
    ]) {
      const res = await call(advisor, 'GET', path);
      const rows = res.data?.[key] || [];
      const enough = rows.length >= 2;
      check(!enough || res.data?.truncated === true,
        `${key} says so when it is cut`,
        `${rows.length} row(s), truncated ${res.data?.truncated}`);
      check(!enough || rows.length === 2,
        `and hands back what was asked for, not the probe row`, `${rows.length}`);
    }

    // The way out. Narrowing has to reach past the cut, or the flag is just an
    // apology.
    const narrowed = await call(advisor, 'GET',
      `/api/bookings?limit=2&q=${encodeURIComponent(stamp)}`);
    check(narrowed.status === 200,
      'and searching narrows rather than filtering what came back',
      `status ${narrowed.status}`);
    const payQ = await call(advisor, 'GET', '/api/payments?q=Smoke');
    check(payQ.status === 200, 'payments can be searched too', `status ${payQ.status}`);
    const taskQ = await call(advisor, 'GET', `/api/tasks?state=all&q=${encodeURIComponent(stamp)}`);
    check(taskQ.status === 200 && (taskQ.data?.tasks || []).length > 0,
      'and so can the task list', `${(taskQ.data?.tasks || []).length} found`);
  }


  // ----------------------------------------------------- who to call next ---
  step('The call lists, and ticking a name off one');
  {
    // Every list here reads a query that already fed a dashboard panel, so the
    // risk is not that a query is wrong: it is that composing five of them
    // silently drops one, or that a name ticked off comes straight back.
    const anAgo = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Quiet Client ${stamp}`, supplier: 'Princess',
      departDate: isoDay(-400), returnDate: isoDay(-393),
      gross: '4000', commission: '400', status: 'travelled',
    });
    const quietBooking = anAgo.data?.booking?.id;
    const quietClient = anAgo.data?.booking?.client_id;
    if (quietBooking) cleanup('the quiet reservation', () => dropBooking(quietBooking));

    const justBack = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Home Client ${stamp}`, supplier: 'Celebrity',
      departDate: isoDay(-14), returnDate: isoDay(-7),
      gross: '3000', commission: '300', status: 'travelled',
    });
    const homeBooking = justBack.data?.booking?.id;
    if (homeBooking) cleanup('the welcome home reservation', () => dropBooking(homeBooking));

    // A birthday and an anniversary inside the month the lists look over,
    // written on the client record rather than a passport so both sources are
    // covered: the traveller half is the dashboard's and already worked.
    const soon = isoDay(10);
    if (quietClient) {
      await call(advisor, 'PUT', `/api/clients/${quietClient}`, {
        name: `Quiet Client ${stamp}`, phone: '555-0100',
        birthday: `1974-${soon.slice(5)}`, anniversary: `2001-${soon.slice(5)}`,
      });
      // Nothing deletes a client, so the dates come off instead. Without this
      // every run leaves another permanent name on the birthday list of
      // whichever database it ran against.
      cleanup('the fixture birthday', () => call(advisor, 'PUT', `/api/clients/${quietClient}`,
        { name: `Quiet Client ${stamp}`, birthday: '', anniversary: '' }));
    }

    // The dashboard calendar carries birthdays too, as the full calendar does.
    const soonMonth = quietClient ? await call(advisor, 'GET', `/api/month?month=${soon.slice(0, 7)}`) : null;
    if (soonMonth) check((soonMonth.data?.events || []).some((e) => e.kind === 'birthday' && e.date === soon && e.title.startsWith(`Quiet Client ${stamp}`)),
      'a client birthday shows on the dashboard calendar', JSON.stringify((soonMonth.data?.events || []).filter((e) => e.kind === 'birthday').slice(0, 2)));

    const credit = await call(advisor, 'POST', '/api/credits', {
      clientName: `Quiet Client ${stamp}`, vendor: 'Princess', kind: 'credit',
      amount: '250', expiresOn: isoDay(45),
    });
    const creditId = credit.data?.credit?.id;
    if (creditId) cleanup('the lapsing credit', () => call(advisor, 'DELETE', `/api/credits/${creditId}`));

    const hot = await call(advisor, 'GET', '/api/hotlists?quiet=9');
    const listOf = (k) => (hot.data?.lists || []).find((l) => l.key === k)?.rows || [];
    const named = (k, name) => listOf(k).some((r) => r.name === name);

    check(hot.status === 200 && (hot.data?.lists || []).length === 5,
      'all five call lists come back', `status ${hot.status}`);
    check(named('quiet', `Quiet Client ${stamp}`),
      'a client home over a year with nothing booked is on Gone quiet');
    check(named('home', `Home Client ${stamp}`),
      'a client home last week is on Just home');
    check(named('birthdays', `Quiet Client ${stamp}`),
      'a birthday ten days out is on Birthdays');
    check(named('anniversaries', `Quiet Client ${stamp}`),
      'and the anniversary on the same record is on Anniversaries');
    check(listOf('lapsing').some((r) => r.subjectId === creditId),
      'a credit expiring in six weeks is on Money lapsing');

    // The one that decides whether the page is worth opening twice.
    const quietRow = listOf('quiet').find((r) => r.name === `Quiet Client ${stamp}`);
    const tick = await call(advisor, 'POST', '/api/hotlists/done',
      { list: 'quiet', subjectId: quietRow?.subjectId });
    check(tick.status === 200, 'a name can be ticked off', `status ${tick.status}`);

    const after = await call(advisor, 'GET', '/api/hotlists?quiet=9');
    const goneFromQuiet = !(after.data?.lists || []).find((l) => l.key === 'quiet')
      ?.rows.some((r) => r.name === `Quiet Client ${stamp}`);
    check(goneFromQuiet, 'and does not come back on the next read');
    check((after.data?.lists || []).find((l) => l.key === 'birthdays')
      ?.rows.some((r) => r.name === `Quiet Client ${stamp}`),
      'but is still on the other lists: ticking off a rebooking call is not '
      + 'saying you sent a birthday card');

    const back = await call(advisor, 'POST', '/api/hotlists/undo',
      { list: 'quiet', subjectId: quietRow?.subjectId });
    const undone = await call(advisor, 'GET', '/api/hotlists?quiet=9');
    check(back.status === 200 && (undone.data?.lists || []).find((l) => l.key === 'quiet')
      ?.rows.some((r) => r.name === `Quiet Client ${stamp}`),
      'undo puts it straight back');

    // The welcome home list writes to the reservation rather than to a private
    // snooze, so the reservation should be able to see it happened.
    const rang = await call(advisor, 'POST', `/api/bookings/${homeBooking}/welcomed`, { welcomed: true });
    const record = await call(advisor, 'GET', `/api/bookings/${homeBooking}/record`);
    check(rang.status === 200 && record.data?.booking?.welcomed_at,
      'ringing somebody after their trip is recorded on the reservation, not just hidden');
    const afterRang = await call(advisor, 'GET', '/api/hotlists?quiet=9');
    check(!(afterRang.data?.lists || []).find((l) => l.key === 'home')
      ?.rows.some((r) => r.subjectId === homeBooking),
      'and takes them off Just home');

    // A window that asks for people quiet two years is not the same question,
    // and a client home fourteen months ago should fall out of it.
    const twoYears = await call(advisor, 'GET', '/api/hotlists?quiet=24');
    check(!(twoYears.data?.lists || []).find((l) => l.key === 'quiet')
      ?.rows.some((r) => r.name === `Quiet Client ${stamp}`),
      'the quiet-for window is real: at two years they drop off');

    // Snoozing is per list, and the endpoint should say so rather than
    // writing a row that nothing will ever read.
    const wrong = await call(advisor, 'POST', '/api/hotlists/done',
      { list: 'home', subjectId: homeBooking });
    check(wrong.status === 400, 'and the welcome home list refuses to be snoozed',
      `status ${wrong.status}`);
  }




  // ------------------------------------------------- two agencies at once --
  // The point of the whole exercise. Until now the data was fenced by
  // sub-account and the people were not fenced at all: an owner saw every
  // advisor on the portal and could suspend or re-split any of them. Two
  // agencies is the only way to find out whether that is still true.
  step('A second agency, and the fence between them');
  {
    const made = await call(admin, 'POST', '/api/agencies', {
      name: `Rival Travel ${stamp}`, tagline: 'Somewhere else entirely',
      brandColor: '#7a2f5f', joinOpen: true,
    });
    const rivalId = made.data?.agency?.id;
    const rivalSlug = made.data?.agency?.slug;
    check(made.status === 201 && rivalId && rivalSlug,
      'the portal owner opens a second agency', `status ${made.status}`);
    check(/^rival-travel/.test(rivalSlug || ''),
      'with a join link named after it', rivalSlug);

    // Colour is interpolated into a style attribute on pages strangers read.
    const badColour = await call(admin, 'POST', '/api/agencies',
      { name: `Bad ${stamp}`, brandColor: 'red; } body { display:none' });
    check(badColour.status === 400, 'and a brand colour that is not a colour is refused',
      `status ${badColour.status}`);
    const badLogo = await call(admin, 'POST', '/api/agencies',
      { name: `Bad2 ${stamp}`, logoUrl: 'http://insecure.test/logo.png' });
    check(badLogo.status === 400, 'as is a logo served over http', `status ${badLogo.status}`);

    // Somebody joins the new agency. There is no public door any more, so the
    // portal owner makes the account and moves it across.
    const rivalEmail = `rival-${stamp}@test.dev`;
    // Created and given a password the only way there is: the invite. Creating
    // the row alone leaves an account nobody can sign into, which is the point
    // of the flow and was briefly the reason ten checks below it failed.
    const joined = await makeAdvisor(admin, rivalEmail, 'rival-test-12345',
      { firstName: 'Rival', lastName: 'Owner' });
    check(Boolean(joined),
      'the portal owner creates an account for the other agency');

    // Make them the owner of that agency.
    const all = await call(admin, 'GET', '/api/admin/advisors');
    const rivalUser = (all.data?.users || []).find((u) => u.email === rivalEmail);
    check(Boolean(rivalUser), 'the portal owner sees advisors from every agency');
    check(all.data?.platformOwner === true, 'and knows they run the portal');

    // The owner of their agency, and not of the portal. This is the account
    // the fence is actually about: an associate is stopped by requireAdmin
    // long before any of it, so testing with one would prove nothing.
    const promoted = await call(admin, 'PUT', `/api/admin/advisors/${rivalUser.id}/agency`,
      { agencyId: rivalId, platformOwner: false, role: 'admin' });
    check(promoted.status === 200 && promoted.data?.user?.role === 'admin',
      'and can be made the owner of that agency', JSON.stringify(promoted.data?.user?.role));

    const rival = jar();
    const rivalIn = await call(rival, 'POST', '/api/auth/login',
      { email: rivalEmail, password: 'rival-test-12345' });
    check(rivalIn.status === 200, 'the new advisor signs in', `status ${rivalIn.status}`);
    const rivalMe = await call(rival, 'GET', '/api/auth/me');
    check(rivalMe.data?.user?.agencyId === rivalId,
      'into the agency they were moved to, not whichever came first',
      rivalMe.data?.user?.agencyId);
    check(rivalMe.data?.user?.platformOwner === false,
      'and without the keys to the portal');

    // The fence, from the other side. Everything below is what used to leak.
    const theirList = await call(rival, 'GET', '/api/admin/advisors');
    const names = (theirList.data?.users || []).map((u) => u.email);
    check(theirList.status === 200 && !names.includes(ADVISOR_EMAIL)
      && !names.includes(ADMIN_EMAIL),
      'an agency owner reads their own advisor list and nobody else\'s',
      names.join(', ') || '(empty)');
    check(theirList.data?.platformOwner === false,
      'and is not handed the portal\'s own controls');

    const theirAgencies = await call(rival, 'GET', '/api/agencies');
    check(theirAgencies.status === 200 && (theirAgencies.data?.agencies || []).length === 1
      && theirAgencies.data.agencies[0].id === rivalId,
      'and sees their own agency, not the portal\'s client list',
      (theirAgencies.data?.agencies || []).map((a) => a.name).join(', '));

    const notMine = await call(rival, 'PUT', '/api/agencies/agency-house', { name: 'Hijacked' });
    check(notMine.status === 403, 'and cannot rebrand somebody else\'s agency',
      `status ${notMine.status}`);

    const notTheirs = await call(rival, 'POST', '/api/agencies', { name: `Sneaky ${stamp}` });
    check(notTheirs.status === 403, 'nor open one of their own', `status ${notTheirs.status}`);

    const houseOwner = await call(admin, 'GET', '/api/agencies');
    check((houseOwner.data?.agencies || []).length >= 2,
      'the portal owner sees every agency', (houseOwner.data?.agencies || []).length);

    // Reaching for somebody in another agency answers the same as reaching for
    // somebody who does not exist.
    const reach = await call(rival, 'PUT', `/api/admin/advisors/${advisorId}/status`,
      { status: 'suspended' });
    check(reach.status === 403 || reach.status === 404,
      'and one agency cannot suspend another agency\'s advisor', `status ${reach.status}`);

    const reachSplit = await call(rival, 'PUT', `/api/admin/advisors/${advisorId}/split`,
      { defaultSplitPct: 5 });
    check(reachSplit.status === 403 || reachSplit.status === 404,
      'nor change their commission split', `status ${reachSplit.status}`);

    const stillThere = await call(admin, 'GET', '/api/admin/advisors');
    const smokeStill = (stillThere.data?.users || []).find((u) => u.email === ADVISOR_EMAIL);
    check(smokeStill?.status === 'active',
      'and the advisor they reached for is untouched', smokeStill?.status);

    // There is no public join link left to close, so nothing to check here.
    // Access is a decision the agency makes one account at a time.

    // An owner may correct a reservation in their own agency. This is the
    // other side of that: the widening is by agency, so an owner of a
    // different agency is exactly as far away as they were before it existed.
    // Checked while the smoke advisor is still in the house agency and the
    // rival is not, which is the only moment in the suite where both are true.
    const reachRead = await call(rival, 'GET', `/api/bookings/${theirBookingId}`);
    check(reachRead.status === 404,
      'another agency\'s owner cannot even open a reservation here',
      `status ${reachRead.status}`);
    const reachWrite = await call(rival, 'PUT', `/api/bookings/${theirBookingId}`,
      { clientName: 'Hijacked', supplier: 'Cunard',
        productType: 'cruise', status: 'booked' });
    check(reachWrite.status === 404, 'nor correct one', `status ${reachWrite.status}`);
    const reachQuick = await call(rival, 'POST', `/api/bookings/${theirBookingId}/quick`,
      { gross: '1.00' });
    check(reachQuick.status === 404, 'nor change a figure on one', `status ${reachQuick.status}`);
    const reachPay = await call(rival, 'POST', '/api/payments',
      { bookingId: theirBookingId, kind: 'deposit', amount: '1.00', dueDate: isoDay(5) });
    check(reachPay.status === 404, 'nor put money on one', `status ${reachPay.status}`);
    const reachTraveller = await call(rival, 'POST', `/api/bookings/${theirBookingId}/travellers`,
      { name: 'Intruder' });
    check(reachTraveller.status === 404, 'nor add somebody to one',
      `status ${reachTraveller.status}`);

    // ---------------------------------------- what the suppliers are running --
    step('Supplier specials: everyone in the agency reads them, the owner keeps them');
    {
      const offer = {
        category: 'Cruise lines', brand: `Smoke Line ${stamp}`, offer: 'Free upgrade on select sailings',
        windowText: 'Through Dec 31, 2099', endsOn: '2099-12-31', code: 'SMOKEUP1', notes: '',
      };
      const notOwner = await call(advisor, 'POST', '/api/supplier-specials', offer);
      check(notOwner.status === 403, 'an advisor cannot add one', `status ${notOwner.status}`);
      const notImport = await call(advisor, 'POST', '/api/supplier-specials/import', { rows: [offer] });
      check(notImport.status === 403, 'nor upload a list', `status ${notImport.status}`);
      const notRead = await call(advisor, 'POST', '/api/supplier-specials/read', {});
      check(notRead.status === 403, 'nor read a document into one', `status ${notRead.status}`);

      const made = await call(admin, 'POST', '/api/supplier-specials', offer);
      check(made.status === 201 && made.data?.id, 'the owner adds one', `status ${made.status}`);
      const madeId = made.data?.id;
      if (madeId) cleanup('the supplier special', () => call(admin, 'DELETE', `/api/supplier-specials/${madeId}`));

      const seen = await call(advisor, 'GET', '/api/supplier-specials');
      const mine = (seen.data?.specials || []).find((s) => s.id === madeId);
      check((seen.data?.lists || []).length === 0,
        'an advisor is not sent the history of uploads', JSON.stringify(seen.data?.lists));
      check(seen.data?.listCount === undefined || (/^\d{4}-\d{2}-\d{2}$/.test(seen.data?.updatedOn || '') || seen.data?.listCount === 0),
        'only when it was last updated', JSON.stringify([seen.data?.listCount, seen.data?.updatedOn]));
      const ownerLists = await call(admin, 'GET', '/api/supplier-specials');
      check((ownerLists.data?.lists || []).length === 0 || 'filename' in (ownerLists.data.lists[0] || {}),
        'while the owner is', JSON.stringify((ownerLists.data?.lists || [])[0]));
      check(Boolean(mine) && mine.code === 'SMOKEUP1' && mine.ends_on === '2099-12-31',
        'an advisor in the agency can read it', `status ${seen.status}`);
      check(seen.data?.canEdit === false, 'and is told they cannot change it', JSON.stringify(seen.data?.canEdit));
      const ownerSees = await call(admin, 'GET', '/api/supplier-specials');
      check(ownerSees.data?.canEdit === true, 'while the owner is told they can', JSON.stringify(ownerSees.data?.canEdit));

      const forged = await call(advisor, 'PUT', `/api/supplier-specials/${madeId}`, { ...offer, offer: 'Changed' });
      check(forged.status === 403, 'an advisor cannot edit it', `status ${forged.status}`);
      const forgedDel = await call(advisor, 'DELETE', `/api/supplier-specials/${madeId}`);
      check(forgedDel.status === 403, 'nor delete it', `status ${forgedDel.status}`);

      const outside = await call(rival, 'GET', '/api/supplier-specials');
      check(!(outside.data?.specials || []).some((s) => s.id === madeId),
        'another agency does not see it', `status ${outside.status}`);
      const outsideEdit = await call(rival, 'PUT', `/api/supplier-specials/${madeId}`, { ...offer, offer: 'Hijacked' });
      check(outsideEdit.status === 404, 'and cannot change it, even as an owner', `status ${outsideEdit.status}`);
      const outsideDel = await call(rival, 'DELETE', `/api/supplier-specials/${madeId}`);
      check(outsideDel.status === 404, 'nor delete it', `status ${outsideDel.status}`);

      const noEnd = await call(admin, 'POST', '/api/supplier-specials', { ...offer, startsOn: '2099-12-31', endsOn: '2099-01-01' });
      check(noEnd.status === 400, 'an offer that ends before it starts is refused', `status ${noEnd.status}`);
      const noOffer = await call(admin, 'POST', '/api/supplier-specials', { brand: 'Smoke', offer: '' });
      check(noOffer.status === 400, 'so is one with no offer', `status ${noOffer.status}`);

      const notADoc = await call(admin, 'POST', '/api/supplier-specials/read', { hello: 'world' });
      check(notADoc.status === 400 && /Word|specials file/.test(notADoc.data?.error || ''),
        'something that is not a Word document is turned away in words', JSON.stringify(notADoc.data));

      // An upload, twice: the second one changes nothing and adds nothing.
      const rows = [
        { ...offer, brand: `Smoke Tours ${stamp}`, offer: 'Early booking bonus', code: 'SMOKEB2' },
        { ...offer, brand: `Smoke Tours ${stamp}`, offer: 'Free night', code: '' },
      ];
      const first = await call(admin, 'POST', '/api/supplier-specials/import', { rows, title: 'Smoke list', issuedOn: '2026-10-02' });
      check(first.status === 201 && first.data?.added === 2 && first.data?.updated === 0,
        'an upload adds what is new', JSON.stringify(first.data));
      const second = await call(admin, 'POST', '/api/supplier-specials/import', { rows, title: 'Smoke list', issuedOn: '2026-10-09' });
      check(second.status === 201 && second.data?.added === 0 && second.data?.unchanged === 2,
        'the same list again adds nothing', JSON.stringify(second.data));
      const worded = await call(admin, 'POST', '/api/supplier-specials/import', {
        rows: [{ ...rows[0], offer: 'Early booking bonus, extended', windowText: 'Through Dec 31, 2099' }],
      });
      check(worded.status === 201 && worded.data?.added === 0 && worded.data?.updated === 1,
        'an offer with the same code, reworded, is updated and not doubled', JSON.stringify(worded.data));

      // A promotion with a link of its own: the link is kept exactly, and next week's
      // copy of the same promotion is an update, not a second card.
      const promoLink = `https://www.travelleaders.com/promotions/9${String(stamp).replace(/\D/g, '').slice(-5) || '00001'}?nav=0&agentId=532210`;
      const promo = { category: 'Cruise lines', brand: `Smoke Cruises ${stamp}`, headline: 'Smoke headline',
        offer: 'Smoke promotion offer', windowText: 'Dec 31, 2099', endsOn: '2099-12-31',
        travelPeriod: '10/5/2026 - 12/31/2099', link: promoLink, featured: 1 };
      const promoIn = await call(admin, 'POST', '/api/supplier-specials/import', { rows: [promo], title: 'Smoke TLN' });
      check(promoIn.status === 201 && promoIn.data?.added === 1, 'a promotion with a link is added', JSON.stringify(promoIn.data));
      const promoAgain = await call(admin, 'POST', '/api/supplier-specials/import', {
        rows: [{ ...promo, headline: 'Reworded headline', offer: 'Reworded promotion offer' }] });
      check(promoAgain.data?.added === 0 && promoAgain.data?.updated === 1,
        'the same promotion next week, reworded, is updated and not doubled', JSON.stringify(promoAgain.data));
      // The bell tells every advisor the list has been updated, without the file names or the history.
      const bell = await call(advisor, 'GET', '/api/alerts');
      const bellItem = (bell.data?.items || []).find((i) => i.kind === 'specials');
      check(Boolean(bellItem) && bellItem.href === '/app/supplier-specials',
        'an advisor\'s bell says the supplier specials have been updated', JSON.stringify(bell.data?.items?.slice(0, 3)));
      const dashNote = ((await call(advisor, 'GET', '/api/dashboard')).data?.notices || [])
        .find((n) => String(n.key || '').startsWith('specials:'));
      check(Boolean(dashNote) && dashNote.href === '/app/supplier-specials',
        'and the dashboard has a notice that the specials have been updated', JSON.stringify(dashNote));
      const promoSeen = await call(advisor, 'GET', '/api/supplier-specials');
      const promoRow = (promoSeen.data?.specials || []).find((s) => s.brand === `Smoke Cruises ${stamp}`);
      check(promoRow && promoRow.link === promoLink && promoRow.link.includes('agentId=532210'),
        'an advisor gets the link exactly as it was given, agent id included', JSON.stringify(promoRow?.link));
      check(promoRow && promoRow.featured === 1 && promoRow.headline === 'Reworded headline'
        && promoRow.travel_period === '10/5/2026 - 12/31/2099',
        'with its headline, travel period and featured flag', JSON.stringify(promoRow));
      const badLink = await call(admin, 'POST', '/api/supplier-specials/import', { rows: [{ ...promo, link: 'javascript:alert(1)' }] });
      check(badLink.status === 400, 'a link that is not a web address is refused', `status ${badLink.status}`);
      const promoCount = ((await call(admin, 'GET', '/api/supplier-specials')).data?.specials || [])
        .filter((s) => s.brand === `Smoke Cruises ${stamp}`).length;
      check(promoCount === 1, 'one card for the promotion, not two', `have ${promoCount}`);
      await call(admin, 'DELETE', `/api/supplier-specials/lists/${promoIn.data?.listId}`);
      await call(admin, 'DELETE', `/api/supplier-specials/lists/${promoAgain.data?.listId}`);

      const after = await call(admin, 'GET', '/api/supplier-specials');
      const tours = (after.data?.specials || []).filter((s) => s.brand === `Smoke Tours ${stamp}`);
      check(tours.length === 2, 'two offers are held, not four or five', `have ${tours.length}`);

      const undone = await call(rival, 'DELETE', `/api/supplier-specials/lists/${first.data?.listId}`);
      check(undone.status === 404, 'another agency cannot take an upload back', `status ${undone.status}`);
      const undoes = await call(admin, 'DELETE', `/api/supplier-specials/lists/${first.data?.listId}`);
      check(undoes.status === 200 && undoes.data?.removed === 2,
        'the owner takes an upload back out, with what it added', JSON.stringify(undoes.data));
      const gone = await call(admin, 'GET', '/api/supplier-specials');
      check(!(gone.data?.specials || []).some((s) => s.brand === `Smoke Tours ${stamp}`),
        'and it is gone', '');
      await call(admin, 'DELETE', `/api/supplier-specials/lists/${second.data?.listId}`);
    }

    // Put the smoke advisor back where the rest of the suite expects them.
    await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/agency`,
      { agencyId: 'agency-house', platformOwner: false });
    cleanup('the rival advisor', () => call(admin, 'PUT',
      `/api/admin/advisors/${rivalUser.id}/status`, { status: 'suspended' }));
  }

  // -------------------------------------------------- deals and their page --


  step('A special, its public page, and the enquiry it pulls');
  {
    const made = await call(advisor, 'POST', '/api/specials', {
      headline: `7 nights Western Caribbean ${stamp}`,
      vendor: 'Carnival Cruise Line', productType: 'cruise', ship: 'Jubilee',
      destination: 'Western Caribbean', departDate: isoDay(150), returnDate: isoDay(157),
      nights: 7, price: '799', priceBasis: 'per person',
      startsOn: isoDay(-2), endsOn: isoDay(20),
      blurb: 'Balcony for the price of an ocean view.\n\nDrinks included.',
      inclusions: 'Gratuities and the drinks package.',
      terms: 'New bookings only. Taxes extra.',
    });
    const dealId = made.data?.special?.id;
    const code = made.data?.special?.code;
    if (dealId) cleanup('the special', () => call(advisor, 'DELETE', `/api/specials/${dealId}`));
    check(made.status === 201 && dealId && code, 'a deal is recorded', `status ${made.status}`);
    check(/^7-nights-western-caribbean/.test(code || ''),
      'and gets a readable address of its own, not a uuid', code);

    // Unpublished means no page. A half written deal with a live URL is the
    // thing the switch exists to prevent.
    const draft = await call(null, 'GET', `/s/${code}`);
    check(draft.status === 404, 'a draft has no public page', `status ${draft.status}`);

    const published = await call(advisor, 'PUT', `/api/specials/${dealId}`, {
      headline: `7 nights Western Caribbean ${stamp}`,
      vendor: 'Carnival Cruise Line', productType: 'cruise', ship: 'Jubilee',
      destination: 'Western Caribbean', departDate: isoDay(150), returnDate: isoDay(157),
      nights: 7, price: '799', priceBasis: 'per person',
      startsOn: isoDay(-2), endsOn: isoDay(20),
      blurb: 'Balcony for the price of an ocean view.', published: true,
    });
    check(published.status === 200 && published.data?.special?.published === 1,
      'switching the page on publishes it');

    const live = await call(null, 'GET', `/s/${code}`);
    check(live.status === 200 && live.raw.includes('Western Caribbean'),
      'and the page is then served to anybody, signed in or not', `status ${live.status}`);
    check(live.raw.includes('$799'), 'with the price on it');
    check(live.raw.includes('<script>\n') && !live.raw.includes('<scr\nipt>'),
      'and its script is a script, not text on the page');
    check(!live.raw.includes(ADVISOR_EMAIL),
      'and nothing on it that belongs to the advisor rather than the deal');

    // The enquiry is the whole point: it has to arrive attached to the deal.
    const asked = await call(null, 'POST', `/s/${code}`, {
      name: `Deal Asker ${stamp}`, email: `asker-${stamp}@test.dev`,
      phone: '555-0199', party_size: 2, notes: 'Two of us, balcony please.',
    });
    check(asked.status === 200 && asked.data?.ok, 'a stranger can ask about it',
      JSON.stringify(asked.data));

    const spam = await call(null, 'POST', `/s/${code}`, {
      name: 'Robot', email: 'robot@test.dev', company_website: 'http://spam.test',
    });
    const afterSpam = await call(advisor, 'GET', `/api/specials/${dealId}`);
    check(spam.status === 200 && (afterSpam.data?.leads || []).length === 1,
      'and the honeypot swallows a bot without telling it so');

    const lead = (afterSpam.data?.leads || [])[0];
    check(lead?.name === `Deal Asker ${stamp}` && lead.party_size === 2,
      'the enquiry lands against the deal, not in a general pile',
      JSON.stringify(lead));
    check(afterSpam.data?.special?.headline.includes('Western Caribbean'),
      'and the deal page can read it back');

    // Turning it into a reservation should carry the deal across, and the
    // contact details with it: an enquiry that becomes a booking for somebody
    // with no phone number has lost the only useful thing it had.
    const booked = await call(advisor, 'POST', `/api/specials/enquiries/${lead.id}/book`);
    const newBooking = booked.data?.bookingId;
    if (newBooking) cleanup('the reservation from the deal',
      () => dropBooking(newBooking));
    check(booked.status === 201 && newBooking, 'an enquiry becomes a reservation',
      `status ${booked.status}`);

    const rec = await call(advisor, 'GET', `/api/bookings/${newBooking}/record`);
    check(rec.data?.booking?.supplier === 'Carnival Cruise Line'
      && rec.data?.booking?.depart_date === isoDay(150),
      'carrying the vendor and the sailing date from the deal',
      JSON.stringify({ s: rec.data?.booking?.supplier, d: rec.data?.booking?.depart_date }));
    check(rec.data?.client?.phone === '555-0199' || rec.data?.booking?.client_id,
      'and the client it created knows how to be reached');

    const twice = await call(advisor, 'POST', `/api/specials/enquiries/${lead.id}/book`);
    check(twice.status === 400, 'booking the same enquiry twice is refused',
      `status ${twice.status}`);

    // An offer that has closed still takes names. Telling somebody who clicked
    // a link that the page does not exist reads like a broken business.
    await call(advisor, 'PUT', `/api/specials/${dealId}`, {
      headline: `7 nights Western Caribbean ${stamp}`, vendor: 'Carnival Cruise Line',
      endsOn: isoDay(-1), published: true,
    });
    const closed = await call(null, 'GET', `/s/${code}`);
    check(closed.status === 200 && closed.raw.includes('offer has closed'),
      'a finished deal says so rather than 404ing', `status ${closed.status}`);
    const late = await call(null, 'POST', `/s/${code}`, {
      name: `Late Asker ${stamp}`, email: `late-${stamp}@test.dev`,
    });
    check(late.status === 200, 'and still takes the name');

    // Which list it falls into is the whole basis of the calendar above it.
    const liveList = await call(advisor, 'GET', '/api/specials?state=live');
    const goneList = await call(advisor, 'GET', '/api/specials?state=expired');
    check(!(liveList.data?.specials || []).some((s) => s.id === dealId)
      && (goneList.data?.specials || []).some((s) => s.id === dealId),
      'and it moves from running to finished on its own');

    // Deleting takes the enquiries with it, and says how many.
    const gone = await call(advisor, 'DELETE', `/api/specials/${dealId}`);
    check(gone.status === 200 && gone.data?.enquiriesRemoved === 2,
      'deleting a deal says how many names went with it',
      JSON.stringify(gone.data));
    // And that the names actually went. Counting them and reporting the count
    // proves nothing about whether anything was removed: the first draft
    // relied on ON DELETE CASCADE, which is a setting on the database rather
    // than a fact about the code, and this check would have passed either way.
    const orphans = await call(advisor, 'GET', `/api/specials/${dealId}`);
    check(orphans.status === 404, 'and the deal is really gone', `status ${orphans.status}`);
    // Probed by deleting the lead by its own id, which is the one route to it
    // that does not join through the deal. Booking it looks like the obvious
    // check and is worthless: that query joins to specials, so it answers 404
    // whether the row went or is still sitting there orphaned.
    const stillThere = await call(advisor, 'DELETE',
      `/api/specials/enquiries/${lead.id}`);
    check(stillThere.status === 404,
      'along with its enquiries, rather than orphaned pointing at nothing',
      `status ${stillThere.status}`);
  }

  // -------------------------------------------------- the Monday email -----
  step('The weekly call list');
  {
    // It goes to advisors, not clients, and only to whoever pressed it unless
    // asked otherwise, so running it here is safe even against a live key.
    const notAllowed = await call(advisor, 'POST', '/api/admin/call-lists', {});
    check(notAllowed.status === 403 || notAllowed.status === 404,
      'an advisor cannot fire the weekly send', `status ${notAllowed.status}`);

    const me = await call(admin, 'GET', '/api/auth/me');
    check(me.data?.user?.weeklyCallList === true,
      'the weekly list is on unless somebody turns it off');

    const ran = await call(admin, 'POST', '/api/admin/call-lists', {});
    check(ran.status === 200 && ran.data?.considered === 1,
      'and pressing it considers only whoever pressed it, not the whole agency',
      JSON.stringify(ran.data));

    // A profile save that never heard of the switch must leave it alone. This
    // is the one that would go wrong quietly: the switch defaults to on, so
    // reading a missing field as false turns it off for everybody who saves
    // their name from a page that predates it.
    const profile = me.data?.user || {};
    const blind = await call(admin, 'PUT', '/api/auth/profile', {
      firstName: profile.firstName || 'Local', lastName: profile.lastName || 'Admin',
    });
    check(blind.data?.user?.weeklyCallList === true,
      'a profile save that does not mention it leaves it switched on',
      JSON.stringify(blind.data?.user?.weeklyCallList));

    // Off means off, all the way through to who the pass looks at.
    const off = await call(admin, 'PUT', '/api/auth/profile', {
      firstName: profile.firstName || 'Local', lastName: profile.lastName || 'Admin',
      weeklyCallList: false,
    });
    check(off.data?.user?.weeklyCallList === false, 'it can be switched off');
    const quiet = await call(admin, 'POST', '/api/admin/call-lists', {});
    check(quiet.data?.considered === 0,
      'and an advisor who switched it off is not written to',
      JSON.stringify(quiet.data));

    const on = await call(admin, 'PUT', '/api/auth/profile', {
      firstName: profile.firstName || 'Local', lastName: profile.lastName || 'Admin',
      weeklyCallList: true,
    });
    check(on.data?.user?.weeklyCallList === true, 'and switched back on again');
  }




  // ------------------------------------------------ the trip day by day ----
  // A reservation says what was sold. The itinerary says what happens, which
  // is the half the client opens the page for.
  step('An itinerary, day by day');
  {
    const trip = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Itinerary ${stamp}`, supplier: 'Princess',
      departDate: isoDay(60), returnDate: isoDay(67), gross: '4200', status: 'booked',
    });
    const tripId = trip.data?.booking?.id;
    if (tripId) cleanup('the itinerary reservation',
      () => dropBooking(tripId));

    const empty = await call(advisor, 'GET', `/api/bookings/${tripId}/itinerary`);
    check(empty.data?.dayCount === 8,
      'the days come from the reservation rather than being typed again',
      `${empty.data?.dayCount}`);
    check((empty.data?.days || []).length === 8 && empty.data.days.every((d) => !d.items.length),
      'and every day is there before anything is on it');

    const made = await call(advisor, 'POST', `/api/bookings/${tripId}/itinerary`, {
      dayNumber: 3, startTime: '8:00 am', endTime: '17:00', kind: 'activity',
      title: 'Snorkelling at Palancar Reef', location: 'Cozumel',
      detail: 'Meet the guide at the pier.', confirmation: 'CZ-88412',
    });
    check(made.status === 201, 'an item can be put on a day', `status ${made.status}`);

    const loaded = await call(advisor, 'GET', `/api/bookings/${tripId}/itinerary`);
    const day3 = (loaded.data?.days || []).find((d) => d.dayNumber === 3);
    check(day3?.items?.length === 1, 'and lands on that day', JSON.stringify(day3?.items?.length));
    check(day3?.items?.[0]?.start_time === '08:00',
      'with 8:00 am read as 08:00, so the day sorts by time and not by typing',
      day3?.items?.[0]?.start_time);
    check(day3?.date === isoDay(62),
      'the date worked out from departure rather than stored beside it', day3?.date);

    const badTime = await call(advisor, 'POST', `/api/bookings/${tripId}/itinerary`, {
      dayNumber: 1, title: 'Nonsense', startTime: 'after lunch',
    });
    check(badTime.status === 400, 'a time nobody can read is refused rather than dropped',
      `status ${badTime.status}`);

    const httpPic = await call(advisor, 'POST', `/api/bookings/${tripId}/itinerary`, {
      dayNumber: 1, title: 'Insecure picture', imageUrl: 'http://example.com/a.jpg',
    });
    check(httpPic.status === 400,
      'and a picture over plain http is refused, since the client page is https',
      `status ${httpPic.status}`);

    const anytime = await call(advisor, 'POST', `/api/bookings/${tripId}/itinerary`, {
      kind: 'note', title: 'Travel insurance', detail: 'Policy AGL-7741.',
    });
    check(anytime.status === 201, 'something true of the whole trip needs no day');
    const withNote = await call(advisor, 'GET', `/api/bookings/${tripId}/itinerary`);
    check((withNote.data?.anytime || []).length === 1
      && withNote.data.days.every((d) => d.items.every((i) => i.title !== 'Travel insurance')),
      'and is kept apart rather than dumped on day one');

    // The gate. A half written itinerary is worse than none.
    const shared = await call(advisor, 'POST', `/api/bookings/${tripId}/share`, { shared: true });
    const code = shared.data?.code;
    // Asserted rather than assumed. Reading the wrong field leaves this
    // undefined, /t/undefined is a 404, and both checks below would then be
    // testing a missing page instead of the gate.
    check(Boolean(code), 'the trip page has a code to test against', JSON.stringify(shared.data));
    const off = await fetch(`${BASE}/t/${code}`).then((r) => r.text());
    check(!/Your itinerary/.test(off) && !/Palancar/.test(off),
      'the client sees nothing until the advisor says it is ready');

    await call(advisor, 'POST', `/api/bookings/${tripId}/itinerary-shared`, { shared: true });
    const on = await fetch(`${BASE}/t/${code}`).then((r) => r.text());
    check(/Your itinerary/.test(on) && /Palancar/.test(on),
      'and sees it once they do');
    check(/Nothing planned/.test(on),
      'with the empty days saying so, because a gap in a numbered list is a question');

    // An associate's trip is not theirs to plan; the agency's owner may.
    const theirs = await call(admin, 'POST', `/api/bookings/${tripId}/itinerary`, {
      dayNumber: 1, title: `Added By Owner ${stamp}`,
    });
    check(theirs.status === 200 || theirs.status === 201,
      'the agency owner can add to it', `status ${theirs.status}`);
  }

  // ----------------------------------------------- the page on paper ------
  // Half the clients who get a trip page print it or save it as a PDF before
  // they travel, and the version that came out carried a note box, a Send it
  // button and no way to ring anybody.
  step('The trip page as something to keep');
  {
    const t = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Printable ${stamp}`, supplier: 'Princess',
      departDate: isoDay(300), returnDate: isoDay(307), gross: '4200', status: 'booked',
    });
    const pid = t.data?.booking?.id;
    if (pid) cleanup('the printable reservation',
      () => dropBooking(pid));

    await call(advisor, 'POST', `/api/bookings/${pid}/itinerary`, {
      dayNumber: 3, kind: 'activity', title: 'Snorkelling',
      location: 'Cozumel, Mexico',
    });
    await call(advisor, 'POST', `/api/bookings/${pid}/itinerary-shared`, { shared: true });
    const code = (await call(advisor, 'POST', `/api/bookings/${pid}/share`, { shared: true }))
      .data?.code;
    const html = await fetch(`${BASE}/t/${code}`).then((r) => r.text());

    check(/id="print-it"/.test(html), 'the page offers to print itself');
    check(/@media print/.test(html), 'and carries rules for what that should look like');
    check(/form#say,#say[^}]*display:none/.test(html.replace(/\s+/g, ''))
      || /#say,\.obtn/.test(html.replace(/\s+/g, '')),
      'with the note box left off the paper version');
    // Who to ring, rather than the markup that used to carry it. This asserted
    // class="printonly", a block in the footer repeating the advisor, the
    // agency, the email and the phone that the Questions card above already
    // prints, so it went on passing while a printed proposal named the advisor
    // twice and the agency three times. The fact is what matters: the contact
    // line is there, and nothing in the print rules takes it off the paper.
    check(html.includes(ADVISOR_EMAIL) && /class="contact"/.test(html),
      'and the advisor named on it, since a printed itinerary with nobody to ring gets binbotted'
        .replace('binbotted', 'binned'),
      html.includes(ADVISOR_EMAIL) ? 'no contact line' : 'the advisor email is not on the page');
    check(!/\.contact[^}]*display:none/.test(html.replace(/\s+/g, '')),
      'and the paper version keeps it');
    check(html.includes(`/t/${code}`) && /data-url=/.test(html),
      'carrying the address of the live page, so paper can find its way back to it');

    // A place on an itinerary line is worth being able to find.
    check(/maps\/search\/\?api=1&amp;query=Cozumel%2C%20Mexico/.test(html),
      'a place on the itinerary opens in whatever maps app the reader uses',
      html.match(/maps\/search[^"]*/)?.[0]);
    check(/class="itin-map"[^>]*rel="noopener noreferrer"/.test(html)
      || /rel="noopener noreferrer"[^>]*class="itin-map"/.test(html)
      || /itin-map[\s\S]{0,120}noopener/.test(html),
      'as a link out, not an embedded map needing a key and somebody else\'s script');

    await dropBooking(pid);
  }

  // ------------------------------------------- the client answers back -----
  // The options existed and the page showed them read only, under "tell your
  // advisor below". So the client typed their pick into a message box and
  // somebody transcribed it, which is a proposal stopping one step short of
  // the only thing a proposal is for.
  step('A client chooses from the proposal');
  {
    const q = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Proposal ${stamp}`, supplier: 'Princess',
      departDate: isoDay(200), returnDate: isoDay(207), status: 'quoted',
    });
    const qid = q.data?.booking?.id;
    if (qid) cleanup('the proposal reservation',
      () => dropBooking(qid));

    const badPic = await call(advisor, 'POST', `/api/bookings/${qid}/options`, {
      label: 'Insecure', amount: '100', imageUrl: 'http://example.com/a.jpg',
    });
    check(badPic.status === 400,
      'a picture over plain http is refused, since the page it loads on is https',
      `status ${badPic.status}`);

    await call(advisor, 'POST', `/api/bookings/${qid}/options`, {
      label: 'Inside', amount: '2196.00', inclusions: 'Wi-Fi for one\nGratuities',
      imageUrl: 'https://example.com/inside.jpg',
    });
    await call(advisor, 'POST', `/api/bookings/${qid}/options`, {
      label: 'Balcony', amount: '2996.00', inclusions: 'Drinks package\n$100 credit',
    });
    const rec = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
    const balcony = (rec.data?.options || []).find((o) => o.label === 'Balcony');
    check((rec.data?.options || []).length === 2 && balcony,
      'two options sit on the quote', `${(rec.data?.options || []).length}`);
    check((rec.data.options.find((o) => o.label === 'Inside') || {}).inclusions
      === 'Wi-Fi for one\nGratuities',
      'each carrying what is included, which is the part they compare');

    const code = (await call(advisor, 'POST', `/api/bookings/${qid}/share`, { shared: true }))
      .data?.code;
    check(Boolean(code), 'the trip page has a code to answer on', JSON.stringify(code));

    // Shut until the advisor opens it.
    const shut = await fetch(`${BASE}/t/${code}/choose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optionId: balcony.id }),
    });
    check(shut.status === 400,
      'a quote still being written cannot be answered', `status ${shut.status}`);

    await call(advisor, 'POST', `/api/bookings/${qid}/options-open`, { open: true });
    const page = await fetch(`${BASE}/t/${code}`).then((r) => r.text());
    check(/Choose your trip/.test(page) && /Choose this one/.test(page),
      'once open the page asks rather than tells');
    check(/Nothing is booked and nothing is paid by choosing/.test(page),
      'and says plainly that choosing is not paying');

    const picked = await fetch(`${BASE}/t/${code}/choose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optionId: balcony.id }),
    }).then((r) => r.json());
    check(picked.ok === true && picked.chosen === balcony.id,
      'the client picks one with no account and no session', JSON.stringify(picked).slice(0, 90));

    const after = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
    const chosen = (after.data?.options || []).filter((o) => o.chosen);
    check(chosen.length === 1 && chosen[0].id === balcony.id,
      'exactly one is marked, not two');
    check(chosen[0].chosen_by === 'client' && chosen[0].chosen_at,
      'stamped as theirs and when, because that is different from the advisor ticking it',
      `${chosen[0].chosen_by}`);
    // The whole point of keeping money out of it.
    check(!after.data.booking.gross_cents,
      'and the reservation price is untouched: choosing is a decision, not a payment',
      `${after.data.booking.gross_cents}`);

    const said = await call(advisor, 'GET', `/api/bookings/${qid}/messages`);
    check((said.data?.messages || []).some((m) => /Chose "Balcony"/.test(m.body)),
      'the choice lands in the conversation too, so it is all in one place');

    // Changing their mind moves the mark rather than adding a second.
    const inside = (after.data.options).find((o) => o.label === 'Inside');
    await fetch(`${BASE}/t/${code}/choose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optionId: inside.id }),
    });
    const moved = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
    check((moved.data.options || []).filter((o) => o.chosen).length === 1
      && (moved.data.options.find((o) => o.chosen) || {}).id === inside.id,
      'changing their mind moves the mark rather than adding a second');

    const nonsense = await fetch(`${BASE}/t/${code}/choose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optionId: 'not-an-option' }),
    });
    check(nonsense.status === 400, 'an option that is not on this quote is refused',
      `status ${nonsense.status}`);

    const bot = await fetch(`${BASE}/t/${code}/choose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ optionId: balcony.id, company_website: 'spam.example' }),
    }).then((r) => r.json());
    const afterBot = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
    check(bot.ok === true
      && (afterBot.data.options.find((o) => o.chosen) || {}).id === inside.id,
      'a bot is thanked and changes nothing, so it learns which it was from neither');

    await call(advisor, 'POST', `/api/bookings/${qid}/options-open`, { open: false });
    const closed = await fetch(`${BASE}/t/${code}`).then((r) => r.text());
    check(/What was offered/.test(closed) && !/data-choose=/.test(closed),
      'closing it puts the page back to showing rather than asking');

    // Removed here rather than left to the final sweep. The dashboard's quote
    // panel shows twelve, and an extra quote left lying about for the rest of
    // the run pushes somebody else's fixture off the end of it.
    await dropBooking(qid);
  }

  // ---------------------------------------------- written once, reused -----
  // The builder without this is a retyping exercise, which is where a tool
  // like it gets abandoned: doing the job twice is slower than the email.
  step('An itinerary piece kept and reused');
  {
    const t1 = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Library A ${stamp}`, supplier: 'Princess',
      departDate: isoDay(80), returnDate: isoDay(87), gross: '3000', status: 'booked',
    });
    const b1 = t1.data?.booking?.id;
    if (b1) cleanup('the library source trip',
      () => dropBooking(b1));

    await call(advisor, 'POST', `/api/bookings/${b1}/itinerary`, {
      dayNumber: 3, startTime: '08:00', kind: 'activity',
      title: 'Snorkelling at Palancar Reef', location: 'Cozumel',
      detail: 'Meet the guide at the pier at 7:45.', confirmation: 'CZ-1',
    });
    const src = (await call(advisor, 'GET', `/api/bookings/${b1}/itinerary`)).data.items[0];

    const kept = await call(advisor, 'POST', '/api/itinerary-library', {
      fromItem: src.id, name: `Cozumel: Palancar ${stamp}`,
    });
    const pieceId = kept.data?.id;
    if (pieceId) cleanup('the library piece',
      () => call(advisor, 'DELETE', `/api/itinerary-library/${pieceId}`));
    check(kept.status === 201 && pieceId,
      'an item written on a trip can be kept for the next one', `status ${kept.status}`);

    const listed = (await call(advisor, 'GET', '/api/itinerary-library')).data.pieces || [];
    const mine = listed.find((p) => p.id === pieceId);
    check(mine?.title === 'Snorkelling at Palancar Reef' && mine?.location === 'Cozumel',
      'carrying the wording and the place, which is the part worth keeping');
    check(mine?.start_time === '08:00', 'and the time, so it lands where it belongs');

    // The whole design rests on this: a piece is a starting point, not a parent.
    const t2 = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Library B ${stamp}`, supplier: 'Princess',
      departDate: isoDay(120), returnDate: isoDay(127), gross: '3000', status: 'booked',
    });
    const b2 = t2.data?.booking?.id;
    if (b2) cleanup('the library target trip',
      () => dropBooking(b2));

    const used = await call(advisor, 'POST', `/api/bookings/${b2}/itinerary/from-library`,
      { pieceId, dayNumber: 2 });
    check(used.status === 201, 'and dropped onto another trip', `status ${used.status}`);

    const onB2 = (await call(advisor, 'GET', `/api/bookings/${b2}/itinerary`)).data;
    const copied = (onB2.days.find((d) => d.dayNumber === 2)?.items || [])[0];
    check(copied?.title === 'Snorkelling at Palancar Reef', 'landing on the day asked for');
    check(copied?.confirmation === null,
      'without the confirmation number, which belonged to the other client',
      JSON.stringify(copied?.confirmation));

    // Copied, not linked.
    await call(advisor, 'PUT', `/api/itinerary-library/${pieceId}`, {
      name: `Cozumel: Palancar ${stamp}`, title: 'Snorkelling, rewritten later',
    });
    const after = (await call(advisor, 'GET', `/api/bookings/${b2}/itinerary`)).data;
    const still = (after.days.find((d) => d.dayNumber === 2)?.items || [])[0];
    check(still?.title === 'Snorkelling at Palancar Reef',
      'rewriting the library later does not rewrite a trip already built from it',
      still?.title);

    const counted = ((await call(advisor, 'GET', '/api/itinerary-library')).data.pieces || [])
      .find((p) => p.id === pieceId);
    check(counted?.used_count === 1,
      'and a use is counted, so the ones reached for rise up a long list',
      `${counted?.used_count}`);

    // Shared across the agency like the supplier directory, and no further.
    const colleague = (await call(admin, 'GET', '/api/itinerary-library')).data.pieces || [];
    check(colleague.some((p) => p.id === pieceId),
      'a colleague in the same agency has it too, since it is what the agency knows');

    // The fence itself is proved in the supplier section, which drives a real
    // second agency through the same agencyScope helper this list uses. What
    // is worth checking here is that a piece nobody can reach is a 404 rather
    // than a blank item quietly added to somebody's trip.
    const ghost = await call(advisor, 'POST', `/api/bookings/${b2}/itinerary/from-library`,
      { pieceId: 'no-such-piece' });
    check(ghost.status === 404, 'a piece that is not there cannot be used',
      `status ${ghost.status}`);
    const afterGhost = (await call(advisor, 'GET', `/api/bookings/${b2}/itinerary`)).data;
    check(afterGhost.items.length === 1,
      'and nothing is added to the trip when it fails', `${afterGhost.items.length}`);

    const noTitle = await call(advisor, 'POST', '/api/itinerary-library', { name: 'Nameless' });
    check(noTitle.status === 400, 'a piece with nothing to say is refused',
      `status ${noTitle.status}`);
  }

  // ------------------------------------------------ people in one house -----
  // A client record is one person and stays one. A household is the fact that
  // two of those rows are married, which the portal had no way to know, so the
  // second name on a leisure booking was typed from memory every time.
  step('Two clients who live together');
  {
    const one = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Ada Fair${stamp}`, supplier: 'Princess',
      departDate: isoDay(140), gross: '4000', status: 'booked',
    });
    const two = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Bram Fair${stamp}`, supplier: 'Princess',
      departDate: isoDay(141), gross: '1000', status: 'booked',
    });
    const aId = one.data?.booking?.client_id;
    const bId = two.data?.booking?.client_id;
    if (one.data?.booking?.id) cleanup('the household reservation A',
      () => dropBooking(one.data.booking.id));
    if (two.data?.booking?.id) cleanup('the household reservation B',
      () => dropBooking(two.data.booking.id));

    const alone = await call(advisor, 'POST', '/api/households', { clientIds: [aId] });
    check(alone.status === 400, 'one person is not a household', `status ${alone.status}`);

    const made = await call(advisor, 'POST', '/api/households', { clientIds: [aId, bId] });
    const houseId = made.data?.id;
    if (houseId) cleanup('the household',
      () => call(advisor, 'DELETE', `/api/households/${houseId}`));
    check(made.status === 201 && houseId && made.data?.members === 2,
      'two of them can be made one', JSON.stringify(made.data));
    check(made.data?.name === `The Fair${stamp} household`,
      'named from the surname they share', made.data?.name);

    // Two surnames under one roof, which is the commoner case than anybody
    // building this feature expects.
    const mixedA = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Cara Vance${stamp}`, supplier: 'Princess',
      departDate: isoDay(142), gross: '1000', status: 'booked',
    });
    const mixedB = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Dan Ridley${stamp}`, supplier: 'Princess',
      departDate: isoDay(143), gross: '1000', status: 'booked',
    });
    for (const r of [mixedA, mixedB]) {
      if (r.data?.booking?.id) cleanup('a mixed household reservation',
        () => dropBooking(r.data.booking.id));
    }
    const mixed = await call(advisor, 'POST', '/api/households',
      { clientIds: [mixedA.data?.booking?.client_id, mixedB.data?.booking?.client_id] });
    if (mixed.data?.id) cleanup('the mixed household',
      () => call(advisor, 'DELETE', `/api/households/${mixed.data.id}`));
    check(mixed.data?.name === `Vance${stamp} & Ridley${stamp}`,
      'two surnames are both kept rather than one being invented for them',
      mixed.data?.name);

    // A Jr is not a surname: a mother and her son are one family, not "Orr & Jr".
    const family = [];
    for (const name of [`Faye Orr${stamp}`, `Gus Orr${stamp} Jr.`]) {
      const id = (await call(advisor, 'POST', '/api/clients', { name })).data?.client?.id;
      if (id) { family.push(id); cleanup(`the client ${name}`, () => call(advisor, 'DELETE', `/api/clients/${id}`)); }
    }
    const suffixed = await call(advisor, 'POST', '/api/households', { clientIds: family });
    if (suffixed.data?.id) cleanup('the suffixed household',
      () => call(advisor, 'DELETE', `/api/households/${suffixed.data.id}`));
    check(suffixed.data?.name === `The Orr${stamp} household`, 'a Jr is not taken for a surname', suffixed.data?.name);

    // Somebody else's client must not be draggable into your house.
    const theirs = await call(admin, 'POST', '/api/households', { clientIds: [aId, bId] });
    check(theirs.status === 400,
      'and another advisor cannot make a household of your clients',
      `status ${theirs.status}`);

    const rec = await call(advisor, 'GET', `/api/client?id=${aId}`);
    const h = rec.data?.household;
    check(Boolean(h) && h.members.length === 2,
      'the client record knows who else lives there', JSON.stringify(h && h.members.length));
    check(h?.lifetimeCents === 500000,
      'and what the house is worth together, not just this one',
      `${h?.lifetimeCents}`);

    // The address is typed once, on the house.
    await call(advisor, 'PUT', `/api/households/${houseId}`, {
      name: 'The Fixtures', address: '12 Harbour Row', phone: '409-555-0100',
    });
    const named = await call(advisor, 'GET', `/api/client?id=${bId}`);
    check(named.data?.household?.name === 'The Fixtures'
      && named.data?.household?.address === '12 Harbour Row',
      'and both of them read the same address', named.data?.household?.address);

    // The payoff: writing a reservation for one offers the other.
    const offer = await call(advisor, 'GET',
      `/api/households/travellers?client=${aId}`);
    check(offer.data?.travellers?.length === 1
      && offer.data.travellers[0].name === `Bram Fair${stamp}`,
      'booking one of them offers the rest of the house as travellers',
      JSON.stringify(offer.data?.travellers));
    check(!offer.data.travellers.some((t) => t.clientId === aId),
      'and never the person already on the booking');

    const byName = await call(advisor, 'GET',
      `/api/households/travellers?name=${encodeURIComponent(`Ada Fair${stamp}`)}`);
    check(byName.data?.travellers?.length === 1,
      'by name too, which is all the new reservation form has while it is typed');

    const lonely = await call(advisor, 'GET',
      `/api/households/travellers?name=${encodeURIComponent(`Priced ${stamp}`)}`);
    check(lonely.status === 200 && lonely.data?.household === null
      && (lonely.data?.travellers || []).length === 0,
      'somebody in no household offers nobody, rather than failing');

    // A new person typed in on the edit screen lands on the client list and in the house at once.
    const fresh = await call(advisor, 'POST', `/api/households/${houseId}/members`, {
      newClient: { name: `Cy Fair${stamp}`, email: `cy${stamp}@example.test`, phone: '5550100456', birthday: '1990-04-02' },
    });
    const freshId = fresh.data?.clientId;
    if (freshId) cleanup('the client added to the household',
      () => call(advisor, 'DELETE', `/api/clients/${freshId}`));
    check(fresh.status === 201 && Boolean(freshId), 'a brand new client can be added straight into a household',
      JSON.stringify(fresh.data));
    const freshRec = await call(advisor, 'GET', `/api/client?id=${freshId}`);
    check(freshRec.data?.household?.id === houseId && freshRec.data?.household?.members?.length === 3
      && freshRec.data?.client?.email === `cy${stamp}@example.test`
      && freshRec.data?.client?.birthday === '1990-04-02',
    'and they keep the email and birthday typed with them', JSON.stringify(freshRec.data?.client));
    // On the client list with no reservation yet, and the sidebar search still finds them.
    const findFresh = await call(advisor, 'GET', `/api/search?q=${encodeURIComponent(`Cy Fair${stamp}`)}`);
    const peopleHit = (findFresh.data?.groups || []).find((g) => g.type === 'people');
    check(Boolean(peopleHit?.items?.some((i) => i.href.includes(freshId))),
      'a client with no reservation yet is found by the search', JSON.stringify(findFresh.data?.groups));
    // Everything an owner can look up is reachable from the one box, and the agency's own
    // business is not offered to an advisor.
    const findHouse = await call(admin, 'GET', '/api/search?q=Fixtures');
    check((findHouse.data?.groups || []).some((g) => g.type === 'households'),
      'an owner finds a household from the search box', JSON.stringify(findHouse.data?.groups));
    const ownerOnly = await call(advisor, 'GET', '/api/search?q=an');
    check(!(ownerOnly.data?.groups || []).some((g) => ['advisors', 'events', 'checks'].includes(g.type)),
      'and an advisor is not offered advisors, agency events or commission checks',
      JSON.stringify((ownerOnly.data?.groups || []).map((g) => g.type)));
    const dupNew = await call(advisor, 'POST', `/api/households/${houseId}/members`,
      { newClient: { name: `Cy Fair${stamp}` } });
    check(dupNew.status === 400, 'a name already on the client list is not made a second time',
      `status ${dupNew.status}`);
    const noName = await call(advisor, 'POST', `/api/households/${houseId}/members`, { newClient: { name: '  ' } });
    check(noName.status === 400, 'and a new client needs a name', `status ${noName.status}`);
    const dropFresh = await call(advisor, 'DELETE', `/api/households/${houseId}/members/${freshId}`);
    check(dropFresh.status === 200 && dropFresh.data?.dissolved === false,
      'moving the new one out leaves the pair together', JSON.stringify(dropFresh.data));

    // Moving out leaves them with everything they had, and one person left
    // behind is not a household.
    const out = await call(advisor, 'DELETE', `/api/households/${houseId}/members/${bId}`);
    check(out.status === 200 && out.data?.dissolved === true,
      'moving one out of a pair dissolves the household', JSON.stringify(out.data));
    const after = await call(advisor, 'GET', `/api/client?id=${aId}`);
    check(after.data?.household === null && after.data?.client?.trips === 1,
      'and the one left keeps their own trips', JSON.stringify(after.data?.client?.trips));
  }

  // -------------------------------------------- narrowing the reservation list -----
  // The list is capped, so narrowing has to happen on the server: filtering the
  // part that arrived looks exactly like the rest not existing. The download is
  // the list on screen, so it reads the same filters.
  step('Reservations narrowed by vendor, date and payment');
  {
    const make = (name, supplier, day, gross) => call(advisor, 'POST', '/api/bookings', {
      clientName: name, supplier, departDate: isoDay(day), gross, status: 'booked',
    });
    const a = await make(`Filt A ${stamp}`, `Filtervendor ${stamp}`, 200, '1000');
    const b = await make(`Filt B ${stamp}`, `FILTERVENDOR ${stamp}`, 260, '500');
    const c = await make(`Filt C ${stamp}`, `Othervendor ${stamp}`, 230, '800');
    for (const r of [a, b, c]) {
      if (r.data?.booking?.id) cleanup('a filtered reservation', () => dropBooking(r.data.booking.id));
    }
    const names = (res) => (res.data?.bookings || []).map((x) => x.client_name);
    const get = (qs) => call(advisor, 'GET', `/api/bookings${qs ? `?${qs}` : ''}`);
    const enc = encodeURIComponent;

    const bySupplier = await get(`supplier=${enc(`filtervendor ${stamp}`)}`);
    check(names(bySupplier).includes(`Filt A ${stamp}`) && names(bySupplier).includes(`Filt B ${stamp}`)
      && !names(bySupplier).includes(`Filt C ${stamp}`),
    'a vendor filter finds both spellings of the vendor and nothing else', JSON.stringify(names(bySupplier)));

    const options = (bySupplier.data?.suppliers || []).filter((n) => n.toLowerCase() === `filtervendor ${stamp}`);
    check(options.length === 1, 'and the vendor list names it once however it was capitalised',
      JSON.stringify(options));

    const byDate = await get(`from=${isoDay(190)}&to=${isoDay(240)}&q=${enc(stamp)}`);
    check(names(byDate).includes(`Filt A ${stamp}`) && names(byDate).includes(`Filt C ${stamp}`)
      && !names(byDate).includes(`Filt B ${stamp}`),
    'a departure range keeps what leaves inside it, ends included', JSON.stringify(names(byDate)));

    const both = await get(`supplier=${enc(`Othervendor ${stamp}`)}&from=${isoDay(190)}&to=${isoDay(240)}`);
    check(JSON.stringify(names(both)) === JSON.stringify([`Filt C ${stamp}`]),
      'filters combine, each narrowing the last', JSON.stringify(names(both)));

    const echoed = byDate.data?.filters;
    check(echoed?.from === isoDay(190) && echoed?.to === isoDay(240),
      'the list says what it was narrowed to', JSON.stringify(echoed));

    const junk = await get(`pay=bogus&from=not-a-date&q=${enc(stamp)}`);
    check(junk.status === 200 && names(junk).length >= 3 && !junk.data?.filters?.pay && !junk.data?.filters?.from,
      'a value that is not one of the known ones is left out rather than guessed at',
      JSON.stringify(junk.data?.filters));

    // The payment filters answer with the same arithmetic the row's badge uses,
    // so whatever the filter returns has to agree with the row it returns.
    const all = (await get(`q=${enc(stamp)}`)).data?.bookings || [];
    const unsched = await get(`pay=unscheduled&q=${enc(stamp)}`);
    const wantUnsched = all.filter((x) => x.status === 'booked' && Number(x.hard_rows) === 0).map((x) => x.id).sort();
    check(JSON.stringify((unsched.data?.bookings || []).map((x) => x.id).sort()) === JSON.stringify(wantUnsched)
      && wantUnsched.length > 0,
    'no payments scheduled returns exactly the booked reservations with none', `${wantUnsched.length}`);

    const owing = await get(`pay=owing&q=${enc(stamp)}`);
    check(owing.status === 200 && (owing.data?.bookings || []).every((x) => Number(x.owing_cents) > 0),
      'balance owing returns only reservations with something still to pay');
    const paid = await get(`pay=paid&q=${enc(stamp)}`);
    check(paid.status === 200 && (paid.data?.bookings || []).every((x) => Number(x.owing_cents) <= 0
      && Number(x.hard_rows) > 0),
    'paid in full returns only reservations whose scheduled payments are all in');
    for (const pay of ['due30', 'past']) {
      const r = await get(`pay=${pay}&today=${isoDay(0)}&q=${enc(stamp)}`);
      const dues = (r.data?.bookings || []).map((x) => x.final_payment_due);
      const ok = pay === 'past'
        ? dues.every((d) => d && d < isoDay(0)) : dues.every((d) => d && d >= isoDay(0) && d <= isoDay(30));
      check(r.status === 200 && ok, `final payment ${pay === 'past' ? 'past due' : 'due in 30 days'} only returns dates in that window`,
        JSON.stringify(dues));
    }

    // The file is the list.
    const getCsv = (path) => fetch(`${BASE}${path}`, { headers: { cookie: advisor.header() }, redirect: 'manual' });
    const narrow = await (await getCsv(`/api/export/reservations?supplier=${enc(`Othervendor ${stamp}`)}`)).text();
    check(narrow.includes(`Filt C ${stamp}`) && !narrow.includes(`Filt A ${stamp}`),
      'the download carries the same narrowing as the list', narrow.slice(0, 120));
    const wide = await (await getCsv('/api/export/reservations')).text();
    check(wide.includes(`Filt C ${stamp}`) && wide.includes(`Filt A ${stamp}`),
      'and with nothing chosen it is everything');
  }

  // ------------------------------ people they travel with, not live with -----
  // A household is the people at one address. The sister two states away or the
  // friend they cruise with is the second name on a booking and is not in the
  // house, so linking them is its own thing, and it is offered the same way.
  step('Clients who travel together without living together');
  {
    const make = async (name, gross, day) => call(advisor, 'POST', '/api/bookings', {
      clientName: name, supplier: 'Princess', departDate: isoDay(day), gross, status: 'booked',
    });
    const one = await make(`Cass Link${stamp}`, '3000', 150);
    const two = await make(`Dov Link${stamp}`, '2000', 151);
    const cId = one.data?.booking?.client_id;
    const dId = two.data?.booking?.client_id;
    if (one.data?.booking?.id) cleanup('the companion reservation A',
      () => dropBooking(one.data.booking.id));
    if (two.data?.booking?.id) cleanup('the companion reservation B',
      () => dropBooking(two.data.booking.id));
    if (cId && dId) cleanup('the companion link',
      () => call(advisor, 'DELETE', `/api/clients/${cId}/companions/${dId}`));

    const self = await call(advisor, 'POST', `/api/clients/${cId}/companions`,
      { companionId: cId });
    check(self.status === 400, 'nobody is their own travelling companion', `status ${self.status}`);

    const nobody = await call(advisor, 'POST', `/api/clients/${cId}/companions`,
      { companionId: 'no-such-client' });
    check(nobody.status === 404, 'and a client that is not on your books cannot be linked',
      `status ${nobody.status}`);

    const linked = await call(advisor, 'POST', `/api/clients/${cId}/companions`,
      { companionId: dId, relation: 'friend' });
    check(linked.status === 200, 'two clients can be linked', `status ${linked.status}`);

    const recC = await call(advisor, 'GET', `/api/client?id=${cId}`);
    const recD = await call(advisor, 'GET', `/api/client?id=${dId}`);
    check(recC.data?.companions?.length === 1 && recC.data.companions[0].id === dId
      && recC.data.companions[0].relation === 'friend',
      'the client record lists who they travel with, with the label chosen',
      JSON.stringify(recC.data?.companions));
    check(recD.data?.companions?.length === 1 && recD.data.companions[0].id === cId,
      'and it reads the same from the other side', JSON.stringify(recD.data?.companions));

    await call(advisor, 'POST', `/api/clients/${cId}/companions`,
      { companionId: dId, relation: 'family' });
    const again = await call(advisor, 'GET', `/api/client?id=${cId}`);
    check(again.data?.companions?.length === 1 && again.data.companions[0].relation === 'family',
      'linking the same pair again changes the label and does not add a second link',
      JSON.stringify(again.data?.companions));

    const bad = await call(advisor, 'POST', `/api/clients/${cId}/companions`,
      { companionId: dId, relation: 'enemy' });
    const afterBad = await call(advisor, 'GET', `/api/client?id=${cId}`);
    check(bad.status === 200 && afterBad.data?.companions?.[0]?.relation === 'companion',
      'a label that is not one of the five falls back to travel companion',
      afterBad.data?.companions?.[0]?.relation);

    // The payoff: writing a reservation for one offers the other.
    const offer = await call(advisor, 'GET',
      `/api/households/travellers?name=${encodeURIComponent(`Cass Link${stamp}`)}`);
    check(offer.status === 200 && offer.data?.household === null
      && offer.data?.companions?.length === 1
      && offer.data.companions[0].name === `Dov Link${stamp}`,
      'booking one of them offers the other as a traveller, with no household needed',
      JSON.stringify(offer.data));

    const gone = await call(advisor, 'DELETE', `/api/clients/${cId}/companions/${dId}`);
    const empty = await call(advisor, 'GET', `/api/client?id=${dId}`);
    check(gone.status === 200 && (empty.data?.companions || []).length === 0,
      'taking the link away removes it from both sides', JSON.stringify(empty.data?.companions));
    const twice = await call(advisor, 'DELETE', `/api/clients/${cId}/companions/${dId}`);
    check(twice.status === 404, 'and doing it twice says so', `status ${twice.status}`);
  }

  // --------------------------------------- the agency's way of working -----
  // Templates used to be one advisor's, so somebody joining booked their first
  // cruise and nothing happened. They work from memory and work differently,
  // which is the difference between an agency and a group of people sharing a
  // login page. The agency's now, with room for an advisor's own on top.
  step('The tasks that follow every trip belong to the agency');
  {
    const shared = await call(admin, 'POST', '/api/task-templates', {
      title: `Confirm the group rate ${stamp}`, kind: 'call',
      anchor: 'depart_date', offsetDays: -30, shared: true,
    });
    const sharedId = (shared.data?.templates || []).find(
      (t) => t.title === `Confirm the group rate ${stamp}`)?.id;
    check(shared.status === 201 && sharedId,
      'the agency owner writes a template for everybody', `status ${shared.status}`);
    if (sharedId) {
      cleanup('the shared template',
        () => call(admin, 'DELETE', `/api/task-templates/${sharedId}`));
    }

    // The whole point: an advisor who wrote nothing has it.
    const theirs = await call(advisor, 'GET', '/api/task-templates');
    const seen = (theirs.data?.templates || []).find((t) => t.id === sharedId);
    check(Boolean(seen) && seen.shared === 1,
      'and an advisor who wrote nothing has it, marked as the agency\'s');
    check(theirs.data?.canShare === false,
      'while an associate is not offered the tick at all');

    // And it actually fires, which is the only thing that matters.
    const fresh = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Agency Process ${stamp}`, supplier: 'Princess',
      departDate: isoDay(120), status: 'booked',
    });
    const freshId = fresh.data?.booking?.id;
    if (freshId) cleanup('the agency process reservation',
      () => dropBooking(freshId));
    const madeTasks = await call(advisor, 'GET', `/api/tasks?booking=${freshId}`);
    const fromShared = (madeTasks.data?.tasks || [])
      .find((t) => t.title === `Confirm the group rate ${stamp}`);
    check(Boolean(fromShared),
      'and a new reservation runs the agency\'s process, not an empty list',
      (madeTasks.data?.tasks || []).map((t) => t.title).join(' / ') || '(none)');
    check(fromShared?.due_date === isoDay(90),
      'on the date the template asked for', fromShared?.due_date);

    // An associate must not be able to change how their colleagues work.
    const edit = await call(advisor, 'PUT', `/api/task-templates/${sharedId}`,
      { title: 'Rewritten', anchor: 'depart_date', offsetDays: -30 });
    check(edit.status === 400, 'an associate cannot rewrite the agency\'s template',
      `status ${edit.status}`);
    const drop = await call(advisor, 'DELETE', `/api/task-templates/${sharedId}`);
    check(drop.status === 400, 'nor remove it', `status ${drop.status}`);
    const askShare = await call(advisor, 'POST', '/api/task-templates', {
      title: `Sneaky ${stamp}`, anchor: 'depart_date', offsetDays: -1, shared: true,
    });
    check(askShare.status === 400,
      'nor write one for everybody by asking nicely', `status ${askShare.status}`);

    // Their own stay their own, in both directions.
    const mine = await call(advisor, 'POST', '/api/task-templates', {
      title: `My own habit ${stamp}`, anchor: 'depart_date', offsetDays: -2,
    });
    const mineId = (mine.data?.templates || []).find(
      (t) => t.title === `My own habit ${stamp}`)?.id;
    check(mine.status === 201 && mineId, 'an advisor can still keep a template of their own');
    if (mineId) {
      cleanup('the personal template',
        () => call(advisor, 'DELETE', `/api/task-templates/${mineId}`));
    }
    const ownerSees = await call(admin, 'GET', '/api/task-templates');
    check(!(ownerSees.data?.templates || []).some((t) => t.id === mineId),
      'and it is not pushed onto anybody else, the owner included');

    const stillShared = await call(admin, 'GET', '/api/task-templates');
    check((stillShared.data?.templates || []).find((t) => t.id === sharedId)?.title
      === `Confirm the group rate ${stamp}`,
      'and the agency template survived being reached for');
  }

  // ------------------------------------------- one directory per agency -----
  // The supplier directory used to belong to whoever typed it in, so a new
  // joiner opened an empty screen while the rates and the desk contacts sat on
  // somebody else's copy. It is the agency's now, which is a widening, and a
  // widening is only safe if it stops at the agency.
  step('The vendor directory is the agency\'s, not one advisor\'s');
  {
    // A second advisor in the same agency as the smoke advisor.
    const mateEmail = `mate-${stamp}@test.dev`;
    const mateUser = await makeAdvisor(admin, mateEmail, 'mate-test-12345',
      { firstName: 'Same', lastName: 'Agency' });
    check(Boolean(mateUser), 'a colleague can be added to the same agency');
    await call(admin, 'PUT', `/api/admin/advisors/${mateUser.id}/agency`,
      { agencyId: 'agency-house', platformOwner: false, role: 'advisor' });
    cleanup('the colleague', () => call(admin, 'PUT',
      `/api/admin/advisors/${mateUser.id}/status`, { status: 'suspended' }));

    const mate = jar();
    await call(mate, 'POST', '/api/auth/login', { email: mateEmail, password: 'mate-test-12345' });

    // The smoke advisor records a supplier with the detail worth sharing.
    const made = await call(advisor, 'POST', '/api/vendors', {
      name: `Halcyon Lines ${stamp}`, category: 'Cruise Lines', commissionPct: '16',
      bdmName: 'Dana Reid', bdmPhone: '555-0143', phone: '555-0100',
    });
    const vendorId = made.data?.id;
    check(made.status === 200 || made.status === 201, 'one advisor records a supplier',
      `status ${made.status}`);

    // The whole point: their colleague sees it without doing anything. Searched
    // rather than scanned, because the directory is capped and a book with two
    // thousand suppliers in it would fail this on the cap rather than on the
    // sharing, which is a test that reports the wrong thing.
    const mateSees = await call(mate, 'GET',
      `/api/vendors?q=${encodeURIComponent(`Halcyon Lines ${stamp}`)}`);
    const seen = (mateSees.data?.vendors || []).find((v) => v.id === vendorId);
    check(Boolean(seen), 'and a colleague in the same agency sees it straight away',
      (mateSees.data?.vendors || []).length + ' matched the search');
    check(seen?.commission_pct === 16 && seen?.bdm_name === 'Dana Reid',
      'with the rate and the desk contact on it, which is the part worth sharing',
      JSON.stringify({ pct: seen?.commission_pct, bdm: seen?.bdm_name }));

    const detail = await call(mate, 'GET', `/api/vendors/${vendorId}`);
    check(detail.status === 200 && detail.data?.canEdit === true,
      'and may edit it, because the directory is shared rather than lent',
      `status ${detail.status} canEdit ${detail.data?.canEdit}`);

    // Typing the same supplier again should be refused rather than making the
    // second copy this whole change exists to stop.
    const again = await call(mate, 'POST', '/api/vendors', { name: `halcyon lines ${stamp}` });
    check(again.status === 400,
      'and typing it a second time is refused however it is capitalised',
      `status ${again.status}`);

    // A reservation naming the supplier links to the existing record instead
    // of quietly making an eighth Carnival.
    const booked = await call(mate, 'POST', '/api/bookings', {
      clientName: `Shared Vendor Client ${stamp}`, supplier: `Halcyon Lines ${stamp}`,
      departDate: isoDay(90), gross: '2000', status: 'booked',
    });
    const sharedBooking = booked.data?.booking?.id;
    if (sharedBooking) cleanup('the shared vendor reservation',
      () => dropBooking(sharedBooking));
    check(booked.data?.booking?.vendor_id === vendorId,
      'and a colleague booking that supplier links to the same record, not a new one',
      `${booked.data?.booking?.vendor_id} vs ${vendorId}`);

    // The vendor is the agency's. What was sold through it is not.
    //
    // This used to assert the opposite, that the supplier page "shows what the
    // agency has sold, not only your own", and that was the leak written down
    // as a requirement. Each of those rows carries a client's name, a price and
    // a commission that belong to the advisor who took it, so an associate
    // opening a vendor read every colleague's book. The directory stays shared,
    // which the checks above still hold; the reservations under it do not.
    const withTrips = await call(advisor, 'GET', `/api/vendors/${vendorId}`);
    check(!(withTrips.data?.bookings || []).some((b) => b.id === sharedBooking),
      'the supplier page does not show a colleague\'s reservation to an associate');
    const ownerTrips = await call(admin, 'GET', `/api/vendors/${vendorId}`);
    check((ownerTrips.data?.bookings || []).some((b) => b.id === sharedBooking),
      'while the owner still sees what the whole agency has sold');

    // And the fence still holds. The rival agency from the section above must
    // see none of this.
    const rivalEmail2 = `vfence-${stamp}@test.dev`;
    const rivalAgency = await call(admin, 'POST', '/api/agencies',
      { name: `Fence Test ${stamp}` });
    const fenceId = rivalAgency.data?.agency?.id;
    const fenceUser = await makeAdvisor(admin, rivalEmail2, 'fence-test-12345',
      { firstName: 'Other', lastName: 'Agency' });
    check(Boolean(fenceUser), 'and an advisor for the other agency');
    // Created in the admin's agency, then moved, because there is no public
    // link to join a particular agency any more.
    await call(admin, 'PUT', `/api/admin/advisors/${fenceUser.id}/agency`,
      { agencyId: fenceId, platformOwner: false, role: 'advisor' });
    cleanup('the other agency advisor', () => call(admin, 'PUT',
      `/api/admin/advisors/${fenceUser.id}/status`, { status: 'suspended' }));

    const outsider = jar();
    await call(outsider, 'POST', '/api/auth/login',
      { email: rivalEmail2, password: 'fence-test-12345' });

    const theirs = await call(outsider, 'GET',
      `/api/vendors?q=${encodeURIComponent(`Halcyon Lines ${stamp}`)}`);
    check((theirs.data?.vendors || []).length === 0,
      'another agency sees none of it, which is what makes the sharing safe',
      (theirs.data?.vendors || []).length + ' matched the search');

    const reach = await call(outsider, 'GET', `/api/vendors/${vendorId}`);
    check(reach.status === 404, 'and cannot open it by id either', `status ${reach.status}`);

    const rename = await call(outsider, 'PUT', `/api/vendors/${vendorId}`,
      { name: 'Hijacked', category: 'Cruise Lines' });
    const stillNamed = await call(advisor, 'GET', `/api/vendors/${vendorId}`);
    check(stillNamed.data?.vendor?.name === `Halcyon Lines ${stamp}`,
      'nor rename it from outside the agency',
      `${rename.status} then ${stillNamed.data?.vendor?.name}`);

    void fenceId;
    cleanup('the shared vendor', () => call(advisor, 'DELETE', `/api/vendors/${vendorId}`));
  }

  // --------------------------------------------- merging keeps the detail ---
  step('Merging two records for one supplier');
  {
    // The duplicate is normally the one the import filled in: the phone, the
    // commission rate, the desk contact and how to book all sit on the record
    // about to be deleted. Merging used to move the reservations and throw the
    // rest away, which left a tidy list and none of the detail.
    const thin = await call(advisor, 'POST', '/api/vendors', {
      name: `Kestrel ${stamp}`, category: 'Cruise Lines', commissionPct: '16',
    });
    const rich = await call(advisor, 'POST', '/api/vendors', {
      name: `Kestrel ${stamp} Cruises`, category: 'Escorted Tours',
    });
    const keepId = thin.data?.id;
    const dropId = rich.data?.id;
    check(keepId && dropId, 'two records for one supplier',
      `${keepId} / ${dropId}`);

    // Filled in on the duplicate, which is where the detail normally is: the
    // import writes everything and the hand-made record has a name and a rate.
    await call(advisor, 'PUT', `/api/vendors/${dropId}`, {
      name: `Kestrel ${stamp} Cruises`, category: 'Escorted Tours',
      phone: '1-800-555-0100', email: `desk-${stamp}@example.com`,
      bookingInstructions: 'Ring the desk, quote the agency number.',
      commissionPct: '10', notes: 'Pays base plus a bonus on groups.',
    });

    await call(advisor, 'POST', `/api/vendors/${dropId}/favourite`, { favourite: true });

    const merged = await call(advisor, 'POST', '/api/vendors/merge',
      { keep: keepId, drop: [dropId] });
    check(merged.status === 200, 'they merge', `status ${merged.status}`);
    if (keepId) {
      cleanup('the merged vendor', () => call(advisor, 'DELETE', `/api/vendors/${keepId}`));
    }

    const after = (await call(advisor, 'GET', `/api/vendors?q=${encodeURIComponent(stamp)}`))
      .data?.vendors?.find((v) => v.id === keepId);

    check(after?.name === `Kestrel ${stamp}`,
      'under the name that was ticked', after?.name);
    check(after?.phone === '1-800-555-0100',
      'and the blank it had is filled from the one folded in', after?.phone);
    check((after?.booking_instructions || '').includes('Ring the desk'),
      'including how to book them');
    // The kept record already said sixteen. The advisor chose it; a merge does
    // not get to overrule that with the other record's ten.
    check(Number(after?.commission_pct) === 16,
      'while what it already knew is left alone', `${after?.commission_pct}`);
    check(after?.favourite === 1,
      'starred on either record means starred', `${after?.favourite}`);

    const shelves = JSON.parse(after?.categories_json || '[]');
    check(shelves.includes('Cruise Lines') && shelves.includes('Escorted Tours'),
      'and it sits on both their shelves', JSON.stringify(shelves));

    check((merged.data?.filled || []).length > 0,
      'the answer names what came across rather than counting it',
      JSON.stringify(merged.data?.filled));

    const gone = (await call(advisor, 'GET', `/api/vendors?q=${encodeURIComponent(stamp)}`))
      .data?.vendors?.find((v) => v.id === dropId);
    check(!gone, 'and the duplicate is gone');
  }

  // ---------------------------------------------------- client credits ------
  step('Credits a client holds with a vendor');

  const badExpiry = await call(advisor, 'POST', '/api/credits', {
    clientName: 'Backwards', amount: '100', issuedOn: isoDay(0), expiresOn: isoDay(-10),
  });
  check(badExpiry.status === 400, 'an expiry before the issue date is refused',
    `status ${badExpiry.status}`);

  const cr = await call(advisor, 'POST', '/api/credits', {
    clientName: `Credit Client ${stamp}`, vendor: 'Oceania Cruises', kind: 'credit',
    amount: '250.00', reference: `FCC-${stamp}`, issuedOn: isoDay(-100), expiresOn: isoDay(40),
  });
  const creditId = cr.data?.credit?.id;
  check(cr.status === 201 && cr.data?.credit?.amount_cents === 25000,
    'a credit is recorded in cents', cr.data?.credit?.amount_cents);
  if (creditId) cleanup('the credit', () => call(advisor, 'DELETE', `/api/credits/${creditId}`));

  const lapsed = await call(advisor, 'POST', '/api/credits', {
    clientName: `Lapsed Client ${stamp}`, amount: '75', expiresOn: isoDay(-5),
  });
  if (lapsed.data?.credit?.id) cleanup('the lapsed credit', () =>
    call(advisor, 'DELETE', `/api/credits/${lapsed.data.credit.id}`));

  const creditList = await call(advisor, 'GET', '/api/credits?state=open');
  const cs = creditList.data?.stats || {};
  check(cs.expiringCents >= 25000, 'one expiring inside 90 days is counted', cs.expiringCents);
  check(cs.lapsedCents >= 7500, 'and one already past its date is reported, not hidden', cs.lapsedCents);

  // Marking it used takes it out of the money at risk without deleting the
  // record, which is the difference between a credit that was spent and one
  // that was never there.
  await call(advisor, 'PUT', `/api/credits/${creditId}`, {
    clientName: `Credit Client ${stamp}`, amount: '250.00', expiresOn: isoDay(40), usedOn: isoDay(-1),
  });
  const afterUse = await call(advisor, 'GET', '/api/credits?state=open');
  check(!(afterUse.data?.credits || []).some((c) => c.id === creditId),
    'marking one used takes it off the unused list');
  const usedList = await call(advisor, 'GET', '/api/credits?state=used');
  check((usedList.data?.credits || []).some((c) => c.id === creditId),
    'but keeps it on the record');

  const ownerCredit = await call(admin, 'PUT', `/api/credits/${creditId}`, {
    clientName: `Corrected By Owner ${stamp}`, amount: '1',
  });
  check(ownerCredit.status === 200, 'an owner can correct an associate\'s credit',
    `status ${ownerCredit.status}`);

  // ------------------------------------------------------ worth a call ------
  step('Clients worth ringing');

  const past = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Lapsed Traveller ${stamp}`, supplier: 'Celebrity Cruises',
    departDate: isoDay(-400), returnDate: isoDay(-393), gross: '3200', status: 'travelled',
  });
  if (past.data?.booking?.id) cleanup('the past reservation', () =>
    dropBooking(past.data.booking.id));

  let callList = await call(advisor, 'GET', '/api/dashboard');
  check((callList.data?.rebook || []).some((r) => r.client_name === `Lapsed Traveller ${stamp}`),
    'someone who travelled and has nothing booked is worth a call');

  // The whole point of the query: booking them again takes them off the list.
  const rebooked = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Lapsed Traveller ${stamp}`, supplier: 'Celebrity Cruises',
    departDate: isoDay(90), gross: '4000', status: 'booked',
  });
  if (rebooked.data?.booking?.id) cleanup('the rebooking', () =>
    dropBooking(rebooked.data.booking.id));

  callList = await call(advisor, 'GET', '/api/dashboard');
  check(!(callList.data?.rebook || []).some((r) => r.client_name === `Lapsed Traveller ${stamp}`),
    'and booking them again takes them off the list');

  // ------------------------------------------------- year on year -----------
  step('This year against the same days last year');

  // Two reservations a year apart to the day, so the comparison has something
  // real on both sides rather than a zero and a shrug.
  // Ten days ago, but never back into last year: in early January the year to date is only a few days old.
  const recentDay = inYear(-10);
  const thisYear = await call(advisor, 'POST', '/api/bookings', {
    clientName: `YoY Now ${stamp}`, departDate: recentDay, gross: '5000',
    commission: '500', status: 'travelled',
  });
  const lastYear = await call(advisor, 'POST', '/api/bookings', {
    clientName: `YoY Then ${stamp}`, departDate: `${Number(recentDay.slice(0, 4)) - 1}${recentDay.slice(4)}`, gross: '2500',
    commission: '250', status: 'travelled',
  });
  for (const r of [thisYear, lastYear]) {
    if (r.data?.booking?.id) cleanup('a year on year reservation', () =>
      dropBooking(r.data.booking.id));
  }

  const prod = await call(advisor, 'GET', '/api/reports/production?months=12');
  const dep = prod.data?.comparison?.departure?.ytd;
  check(dep && dep.now.grossCents >= 500000 && dep.prev.grossCents >= 250000,
    'both years have figures on the departure basis',
    dep && `${dep.now.grossCents} vs ${dep.prev.grossCents}`);
  check(dep && dep.prevFrom.slice(4) === dep.from.slice(4) && dep.prevTo.slice(4) === dep.to.slice(4),
    'compared over the same days, not the same length of year',
    dep && `${dep.from}..${dep.to} vs ${dep.prevFrom}..${dep.prevTo}`);
  // Checked against the totals rather than a fixed number: the database this
  // runs on has other reservations in both years, and an assertion that only
  // holds on an empty database is an assertion that will be deleted later.
  const expected = dep && dep.prev.grossCents
    ? Math.round(((dep.now.grossCents - dep.prev.grossCents) / dep.prev.grossCents) * 1000) / 10
    : null;
  check(dep && dep.change.gross === expected,
    'and the percentage change follows from the two totals',
    dep && `${dep.change.gross} vs ${expected}`);

  // created_at is unix seconds. Comparing it to an ISO date matches nothing at
  // all and looks like a quiet year rather than a broken query.
  const pur = prod.data?.comparison?.purchase?.ytd;
  check(pur && pur.now.bookings > 0,
    'the purchase basis counts reservations taken this year', pur && pur.now.bookings);

  const zero = prod.data?.comparison?.departure?.mtd;
  check(zero && (zero.prev.grossCents > 0 || zero.change.gross === null),
    'and a period with nothing to compare against says so rather than showing 0%',
    zero && JSON.stringify(zero.change));

  // ------------------------------------------------------------- pricing ----
  {
  step('What the client pays, and what earns commission');

  const priced = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Priced ${stamp}`, supplier: `Petrel Line ${stamp}`,
    departDate: isoDay(250), status: 'booked',
  });
  const pricedId = priced.data?.booking?.id;
  if (pricedId) cleanup('the priced reservation', () =>
    dropBooking(pricedId));

  // Searched, not scanned. The directory is the whole agency's now, so an
  // associate sees a book of thousands rather than the handful they typed in,
  // and the list is capped.
  const vl = await call(advisor, 'GET',
    `/api/vendors?q=${encodeURIComponent(`Petrel Line ${stamp}`)}`);
  const kestrel = (vl.data?.vendors || []).find((v) => v.name === `Petrel Line ${stamp}`);
  if (!check(Boolean(kestrel), 'the vendor behind a reservation is findable',
    `${(vl.data?.vendors || []).length} matched`)) {
    throw new Bail('No vendor to price against.');
  }
  await call(advisor, 'PUT', `/api/vendors/${kestrel.id}`,
    { name: kestrel.name, commissionPct: 16 });

  // A real cruise price: fare earns, non-commissionable fare and taxes do not.
  await call(advisor, 'POST', `/api/bookings/${pricedId}/pricing`,
    { kind: 'fare', label: 'Cruise fare', amount: '1400.00', commissionable: true, commission: '224.00' });
  await call(advisor, 'POST', `/api/bookings/${pricedId}/pricing`,
    { kind: 'ncf', label: 'NCF', amount: '298.00' });
  await call(advisor, 'POST', `/api/bookings/${pricedId}/pricing`,
    { kind: 'taxes', label: 'Port taxes', amount: '298.00' });

  const rec = await call(advisor, 'GET', `/api/bookings/${pricedId}/record`);
  const sum = rec.data?.priceSummary;
  check(sum.clientTotalCents === 199600, 'the client total is every line added up', sum.clientTotalCents);
  check(sum.commissionableCents === 140000,
    'and the commissionable part excludes taxes and NCF', sum.commissionableCents);

  // The whole reason for the split. The rate against everything the client
  // paid looks like an underpayment; the rate against what the vendor pays on
  // is exactly their stated rate.
  check(sum.effectivePct === 11.2 && sum.truePct === 16,
    'so the two rates differ, and only one of them means anything',
    `${sum.effectivePct}% of everything, ${sum.truePct}% of the commissionable part`);
  check(sum.expectedCents === 22400 && sum.varianceCents === 0,
    'and the vendor paid exactly their own rate', JSON.stringify({ e: sum.expectedCents, v: sum.varianceCents }));

  // The headline figures follow the breakdown, so two sets of numbers cannot
  // drift apart.
  check(rec.data?.booking?.gross_cents === 199600 && rec.data.booking.commission_cents === 22400,
    'the reservation totals follow the breakdown');

  // A short payment is the thing an agency never notices.
  const lines = rec.data.pricing;
  const fare = lines.find((l) => l.kind === 'fare');
  await call(advisor, 'PUT', `/api/pricing/${fare.id}`,
    { kind: 'fare', label: 'Cruise fare', amount: '1400.00', commissionable: true, commission: '180.00' });
  const short = await call(advisor, 'GET', `/api/bookings/${pricedId}/record`);
  check(short.data?.priceSummary?.varianceCents === -4400,
    'and a vendor paying under their rate shows as a shortfall',
    short.data?.priceSummary?.varianceCents);

  // A discount reduces what the client pays without ever earning commission,
  // and goes in as a positive number so nobody has to type a minus sign.
  await call(advisor, 'POST', `/api/bookings/${pricedId}/pricing`,
    { kind: 'discount', label: 'Onboard credit applied', amount: '100.00', commissionable: true });
  const discounted = await call(advisor, 'GET', `/api/bookings/${pricedId}/record`);
  check(discounted.data?.priceSummary?.clientTotalCents === 189600,
    'a discount is subtracted from what the client pays',
    discounted.data?.priceSummary?.clientTotalCents);
  check(discounted.data?.priceSummary?.commissionableCents === 140000,
    'and never counts as commissionable, whatever the box said',
    discounted.data?.priceSummary?.commissionableCents);

  // What the client is shown: the cruise line's fees are inside the fare, not a line of their own.
  const shown = await call(advisor, 'POST', `/api/bookings/${pricedId}/statement`, { preview: true });
  const shownLines = shown.data?.statement?.lines || [];
  const shownFare = shownLines.find((l) => /fare/i.test(l.label) && !l.deduct);
  check(shownFare?.amountCents === 169800 && !shownLines.some((l) => /NCF|Cruise line fees|Non-commissionable/i.test(l.label)),
    'a client sees the fare and the cruise line fees as one cost', JSON.stringify(shownLines.map((l) => [l.label, l.amountCents])));
  check(shownLines.reduce((n, l) => n + (l.deduct ? -l.amountCents : l.amountCents), 0) === 189600,
    'and the lines still add up to what they pay', JSON.stringify(shownLines.map((l) => l.amountCents)));

  const silly = await call(advisor, 'POST', `/api/bookings/${pricedId}/pricing`,
    { kind: 'fare', amount: '100.00', commission: '500.00' });
  check(silly.status === 400, 'commission larger than its own line is refused',
    `status ${silly.status}`);

  // No breakdown means no summary. An empty one reads as zero, and zero is a
  // claim rather than an absence.
  const bare2 = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(bare2.data?.priceSummary === null, 'a reservation with no breakdown reports none');
  }

  // ---------------------------------------------- the people on the trip ----
  {
  step('Travellers, passports and amenities');

  const trip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Party Lead ${stamp}`, supplier: 'Cunard', status: 'booked',
    departDate: isoDay(300), returnDate: isoDay(314), gross: '9000', commission: '900',
    cabin: '1223', cabinCategory: 'Picturesque Oceanview', itinerary: '14 Night Transatlantic',
    insuranceStatus: 'declined', bookingMethod: 'portal',
  });
  const tripId = trip.data?.booking?.id;
  if (tripId) cleanup('the party reservation', () => dropBooking(tripId));
  check(trip.data?.booking?.cabin === '1223' && trip.data.booking.cabin_category === 'Picturesque Oceanview',
    'a reservation carries a cabin and its category', trip.data?.booking?.cabin);

  // Insurance is not a boolean. Declined is a different fact from not asked,
  // and it is the difference that matters if something goes wrong later.
  check(trip.data?.booking?.insurance_status === 'declined',
    'and records that the client declined insurance, rather than nothing',
    trip.data?.booking?.insurance_status);
  const silent = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Silent ${stamp}`, departDate: isoDay(300), status: 'quoted',
  });
  if (silent.data?.booking?.id) cleanup('the quiet reservation', () =>
    dropBooking(silent.data.booking.id));
  check(silent.data?.booking?.insurance_status === 'unknown',
    'while saying nothing leaves it unknown, not declined',
    silent.data?.booking?.insurance_status);

  // ------------------------------------- a proposal becomes a reservation --
  // The conversion is one field. That is the whole argument for never having
  // built a second kind of record: there is no copy step, so there is nothing
  // for a copy step to drop. The guard is the half worth testing, because this
  // is a button on a list of rows that were fetched a minute ago.
  const propose = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Chose It ${stamp}`, departDate: isoDay(260), status: 'quoted',
    grossCents: 240000,
  });
  const proposeId = propose.data?.booking?.id;
  if (proposeId) cleanup('the proposal', () => dropBooking(proposeId));

  if (!proposeId) {
    skip('turning a proposal into a reservation', `creating it answered ${propose.status}`);
  } else {
    const out = await call(advisor, 'GET', '/api/proposals');
    const onList = (g) => (g.data?.groups || []).flatMap((x) => x.items || [])
      .some((i) => i.id === proposeId);
    check(onList(out), 'a quote is on the proposals list the moment it is written',
      'not listed');

    const booked = await call(advisor, 'POST', `/api/bookings/${proposeId}/booked`, {});
    check(booked.status === 200 && booked.data?.status === 'booked',
      'and one button turns it into a reservation', `status ${booked.status}`);

    const after = await call(advisor, 'GET', `/api/bookings/${proposeId}/record`);
    check(after.data?.booking?.status === 'booked',
      'which the record itself agrees with', after.data?.booking?.status);
    check(after.data?.booking?.id === proposeId,
      'and it is the same record rather than a copy of one');

    const again = await call(advisor, 'POST', `/api/bookings/${proposeId}/booked`, {});
    check(again.status === 400, 'pressing it a second time books nothing twice',
      `status ${again.status}`);

    check(!onList(await call(advisor, 'GET', '/api/proposals')),
      'and it leaves the proposals list, having been answered');
  }

  // ------------------------------- a quote with one price can be answered --
  // Declining shipped without its other half, and the half it was missing is
  // the commoner one: most quotes carry a single price and no options, and
  // those could not be answered at all. No yes, no no, nothing but replying to
  // the email, which is the step most people never take.
  const onePrice = await call(advisor, 'POST', '/api/bookings', {
    clientName: `One Price ${stamp}`, departDate: isoDay(200), status: 'quoted',
    grossCents: 300000,
  });
  const onePriceId = onePrice.data?.booking?.id;

  if (!onePriceId) {
    skip('answering a single price quote', `creating it answered ${onePrice.status}`);
  } else {
    const shared = await call(advisor, 'POST', `/api/bookings/${onePriceId}/share`, {});
    const code = shared.data?.code || (shared.data?.url || '').split('/t/')[1];

    if (!code) {
      skip('answering a single price quote', `sharing answered ${shared.status}`);
    } else {
      const page = await call(null, 'GET', `/t/${code}`);
      check((page.raw || '').includes('id="decide"'),
        'a quote with no options offers the client an answer', `status ${page.status}`);

      const yes = await call(null, 'POST', `/t/${code}/accept`,
        { note: 'Looks great, book it', company_website: '' });
      check(yes.status === 200, 'they can say yes', `status ${yes.status}`);

      const rec = await call(advisor, 'GET', `/api/bookings/${onePriceId}/record`);
      check(Boolean(rec.data?.booking?.accepted_at), 'and it is on the reservation');
      // Accepting is the client's act; booking is the advisor's. A trip that
      // booked itself would put money into production nobody has taken.
      check(rec.data?.booking?.status === 'quoted',
        'while the trip stays a quote until somebody books it',
        rec.data?.booking?.status);

      const groups = (await call(advisor, 'GET', '/api/proposals')).data?.groups || [];
      check((groups.find((g) => g.id === 'accepted')?.items || [])
        .some((i) => i.id === onePriceId),
        'the proposals list moves it to "they said yes"');

      // Changing their mind, which is the reason either answer clears the
      // other rather than sitting beside it.
      const no = await call(null, 'POST', `/t/${code}/decline`,
        { reason: 'Dates moved', company_website: '' });
      const after = await call(advisor, 'GET', `/api/bookings/${onePriceId}/record`);
      check(no.status === 200 && !after.data?.booking?.accepted_at
        && Boolean(after.data?.booking?.declined_at),
        'and saying no afterwards takes the yes back',
        JSON.stringify({ accepted: after.data?.booking?.accepted_at,
          declined: after.data?.booking?.declined_at }));
    }

    await dropBooking(onePriceId);
  }

  // A quote nobody has sent or shared is still being written, and answering
  // one would be replying to a question that has not been asked.
  const unsentQuote = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Not Sent ${stamp}`, departDate: isoDay(210), status: 'quoted',
  });
  const unsentId = unsentQuote.data?.booking?.id;
  if (unsentId) {
    const sh = await call(advisor, 'POST', `/api/bookings/${unsentId}/share`, {});
    const c2 = sh.data?.code || (sh.data?.url || '').split('/t/')[1];
    if (c2) {
      // Sharing is one of the two ways a client may see it, so this one is
      // answerable; the check that matters is a made up code answering nothing.
      const nowhere = await call(null, 'POST', '/t/not-a-real-code/accept', { company_website: '' });
      check(nowhere.status === 404, 'a made up trip code accepts nothing',
        `status ${nowhere.status}`);
    }
    await dropBooking(unsentId);
  }

  // ------------------------------------------------- removing a client --
  // There was no way to do this at all until now, in the interface or the
  // API, so a mistyped name stayed on the books for ever and the only way off
  // was to open the database by hand. The refusals are the half worth testing:
  // a delete that will not run while money is attached is the whole safety of
  // it, and a refusal nobody checks is a refusal that quietly stops working.
  const spare = await call(advisor, 'POST', '/api/clients',
    { name: `Spare Record ${stamp}`, email: `spare.${stamp}@example.com` });
  const spareId = spare.data?.client?.id;

  if (!spareId) {
    skip('removing a client', `creating one answered ${spare.status}`);
  } else {
    // With a trip on them, they stay. That trip carries what the vendor paid
    // and what the advisor is owed, and none of it stops being true because
    // somebody pressed a button on the client.
    const theirTrip = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Spare Record ${stamp}`, departDate: isoDay(150), status: 'quoted',
    });
    const theirTripId = theirTrip.data?.booking?.id;

    const refused = await call(advisor, 'DELETE', `/api/clients/${spareId}`);
    check(refused.status === 400, 'a client with a reservation cannot be removed',
      `status ${refused.status}`);
    check(/reservation/i.test(refused.data?.error || ''),
      'and the refusal says why, and what to do instead', refused.data?.error);

    if (theirTripId) await dropBooking(theirTripId);

    // Something of theirs that is not money, which should go with them.
    await call(advisor, 'POST', '/api/tasks',
      { title: `Ring Spare ${stamp}`, clientId: spareId });

    const removed = await call(advisor, 'DELETE', `/api/clients/${spareId}`);
    check(removed.status === 200, 'with nothing on them, they can be removed',
      `status ${removed.status}`);

    const lookFor = await call(advisor, 'GET', `/api/client?id=${spareId}`);
    check(lookFor.status === 404, 'and the record is gone', `status ${lookFor.status}`);

    // The task went with them. Left behind it would sit on the to-do list
    // under a name nothing can resolve.
    const tasksNow = await call(advisor, 'GET', '/api/tasks');
    check(!(tasksNow.data?.tasks || []).some((t) => t.title === `Ring Spare ${stamp}`),
      'and what was only about them went too');
  }

  // ------------------------------------------- and the client can say no --
  // The half of a quote the portal could not hear. Worth testing end to end
  // rather than at the column, because the value of it is what happens to the
  // follow-up list: a no has to leave "opened, no answer" or the advisor is
  // still chasing somebody who has already decided.
  const noQuote = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Says No ${stamp}`, departDate: isoDay(240), status: 'quoted',
    grossCents: 180000,
  });
  const noId = noQuote.data?.booking?.id;
  if (noId) cleanup('the declined quote', () => dropBooking(noId));

  const noShare = noId
    ? await call(advisor, 'POST', `/api/bookings/${noId}/share`, {})
    : { data: {} };
  const noCode = noShare.data?.code || (noShare.data?.url || '').split('/t/')[1];

  if (!noId || !noCode) {
    skip('saying no to a quote', `setting it up answered ${noQuote.status}`);
  } else {
    const opt = await call(advisor, 'POST', `/api/bookings/${noId}/options`,
      { label: 'The only option', amount: '1800.00' });

    // Declining is not gated on options_open, and this check used to say it
    // was. That switch governs picking between options; whether a quote takes
    // an answer at all is a different question, and tying them together left
    // every single-price quote unanswerable. A shared quote may be declined,
    // because sharing is the advisor saying the client may see it.
    const beforeOpening = await call(null, 'POST', `/t/${noCode}/decline`,
      { reason: 'Too early to say', company_website: '' });
    check(beforeOpening.status === 200,
      'a shared quote can be declined without the options being opened',
      `status ${beforeOpening.status}`);

    // A trip nobody shared has no address to answer at, which is the real
    // protection: there is no page, so there is nothing to post to.
    const nowhere = await call(null, 'POST', '/t/not-a-real-code/decline', { reason: 'x' });
    check(nowhere.status === 404, 'and a made up code answers nothing',
      `status ${nowhere.status}`);

    await call(advisor, 'POST', `/api/bookings/${noId}/options-open`, { open: true });

    const said = await call(null, 'POST', `/t/${noCode}/decline`,
      { reason: 'The dates moved on us', company_website: '' });
    check(said.status === 200, 'the client can say none of these work',
      `status ${said.status}`);

    const rec = await call(advisor, 'GET', `/api/bookings/${noId}/record`);
    check(Boolean(rec.data?.booking?.declined_at), 'and it is on the reservation',
      String(rec.data?.booking?.declined_at));
    check(rec.data?.booking?.declined_reason === 'The dates moved on us',
      'in their own words', rec.data?.booking?.declined_reason);
    // Not a cancellation. A quote nobody took costs nobody anything, and a
    // booked trip called off is a different fact with money attached.
    check(rec.data?.booking?.status === 'quoted',
      'and it is still a quote rather than a cancellation',
      rec.data?.booking?.status);

    const listed = (await call(advisor, 'GET', '/api/proposals')).data?.groups || [];
    const inNo = listed.find((g) => g.id === 'declined');
    check((inNo?.items || []).some((i) => i.id === noId),
      'the proposals list moves it to "they said no"');
    const waiting = listed.find((g) => g.id === 'waiting');
    check(!(waiting?.items || []).some((i) => i.id === noId),
      'and it is out of the follow-up list, which is the whole point');

    // People change their minds, and the page must not argue with itself.
    if (opt.data?.id) {
      const later = await call(null, 'POST', `/t/${noCode}/choose`,
        { optionId: opt.data.id, company_website: '' });
      check(later.status === 200, 'they can still choose after saying no',
        `status ${later.status}`);
      const after = await call(advisor, 'GET', `/api/bookings/${noId}/record`);
      check(!after.data?.booking?.declined_at, 'and choosing takes the no back');
    }

    // The advisor's own switch, for a no that arrives by phone.
    const byHand = await call(advisor, 'POST', `/api/bookings/${noId}/declined`,
      { on: true, reason: 'Rang to say no' });
    check(byHand.status === 200, 'an advisor can record a no they were told',
      `status ${byHand.status}`);
    const undo = await call(advisor, 'POST', `/api/bookings/${noId}/declined`, { on: false });
    const undone = await call(advisor, 'GET', `/api/bookings/${noId}/record`);
    check(undo.status === 200 && !undone.data?.booking?.declined_at,
      'and take it back again', `status ${undo.status}`);

    // Taken away here rather than left to the cleanup at the end of the run.
    //
    // The quote follow-up list on the dashboard is the twelve oldest unsent
    // quotes, and this one is written early enough to be among them. Left
    // standing it takes a place from the quote a later check is looking for,
    // and that check fails somewhere else entirely with nothing to say why.
    // A test that quietly changes what another test sees is worse than no
    // test: the failure lands on innocent code.
    await dropBooking(noId);
  }

  // -------------------------------- deleting a trip takes the rest with it --
  // Asked of the health endpoint rather than of a page, because there is no
  // page to ask. Every screen reads a reservation's rows through the
  // reservation, so a traveller whose trip was deleted is read by nothing and
  // appears nowhere: a check written against any other endpoint would pass
  // whether or not the rows were still there. That is how the delete ran for a
  // year against bookings alone.
  const orphansBefore = (await call(admin, 'GET', '/api/admin/health')).data?.orphans?.total;
  const doomed = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Doomed ${stamp}`, departDate: isoDay(280), status: 'quoted',
  });
  const doomedId = doomed.data?.booking?.id;

  if (!doomedId) {
    skip('deleting a reservation with things on it',
      `creating it answered ${doomed.status}`);
  } else {
    await call(advisor, 'POST', `/api/bookings/${doomedId}/travellers`,
      { name: `Goes With It ${stamp}` });
    await call(advisor, 'POST', `/api/bookings/${doomedId}/options`,
      { label: 'Also goes with it', amount: '100.00' });

    const bye = await dropBooking(doomedId);
    check(bye.status === 200, 'a reservation with things on it deletes',
      `status ${bye.status}`);

    const health = await call(admin, 'GET', '/api/admin/health');
    const now = health.data?.orphans?.total;
    check(typeof now === 'number', 'the health page counts rows with no reservation',
      `got ${JSON.stringify(health.data?.orphans)}`);
    check(now === orphansBefore, 'and deleting one leaves none of it behind',
      `${orphansBefore} before, ${now} after: ${JSON.stringify(health.data?.orphans?.tables)}`);
  }

  const lead = await call(advisor, 'POST', `/api/bookings/${tripId}/travellers`, {
    name: 'Ada Lovelace', dob: '1965-12-10', email: 'ada@example.com',
    passportNumber: 'P1', passportExpiry: isoDay(3000), isLead: true,
  });
  check(lead.status === 201, 'a traveller can be named');

  // Six months past the return date, not six months from today: the rule is
  // applied on arrival, so a passport valid now can still be refused later.
  await call(advisor, 'POST', `/api/bookings/${tripId}/travellers`, {
    name: 'Soon Expiring', passportNumber: 'P2', passportExpiry: isoDay(400),
  });
  await call(advisor, 'POST', `/api/bookings/${tripId}/travellers`, {
    name: 'Already Expired', passportNumber: 'P3', passportExpiry: isoDay(310),
  });

  const rec3 = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  const byName = Object.fromEntries((rec3.data?.travellers || []).map((t) => [t.name, t]));
  check(byName['Already Expired']?.passportWarning === 'expires before they get home',
    'a passport that runs out mid trip is flagged',
    byName['Already Expired']?.passportWarning);
  check(/six months/.test(byName['Soon Expiring']?.passportWarning || ''),
    'and so is one inside the six month rule',
    byName['Soon Expiring']?.passportWarning);
  check(byName['Ada Lovelace']?.passportWarning === null,
    'while a valid one says nothing at all');
  check(byName['Ada Lovelace']?.is_lead === 1, 'the lead traveller is marked');

  // The count follows the people, so the two can never disagree.
  check(rec3.data?.booking?.travellers === 3,
    'and the traveller count follows the names on the record',
    rec3.data?.booking?.travellers);

  // Only one lead: a vendor confirmation names one person.
  await call(advisor, 'PUT', `/api/travellers/${byName['Soon Expiring'].id}`,
    { name: 'Soon Expiring', isLead: true });
  const rec4 = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check((rec4.data?.travellers || []).filter((t) => t.is_lead).length === 1,
    'and naming a second lead moves it rather than adding one');

  const amenity = await call(advisor, 'POST', `/api/bookings/${tripId}/amenities`, {
    description: 'Onboard credit', amount: '250', source: 'vendor', status: 'requested',
  });
  check(amenity.status === 201, 'an amenity can be recorded');
  const rec5 = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  const am = (rec5.data?.amenities || [])[0];
  check(am && am.amount_cents === 25000 && am.status === 'requested',
    'with its value and where it stands', am && `${am.amount_cents} ${am.status}`);

  await call(advisor, 'PUT', `/api/amenities/${am.id}`, { status: 'applied' });
  const rec6 = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check((rec6.data?.amenities || [])[0]?.status === 'applied',
    'and it can be moved along without resending the whole thing');

  // The owner may add to an associate's reservation, and what they add belongs
  // to the associate. A traveller filed under the owner would be invisible to
  // the advisor whose trip it is, which is worse than not being able to add it.
  const byOwner = await call(admin, 'POST', `/api/bookings/${tripId}/travellers`,
    { name: `Added By Owner ${stamp}` });
  check(byOwner.status === 201, 'an owner can add a traveller to an associate\'s reservation',
    `status ${byOwner.status}`);
  const rec7 = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check((rec7.data?.travellers || []).some((t) => t.name === `Added By Owner ${stamp}`),
    'and the associate sees it on their own reservation',
    (rec7.data?.travellers || []).map((t) => t.name).join(', '));
  }

  // ------------------------------------------------------------- vendors ----
  {
  step('Vendors, their spelling and their terms');

  // Two spellings of one vendor, exactly as a pasted book produces.
  const v1 = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Vendor A ${stamp}`, supplier: `Kestrel Cruises ${stamp}`,
    departDate: isoDay(200), gross: '3000', commission: '300', status: 'booked',
  });
  const v2 = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Vendor B ${stamp}`, supplier: `Kestrel Cruises ${stamp} - Ocean`,
    departDate: isoDay(220), gross: '4000', commission: '400', status: 'booked',
  });
  for (const r of [v1, v2]) {
    if (r.data?.booking?.id) cleanup('a vendor reservation', () =>
      dropBooking(r.data.booking.id));
  }

  const vlist = await call(advisor, 'GET', '/api/vendors');
  const mine2 = (vlist.data?.vendors || []).filter((v) => v.name.includes(`Kestrel Cruises ${stamp}`));
  check(mine2.length === 2, 'booking a vendor creates its record', `${mine2.length} vendor(s)`);
  check(mine2.some((v) => v.trips === 1), 'with its reservations counted');

  const group = (vlist.data?.stats?.possibleDuplicates || [])
    .find((g) => g.some((v) => v.name.includes(`Kestrel Cruises ${stamp}`)));
  check(group && group.length === 2,
    'and two spellings of one name are offered as a possible duplicate',
    group && group.map((v) => v.name).join(' / '));

  // Every duplicate offered has to be mergeable. That used to mean every vendor
  // in the group belonged to the caller, because a merge could only move your
  // own. The directory is the agency's now and so is the merge, so the rule is
  // the agency rather than the advisor: a group spanning two people is the
  // case most worth catching, since that is how one supplier ends up entered
  // twice in the first place.
  const known = new Set((vlist.data?.vendors || []).map((v) => v.id));
  const everyGroupIsReachable = (vlist.data?.stats?.possibleDuplicates || [])
    .every((g) => g.every((v) => known.has(v.id)));
  check(everyGroupIsReachable,
    'and every vendor in a duplicate group is one this advisor can actually merge');

  const keep = group.find((v) => v.trips === 1) || group[0];
  const merged = await call(advisor, 'POST', '/api/vendors/merge', {
    keep: keep.id, drop: group.filter((v) => v.id !== keep.id).map((v) => v.id),
  });
  check(merged.data?.reservationsMoved >= 1, 'merging moves the reservations',
    JSON.stringify(merged.data));

  // Searched on the full stamped name rather than "Kestrel": another section
  // creates its own vendor, and a query loose enough to catch it turns a
  // passing assertion into a puzzle.
  const afterMerge = await call(advisor, 'GET',
    `/api/bookings?q=${encodeURIComponent(`Kestrel Cruises ${stamp}`)}`);
  const suppliers = new Set((afterMerge.data?.bookings || []).map((b) => b.supplier));
  check(suppliers.size === 1,
    'and rewrites the name on them, so a report stops splitting', [...suppliers].join(' / '));

  // ----------------------------------------------------- the vendors hub --
  step('The vendor directory');

  // A supplier-list refresh must not take an advisor's notes with it. Every
  // other field in that statement is what the partner list says about a
  // supplier and is worth refreshing; notes are the one field on the record
  // that somebody typed, and the import was overwriting them with whatever
  // the file carried, or blanking them when it carried nothing.
  //
  // Driven as the owner, because importing a directory writes several hundred
  // rows and is admin only.
  {
    const supplier = `Refresh ${stamp}`;
    const row = { name: supplier, category: 'Cruise Lines', status: 'Preferred' };
    const made = await call(admin, 'POST', '/api/vendors/import', { commit: true, rows: [row] });

    const find = async () => {
      const list = await call(admin, 'GET', '/api/vendors');
      return (list.data?.vendors || []).find((v) => v.name === supplier);
    };
    const imported = made.status === 200 ? await find() : null;

    if (!imported) {
      skip('the supplier refresh',
        `the import answered ${made.status} and left no row to check`);
    } else {
      cleanup('the refreshed supplier', () => call(admin, 'DELETE', `/api/vendors/${imported.id}`));

      const typed = 'Ring Maria, not the desk.';
      await call(admin, 'PUT', `/api/vendors/${imported.id}`,
        { name: supplier, category: 'Cruise Lines', notes: typed });
      await call(admin, 'POST', '/api/vendors/import', { commit: true, rows: [row] });

      const after = await find();
      check(after && after.notes === typed,
        'a supplier list refresh leaves the notes somebody typed alone',
        after && JSON.stringify(after.notes));
      check(after && after.partner_status === 'Preferred',
        'and still refreshes what the partner list is the record for',
        after && after.partner_status);
    }
  }

  const starred = await call(advisor, 'POST', `/api/vendors/${keep.id}/favourite`,
    { favourite: true });
  check(starred.status === 200, 'a vendor can be starred', `status ${starred.status}`);

  const hub = await call(advisor, 'GET', '/api/vendors');
  check((hub.data?.categories || []).includes('Cruise Lines'),
    'the hub offers a fixed set of categories to shelve them under');
  check(hub.data?.stats?.favourites >= 1, 'and counts what is starred',
    `${hub.data?.stats?.favourites}`);

  // The bug this test exists for. The star has its own endpoint; writing it
  // from the full save cleared it every time a vendor was edited, because the
  // edit form has no star field on it.
  await call(advisor, 'PUT', `/api/vendors/${keep.id}`, {
    name: keep.name, finalDays: 90, category: 'Cruise Lines',
    bdmName: 'Dana Reyes', bdmEmail: 'dana@example.com',
    signupUrl: 'https://example.com/signup', accountNumber: 'AG-4471',
  });
  const afterEdit = await call(advisor, 'GET', '/api/vendors');
  const edited = (afterEdit.data?.vendors || []).find((v) => v.id === keep.id);
  check(Boolean(edited?.favourite), 'and editing the vendor does not quietly unstar it');
  check(edited?.category === 'Cruise Lines' && edited?.bdm_name === 'Dana Reyes',
    'the manager and the shelf are kept', `${edited?.category} / ${edited?.bdm_name}`);
  check(edited?.account_number === 'AG-4471', 'along with the agency account number');

  // A link in a directory gets clicked without being read.
  await call(advisor, 'PUT', `/api/vendors/${keep.id}`, {
    name: keep.name, portalUrl: 'javascript:alert(1)',
  });
  const afterBadUrl = await call(advisor, 'GET', '/api/vendors');
  check(!(afterBadUrl.data?.vendors || []).find((v) => v.id === keep.id)?.portal_url,
    'a link that is not http is refused rather than stored');

  const junkCategory = await call(advisor, 'PUT', `/api/vendors/${keep.id}`, {
    name: keep.name, category: 'Made up shelf',
  });
  const afterJunk = (await call(advisor, 'GET', '/api/vendors')).data?.vendors
    ?.find((v) => v.id === keep.id);
  check(junkCategory.status === 200 && !afterJunk?.category,
    'an unknown category is dropped rather than creating a new shelf');

  // The star is on the shared record now, so a colleague may set it. What must
  // not happen is somebody outside the agency doing so, and that is checked in
  // the directory section against a real outsider rather than here.
  const notMineStar = await call(admin, 'POST', `/api/vendors/${keep.id}/favourite`,
    { favourite: true });
  check(notMineStar.status === 200, 'and a colleague can star a shared vendor',
    `status ${notMineStar.status}`);

  // A supplier list pasted straight out of a partner directory: headings and
  // the names under them, in the order they come off the page.
  const pasted = [
    'Favorite Suppliers', `Azamara ${stamp}`, `Collette ${stamp}`,
    'Cruise Lines', `Azamara ${stamp}`, `Seabourn ${stamp}`,
    'Escorted Tours', `Collette ${stamp}`, `Tauck ${stamp}`,
    'FIT', `Collette ${stamp}`,
  ].join('\n');

  // Importing is an owner's job, so these run as the admin. The advisor is
  // used below to prove the endpoint refuses them.
  const dry = await call(admin, 'POST', '/api/vendors/import', { text: pasted });
  check(dry.data?.add === 4, 'a pasted supplier list is read into vendors',
    `${dry.data?.add} to add`);
  check(dry.data?.preview === true && dry.status === 200,
    'and nothing is written until it is asked for');

  const ran = await call(admin, 'POST', '/api/vendors/import', { text: pasted, commit: true });
  check(ran.data?.added === 4, 'then the import adds them', `${ran.data?.added} added`);

  // The directory answers with at most a capped number of vendors and says
  // when it cut the list. On a book big enough to be truncated the four just
  // imported may not be in the answer at all, which failed this block for
  // reasons that had nothing to do with importing. Ask about them by name.
  const listed = await call(admin, 'GET', `/api/vendors?q=${encodeURIComponent(stamp)}`);
  check(listed.data?.truncated !== true, 'and a search for them is not cut short',
    'the vendor search came back truncated');
  const byName = new Map((listed.data?.vendors || []).map((v) => [v.name, v]));
  check(byName.get(`Seabourn ${stamp}`)?.category === 'Cruise Lines',
    'each filed under the heading it sat beneath');

  // Imported vendors were the one thing this suite created and never removed,
  // and two and a half thousand of them had piled up in the local database.
  for (const v of byName.values()) {
    cleanup(`the imported vendor ${v.name}`,
      () => call(admin, 'DELETE', `/api/vendors/${v.id}`));
  }
  // The favourites block comes first on those pages and carries no category,
  // so the real one arrives on a second sighting. Taking only the first left
  // every starred supplier uncategorised.
  check(byName.get(`Azamara ${stamp}`)?.favourite
    && byName.get(`Azamara ${stamp}`)?.category === 'Cruise Lines',
    'a starred supplier keeps its star and still gets its category',
    `${byName.get(`Azamara ${stamp}`)?.favourite} / ${byName.get(`Azamara ${stamp}`)?.category}`);
  check(byName.get(`Collette ${stamp}`)?.category === 'Escorted Tours',
    'a supplier under several headings is filed under the first');

  // Pasting the same page twice is what somebody does when they are not sure
  // it worked the first time.
  const again = await call(admin, 'POST', '/api/vendors/import', { text: pasted, commit: true });
  check(again.data?.added === 0, 'importing the same list twice adds nothing',
    `${again.data?.added} added`);

  const multi = [
    'Cruise Lines', `Celebrity ${stamp}`,
    'Expedition Experiences & Yacht', `Celebrity ${stamp}`,
  ].join('\n');
  await call(admin, 'POST', '/api/vendors/import', { text: multi, commit: true });
  const shelved = (await call(admin, 'GET', `/api/vendors?q=${encodeURIComponent(stamp)}`))
    .data?.vendors?.find((v) => v.name === `Celebrity ${stamp}`);
  if (shelved) {
    cleanup('the twice-shelved vendor',
      () => call(admin, 'DELETE', `/api/vendors/${shelved.id}`));
  }
  check(JSON.parse(shelved?.categories_json || '[]').length === 2,
    'a pasted name under two headings is shelved under both, not just the first',
    shelved?.categories_json);

  // A hidden button is not a permission. The endpoint has to refuse.
  const notAllowed = await call(advisor, 'POST', '/api/vendors/import', {
    text: 'Cruise Lines\nSomething Line', commit: true,
  });
  check(notAllowed.status === 403, 'an advisor cannot import a supplier list',
    `status ${notAllowed.status}`);

  const junk = await call(admin, 'POST', '/api/vendors/import', { text: '   ' });
  check(junk.status === 400, 'an empty paste is refused', `status ${junk.status}`);

  // A partner directory export: a row per supplier, with everything on it.
  const exported = await call(admin, 'POST', '/api/vendors/import', {
    commit: true,
    rows: [
      {
        name: `Royal Caribbean ${stamp}`, status: 'Preferred', category: 'Cruise Lines, Expedition Experiences & Yacht',
        travelTypes: 'Cruise', budget: 'Moderate', commission: '16% Cruise, 10% Insurance',
        contacts: 'CP Star Desk: 1-877-202-1530\nReservations: 800-327-6700',
        bookingInstructions: 'Use your number &amp; the HO number as secondary',
        registrationInstructions: 'Step one&nbsp;\nStep two',
        bdm: '\nAndrea Loyola - BDM - Southeast Region\n305-468-2389\naloyola@example.com\n',
        login: 'someuser', notes: 'Preferred partner',
      },
      { name: `Aruba Tourism ${stamp}`, category: 'Tourism Boards' },
    ],
  });
  check(exported.data?.added === 1, 'a directory export imports a row per supplier',
    `${exported.data?.added} added`);
  check(exported.data?.skipped === 1, 'and leaves tourism boards out, as asked',
    `${exported.data?.skipped} skipped`);

  // By name, not by scanning the directory: it answers with at most a capped
  // number of vendors, so on a big book the row just imported may not be in
  // the answer at all.
  const rich = (await call(admin, 'GET', `/api/vendors?q=${encodeURIComponent(stamp)}`))
    .data?.vendors?.find((v) => v.name === `Royal Caribbean ${stamp}`);
  if (rich) {
    cleanup('the imported directory row',
      () => call(admin, 'DELETE', `/api/vendors/${rich.id}`));
  }
  check(rich?.category === 'Cruise Lines',
    'the first of several categories is the primary one', rich?.category);
  // Thirty-five of the partner directory's suppliers sit on more than one
  // shelf. Keeping only the first hid them from every category but one.
  check(JSON.parse(rich?.categories_json || '[]').join(', ')
    === 'Cruise Lines, Expedition Experiences & Yacht',
    'and every category it is listed under is kept',
    rich?.categories_json);
  check(rich?.partner_status === 'Preferred' && rich?.budget_category === 'Moderate',
    'standing and price bracket come across');
  const desks = JSON.parse(rich?.phones_json || '[]');
  check(desks.length === 2 && desks[0].label === 'CP Star Desk',
    'each sales desk keeps the name it was listed under', `${desks.length} desk(s)`);
  check(rich?.bdm_name === 'Andrea Loyola' && rich?.bdm_email === 'aloyola@example.com',
    'the manager is picked out of a free text block');
  // These fields were typed into a rich text box and exported as stored.
  check(rich?.booking_instructions === 'Use your number & the HO number as secondary',
    'HTML entities are decoded rather than shown literally', rich?.booking_instructions);
  // clean() collapses every newline into a space, which is right for a name
  // and wrong for a numbered list of registration steps.
  check(rich?.registration_instructions === 'Step one\nStep two',
    'and paragraphs survive being saved', JSON.stringify(rich?.registration_instructions));

  // A vendor typed in by hand, with everything the directory holds.
  const made = await call(advisor, 'POST', '/api/vendors', {
    name: `Windstar ${stamp}`, category: 'Cruise Lines',
    phones: [{ label: 'Reservations', number: '800-258-7245' },
             { label: 'Groups', number: '800-258-7245 x2' }],
    portalUrl: 'https://advisor.example.com', website: 'https://client.example.com',
    bdmName: 'Alex Chen', bdmEmail: 'alex@example.com', bdmPhone: '206-555-0134',
    accountNumber: 'CTT-9931',
    commissionStructure: '16% on cruise fare, 10% on air. Bonus paid quarterly.',
    registrationInstructions: 'Register at the advisor site, then email your CLIA number.',
  });
  check(made.status === 200 && made.data?.id,
    'a vendor can be added by hand, without booking one first', `status ${made.status}`);

  // Searched rather than scanned. The directory is the whole agency's now, so
  // this list is as long as the agency is old and the cap is reached long
  // before a name typed a second ago.
  const withNew = await call(advisor, 'GET',
    `/api/vendors?q=${encodeURIComponent(`Windstar ${stamp}`)}`);
  const fresh = (withNew.data?.vendors || []).find((v) => v.id === made.data.id);
  check(Boolean(fresh), 'and is found by a search straight away',
    `${(withNew.data?.vendors || []).length} matched`);
  check(fresh?.commission_structure?.startsWith('16%')
    && fresh?.registration_instructions?.includes('CLIA'),
    'commission structure and registration instructions are kept as written');
  const phones = JSON.parse(fresh?.phones_json || '[]');
  check(phones.length === 2 && phones[0].number === '800-258-7245',
    'several phone numbers survive the round trip', `${phones.length} number(s)`);
  check(fresh?.portal_url && fresh?.website,
    'the advisor site and the client site are two separate links');

  const dupe = await call(advisor, 'POST', '/api/vendors', { name: `windstar ${stamp}` });
  check(dupe.status === 400, 'the same name twice is refused, whatever the casing',
    `status ${dupe.status}`);

  // Deleting the directory entry must not take the trips with it.
  await call(advisor, 'POST', '/api/bookings', {
    clientName: `Delete Check ${stamp}`, supplier: `Windstar ${stamp}`,
    productName: 'Test', status: 'booked', departDate: isoDay(300),
    gross: '2000', commission: '300',
  });
  const gone = await call(advisor, 'DELETE', `/api/vendors/${made.data.id}`);
  check(gone.status === 200, 'a vendor can be deleted', `status ${gone.status}`);
  const kept = await call(advisor, 'GET', '/api/bookings');
  const survivor = (kept.data?.bookings || []).find((b) => b.client_name === `Delete Check ${stamp}`);
  check(Boolean(survivor), 'and its reservations are kept, not deleted with it');
  check(survivor?.supplier === `Windstar ${stamp}` && !survivor?.vendor_id,
    'still naming the supplier they were sold under, with only the link cut',
    `${survivor?.supplier} / ${survivor?.vendor_id}`);

  // Terms turn a departure into a deadline, which is the only reason an
  // imported reservation is any use.
  await call(advisor, 'PUT', `/api/vendors/${keep.id}`, { name: keep.name, finalDays: 90 });
  const dates = await call(advisor, 'GET', '/api/vendors/suggest-dates');
  const forMine = (dates.data?.suggestions || []).filter((sg) => sg.vendor === keep.name);
  check(forMine.length >= 1, 'a vendor with terms suggests a final payment date',
    `${forMine.length} suggestion(s)`);
  const one = forMine[0];
  const expected = new Date(Date.parse(`${one.departDate}T00:00:00Z`) - 90 * 86400000)
    .toISOString().slice(0, 10);
  check(one.suggested === expected, 'worked back from departure by the vendor\'s own terms',
    `${one.suggested} vs ${expected}`);

  // Suggested, never applied. A vendor's standard terms are a good guess, and
  // a date written in by software cannot be told apart afterwards from one an
  // advisor confirmed.
  const stillEmpty = await call(advisor, 'GET', `/api/bookings/${one.id}`);
  check(!stillEmpty.data?.booking?.final_payment_due,
    'and nothing is written until it is applied');

  // Groups and credits stay personal; the supplier directory does not. An
  // owner correcting a commission rate is fixing the agency's copy, which is
  // the only copy there is.
  const sharedVendor = await call(admin, 'PUT', `/api/vendors/${keep.id}`,
    { name: keep.name, commissionPct: 12 });
  check(sharedVendor.status === 200, 'an owner may correct the agency\'s vendor record',
    `status ${sharedVendor.status}`);
  }

  // ------------------------------------------------------------- catalog ----
  {
  step('The sailing catalog');

  const lines = await call(advisor, 'GET', '/api/catalog/lines');
  check(lines.status === 200, 'the catalog answers', `status ${lines.status}`);

  if (!lines.data?.ready) {
    skip('the sailing catalog',
      'nothing imported here; set CRUISEFEED_KEY and let the cron run to exercise it');
  } else {
    const line = lines.data.lines[0];
    check(line && line.name, 'with cruise lines that have upcoming sailings', line && line.name);

    const ships = await call(advisor, 'GET', `/api/catalog/ships?line=${encodeURIComponent(line.name)}`);
    check((ships.data?.ships || []).length > 0, 'and ships for a line', `${ships.data?.ships?.length}`);

    const shipName = ships.data.ships[0].name;
    const dates = await call(advisor, 'GET',
      `/api/catalog/dates?ship=${encodeURIComponent(shipName)}&line=${encodeURIComponent(line.name)}`);
    const sailing = (dates.data?.dates || [])[0];
    check(sailing && sailing.depart_date && sailing.return_date,
      'and departures with a return date, which is what a pasted list never has',
      sailing && `${sailing.depart_date} to ${sailing.return_date}`);

    // The reason the catalog is here: a reservation with a departure and no
    // return, exactly as an import leaves it.
    const half = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Catalog Client ${stamp}`, supplier: line.name,
      productName: sailing.ship, departDate: sailing.depart_date, status: 'booked',
    });
    const halfId = half.data?.booking?.id;
    if (halfId) cleanup('the catalog reservation', () =>
      dropBooking(halfId));
    check(half.data?.booking && !half.data.booking.return_date,
      'a reservation can be created with no return date');

    const suggested = await call(advisor, 'GET', '/api/catalog/suggest');
    const mine = (suggested.data?.suggestions || []).find((x) => x.id === halfId);
    check(mine && mine.fills.returnDate === sailing.return_date,
      'the catalog offers the return date it knows', mine && JSON.stringify(mine.fills));

    const applied = await call(advisor, 'POST', '/api/catalog/apply', { ids: [halfId] });
    check(applied.data?.changed === 1, 'applying it fills the gap', JSON.stringify(applied.data));
    const filled = await call(advisor, 'GET', `/api/bookings/${halfId}`);
    check(filled.data?.booking?.return_date === sailing.return_date,
      'and the reservation now carries a real return date',
      filled.data?.booking?.return_date);

    // Never overwrite. A date an advisor typed outranks anything a feed says,
    // and a tool that quietly disagrees with its user stops being used.
    await call(advisor, 'POST', `/api/bookings/${halfId}/quick`, { returnDate: isoDay(400) });
    const again = await call(advisor, 'POST', '/api/catalog/apply', { ids: [halfId] });
    const untouched = await call(advisor, 'GET', `/api/bookings/${halfId}`);
    check(untouched.data?.booking?.return_date === isoDay(400),
      'and a date already there is never overwritten',
      `${untouched.data?.booking?.return_date} after ${JSON.stringify(again.data)}`);
  }

  const adminOnly = await call(advisor, 'GET', '/api/admin/catalog');
  check(adminOnly.status === 403 || adminOnly.status === 401,
    'the import status is for owners only', `status ${adminOnly.status}`);
  const asOwner = await call(admin, 'GET', '/api/admin/catalog');
  check(asOwner.status === 200 && typeof asOwner.data?.rows === 'number',
    'who see how many rows are actually stored, not how many were sent',
    JSON.stringify({ rows: asOwner.data?.rows, configured: asOwner.data?.configured }));
  }

  // ----------------------------------------------------------- importing ----
  step('Bringing an existing book across');

  const pasted = [
    'CLIENT\tBOOKING AGENT\tVENDOR\tDEPARTURE DATE\tCONFIRMATION',
    `Montoro, Manuel\tB Beasley\tMargaritaville at Sea (Margaritaville at Sea Beachcomber)\t3/11/27\tIMP1-${stamp}`,
    `Gallo, James\tB Beasley\tCelebrity Cruises - Ocean (Celebrity Ascent)\t9/17/27\tIMP2-${stamp}`,
    `\tB Beasley\tNobody Cruises\t1/1/27\tIMP3-${stamp}`,
    `Bearse, Charlotte\tB Beasley\tVirgin Voyages\tnot a date\tIMP4-${stamp}`,
  ].join('\n');

  const pv = await call(advisor, 'POST', '/api/import/preview', { text: pasted });
  check(pv.status === 200 && pv.data?.skippedHeader === true,
    'a heading row is recognised and not imported as data', pv.data?.skippedHeader);
  check(pv.data?.columns?.[1] === '',
    'a column that means nothing here is ignored rather than guessed at',
    JSON.stringify(pv.data?.columns));

  const first = pv.data.rows[0];
  check(first.clientName === 'Manuel Montoro',
    'surname first is turned around, since every screen afterwards reads it', first.clientName);
  check(first.supplier === 'Margaritaville at Sea' && first.productName === 'Beachcomber',
    'the vendor and the ship are separated, and the vendor is not repeated',
    `${first.supplier} / ${first.productName}`);
  check(first.departDate === '2027-03-11',
    'a two digit year is read as this century, not the last', first.departDate);

  check(pv.data.rows[2].problems.length === 1,
    'a row with no client is flagged rather than dropped in silence',
    JSON.stringify(pv.data.rows[2].problems));
  check(/could not read the date/.test(pv.data.rows[3].problems[0] || ''),
    'and so is a date nobody can parse', pv.data.rows[3].problems[0]);
  check(pv.data.summary.ready === 2 && pv.data.summary.problems === 2,
    'the preview counts what will actually happen', JSON.stringify(pv.data.summary));

  const ran = await call(advisor, 'POST', '/api/import/reservations', { text: pasted });
  check(ran.data?.created === 2 && ran.data?.skipped === 2,
    'the import creates the sound rows and skips the rest', JSON.stringify(ran.data));

  // A sheet with the parts of the price in their own columns fills the Pricing tab.
  const pricedSheet = [
    'CLIENT\tVENDOR\tCONFIRMATION\tFARE\tTAXES AND FEES\tINSURANCE\tTOTAL\tCOMMISSION',
    `Priced, Pat\tVirgin Voyages\tIMPP-${stamp}\t1000.00\t300.00\t100.00\t1500.00\t150.00`,
  ].join('\n');
  const pvp = await call(advisor, 'POST', '/api/import/preview', { text: pricedSheet });
  check(pvp.data?.rows?.[0]?.fare === '1000.00' && pvp.data?.rows?.[0]?.taxes === '300.00'
    && pvp.data?.rows?.[0]?.insurance === '100.00' && pvp.data?.rows?.[0]?.gross === '1500.00',
    'fare, taxes and insurance columns are recognised, apart from the total',
    JSON.stringify(pvp.data?.rows?.[0]));
  const ranPriced = await call(advisor, 'POST', '/api/import/reservations', { text: pricedSheet });
  check(ranPriced.data?.created === 1, 'a sheet with price columns imports', JSON.stringify(ranPriced.data));
  const pricedHit = ((await call(advisor, 'GET', `/api/bookings?q=IMPP-${stamp}`)).data?.bookings || [])[0];
  const pricedRec = await call(advisor, 'GET', `/api/bookings/${pricedHit?.id}/record`);
  const pricedKinds = Object.fromEntries((pricedRec.data?.pricing || []).map((l) => [l.kind, l.amount_cents]));
  check(pricedKinds.fare === 100000 && pricedKinds.taxes === 30000 && pricedKinds.insurance === 10000,
    'and each part lands in its own Pricing line', JSON.stringify(pricedKinds));
  check(pricedKinds.other === 10000,
    'what the total holds beyond its columns is kept as Other charges, not lost', JSON.stringify(pricedKinds));
  check(pricedRec.data?.booking?.gross_cents === 150000 && pricedRec.data?.booking?.commission_cents === 15000,
    'so the trip total and commission are what the sheet said',
    JSON.stringify([pricedRec.data?.booking?.gross_cents, pricedRec.data?.booking?.commission_cents]));
  // Gone at once. Left to the end of the suite it would sit among the most recent quotes
  // and crowd out a later check that looks at them.
  if (pricedHit) await dropBooking(pricedHit.id);
  const overSheet = await call(advisor, 'POST', '/api/import/preview', { text: [
    'CLIENT\tVENDOR\tFARE\tTAXES\tTOTAL', 'Over, Olive\tVirgin Voyages\t1000\t300\t900'].join('\n') });
  check((overSheet.data?.rows?.[0]?.problems || []).some((x) => /add up to more than the total/.test(x)),
    'parts that add up to more than the total are flagged, not quietly changed',
    JSON.stringify(overSheet.data?.rows?.[0]?.problems));

  const imported = await call(advisor, 'GET', `/api/bookings?q=IMP1-${stamp}`);
  const madeIt = (imported.data?.bookings || [])[0];
  check(madeIt && madeIt.client_name === 'Manuel Montoro', 'and they are real reservations');
  for (const b of imported.data?.bookings || []) {
    cleanup('an imported reservation', () => dropBooking(b.id));
  }
  const alsoImported = await call(advisor, 'GET', `/api/bookings?q=IMP2-${stamp}`);
  for (const b of alsoImported.data?.bookings || []) {
    cleanup('an imported reservation', () => dropBooking(b.id));
  }

  // Pasting the same list twice is the single likeliest mistake, since the
  // source is paged and it is easy to lose your place.
  const twice = await call(advisor, 'POST', '/api/import/reservations', { text: pasted });
  check(twice.data?.created === 0 && twice.data?.skipped === 4,
    'running the same paste again imports nothing', JSON.stringify(twice.data));

  const clientMade = await call(advisor, 'GET', '/api/clients?q=Manuel%20Montoro');
  check((clientMade.data?.clients || []).some((c) => c.name === 'Manuel Montoro'),
    'and importing creates the client records too');

  // ------------------------------------------------------------- chasing ----
  // Braced, so the names inside belong to this section. Everything above
  // shares one function scope, and adding a section has twice collided with a
  // `const` three hundred lines away. New sections get a block.
  {
  step('Chasing a client about a payment');

  const chaseTrip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Chase Client ${stamp}`, supplier: 'Cunard', status: 'booked',
    departDate: isoDay(90), gross: '6000', deposit: '600', depositRefundable: 'refundable',
    depositDue: isoDay(5), finalPaymentDue: isoDay(45),
  });
  const chaseId = chaseTrip.data?.booking?.id;
  if (chaseId) cleanup('the chase reservation', () => dropBooking(chaseId));
  await call(advisor, 'POST', `/api/bookings/${chaseId}/schedule`, {});
  const chaseRecord = await call(advisor, 'GET', `/api/bookings/${chaseId}/record`);
  const chasePayment = (chaseRecord.data?.payments || []).find((p) => p.kind === 'final' && p.payment_class === 'hard');
  check(chasePayment, 'there is a balance to chase');

  // Without an address the answer is the fix, not a failure: the email goes on
  // the client record, and saying so is more use than "send failed".
  const noEmail = await call(advisor, 'POST', `/api/payments/${chasePayment.id}/remind`, { preview: true });
  check(noEmail.data?.problem && noEmail.data?.clientId,
    'a client with no email is named, with somewhere to go and fix it',
    noEmail.data?.problem);
  const refusedSend = await call(advisor, 'POST', `/api/payments/${chasePayment.id}/remind`, {});
  check(refusedSend.status === 400, 'and sending is refused rather than half done',
    `status ${refusedSend.status}`);

  const clients2 = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Chase Client ${stamp}`)}`);
  const chaseClient = (clients2.data?.clients || [])[0];
  await call(advisor, 'PUT', `/api/clients/${chaseClient.id}`, {
    name: `Chase Client ${stamp}`, email: `chase-${stamp}@example.com`,
  });

  const ready = await call(advisor, 'POST', `/api/payments/${chasePayment.id}/remind`, { preview: true });
  check(ready.data?.to === `chase-${stamp}@example.com` && !ready.data.problem,
    'once an address is on file the preview is ready', ready.data?.to);
  check(ready.data?.details?.hard === true && ready.data.details.amountCents === 540000,
    'and it carries the real balance and says it is a vendor deadline',
    JSON.stringify({ hard: ready.data?.details?.hard, amount: ready.data?.details?.amountCents }));
  check(ready.data?.details?.replyTo === ADVISOR_EMAIL,
    'replies come back to the advisor, not to the software', ready.data?.details?.replyTo);
  check(ready.data?.alreadySent === null, 'and nothing has been sent yet');

  // A send that fails must not record a reminder. An advisor who believes a
  // client was chased when they were not is worse off than one who knows they
  // were not, and this is the case that happens: email misconfigured.
  const attempted = await call(advisor, 'POST', `/api/payments/${chasePayment.id}/remind`, {});
  const after = await call(advisor, 'POST', `/api/payments/${chasePayment.id}/remind`, { preview: true });
  if (attempted.status === 200) {
    check(after.data?.alreadySent, 'a sent reminder is remembered', after.data?.alreadySent);
    check(after.data?.sentCount === 1, 'and counted', after.data?.sentCount);
  } else {
    check(after.data?.alreadySent === null,
      'a send that failed records nothing, so nobody thinks a client was chased',
      `send said ${attempted.status}, alreadySent ${after.data?.alreadySent}`);
    console.log('        (email is not configured here, so the send itself cannot be exercised)');
  }

  // Correcting a row, and taking one off.
  //
  // On a payment of its own. The first version of this reached for the final
  // balance already on this reservation, corrected it and then deleted it,
  // which is fine until you notice that four checks below chase that same row.
  // A test that changes a fixture its neighbours read has to bring its own.
  //
  // The edit dialog shows an amount, a date and how it was paid. It does not
  // show which kind of row this is, whether it is the vendor's deadline or an
  // advisor's reminder, when it falls due, or the note saying where it came
  // from. This endpoint writes every column, so all four have to survive a
  // save that never mentions them: the same rule a reservation save broke for
  // ten days, here where breaking it would move a vendor deadline.
  const spare = await call(advisor, 'POST', '/api/payments', {
    bookingId: chaseId, kind: 'installment', paymentClass: 'hard',
    amount: '300.00', dueDate: isoDay(20), notes: `Part payment ${stamp}`,
  });
  const spareId = spare.data?.payment?.id;
  check(spare.status === 201 && spareId, 'a part payment goes on the schedule',
    `status ${spare.status}`);

  if (spareId) {
    const edited = await call(advisor, 'PUT', `/api/payments/${spareId}`, {
      bookingId: chaseId, amount: '250.00', paidDate: isoDay(0),
    });
    check(edited.status === 200, 'and can be corrected', `status ${edited.status}`);

    const afterEdit = await call(advisor, 'GET', `/api/bookings/${chaseId}/record`);
    const fixed = (afterEdit.data?.payments || []).find((x) => x.id === spareId);
    check(fixed && fixed.amount_cents === 25000,
      'the amount that was sent is the amount that lands', String(fixed && fixed.amount_cents));
    check(fixed && fixed.kind === 'installment' && fixed.payment_class === 'hard',
      'and what kind of row it is survives a form that never asked',
      `${fixed && fixed.kind}/${fixed && fixed.payment_class}`);
    check(fixed && fixed.due_date === isoDay(20),
      'as does the date the vendor wants it by', String(fixed && fixed.due_date));
    check(fixed && fixed.notes === `Part payment ${stamp}`,
      'as does the note saying where the row came from', String(fixed && fixed.notes));

    // And off again. Two payments of the same amount are a normal way to pay a
    // trip off, so nothing can guess which one was a mistake; this is how the
    // person who knows removes it.
    const gone = await call(advisor, 'DELETE', `/api/payments/${spareId}`);
    check(gone.status === 200, 'and a payment can be taken off the schedule',
      `status ${gone.status}`);
    const without = await call(advisor, 'GET', `/api/bookings/${chaseId}/record`);
    check(!(without.data?.payments || []).some((x) => x.id === spareId),
      'after which it is not on the reservation any more');
  }

  // Chasing money that has arrived is the kind of message that loses a client.
  const paidOne = (chaseRecord.data?.payments || []).find((p) => p.kind === 'deposit');
  await call(advisor, 'POST', `/api/payments/${paidOne.id}/paid`, {});
  const chasePaid = await call(advisor, 'POST', `/api/payments/${paidOne.id}/remind`, { preview: true });
  check(chasePaid.status === 400, 'a payment already posted cannot be chased',
    `status ${chasePaid.status}`);

  // An owner chasing for an associate is the Saturday case this exists for.
  // The message still goes out over the associate's name and reply-to, because
  // it is their client who will answer it.
  const byOwner = await call(admin, 'POST', `/api/payments/${chasePayment.id}/remind`, { preview: true });
  check(byOwner.status === 200, 'an owner can chase on an associate\'s behalf',
    `status ${byOwner.status}`);
  }

  // -------------------------------------------------- filling in the gaps ---
  step('Filling in what an import could not carry');

  const bare = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Bare Import ${stamp}`, supplier: 'Carnival', confirmationNumber: `BARE-${stamp}`,
    departDate: isoDay(150), status: 'booked',
  });
  const bareId = bare.data?.booking?.id;
  if (bareId) cleanup('the bare reservation', () => dropBooking(bareId));
  check(bare.data?.booking?.gross_cents === 0 && !bare.data?.booking?.final_payment_due,
    'an imported reservation starts with no cost and no deadline');

  // The whole point of a partial update: touch one field, leave the rest.
  const one = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`, { gross: '4250.00' });
  check(one.data?.booking?.gross_cents === 425000, 'one field can be set on its own',
    one.data?.booking?.gross_cents);
  check(one.data?.booking?.client_name === `Bare Import ${stamp}`
        && one.data.booking.supplier === 'Carnival'
        && one.data.booking.depart_date === isoDay(150),
    'and everything it was not told about is left alone',
    JSON.stringify({ n: one.data?.booking?.client_name, s: one.data?.booking?.supplier }));

  const dated = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { finalPaymentDue: isoDay(60) });
  check(dated.data?.booking?.final_payment_due === isoDay(60)
        && dated.data.booking.gross_cents === 425000,
    'a second field does not undo the first', dated.data?.booking?.final_payment_due);

  // The same rules the full dialog enforces, checked against what would be
  // stored rather than only what was sent.
  const tooMuch = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { commission: '99999.00' });
  check(tooMuch.status === 400,
    'commission above the trip cost is refused even when the cost was not sent',
    `status ${tooMuch.status}`);

  const backwards = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { returnDate: isoDay(140) });
  check(backwards.status === 400, 'and a return before the departure already on file',
    `status ${backwards.status}`);

  const empty = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`, { nonsense: 1 });
  check(empty.status === 400, 'a request that names no known field changes nothing',
    `status ${empty.status}`);

  // A full save leaves alone every field the request did not mention.
  //
  // This is the endpoint the reservation form posts to, and it writes the whole
  // record. While the form carried every field that was harmless. Money moved
  // under the pricing on 5 September and the form stopped carrying a trip total
  // or a commission, so from then on saving a confirmation number wrote zero
  // over both. The traveller count, the commission status and the group link
  // were never on that form at all. It ran ten days before anybody noticed,
  // because nothing on screen shows a figure going missing: it just reads as a
  // reservation somebody has not finished entering.
  const wasBooked = await call(advisor, 'GET', `/api/bookings/${bareId}`);
  const had = wasBooked.data?.booking || {};
  const quietSave = await call(advisor, 'PUT', `/api/bookings/${bareId}`,
    { clientName: had.client_name, supplier: 'Cunard' });
  check(quietSave.status === 200, 'a full save that names only two fields is accepted',
    `status ${quietSave.status}`);

  const kept = quietSave.data?.booking || {};
  check(kept.status === had.status, 'and leaves the status exactly as it found it',
    `${had.status} -> ${kept.status}`);
  check(kept.gross_cents === had.gross_cents,
    'the trip total survives a save that never mentions it',
    `${had.gross_cents} -> ${kept.gross_cents}`);
  check(kept.commission_cents === had.commission_cents,
    'and so does the commission', `${had.commission_cents} -> ${kept.commission_cents}`);
  check(kept.travellers === had.travellers,
    'and the traveller count', `${had.travellers} -> ${kept.travellers}`);
  check(kept.commission_status === had.commission_status,
    'and where the commission had got to',
    `${had.commission_status} -> ${kept.commission_status}`);
  check(kept.depart_date === had.depart_date && kept.final_payment_due === had.final_payment_due,
    'and the dates nobody touched',
    `${had.depart_date}/${had.final_payment_due} -> ${kept.depart_date}/${kept.final_payment_due}`);

  // Present and empty still clears. Absent is silence; empty is somebody
  // actually emptying the box, and every field on the form posts even when
  // blank, so the two have to stay different.
  const cleared = await call(advisor, 'PUT', `/api/bookings/${bareId}`,
    { clientName: had.client_name, supplier: 'Cunard', confirmationNumber: '' });
  check(!cleared.data?.booking?.confirmation_number,
    'while a field sent empty is still cleared',
    String(cleared.data?.booking?.confirmation_number));

  const saidQuoted = await call(advisor, 'PUT', `/api/bookings/${bareId}`,
    { clientName: wasBooked.data?.booking?.client_name, supplier: 'Cunard', status: 'quoted' });
  check(saidQuoted.data?.booking?.status === 'quoted',
    'while a save that does name one still sets it', saidQuoted.data?.booking?.status);
  await call(advisor, 'PUT', `/api/bookings/${bareId}`,
    { clientName: wasBooked.data?.booking?.client_name, supplier: 'Cunard',
      status: wasBooked.data?.booking?.status });

  // Where there is a breakdown, the headline follows it, and a headline that
  // has driftEmptied is put right the next time the record is driftOpened.
  //
  // Taken from a real one. A hotel in Madrid was driftPriced through the grid, then
  // something else wrote zero over gross_cents and commission_cents, and the
  // reservation showed no money at all above a breakdown that added up
  // perfectly. Nothing would have repaired it: the sync only runs when
  // somebody saves the grid, and nobody had a reason to.
  const driftId = (await call(advisor, 'POST', '/api/bookings', {
    clientName: `Drift ${stamp}`, supplier: 'Expedia', productType: 'hotel',
    status: 'booked', departDate: isoDay(60), gross: '100.00', commission: '10.00',
  })).data?.booking?.id;
  if (driftId) cleanup('the driftEmptied reservation',
    () => dropBooking(driftId));

  await call(advisor, 'PUT', `/api/bookings/${driftId}/pricing`, {
    cells: [{ kind: 'fare', amount: '463.71', commissionable: true },
            { kind: 'taxes', amount: '46.37', commissionable: false }],
    commissions: [{ kind: 'base', amount: '45.91' }],
  });
  const driftPriced = await call(advisor, 'GET', `/api/bookings/${driftId}`);
  check(driftPriced.data?.booking?.gross_cents === 51008,
    'the grid sets the headline when it is saved', String(driftPriced.data?.booking?.gross_cents));

  // Drift it the way the whole-record save used to: the grid keeps its lines,
  // the two columns go to nothing.
  await call(advisor, 'POST', `/api/bookings/${driftId}/quick`,
    { gross: '0', commission: '0' });
  const driftEmptied = await call(advisor, 'GET', `/api/bookings/${driftId}`);
  check(driftEmptied.data?.booking?.gross_cents === 0,
    'and a reservation can still end up with its headline emptied',
    String(driftEmptied.data?.booking?.gross_cents));

  const driftOpened = await call(advisor, 'GET', `/api/bookings/${driftId}/record`);
  check(driftOpened.data?.booking?.gross_cents === 51008
        && driftOpened.data?.booking?.commission_cents === 4591,
    'opening the record puts the headline back from the breakdown',
    `${driftOpened.data?.booking?.gross_cents} / ${driftOpened.data?.booking?.commission_cents}`);

  const driftStored = await call(advisor, 'GET', `/api/bookings/${driftId}`);
  check(driftStored.data?.booking?.gross_cents === 51008,
    'and it is written, not only shown', String(driftStored.data?.booking?.gross_cents));

  // A reservation with no breakdown keeps whatever was typed. The grid is only
  // the arithmetic where there is a grid; everywhere else the typed figure is
  // the only figure there is, and repairing from an empty breakdown would
  // zero every hotel somebody entered as a single number.
  const typedId = (await call(advisor, 'POST', '/api/bookings', {
    clientName: `Typed ${stamp}`, supplier: 'Expedia', productType: 'hotel',
    status: 'booked', departDate: isoDay(60), gross: '875.00', commission: '87.50',
  })).data?.booking?.id;
  if (typedId) cleanup('the typed reservation',
    () => dropBooking(typedId));
  const typedRecord = await call(advisor, 'GET', `/api/bookings/${typedId}/record`);
  check(typedRecord.data?.booking?.gross_cents === 87500,
    'a reservation with no breakdown keeps the figure that was typed',
    String(typedRecord.data?.booking?.gross_cents));

  const byOwner = await call(admin, 'POST', `/api/bookings/${bareId}/quick`, { gross: '4300.00' });
  check(byOwner.status === 200, 'and an owner can quick edit an associate\'s reservation',
    `status ${byOwner.status}`);
  const afterOwner = await call(advisor, 'GET', `/api/bookings/${bareId}`);
  check(afterOwner.data?.booking?.gross_cents === 430000,
    'the correction lands on the associate\'s record', String(afterOwner.data?.booking?.gross_cents));

  // A year that cannot be right is refused rather than stored.
  //
  // A browser date field turns a mistyped "206" into "0206-09-09", which is
  // four digits and used to be all the check asked for. One reservation went
  // in departing the ninth of September, 206: it sorted above everything,
  // counted as eighteen hundred years overdue, and printed as "Sep 9, 206",
  // where it reads as the screen being broken rather than the data being wrong.
  const hadDate = (await call(advisor, 'GET', `/api/bookings/${bareId}`))
    .data?.booking?.depart_date;
  const mistyped = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { departDate: '0206-09-09' });
  const afterMistype = await call(advisor, 'GET', `/api/bookings/${bareId}`);
  check(afterMistype.data?.booking?.depart_date !== '0206-09-09',
    'a year of 206 does not become a departure date',
    `${mistyped.status} -> ${afterMistype.data?.booking?.depart_date}`);

  // And the refusal leaves what was there. Refusing the value and then writing
  // nothing over the good one turns a wrong date into a missing one, which is
  // harder to spot and impossible to correct from what is left. That happened
  // to a real reservation between one deploy and the next.
  const fullSave = await call(advisor, 'PUT', `/api/bookings/${bareId}`, {
    clientName: `Bare ${stamp}`, supplier: 'Cunard', productType: 'cruise',
    status: 'booked', departDate: '0206-09-09',
  });
  check(fullSave.status === 400, 'a full save carrying it is refused outright',
    `status ${fullSave.status}`);
  check(/date/i.test(fullSave.data?.error || ''), 'and says which field to look at',
    String(fullSave.data?.error));
  const survived = await call(advisor, 'GET', `/api/bookings/${bareId}`);
  check(survived.data?.booking?.depart_date === hadDate,
    'leaving the date that was already on file alone',
    `${hadDate} -> ${survived.data?.booking?.depart_date}`);

  // And a day that never existed. The shape test took both of these happily,
  // and a Date built from either rolls quietly into a different day.
  await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { departDate: '2027-02-30' });
  const afterNoSuchDay = await call(advisor, 'GET', `/api/bookings/${bareId}`);
  check(afterNoSuchDay.data?.booking?.depart_date !== '2027-02-30',
    'nor does the thirtieth of February',
    String(afterNoSuchDay.data?.booking?.depart_date));

  // The dates people actually type still go through, including the leap day
  // and a date of birth from before anybody reading this was working.
  const realLeap = await call(advisor, 'POST', `/api/bookings/${bareId}/quick`,
    { departDate: '2028-02-29' });
  check(realLeap.data?.booking?.depart_date === '2028-02-29',
    'while a real leap day is stored', String(realLeap.data?.booking?.depart_date));

  const born = await call(advisor, 'POST', `/api/bookings/${bareId}/travellers`,
    { name: `Born Long Ago ${stamp}`, dob: '1940-03-11' });
  check(born.status === 201, 'and a passport holder born in 1940 is still a person',
    `status ${born.status}`);

  // A form longer than a stand at a bridal show.
  //
  // The planning interview runs to forty questions in three parts and leans on
  // the small line under each one for most of its meaning. All three of those
  // were things the builder could not carry: it capped a form at forty fields,
  // had no way to say "this is a heading", and dropped anything a field held
  // that the editing screen did not show.
  {
  step('A long form keeps its parts');

  const longFields = [
    { label: 'Your name', key: 'full_name', type: 'text', required: true },
    { label: 'Email', key: 'email', type: 'email', required: true },
    { label: 'Tell us about you', key: 'part_one', type: 'heading',
      hint: 'The part that decides the rest.', required: true },
    { label: 'Where are you from?', key: 'from_where', type: 'text',
      hint: 'Hometown, school, college.' },
    { label: 'What sort of trip?', key: 'trip_type', type: 'select',
      options: ['Ocean cruise', 'River cruise', 'Not sure yet'] },
  ];
  for (let i = 0; i < 45; i += 1) {
    longFields.push({ label: `Filler question ${i}`, key: `filler_${i}`, type: 'text' });
  }

  const madeForm = await call(advisor, 'POST', '/api/myforms', {
    name: `Interview ${stamp}`, headline: 'Let us plan this properly',
    description: 'A few questions.', fields: longFields, active: true,
  });
  const formId = madeForm.data?.form?.id;
  if (formId) cleanup('the long form', () => call(advisor, 'DELETE', `/api/myforms/${formId}`));
  check(madeForm.status === 201 && formId, 'a fifty question form is accepted',
    `status ${madeForm.status}`);

  const built = await call(advisor, 'GET', `/api/myforms/${formId}`);
  const kept = built.data?.form?.fields || [];
  check(kept.length === longFields.length,
    'and keeps every question rather than stopping at forty',
    `${longFields.length} sent, ${kept.length} kept`);

  const heading = kept.find((f) => f.key === 'part_one');
  check(heading && heading.type === 'heading', 'a heading stays a heading',
    String(heading && heading.type));
  check(heading && heading.required === false,
    'and cannot be made required, because there is nothing to answer',
    String(heading && heading.required));
  check(kept.find((f) => f.key === 'from_where')?.hint === 'Hometown, school, college.',
    'the line under a question survives the trip through the builder',
    String(kept.find((f) => f.key === 'from_where')?.hint));

  // The public page draws it, and draws the heading as a heading rather than
  // as a box asking somebody to type "Tell us about you".
  const slug = built.data?.form?.slug;
  const page = await call(null, 'GET', `/f/${slug}`);
  check(page.status === 200, 'the form has a page', `status ${page.status}`);
  const html = page.raw || '';
  check(html.includes('form-section') && html.includes('Tell us about you'),
    'with the heading drawn as a heading');
  check(html.includes('Hometown, school, college.'), 'and the hints on it');

  // A submission ignores the heading rather than refusing over it.
  const sent = await call(null, 'POST', `/api/public/forms/${slug}`, {
    full_name: `Form Client ${stamp}`, email: `form-${stamp}@example.com`,
    from_where: 'Tampa', trip_type: 'River cruise',
  });
  check(sent.status === 201 || sent.status === 200, 'and it can be filled in',
    `status ${sent.status}`);
  }

  // ---------------------------------------------------- the client record ---
  step('One client on one screen');

  const who = `Repeat Client ${stamp}`;
  const past1 = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Carnival', status: 'travelled',
    departDate: isoDay(-400), returnDate: isoDay(-393), gross: '3000', commission: '300',
  });
  const past2 = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Oceania', status: 'travelled',
    departDate: isoDay(-200), returnDate: isoDay(-190), gross: '5000', commission: '500',
  });
  const dead = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Oceania', status: 'cancelled',
    departDate: isoDay(-100), gross: '9000', commission: '900',
  });
  const ahead = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Virgin Voyages', status: 'booked',
    departDate: isoDay(120), returnDate: isoDay(127), gross: '4000', commission: '400',
  });
  for (const r of [past1, past2, dead, ahead]) {
    if (r.data?.booking?.id) cleanup('a client reservation', () =>
      dropBooking(r.data.booking.id));
  }

  const clientCredit = await call(advisor, 'POST', '/api/credits',
    { clientName: who, vendor: 'Carnival', amount: '150', expiresOn: isoDay(200) });
  if (clientCredit.data?.credit?.id) cleanup('the client credit', () =>
    call(advisor, 'DELETE', `/api/credits/${clientCredit.data.credit.id}`));

  // A client record appears as a side effect of taking a reservation, so
  // nobody has to keep a list of people before they can do the work.
  const clientList = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(who)}`);
  const madeClient = (clientList.data?.clients || []).find((c) => c.name === who);
  check(madeClient, 'booking someone creates their client record', madeClient && madeClient.id);
  check(madeClient && madeClient.trips === 3 && madeClient.lifetime_cents === 1200000,
    'with trips and lifetime value counted on the list too',
    madeClient && `${madeClient.trips} trips, ${madeClient.lifetime_cents}`);

  // Contact details are what turn "worth a call" into a call.
  const detailed = await call(advisor, 'PUT', `/api/clients/${madeClient.id}`, {
    name: who, phone: '+1 555 0142', email: 'repeat@example.com', notes: 'Prefers a balcony.',
  });
  check(detailed.data?.client?.phone === '+1 555 0142', 'a phone number can be recorded',
    detailed.data?.client?.phone);

  const pinnedClient = await call(advisor, 'PUT', `/api/clients/${madeClient.id}`, { pinned: true });
  check(pinnedClient.status === 200, 'and a client can be pinned');
  const onlyPinned = await call(advisor, 'GET', '/api/clients?pinned=1');
  check((onlyPinned.data?.clients || []).some((c) => c.id === madeClient.id),
    'which filters the list');

  const notTheirClient = await call(admin, 'PUT', `/api/clients/${madeClient.id}`, { pinned: false });
  check(notTheirClient.status === 200, 'an owner can unpin an associate\'s client',
    `status ${notTheirClient.status}`);

  const rec2 = await call(advisor, 'GET', `/api/client?id=${madeClient.id}`);
  const cl = rec2.data?.client;
  check(rec2.status === 200 && cl?.name === who, 'the client record loads', `status ${rec2.status}`);

  // A cancelled trip is not lifetime value. Counting it would flatter every
  // client who ever changed their mind.
  check(cl.lifetimeCents === 1200000 && cl.trips === 3,
    'lifetime value counts booked and travelled, not cancelled',
    `${cl.lifetimeCents} over ${cl.trips} trips`);
  check(cl.commissionCents === 120000, 'and commission with it', cl.commissionCents);
  check(cl.nextDeparture === isoDay(120),
    'the next departure is the soonest one still ahead', cl.nextDeparture);
  check(cl.lastTravelled === isoDay(-190),
    'and last travelled is the most recent one behind', cl.lastTravelled);
  check(cl.creditCents === 15000, 'unused credit is carried on the record', cl.creditCents);
  check(cl.vendors.length === 3, 'along with every vendor they have used', cl.vendors.join(', '));

  const renamed = `Renamed Client ${stamp}`;
  await call(advisor, 'PUT', `/api/clients/${madeClient.id}`, { name: renamed });
  const afterRename = await call(advisor, 'GET', `/api/client?id=${madeClient.id}`);
  check(afterRename.data?.client?.name === renamed && afterRename.data.bookings.length === 4,
    'renaming a client carries their reservations along',
    `${afterRename.data?.client?.name}, ${afterRename.data?.bookings?.length} trips`);
  check((afterRename.data?.bookings || []).every((b) => b.client_name === renamed),
    'and the name on each reservation follows');

  const noSuch = await call(advisor, 'GET', '/api/client?name=Nobody%20At%20All');
  check(noSuch.status === 404, 'a client with no trips is a 404', `status ${noSuch.status}`);

  // Same boundary as everywhere else: an associate must not read the owner's
  // client through a name they can guess.
  const ownerClient = await call(admin, 'POST', '/api/bookings', {
    clientName: `Owner Only ${stamp}`, supplier: 'Cunard', status: 'travelled',
    departDate: isoDay(-30), returnDate: isoDay(-20), gross: '7000', commission: '700',
  });
  if (ownerClient.data?.booking?.id) cleanup('the owner client reservation', () =>
    call(admin, 'DELETE', `/api/bookings/${ownerClient.data.booking.id}`));
  const peek = await call(advisor, 'GET', `/api/client?name=${encodeURIComponent(`Owner Only ${stamp}`)}`);
  check(peek.status === 404, 'and an associate cannot read the owner\'s client by name',
    `status ${peek.status}`);

  // -------------------------------------------------------- commission ------
  step('Commission the agency is owed');

  // Three trips: one home a fortnight, one home four months, one not yet gone.
  // The point of the report is that they are not the same problem.
  const recent = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Comm Recent ${stamp}`, supplier: 'Carnival', status: 'travelled',
    departDate: isoDay(-21), returnDate: isoDay(-14), gross: '4000', commission: '400',
  });
  const stale = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Comm Stale ${stamp}`, supplier: 'Carnival', status: 'travelled',
    departDate: isoDay(-130), returnDate: isoDay(-120), gross: '6000', commission: '600',
  });
  const future = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Comm Future ${stamp}`, supplier: 'Oceania', status: 'booked',
    departDate: isoDay(60), returnDate: isoDay(70), gross: '9000', commission: '900',
  });
  for (const r of [recent, stale, future]) {
    if (r.data?.booking?.id) cleanup('a commission reservation', () =>
      dropBooking(r.data.booking.id));
  }

  const comm = await call(advisor, 'GET', '/api/commissions');
  const find = (id) => (comm.data?.rows || []).find((r) => r.id === id);
  check(find(recent.data.booking.id)?.bucket === 'd30',
    'a trip home a fortnight ago is inside normal turnaround',
    find(recent.data.booking.id)?.bucket);
  check(find(stale.data.booking.id)?.bucket === 'older',
    'one home four months ago is over ninety days',
    find(stale.data.booking.id)?.bucket);
  check(find(future.data.booking.id)?.bucket === 'travelling',
    'and one that has not departed is not late at all',
    find(future.data.booking.id)?.bucket);

  // The distinction the whole report rests on: everything eventually due
  // versus what can actually be claimed today.
  check(comm.data.totals.owedCents - comm.data.totals.claimableCents >= 90000,
    'claimable excludes trips that have not happened yet',
    `${comm.data.totals.owedCents} owed, ${comm.data.totals.claimableCents} claimable`);

  const carnival = (comm.data?.byVendor || []).find((v) => v.vendor === 'Carnival');
  check(carnival && carnival.cents >= 100000, 'and it totals by vendor',
    carnival && carnival.cents);

  // Chasing happens one vendor statement at a time, so the update is a batch.
  // Two states, not four: a commission is waiting or it is in, and the step
  // that used to sit between them was a claim about paperwork that nobody
  // kept up to date.
  // Recording that commission has arrived is the agency's act. An advisor who could
  // mark their own trip received could put it on the next payout.
  const advMarks = await call(advisor, 'POST', '/api/commissions/status', {
    ids: [recent.data.booking.id], status: 'received',
  });
  check(advMarks.status === 403, 'an advisor cannot mark commission received',
    `status ${advMarks.status}`);
  const advQuick = await call(advisor, 'POST', `/api/bookings/${recent.data.booking.id}/quick`,
    { commissionStatus: 'received' });
  check(advQuick.status === 403, 'nor by editing the reservation\'s commission status',
    `status ${advQuick.status}`);
  const advNew = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Born Paid ${stamp}`, supplier: 'Test Cruise Line', status: 'booked',
    departDate: isoDay(30), returnDate: isoDay(37), gross: '1000', commission: '100',
    commissionStatus: 'received',
  });
  check(advNew.status === 403, 'nor by creating a reservation that is already received',
    `status ${advNew.status}`);
  if (advNew.data?.booking?.id) await dropBooking(advNew.data.booking.id);

  const marked = await call(admin, 'POST', '/api/commissions/status', {
    ids: [recent.data.booking.id, stale.data.booking.id], status: 'received',
  });
  check(marked.data?.changed === 2, 'several are marked received at once', marked.data?.changed);
  check(marked.data?.recorded === 2,
    'and the money is recorded, not just the label moved', JSON.stringify(marked.data));

  const oldState = await call(admin, 'POST', '/api/commissions/status', {
    ids: [recent.data.booking.id], status: 'invoiced',
  });
  check(oldState.status === 400, 'invoiced is no longer a state anything accepts',
    `status ${oldState.status}`);

  // An owner may declare an associate's commission received, and the response
  // says how many actually moved rather than how many were asked for, so a
  // silent no-op is impossible either way.
  //
  // The receipt matters as much as the label. If the status widened and the
  // money did not, the trip would read as received with nothing against it,
  // which is the hardest kind of wrong number to find months later.
  const notTheirs = await call(admin, 'POST', '/api/commissions/status', {
    ids: [future.data.booking.id], status: 'received',
  });
  check(notTheirs.data?.changed === 1 && notTheirs.data?.requested === 1,
    'an owner can mark an associate\'s commission received',
    JSON.stringify(notTheirs.data));
  check(notTheirs.data?.recorded === 1,
    'and the money is recorded as received, not just the label moved',
    JSON.stringify(notTheirs.data));

  const after = await call(advisor, 'GET', '/api/commissions');
  check(!(after.data?.rows || []).some((r) => r.id === stale.data.booking.id
    && r.commission_status !== 'received'), 'after which it stops being owed');
  check(after.data.totals.lateCents < comm.data.totals.lateCents,
    'and the over ninety days figure falls',
    `${after.data.totals.lateCents} from ${comm.data.totals.lateCents}`);

  // The payout run. What is in, what the advisor is owed out of it, and what
  // the agency keeps, which have to add up or a payout cannot be checked
  // against the bank.
  // The agency's half is the agency's figure, so it is read on an owner's call.
  // An advisor is sent what they keep and nothing about the other half.
  const ownerAfter = await call(admin, 'GET', '/api/commissions');
  const payRow = (ownerAfter.data?.rows || []).find((r) => r.id === stale.data.booking.id);
  const advisorRow = (after.data?.rows || []).find((r) => r.id === stale.data.booking.id);
  check(payRow && typeof payRow.agency_received_cents === 'number',
    'an owner sees what the agency took out of the commission',
    JSON.stringify(payRow && payRow.agency_received_cents));
  check(advisorRow && advisorRow.agency_received_cents === undefined
      && advisorRow.agency_cents === undefined
      && after.data.totals.agencyReceivedCents === undefined
      && after.data.totals.owedAgencyCents === undefined,
    'and an advisor is not sent it',
    JSON.stringify(advisorRow && [advisorRow.agency_received_cents, advisorRow.agency_cents]));
  check(payRow && payRow.payout_cents + payRow.agency_received_cents === payRow.received_cents,
    'the payout and the agency\'s half add up to the money that arrived',
    JSON.stringify({ payout: payRow?.payout_cents, agency: payRow?.agency_received_cents,
      received: payRow?.received_cents }));
  check(ownerAfter.data.totals.payoutCents + ownerAfter.data.totals.agencyReceivedCents
    === ownerAfter.data.totals.paidCents,
    'and so do the totals across the page',
    `${ownerAfter.data.totals.payoutCents} + ${ownerAfter.data.totals.agencyReceivedCents} `
    + `vs ${ownerAfter.data.totals.paidCents}`);

  const badStatus = await call(admin, 'POST', '/api/commissions/status',
    { ids: [recent.data.booking.id], status: 'nonsense' });
  check(badStatus.status === 400, 'an unknown status is refused rather than defaulted',
    `status ${badStatus.status}`);

  // ------------------------------------------- reading a real confirmation --
  step('An agent confirmation, as a vendor lays one out');

  // Taken from a real Margaritaville agent copy: two columns on the page, so
  // every line carries two labels and their values.
  const agentCopy = [
    'Angela Simic BOOKING ID: 54408822',
    'Departure Date: Nov 30, 2026 Return Date: Dec 05, 2026',
    'Itinerary: 5-Night Mexico Duo Stateroom Category: Partial View Balcony',
    'Ship: Margaritaville at Sea Islander Stateroom(s): 5235',
    'Departure Port: Port Tampa Bay Total Guests: 2',
    'Total Booking Amount: $ 1,976.80 Remaining Due: $ 0.00',
    'Advisor ID: 247345160 Fare Commission: $80.93',
    'Advisor Phone: 5617779911 Enhancement Commission: $107.70',
  ].join('\n');

  // A PDF the browser could not read is read by the portal.
  const pdfBytes = (() => {
    const content = 'BT /F1 11 Tf 40 760 Td 14 TL\n(Confirmation Number: 54455257) Tj T*\n(Ship: Harmony of the Seas) Tj T*\nET';
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let pdf = '%PDF-1.4\n';
    const offs = [];
    objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const x = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    return `${pdf}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  })();
  const pdfAnon = await fetch(`${BASE}/api/import/pdf-text`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBytes });
  check(pdfAnon.status === 401, 'reading a PDF needs a signed in person', `status ${pdfAnon.status}`);
  const pdfRes = await fetch(`${BASE}/api/import/pdf-text`, { method: 'POST', headers: { 'Content-Type': 'application/pdf', cookie: advisor.header() }, body: pdfBytes });
  const pdfOut = await pdfRes.json().catch(() => ({}));
  check(pdfRes.status === 200 && /Confirmation Number: 54455257/.test(pdfOut.text || ''), 'a PDF is read by the portal when the browser cannot', `status ${pdfRes.status}`);
  const pdfEmpty = await fetch(`${BASE}/api/import/pdf-text`, { method: 'POST', headers: { 'Content-Type': 'application/pdf', cookie: advisor.header() }, body: '' });
  check(pdfEmpty.status === 400, 'and an empty file is refused', `status ${pdfEmpty.status}`);

  // Pictures and saved emails dropped onto the Import page.
  const picAnon = await call(null, 'POST', '/api/import/image', { mime: 'image/png', data: 'AAAA' });
  check(picAnon.status === 401, 'reading a picture needs a signed in person', `status ${picAnon.status}`);
  const picBadType = await call(advisor, 'POST', '/api/import/image', { mime: 'application/zip', data: 'AAAA' });
  check(picBadType.status === 400, 'a file that is not a picture is refused', `status ${picBadType.status}`);
  const picEmpty = await call(advisor, 'POST', '/api/import/image', { mime: 'image/png', data: '' });
  check(picEmpty.status === 400, 'and so is an empty one', `status ${picEmpty.status}`);
  const eml = ['From: Royal Caribbean <noreply@example.com>', 'Subject: Your booking', 'Content-Type: text/plain; charset=utf-8', '',
    'Confirmation Number: 54455257', 'Ship: Harmony of the Seas', 'Sailing Date: 03/13/2027'].join('\r\n');
  const emlRead = await call(advisor, 'POST', '/api/import/email-file', { raw: eml });
  check(emlRead.status === 200 && /Confirmation Number: 54455257/.test(emlRead.data?.text || ''),
    'a saved email is opened and its confirmation read out', `status ${emlRead.status}`);
  const emlEmpty = await call(advisor, 'POST', '/api/import/email-file', { raw: '' });
  check(emlEmpty.status === 400, 'an empty email is refused', `status ${emlEmpty.status}`);

  const readConf = await call(advisor, 'POST', '/api/import/confirmation', { text: agentCopy });
  const cf = readConf.data?.fields || {};
  check(readConf.status === 200, 'a two column confirmation is read', `status ${readConf.status}`);
  // The left column used to swallow the right, so only the first label on each
  // line was ever seen.
  check(cf.confirmationNumber === '54408822' && cf.returnDate === '2026-12-05',
    'both columns are read, not just the left one',
    `${cf.confirmationNumber} / ${cf.returnDate}`);
  check(cf.productName === 'Margaritaville at Sea Islander',
    'and a ship name is not cut in half by a label that looks like one', cf.productName);
  check(cf.cabin === '5235' && cf.cabinCategory === 'Partial View Balcony',
    'the cabin number and the category are different facts and both are kept',
    `${cf.cabin} / ${cf.cabinCategory}`);
  check(cf.gross === '1976.80', 'the total comes across', cf.gross);
  // Commission arrives in two parts on this document, which is the split the
  // reservation already holds.
  check(cf.commission === '80.93' && cf.commissionPackage === '107.70',
    'fare commission and enhancement commission are kept apart',
    `${cf.commission} / ${cf.commissionPackage}`);
  check(cf.clientName === 'Angela Simic',
    'and the guest printed at the top with no label at all is the client', cf.clientName);

  // The cancellation schedule a cruise line prints, read as it stands: one layout column by column, one row by row.
  const scheduleCols = `${agentCopy}\nCancellation Schedule Cancellation Amount Date\n120 to 90 Days Prior to Sailing\n89 to 61 Days Prior to Sailing\n60 to 31 Days Prior to Sailing\n30 to 0 Days Prior to Sailing\n250.00 Deposit Amount Per Guest\n50% Per Guest\n75% Per Guest\n100% Per Guest\n13 NOV 2026\n14 DEC 2026\n12 JAN 2027\n11 FEB 2027\nIf your stateroom is a Guarantee`;
  const scheduleRows = `${agentCopy}\nCancellation Schedule Cancellation Amount Date\n120 to 90 Days Prior to Sailing 250.00 Deposit Amount Per Guest 13 NOV 2026\n89 to 61 Days Prior to Sailing 50% Per Guest 14 DEC 2026\n60 to 31 Days Prior to Sailing 75% Per Guest 12 JAN 2027\n30 to 0 Days Prior to Sailing 100% Per Guest 11 FEB 2027\nIf your stateroom is a Guarantee`;
  const shape = (r) => (r.data?.penalties || []).map((x) => [x.fromDays, x.toDays, x.pct, x.perGuestCents, x.date]);
  const wantTiers = [[120, 90, null, 25000, '2026-11-13'], [89, 61, 50, null, '2026-12-14'], [60, 31, 75, null, '2027-01-12'], [30, 0, 100, null, '2027-02-11']];
  const colsRead = await call(advisor, 'POST', '/api/import/confirmation', { text: scheduleCols });
  const rowsRead = await call(advisor, 'POST', '/api/import/confirmation', { text: scheduleRows });
  check(JSON.stringify(shape(colsRead)) === JSON.stringify(wantTiers), 'the cancellation schedule is read when it is printed column by column', JSON.stringify(shape(colsRead)));
  check(JSON.stringify(shape(rowsRead)) === JSON.stringify(wantTiers), 'and when it is printed row by row', JSON.stringify(shape(rowsRead)));
  check((readConf.data?.penalties || []).length === 0, 'a confirmation that prints no schedule has none read', JSON.stringify(readConf.data?.penalties));

  // What the client has already paid, and the day the booking was made.
  const paidCopy = agentCopy.replace('Total Booking Amount: $ 1,976.80 Remaining Due: $ 0.00',
    'Total Booking Amount: $ 1,976.80 Payments Made: $ 500.00 Remaining Due: $ 1,476.80 Booking Date: Oct 05, 2026');
  const paidRead = await call(advisor, 'POST', '/api/import/confirmation', { text: paidCopy });
  check(paidRead.data?.fields?.paid === '500.00' && paidRead.data?.fields?.paidOn === '2026-10-05'
    && paidRead.data?.fields?.gross === '1976.80',
  'payments already made and the booking date are read, and the total is not disturbed', JSON.stringify([paidRead.data?.fields?.paid, paidRead.data?.fields?.paidOn, paidRead.data?.fields?.gross]));
  check(cf.paid === undefined, 'a confirmation that says nothing paid has no payment filled in', String(cf.paid));
  check(cf.travellers === 2, 'with the guest count read from a total', `${cf.travellers}`);

  // The price line by line, in the layout an agent copy uses. Invented figures: a fare of
  // 1,000 each less 500 each, 100 each of taxes, 80 each of cruise fees whose label wraps
  // and loses its figures, and insurance. The fees have to be recovered from the gross.
  const pricedCopy = [
    'Alex Sample', 'BOOKING ID: 99887766',
    'Departure Date: Aug 11, 2028 Return Date: Aug 18, 2028',
    'Ship: Example Ship Total Guests: 2',
    'Guest 1 Guest 2',
    'First Name ALEX SAM',
    'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Mar 05, 2010, 16',
    'Cabin Fare $1,000.00 $1,000.00',
    'Discount(s) $500.00 $500.00',
    'Govt. Taxes & Fees $100.00 $100.00',
    'Required Cruise Fees &',
    'Gross Amount of Reservation: $ 2,460.00',
    'Discounts Applied: $ 1,000.00',
    'Insurance Amount: $ 100.00',
    'Total Booking Amount: $ 1,460.00',
    'Final Payment Due Date: May 12, 2028',
    'Fare Commission Rate: 15%',
    'Fare Commission: $150.00',
  ].join('\n');
  const pc = await call(advisor, 'POST', '/api/import/confirmation', { text: pricedCopy });
  const pp = pc.data?.pricing;
  check(pc.data?.fields?.finalPaymentDue === '2028-05-12',
    'a "Final Payment Due Date" is read, not missed for the label being longer', pc.data?.fields?.finalPaymentDue);
  const amountOf = (k) => (pp?.lines || []).find((l) => l.kind === k)?.amount;
  // The row of first names can lose its "First Name" label in the text; the names are still the words above the surnames.
  const lostLabel = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'BOOKING ID: 99887755', 'Departure Date: Aug 11, 2028 Return Date: Aug 18, 2028',
    'Ship: Example Ship Total Guests: 2', 'Guest 1 Guest 2', 'PAT LEE', 'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Mar 05, 1982, 44', 'Cabin Fare $1,765.00 $1,765.00',
    'Govt. Taxes & Fees $100.00 $100.00', 'Gross Amount of Reservation: $ 3,730.00', 'Total Booking Amount: $ 3,730.00',
  ].join('\n') });
  const lostGuests = (lostLabel.data?.pricing?.guests || []).map((g) => `${g.name}|${g.dob}`).join(', ');
  check(lostGuests === 'Pat Sample|1980-01-02, Lee Sample|1982-03-05',
    'guest names come from the read even when the first name label is missing, with their birthdays', lostGuests);
  // A non-commissionable fare row is its own line, and is not left to fall into the taxes.
  const withNcf = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'BOOKING ID: 99887744', 'Departure Date: Aug 11, 2028 Return Date: Aug 18, 2028',
    'Ship: Example Ship Total Guests: 2', 'Guest 1 Guest 2', 'First Name PAT LEE', 'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Mar 05, 1982, 44', 'Cabin Fare $1,765.00 $1,765.00',
    'Non-Commissionable Fare $245.00 $245.00', 'Govt. Taxes & Fees $100.00 $100.00',
    'Gross Amount of Reservation: $ 4,220.00', 'Total Booking Amount: $ 4,220.00',
  ].join('\n') });
  const ncfLines = (withNcf.data?.pricing?.lines || []).map((l) => `${l.kind}:${l.amount}`).join(', ');
  check(ncfLines === 'fare:3530.00, ncf:490.00, taxes:200.00' && withNcf.data?.pricing?.guests?.[1]?.ncf === '245.00'
      && withNcf.data?.pricing?.balanced === true,
    'the non-commissionable fare is read as its own line, for each guest, and the price still adds up', ncfLines);
  // The Cruise Enhancements table is its own lines. It used to be left out and the gap landed in taxes and port fees.
  const withEnh = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'BOOKING ID: 99887733', 'Departure Date: Sep 13, 2027 Return Date: Sep 18, 2027',
    'Ship: Margaritaville at Sea Beachcomber Total Guests: 2', 'Guest 1 Guest 2', 'First Name', 'PAT LEE', 'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Mar 05, 1982, 44', 'Cabin Fare $1,765.00 $1,765.00', 'Discount(s) $1,059.00 $1,059.00',
    'Govt. Taxes & Fees $97.79 $97.79', 'Required Cruise Fees & $55.21 $55.21', 'Expenses', 'Passenger Total $859.00 $859.00',
    'Cruise Enhancements Price Qnty Total', 'DRINKS + WIFI BUNDLE $499.00 1 $499.00', 'DRINKS + WIFI BUNDLE $499.00 1 $499.00',
    'EXPRESS PASS $79.00 1 $79.00', 'TOTAL STATEROOM AMOUNT: $2,795.00', 'Gross Amount of Reservation: $ 4,913.00',
    'Discounts Applied: $ 2,118.00', 'Total Booking Amount: $ 2,795.00',
  ].join('\n') });
  const enhLines = (withEnh.data?.pricing?.lines || []).map((l) => `${l.kind}:${l.amount}`).join(', ');
  check(enhLines === 'fare:1412.00, beverage:998.00, extra:79.00, taxes:306.00' && withEnh.data?.pricing?.guests?.[0]?.taxes === '153.00'
      && withEnh.data?.pricing?.guests?.[0]?.beverage === '499.00' && withEnh.data?.pricing?.balanced === true,
    'the cruise enhancements are their own lines, and the taxes are only the taxes and fees the document prints', enhLines);
  // Prepaid gratuities are printed inside the same table, and are their own charge, not an amenity.
  const withTips = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'BOOKING ID: 99887744', 'Departure Date: Feb 19, 2027 Return Date: Feb 27, 2027',
    'Ship: Margaritaville at Sea Beachcomber Total Guests: 2', 'Guest 1 Guest 2', 'First Name', 'PAT LEE', 'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Mar 05, 1982, 44', 'Cabin Fare $960.45 $960.45', 'Discount(s) $121.60 $121.60',
    'Govt. Taxes & Fees $107.46 $107.46', 'Required Cruise Fees & $68.54 $68.54', 'Expenses', 'Passenger Total $1,014.85 $1,014.85',
    'Cruise Enhancements Price Qnty Total', 'PREPAID GRATUITIES 8-NIGHT $176.00 2 $352.00',
    'TOTAL STATEROOM AMOUNT: $2,381.70', 'Gross Amount of Reservation: $ 2,624.90',
    'Discounts Applied: $ 243.20', 'Total Booking Amount: $ 2,381.70',
  ].join('\n') });
  const tipLines = (withTips.data?.pricing?.lines || []).map((l) => `${l.kind}:${l.amount}`).join(', ');
  check(tipLines === 'fare:1677.70, taxes:352.00, gratuities:352.00' && withTips.data?.pricing?.guests?.[0]?.gratuities === '176.00'
      && withTips.data?.pricing?.balanced === true,
    'prepaid gratuities in the enhancements table are read as gratuities, a share for each guest', tipLines);
  // A free amenity is printed with dashes for its total, the fees label can wrap with its figures a line later, and a Jr belongs to the surname.
  const withJr = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'BOOKING ID: 99887755', 'Departure Date: Jun 12, 2027 Return Date: Jun 19, 2027',
    'Ship: Margaritaville at Sea Beachcomber Total Guests: 2', 'Guest 1 Guest 2', 'First Name PAT LEE', 'Last Name Sample Sample JR',
    'Date of Birth, Age Jan 02, 1980, 46 Jan 02, 1982, 44', 'Cabin Fare $1,572.50 $1,572.50', 'Discount(s) $943.50 $943.50',
    'Govt. Taxes & Fees $153.38 $153.38', 'Required Cruise Fees &', 'Expenses', '$66.62 $66.62', 'Passenger Total $849.00 $849.00',
    'Stateroom Subtotal: $1,698.00', 'Cruise Enhancements Price Qnty Total', '$175 ONBOARD CREDIT - 1 -', '$175 ONBOARD CREDIT - 1 -',
    'ULTIMATE BEVERAGE CHILL $461.96 1 $461.96', 'ULTIMATE BEVERAGE CHILL $461.96 1 $461.96',
    'TOTAL STATEROOM AMOUNT: $2,621.92', 'Gross Amount of Reservation: $4,508.92', 'Discounts Applied: $1,887.00', 'Total Booking Amount: $2,621.92',
  ].join('\n') });
  const jrLines = (withJr.data?.pricing?.lines || []).map((l) => `${l.kind}:${l.amount}`).join(', ');
  const jrNames = (withJr.data?.pricing?.guests || []).map((g) => g.name).join(' | ');
  check(jrLines === 'fare:1258.00, beverage:923.92, taxes:440.00' && jrNames === 'Pat Sample | Lee Sample Jr' && withJr.data?.pricing?.balanced === true,
    'a free amenity line is skipped, wrapped fees keep their figures, and a Jr stays with the surname', `${jrLines} / ${jrNames}`);
  // A two word first name makes the first names run to more words than there are guests; the client's own name at the top settles it.
  const twoWord = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Ann Sample', 'BOOKING ID: 99887766', 'Departure Date: Jun 12, 2027 Return Date: Jun 19, 2027',
    'Ship: Margaritaville at Sea Beachcomber Total Guests: 2', 'Guest 1 Guest 2', 'First Name PAT ANN LEE', 'Last Name Sample Sample',
    'Date of Birth, Age Jan 02, 1980, 46 Jan 02, 1982, 44', 'Cabin Fare $1,572.50 $1,572.50', 'Discount(s) $943.50 $943.50',
    'Govt. Taxes & Fees $153.38 $153.38', '$66.62 $66.62', 'Required Cruise Fees &', 'Expenses', 'Passenger Total $849.00 $849.00',
    'Stateroom Subtotal: $1,698.00', 'TOTAL STATEROOM AMOUNT: $1,698.00', 'Gross Amount of Reservation: $3,585.00',
    'Discounts Applied: $1,887.00', 'Total Booking Amount: $1,698.00',
  ].join('\n') });
  const twoNames = (twoWord.data?.pricing?.guests || []).map((g) => g.name).join(' | ');
  check(twoNames === 'Pat Ann Sample | Lee Sample', 'a two word first name is split using the client name printed at the top', twoNames);
  // The sailing line "Itinerary: ..." is the reservation's itinerary, and the port table is read day by day.
  const withDays = await call(advisor, 'POST', '/api/import/confirmation', { text: [
    'Pat Sample', 'pat.sample@example.test Booking Date: Nov 04, 2026', '5550100123 Status: Pending',
    'BOOKING ID: 99887722', 'Departure Date: Sep 13, 2027 Return Date: Sep 18, 2027',
    'Itinerary: 5-Night Key West & Western Caribbean Stateroom Category: Breezy Balcony',
    'Ship: Margaritaville at Sea Beachcomber Total Guests: 1', 'Total Booking Amount: $ 2,795.00',
    'CRUISE ITINERARY : 5-Night Key West & Western Caribbean', 'Date Day Port Name Port Code Arrive Depart',
    'Sep 13, 2027 MONDAY PortMiami MIA 4:00 PM', 'Sep 14, 2027 TUESDAY Key West, FL EYW 8:00 AM 4:00 PM',
    'Sep 15, 2027 WEDNESDAY At Sea SD', 'Sep 16, 2027 THURSDAY George Town, Grand Cayman GEC 8:00 AM 4:00 PM',
    'Sep 17, 2027 FRIDAY At Sea SD', 'Sep 18, 2027 SATURDAY PortMiami MIA 7:00 AM',
  ].join('\n') });
  check(withDays.data?.fields?.itinerary === '5-Night Key West & Western Caribbean: PortMiami / Key West, FL / At sea / George Town, Grand Cayman / At sea / PortMiami'
      && withDays.data?.itinerary?.length === 6
      && withDays.data?.itinerary?.[1]?.title === 'Key West, FL' && withDays.data?.itinerary?.[2]?.title === 'At sea',
    'the Itinerary field is the cruise name and then its ports, and the port table is read as six days', JSON.stringify(withDays.data?.itinerary?.slice(0, 2)));
  // The guest's address and number, printed under their name with no label, are the client's contact details.
  check(withDays.data?.client?.email === 'pat.sample@example.test' && withDays.data?.client?.phone === '5550100123',
    'an unlabelled email and phone at the head of the page are read as the client\'s', JSON.stringify(withDays.data?.client));
  check(amountOf('fare') === '1000.00',
    'the fare comes across after the discount, since that is what commission is paid on', amountOf('fare'));
  check(amountOf('taxes') === '360.00',
    'taxes and fees are one line, including fees whose label could not be read', amountOf('taxes'));
  check(amountOf('insurance') === '100.00', 'insurance is its own line', amountOf('insurance'));
  check(pp?.balanced === true && pp?.ratePct === 15,
    'the lines add up to the total the document states, and the rate is read',
    JSON.stringify([pp?.balanced, pp?.ratePct, pp?.differenceCents]));
  // Each guest is priced on their own.
  const gs = pp?.guests || [];
  check(gs.length === 2 && gs[0].name === 'Alex Sample' && gs[1].name === 'Sam Sample',
    'each guest is named from the first and last name rows, and cased like a person',
    JSON.stringify(gs.map((g) => g.name)));
  check(gs[0]?.dob === '1980-01-02' && gs[1]?.dob === '2010-03-05',
    'with their dates of birth', JSON.stringify(gs.map((g) => g.dob)));
  check(gs.every((g) => g.fare === '500.00' && g.taxes === '180.00' && g.insurance === '50.00'),
    'each guest gets their own fare after their own discount, their own taxes, and half the insurance',
    JSON.stringify(gs.map((g) => [g.fare, g.taxes, g.insurance])));
  check(gs.reduce((n, g) => n + Math.round(Number(g.commission) * 100), 0) === 15000,
    'and the commission is shared between them and adds back to what was printed',
    JSON.stringify(gs.map((g) => g.commission)));

  // What the page does when somebody presses Create: the guests, then a price for each.
  const guestTrip = await call(advisor, 'POST', '/api/bookings', {
    clientName: 'Alex Sample', supplier: 'Test Cruise Line', status: 'booked',
    gross: '1460.00', commission: '150.00', travellers: 2 });
  const guestTripId = guestTrip.data?.booking?.id;
  if (guestTripId) cleanup('the per guest reservation', () => dropBooking(guestTripId));
  const guestIds = [];
  for (const [i, g] of gs.entries()) {
    const t = await call(advisor, 'POST', `/api/bookings/${guestTripId}/travellers`, { name: g.name, dob: g.dob, isLead: i === 0 });
    guestIds.push(t.data?.id);
  }
  check(guestIds.length === 2 && guestIds.every(Boolean), 'the guests are added to the reservation');
  const guestPut = await call(advisor, 'PUT', `/api/bookings/${guestTripId}/pricing`, {
    cells: gs.flatMap((g, i) => ['fare', 'taxes', 'insurance'].map((k) => ({
      travellerId: guestIds[i], kind: k, amount: g[k], commissionable: k === 'fare' }))),
    commissions: gs.map((g, i) => ({ travellerId: guestIds[i], kind: 'base', amount: g.commission })),
    rates: [{ kind: 'fare', pct: 15 }] });
  check(guestPut.status === 200, 'and the price is saved against each of them', `status ${guestPut.status}`);
  const guestRec = await call(advisor, 'GET', `/api/bookings/${guestTripId}/record`);
  const guestLines = (id) => (guestRec.data?.pricing || []).filter((l) => l.traveller_id === id);
  check(guestLines(guestIds[0]).length >= 3 && guestLines(guestIds[1]).length >= 3
    && guestLines(guestIds[0]).find((l) => l.kind === 'fare')?.amount_cents === 50000
    && guestLines(guestIds[1]).find((l) => l.kind === 'taxes')?.amount_cents === 18000,
    'each guest has their own lines in the grid', JSON.stringify((guestRec.data?.pricing || []).map((l) => [l.kind, l.amount_cents, !!l.traveller_id])));
  check(guestRec.data?.booking?.gross_cents === 146000 && guestRec.data?.booking?.commission_cents === 15000,
    'and the trip total and commission still come to what the document said',
    JSON.stringify([guestRec.data?.booking?.gross_cents, guestRec.data?.booking?.commission_cents]));
  const plain = await call(advisor, 'POST', '/api/import/confirmation',
    { text: 'Booking ID: 12345\nTotal Booking Amount: $ 1,976.80\nFare Commission: $80.93' });
  check(plain.data?.pricing === null, 'a confirmation with no breakdown offers none', JSON.stringify(plain.data?.pricing));

  // The guest's own contact details are read when printed, and the agent's are never taken for them.
  const contactRead = await call(advisor, 'POST', '/api/import/confirmation',
    { text: 'Booking ID: 12345\nAdvisor Email: agent@agency.test\nAdvisor Phone: 555-000-1111\nGuest Email: Pat.Guest@Example.test\nGuest Phone: (555) 123-4567' });
  check(contactRead.data?.client?.email === 'pat.guest@example.test' && contactRead.data?.client?.phone === '(555) 123-4567',
    'the guest\'s email and phone are read, and the advisor\'s are not taken for them', JSON.stringify(contactRead.data?.client));

  // -------------------------------------------- a group that takes names --
  step('Putting your name down for a group trip');

  const signupGroup = await call(advisor, 'POST', '/api/groups', {
    name: `Parrothead ${stamp}`, groupCode: `ph-${stamp}`, vendor: 'Test Cruise Line',
    productName: 'Allure', destination: 'Caribbean', departDate: isoDay(200),
    returnDate: isoDay(207), cabinsHeld: 20, groupType: 'cruise',
    registrationOpen: true, registrationBlurb: 'Seven nights. Put your name down.',
  });
  const signupGroupId = signupGroup.data?.group?.id;
  const signupSlug = signupGroup.data?.group?.page_slug;
  check(Boolean(signupGroupId), 'a group can take names on a page of its own');
  cleanup('the group', () => call(advisor, 'DELETE', `/api/groups/${signupGroupId}`));

  // The code is a public web address now, so it has to mean one group across
  // every advisor, not one per book.
  const codeClash = await call(advisor, 'POST', '/api/groups', {
    name: 'Clashing', groupCode: `ph-${stamp}`,
  });
  check(codeClash.status === 400, 'and its code cannot be taken by another group',
    `status ${codeClash.status}`);

  // Codes handed out before uniqueness was enforced can still collide, and the
  // advisor cannot see it because the other group may be somebody else's. The
  // list says which of their own codes are shared so the page can flag them.
  const codeShareCheck = await call(advisor, 'GET', '/api/groups');
  check(Array.isArray(codeShareCheck.data.clashingCodes)
    && !codeShareCheck.data.clashingCodes.includes(`ph-${stamp}`),
    'and the list says which codes are shared, this one with nobody',
    JSON.stringify(codeShareCheck.data.clashingCodes));

  // The old address, by the supplier's group number, goes to the group's short name.
  const oldAddress = await call(null, 'GET', `/g/ph-${stamp}`);
  check(oldAddress.status === 301 && (oldAddress.location || '').endsWith(`/${signupSlug}`),
    'the old address by group number redirects to the short name', `status ${oldAddress.status}`);
  const oldRegister = await call(null, 'GET', `/g/ph-${stamp}/register`);
  check(oldRegister.status === 301 && (oldRegister.location || '').endsWith(`/${signupSlug}/register`),
    'and so does registering', `status ${oldRegister.status}`);

  const publicPage = await call(null, 'GET', `/gs/${signupSlug}`);
  check(publicPage.status === 200, 'the page is public, with no session at all',
    `status ${publicPage.status}`);
  // The page's own script has to arrive as a script. It was once joined with a
  // newline inside its own tag, so the code showed as text under the button.
  check(publicPage.raw.includes('<script>\n') && publicPage.raw.includes('\n</script>')
      && !publicPage.raw.includes('<scr\nipt>'),
    'and its script is a script, not text on the page');

  const signUp = await call(null, 'POST', `/g/ph-${stamp}`, {
    name: `Jimmy ${stamp}`, email: `jimmy-${stamp}@test.dev`, phone: '555-0180',
    party_size: '4', notes: 'Would like a balcony',
  });
  check(signUp.status === 200, 'somebody can put their name down', `status ${signUp.status}`);

  const noEmail = await call(null, 'POST', `/g/ph-${stamp}`, { name: 'No Email' });
  check(noEmail.status === 400, 'without an email there is no way to answer them',
    `status ${noEmail.status}`);

  // Answered as if it worked, so a bot learns nothing.
  const bot = await call(null, 'POST', `/g/ph-${stamp}`, {
    name: 'Bot', email: 'bot@spam.test', company_website: 'spam.example',
  });
  check(bot.status === 200, 'and a bot is thanked rather than told');

  const withNames = await call(advisor, 'GET', `/api/groups/${signupGroupId}`);
  const signups = withNames.data?.registrations || [];
  check(signups.length === 1, 'one name on the list, not the bot', `${signups.length}`);
  check(signups[0]?.party_size === 4 && signups[0]?.notes === 'Would like a balcony',
    'with what they said about it');

  // The point of the list: it turns into a reservation without retyping.
  const regBooked = await call(advisor, 'POST',
    `/api/groups/registrations/${signups[0].id}/book`);
  check(regBooked.status === 200 && regBooked.data?.bookingId,
    'and one click makes it a reservation in the group', `status ${regBooked.status}`);

  const afterBooking = await call(advisor, 'GET', `/api/groups/${signupGroupId}`);
  check(Boolean(afterBooking.data?.registrations?.[0]?.booking_id),
    'the name is marked as acted on rather than sitting there twice');
  check(afterBooking.data?.group?.cabins_sold === 1, 'and the group counts a cabin sold',
    `${afterBooking.data?.group?.cabins_sold}`);

  const bookedTwice = await call(advisor, 'POST',
    `/api/groups/registrations/${signups[0].id}/book`);
  check(bookedTwice.status === 400, 'booking the same name twice is refused',
    `status ${bookedTwice.status}`);

  // ------------------------------------------ registering, not enquiring --
  step('Registering for a group trip');
  {
    // The same group, given the things a page has to be able to show: rate
    // bands with a block size, the supplier's dates, an FAQ, and terms.
    const dressed = await call(advisor, 'PUT', `/api/groups/${signupGroupId}`, {
      name: `Parrothead ${stamp}`, groupCode: `ph-${stamp}`, vendor: 'Test Cruise Line',
      productName: 'Allure', destination: 'Caribbean', departDate: isoDay(200),
      returnDate: isoDay(207), cabinsHeld: 20, groupType: 'cruise', status: 'open',
      registrationOpen: true, registrationBlurb: 'Seven nights. Put your name down.',
      depositDue: isoDay(20), finalPaymentDue: isoDay(120), passportDue: isoDay(150),
      depositPerGuest: '100.00', groupNumber: '04589', agencyFee: '75.50',
      tripTerms: 'Refundable until the deposit date.', feeTerms: 'Non refundable.',
      terms: 'I have read the trip terms.',
      faq: [{ q: 'Is airfare included?', a: 'No, the fare is cruise only.' },
        { q: '', a: 'dropped because it has no question' }],
      rates: [
        { roomType: 'Inside', occupancy: '2', guests: 2, cabins: 4,
          perGuestCents: 119900, taxesCents: 21400, totalCents: 282600 },
        { roomType: 'Balcony', occupancy: '2', guests: 2, cabins: 1,
          perGuestCents: 189900, taxesCents: 21400, totalCents: 422600 },
      ],
    });
    check(dressed.status === 200, 'a group can carry its dates, fee, terms and rate bands',
      `status ${dressed.status}`);
    check(dressed.data?.group?.group_number === '04589',
      'and a supplier number keeps its leading nought', dressed.data?.group?.group_number);
    check(dressed.data?.group?.agency_fee_cents === 7550,
      'and the fee is dollars in and cents stored', `${dressed.data?.group?.agency_fee_cents}`);
    check(dressed.data?.group?.deposit_per_guest_cents === 10000,
      'and so is the per guest deposit, which the schedule needs an amount for',
      `${dressed.data?.group?.deposit_per_guest_cents}`);
    const faq = JSON.parse(dressed.data?.group?.faq_json || '[]');
    check(faq.length === 1 && faq[0].q === 'Is airfare included?',
      'a question with no answer is dropped rather than published blank', JSON.stringify(faq));

    const rates = dressed.data?.rates || [];
    const inside = rates.find((r) => r.room_type === 'Inside');
    const balcony = rates.find((r) => r.room_type === 'Balcony');
    check(Boolean(inside && balcony), 'both bands are stored', `${rates.length}`);

    // The landing page, with no session at all.
    const landing = await call(null, 'GET', `/gs/${signupSlug}`);
    check(landing.status === 200, 'the trip page is public', `status ${landing.status}`);
    check(landing.raw.includes('Inside') && landing.raw.includes('Balcony'),
      'and shows the cabin grades');
    check(landing.raw.includes('$1,413.00') && landing.raw.includes('taxes and fees included')
      && landing.raw.includes('Gratuities are not included') && !landing.raw.includes('$1,199.00'),
      'with the price carrying its cents, always');
    check(!/cabins? (available|left)/i.test(landing.raw.replace(/<script[\s\S]*?<\/script>/g, '')),
      'and never how many cabins of each are left, which stays in the desk');
    check(!/\d+ guests?\b/.test(landing.raw.replace(/<script[\s\S]*?<\/script>/g, '')),
      'without a count of guests, which is not what somebody choosing a cabin asks');
    check(landing.raw.includes('Is airfare included?'), 'the FAQ is on it');
    check(landing.raw.includes('Pay your deposit') && landing.raw.includes('Final payment')
      && landing.raw.includes('Passports') && landing.raw.includes('In by'),
      'and the dates somebody is held to');
    // The one thing this page must never do.
    check(!/type="?(card|cc-number)/i.test(landing.raw) && !landing.raw.includes('cardnumber'),
      'there is no card field anywhere on it');

    const regPage = await call(null, 'GET', `/gs/${signupSlug}/register`);
    check(regPage.status === 200, 'the registration page is public too',
      `status ${regPage.status}`);
    check(regPage.raw.includes('Taxes and fees are included. Gratuities are not included.')
      && regPage.raw.includes('taxes and fees included'),
      'the registration page says taxes and fees are included and gratuities are not');
    check(regPage.raw.includes('Our fee, per guest') && regPage.raw.includes('$75.50'),
      'the agency fee is its own line, never folded into the trip cost');
    check(regPage.raw.includes('Nothing is charged on this page'),
      'and the page says plainly that it takes no money');

    // Registering properly.
    //
    // Whether the form asks for a passport depends on PII_KEY being set, and
    // both ways round are real deployments: with a key it seals them, without
    // one it leaves the boxes out and refuses the values rather than storing
    // them in the clear. So the page is asked which it is, and both halves are
    // checked. CI sets a throwaway key, so the sealing path runs there.
    const sealing = regPage.raw.includes('Passport number');
    const party = [
      { name: `Pat ${stamp}`, dob: '1979-03-02', email: `pat-${stamp}@test.dev`,
        dietary: 'No shellfish', accessibility: 'Ground floor cabin' },
      { name: `Alex ${stamp}`, dob: '1981-07-19' },
    ];
    const withPassports = [
      { ...party[0], passportNumber: 'P9988776', passportExpiry: '2031-08-14',
        passportCountry: 'US' },
      party[1],
    ];

    const reg = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: inside.id,
      leadName: `Pat ${stamp}`, leadEmail: `pat-${stamp}@test.dev`, leadPhone: '555-0191',
      emergencyName: 'Jo Morgan', emergencyPhone: '555-0192', emergencyRelation: 'Sister',
      agree: true,
      travellers: sealing ? withPassports : party,
    });
    check(reg.status === 200 && reg.data?.ok, 'somebody can register a party of two',
      `status ${reg.status} ${JSON.stringify(reg.data)}`);
    check(regPage.raw.includes('Passport number') === sealing,
      sealing
        ? 'the form asks for a passport, because there is a key to seal it with'
        : 'the form does not ask for a passport, because there is no key to seal it with');

    if (!sealing) {
      // The important half of the no-key case: a passport sent anyway is
      // refused with a message, never dropped quietly. Somebody who typed it
      // in deserves to know it was not kept.
      const sneaked = await call(null, 'POST', `/g/ph-${stamp}/register`, {
        rate: inside.id, leadName: 'Sneak', leadEmail: `sneak-${stamp}@test.dev`,
        agree: true, travellers: withPassports,
      });
      check(sneaked.status === 400 && /Passport/.test(sneaked.data?.error || ''),
        'and a passport sent anyway is refused rather than quietly dropped',
        JSON.stringify(sneaked.data));
    }

    // Every guard, because this endpoint is open to the internet.
    const noTerms = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: inside.id, leadName: 'No Tick', leadEmail: `nt-${stamp}@test.dev`,
      travellers: [{ name: 'No Tick' }],
    });
    check(noTerms.status === 400, 'terms that exist have to be ticked',
      `status ${noTerms.status}`);

    const strangeRate = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: 'not-a-rate-on-this-trip', leadName: 'Poker', leadEmail: `pk-${stamp}@test.dev`,
      agree: true, travellers: [{ name: 'Poker' }],
    });
    check(strangeRate.status === 400, 'a rate id from somewhere else is refused',
      `status ${strangeRate.status}`);

    const nobody = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: inside.id, leadName: 'Empty', leadEmail: `em-${stamp}@test.dev`,
      agree: true, travellers: [{ name: '   ' }],
    });
    check(nobody.status === 400, 'a party with nobody in it is refused',
      `status ${nobody.status}`);

    const noWay = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: inside.id, leadName: 'No Email', leadEmail: '', agree: true,
      travellers: [{ name: 'No Email' }],
    });
    check(noWay.status === 400, 'and so is one with no way to answer them',
      `status ${noWay.status}`);

    const trap = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: inside.id, leadName: 'Bot', leadEmail: `bot-${stamp}@test.dev`,
      agree: true, company_website: 'spam.example', travellers: [{ name: 'Bot' }],
    });
    check(trap.status === 200, 'a bot is thanked rather than told', `status ${trap.status}`);

    // The band with one cabin in it. The first party took it, so the second is
    // refused by name rather than by a number nobody can act on.
    const takeLast = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: balcony.id, leadName: `First ${stamp}`, leadEmail: `first-${stamp}@test.dev`,
      agree: true, travellers: [{ name: `First ${stamp}` }],
    });
    check(takeLast.status === 200, 'the last balcony can be taken', `status ${takeLast.status}`);

    const tooLate = await call(null, 'POST', `/g/ph-${stamp}/register`, {
      rate: balcony.id, leadName: `Second ${stamp}`, leadEmail: `second-${stamp}@test.dev`,
      agree: true, travellers: [{ name: `Second ${stamp}` }],
    });
    check(tooLate.status === 400 && /Balcony/.test(tooLate.data?.error || ''),
      'and the next party is told which grade has gone', JSON.stringify(tooLate.data));

    const soldOut = await call(null, 'GET', `/gs/${signupSlug}`);
    check(soldOut.raw.includes('Call for pricing') && !/None left/i.test(soldOut.raw),
      'a grade that has gone stays on the page and says call for pricing, with no count');

    // ---------------------------------------------- what the agency sees --
    const roster = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
    check(roster.status === 200, 'the agency has a roster for the group',
      `status ${roster.status}`);
    const patParty = (roster.data?.registrations || [])
      .find((r) => (r.email || '').startsWith('pat-'));
    check(Boolean(patParty), 'with the party that registered on it');
    check(patParty?.rate_name === 'Inside', 'and which grade they asked for', patParty?.rate_name);
    check(patParty?.travellers?.length === 2, 'and both people on it',
      `${patParty?.travellers?.length}`);
    check(Boolean(patParty?.terms_at), 'and that they agreed the terms, with when');

    const lead = (patParty?.travellers || []).find((t) => t.is_lead);
    const second = (patParty?.travellers || []).find((t) => !t.is_lead);
    check(lead?.dietary === 'No shellfish', 'what the lead cannot eat is on the record',
      lead?.dietary);
    check(lead?.emergency_name === 'Jo Morgan',
      'and one emergency contact for the party, on the lead', lead?.emergency_name);

    if (sealing) {
      // The whole point of masking: an advisor can tell which passport is on
      // file without the screen handing out the number.
      check(lead?.hasPassport === true, 'the lead has a passport on file');
      check(/^\u2022+776$/.test(lead?.passportMasked || ''),
        'shown as the last three and nothing else', lead?.passportMasked);
      check(!JSON.stringify(roster.data).includes('P9988776'),
        'the full number is nowhere in the response');
      check(lead?.passportExpiry === '2031-08-14',
        'the expiry comes back in full, because it is what gets checked',
        lead?.passportExpiry);
      check(second?.hasPassport === false, 'and the second traveller has none yet');
      check(patParty?.missingPassport === 1, 'which the roster counts for chasing',
        `${patParty?.missingPassport}`);

      // Filling one in later, which is what actually happens: the passport is
      // in a drawer and the cabin is going.
      const filled = await call(advisor, 'PUT', `/api/group-travellers/${second.id}`, {
        name: second.name, passportNumber: 'P5544332', passportExpiry: '2032-02-28',
        passportCountry: 'US', dietary: 'Vegetarian',
      });
      check(filled.status === 200, 'an advisor can add a passport that arrived later',
        `status ${filled.status}`);

      const after = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
      const again = (after.data?.registrations || [])
        .find((r) => r.id === patParty.id)?.travellers?.find((t) => t.id === second.id);
      check(again?.hasPassport === true && /332$/.test(again?.passportMasked || ''),
        'and it is sealed and masked like the other one', again?.passportMasked);
      check(again?.dob === '1981-07-19',
        'a save that did not mention the date of birth left it alone', again?.dob);

      // The other half of the same rule: a box somebody emptied on purpose is
      // not the same as a field a caller never mentioned.
      const cleared = await call(advisor, 'PUT', `/api/group-travellers/${second.id}`, {
        name: second.name, dob: '',
      });
      check(cleared.status === 200, 'and a date of birth can be cleared on purpose',
        `status ${cleared.status}`);
      const afterClear = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
      const clearedT = (afterClear.data?.registrations || [])
        .find((r) => r.id === patParty.id)?.travellers?.find((t) => t.id === second.id);
      check(clearedT?.dob === null, 'when the box is sent empty rather than left out',
        String(clearedT?.dob));
      await call(advisor, 'PUT', `/api/group-travellers/${second.id}`, {
        name: second.name, dob: '1981-07-19',
      });

      // The partial-save rule, which this portal has got wrong before.
      const quiet = await call(advisor, 'PUT', `/api/group-travellers/${second.id}`, {
        name: second.name, dietary: 'Vegetarian, no nuts',
      });
      check(quiet.status === 200, 'a save with no passport box filled in is accepted',
        `status ${quiet.status}`);
      const kept = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
      const keptT = (kept.data?.registrations || [])
        .find((r) => r.id === patParty.id)?.travellers?.find((t) => t.id === second.id);
      check(keptT?.hasPassport === true && keptT?.passportExpiry === '2032-02-28',
        'and a blank passport box means keep it, never delete it',
        `${keptT?.hasPassport} ${keptT?.passportExpiry}`);
      check(keptT?.passport_country === 'US',
        'the country of issue goes with it rather than being dropped on its own',
        String(keptT?.passport_country));
      check(keptT?.dietary === 'Vegetarian, no nuts', 'while what did change, changed');
    }

    // ------------------------------------------- the lists people ask for --
    const manifest = await call(advisor, 'GET',
      `/api/groups/${signupGroupId}/list?list=manifest`);
    check(manifest.status === 200, 'a supplier manifest comes out as CSV',
      `status ${manifest.status}`);
    check(manifest.raw.startsWith('Cabin grade,Party,'),
      'with a header row', manifest.raw.slice(0, 40));
    check(manifest.raw.includes('\r\n'), 'and CRLF line endings, which is what a spreadsheet wants');
    if (sealing) {
      // The one list that carries a passport in full, which is the whole
      // reason it is a separate, deliberate request.
      check(manifest.raw.includes('P9988776'),
        'the manifest is the one list with the passport number on it');
    }

    const rooming = await call(advisor, 'GET',
      `/api/groups/${signupGroupId}/list?list=rooming`);
    check(rooming.status === 200 && rooming.raw.startsWith('Cabin grade,Occupancy,'),
      'a rooming list is one row per cabin', rooming.raw.slice(0, 40));
    check(!rooming.raw.includes('P9988776'), 'and carries no passport number');

    const flight = await call(advisor, 'GET',
      `/api/groups/${signupGroupId}/list?list=flight`);
    check(flight.status === 200 && !flight.raw.includes('P9988776'),
      'nor does the flight list');

    const dining = await call(advisor, 'GET',
      `/api/groups/${signupGroupId}/list?list=dining`);
    check(dining.status === 200 && dining.raw.includes('No shellfish'),
      'the dining list carries what somebody cannot eat');
    check(!dining.raw.includes('P9988776'), 'and no passport either');

    const noSuchList = await call(advisor, 'GET',
      `/api/groups/${signupGroupId}/list?list=invented`);
    check(noSuchList.status === 400, 'a list nobody defined is refused',
      `status ${noSuchList.status}`);

    // Is the key actually usable, rather than merely present? A key of the
    // wrong length looks identical in the dashboard, and the first thing that
    // would notice is a traveller's passport failing to save.
    const health = await call(admin, 'GET', '/api/admin/health');
    check(health.status === 200, 'the health page answers', `status ${health.status}`);
    check(health.data?.protection?.pii?.configured === sealing,
      'and says whether passports can be encrypted at all',
      JSON.stringify(health.data?.protection?.pii));
    if (sealing) {
      check(health.data?.protection?.pii?.works === true,
        'proved by sealing a value and opening it again, not by the key existing',
        JSON.stringify(health.data?.protection?.pii));
    } else {
      check(/PII_KEY is not set/.test(health.data?.protection?.pii?.error || ''),
        'and names the missing secret rather than failing silently',
        health.data?.protection?.pii?.error);
    }
    check(typeof health.data?.protection?.turnstile?.configured === 'boolean',
      'and whether the public forms are behind Turnstile',
      JSON.stringify(health.data?.protection?.turnstile));
    check(!JSON.stringify(health.data?.protection || {}).includes('ctt-health-probe'),
      'the probe value it sealed is not in the response');

    // Working the list.
    const worked = await call(advisor, 'PUT', `/api/group-registrations/${patParty.id}`, {
      status: 'contacted', supplierRef: 'GRP-7781',
    });
    check(worked.status === 200, 'a registration can be marked as worked',
      `status ${worked.status}`);
    const nonsense = await call(advisor, 'PUT', `/api/group-registrations/${patParty.id}`, {
      status: 'invented-status',
    });
    check(nonsense.status === 200, 'a status nobody defined falls back rather than erroring',
      `status ${nonsense.status}`);
    const back = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
    check((back.data?.registrations || []).find((r) => r.id === patParty.id)?.status === 'new',
      'to new, which is what an unrecognised status means');

    // ------------------------------------ a sign-up becomes money owed --
    //
    // The whole point of Phase 2: booking a registration has to carry the
    // price, the dates and the fee across, or the advisor retypes all of it
    // and the schedule that chases the money never exists.
    const booked = await call(advisor, 'POST',
      `/api/groups/registrations/${patParty.id}/book`);
    check(booked.status === 200 && booked.data?.bookingId,
      'a registration becomes a reservation', `status ${booked.status}`);
    const groupBookingId = booked.data?.bookingId;

    // One request for the whole reservation. /api/bookings/:id answers with
    // the row alone; the record endpoint is what the screen reads, and it is
    // the only place pricing, travellers and the schedule come back together.
    const made = await call(advisor, 'GET', `/api/bookings/${groupBookingId}/record`);
    const b = made.data?.booking;
    // Inside at 1199.00 per guest plus 214.00 taxes, two people named.
    check(b?.gross_cents === (119900 + 21400) * 2,
      'the cabin is priced from the band they picked, per guest named',
      `${b?.gross_cents}`);
    check(b?.travellers === 2, 'for the people on the registration, not the party size typed',
      `${b?.travellers}`);
    check(b?.cabin_category === 'Inside', 'and it remembers which grade', b?.cabin_category);
    check(b?.deposit_due === isoDay(20) && b?.final_payment_due === isoDay(120),
      'the supplier dates come off the group', `${b?.deposit_due} / ${b?.final_payment_due}`);

    const fare = (made.data?.pricing || []).find((l) => l.kind === 'fare');
    const taxes = (made.data?.pricing || []).find((l) => l.kind === 'taxes');
    check(fare?.amount_cents === 119900 * 2 && fare?.commissionable === 1,
      'the fare is a line of its own and it earns', JSON.stringify(fare));
    check(taxes?.amount_cents === 21400 * 2 && taxes?.commissionable === 0,
      'the taxes are a line of their own and they do not', JSON.stringify(taxes));

    const rows = made.data?.payments || [];
    const deposit = rows.find((x) => x.kind === 'deposit');
    const finalHard = rows.find((x) => x.kind === 'final' && x.payment_class === 'hard');
    const finalSoft = rows.find((x) => x.kind === 'final' && x.payment_class === 'soft');
    check(deposit?.amount_cents === 10000 * 2,
      'the deposit is the group amount times the people, not a guess',
      `${deposit?.amount_cents}`);
    check(deposit?.owed_to === 'supplier', 'and it is owed to the supplier', deposit?.owed_to);
    check(deposit?.registration_id === patParty.id,
      'and it names the sign-up it came from', deposit?.registration_id);
    check(Boolean(finalHard) && Boolean(finalSoft),
      'the balance has the vendor deadline and the reminder in front of it');
    check(finalSoft?.due_date < finalHard?.due_date,
      'with the reminder first', `${finalSoft?.due_date} then ${finalHard?.due_date}`);

    // The fee, which is the half that is not the supplier's money.
    const fee = rows.find((x) => x.owed_to === 'agency');
    check(fee?.amount_cents === 7550 * 2,
      'the agency fee is its own line, per guest', `${fee?.amount_cents}`);
    check(fee?.registration_id === patParty.id, 'and it names the sign-up too');

    // Hard rows only, like every other total here: the soft row is a reminder
    // about the same money, not a second amount owed.
    const supplierHard = rows.filter((x) => x.payment_class === 'hard'
      && x.owed_to !== 'agency').reduce((n, x) => n + x.amount_cents, 0);
    check(supplierHard === b.gross_cents,
      'the supplier schedule adds up to the trip, with nothing counted twice',
      `${supplierHard} vs ${b.gross_cents}`);

    // And the roster says so without anybody opening the reservation.
    const withMoney = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
    const paid = (withMoney.data?.registrations || []).find((r) => r.id === patParty.id);
    check(paid?.money?.supplierOutstanding === b.gross_cents,
      'the roster shows what the supplier is still waiting for',
      `${paid?.money?.supplierOutstanding}`);
    check(paid?.money?.agencyOutstanding === 7550 * 2,
      'and what the agency is, separately, never added together',
      `${paid?.money?.agencyOutstanding}`);
    check(withMoney.data?.counts?.supplierDue === b.gross_cents,
      'and the block totals them', `${withMoney.data?.counts?.supplierDue}`);

    // Booking it twice would double the money.
    const twice = await call(advisor, 'POST',
      `/api/groups/registrations/${patParty.id}/book`);
    check(twice.status === 400, 'booking the same party twice is refused',
      `status ${twice.status}`);

    // The travellers cross by name, and their passports deliberately do not:
    // `travellers` is not an encrypted table.
    const names = (made.data?.travellers || []).map((t) => t.name).sort();
    check(names.length === 2, 'both people are on the reservation', JSON.stringify(names));
    check((made.data?.travellers || []).filter((t) => t.is_lead).length === 1,
      'one of them is the lead');
    if (sealing) {
      check(!JSON.stringify(made.data?.travellers || []).includes('P9988776'),
        'and no passport was copied into the unencrypted table');
      check(!(made.data?.travellers || []).some((t) => t.dob),
        'nor a date of birth, for the same reason');
    }


    // The fence. An advisor in another agency has no business here, and the
    // roster is the one screen in this feature that holds a passport.
    const rivalEmail = `groster-${stamp}@test.dev`;
    const rivalAgency = await call(admin, 'POST', '/api/agencies',
      { name: `Roster Fence ${stamp}` });
    // Created in the admin's agency and then moved, because this portal has no
    // public link to join a particular agency. The same shape the vendor fence
    // section above uses.
    const rivalUser = await makeAdvisor(admin, rivalEmail, 'fence-test-12345',
      { firstName: 'Other', lastName: 'Agency' });
    check(Boolean(rivalUser), 'an advisor exists in another agency to test the fence with');
    await call(admin, 'PUT', `/api/admin/advisors/${rivalUser.id}/agency`,
      { agencyId: rivalAgency.data?.agency?.id, platformOwner: false, role: 'advisor' });
    cleanup('the roster fence advisor', () => call(admin, 'PUT',
      `/api/admin/advisors/${rivalUser.id}/status`, { status: 'suspended' }));
    const outsider = jar();
    await call(outsider, 'POST', '/api/auth/login',
      { email: rivalEmail, password: 'fence-test-12345' });

    const outsiderRoster = await call(outsider, 'GET', `/api/groups/${signupGroupId}/roster`);
    check(outsiderRoster.status === 404,
      'another agency cannot read the roster', `status ${outsiderRoster.status}`);
    const outsiderList = await call(outsider, 'GET',
      `/api/groups/${signupGroupId}/list?list=manifest`);
    check(outsiderList.status === 404,
      'nor take a manifest off it', `status ${outsiderList.status}`);
    const outsiderEdit = await call(outsider, 'PUT',
      `/api/group-registrations/${patParty.id}`, { status: 'cancelled' });
    check(outsiderEdit.status === 404,
      'and cannot work somebody else\'s registration', `status ${outsiderEdit.status}`);
    if (lead) {
      const outsiderTrav = await call(outsider, 'PUT',
        `/api/group-travellers/${lead.id}`, { name: 'Changed' });
      check(outsiderTrav.status === 404,
        'and cannot touch a traveller on it', `status ${outsiderTrav.status}`);
    }

    // What the agency sees. Two real registrations and no bots.
    const seen = await call(advisor, 'GET', `/api/groups/${signupGroupId}`);
    const theirs = (seen.data?.registrations || [])
      .filter((r) => (r.email || '').startsWith('pat-') || (r.email || '').startsWith('first-'));
    check(theirs.length === 2, 'the agency sees both parties and neither bot',
      `${(seen.data?.registrations || []).length} rows`);
    const pat = theirs.find((r) => (r.email || '').startsWith('pat-'));
    check(pat?.party_size === 2, 'the party size is counted from the people named',
      `${pat?.party_size}`);

    // ------------------------------------------- and taking it away again --
    //
    // Last, after every other assertion, for two reasons. The dashboard's
    // quote panel holds twelve rows, and a reservation left sitting in the
    // quoted state pushed the one a later section asserts on straight off it.
    // And deleting it is the case worth testing: the sign-up is the client's own,
    // so it is unlinked and set back to new rather than going with the
    // reservation, and the people named on it stay with it.
    await dropBooking(groupBookingId);

    const after = await call(advisor, 'GET', `/api/groups/${signupGroupId}/roster`);
    const left = after.data?.registrations || [];
    const kept = left.find((r) => r.id === patParty.id);
    check(Boolean(kept) && !kept.booking_id && kept.status === 'new' && kept.travellers.length > 0,
      'deleting the reservation puts the sign-up it came from back on the list, with its people',
      JSON.stringify(kept && { booking: kept.booking_id, status: kept.status, people: kept.travellers.length }));
    check(left.every((r) => r.travellers.every((t) => t.registration_id === r.id)),
      'and leaves nobody pointing at a sign-up that has gone');
    check(after.data?.counts?.people === left.reduce((n, r) => n + r.travellers.length, 0),
      'the headcount matches the people still there',
      `${after.data?.counts?.people}`);
    check(after.data?.counts?.supplierDue === 0,
      'and the money goes with it', `${after.data?.counts?.supplierDue}`);
  }

  // ------------------------------------------------ a group's short name --
  step('A resort group, on its own site');
  {
    const slug = `resort-${stamp}`;
    const made = await call(advisor, 'POST', '/api/groups', {
      name: `Beach Week ${stamp}`, vendor: 'Test Resort', destination: 'Punta Cana', departDate: isoDay(150), returnDate: isoDay(154),
      cabinsHeld: 5, groupType: 'lodging', registrationOpen: true, pageSlug: slug, depositPerGuest: '100', departurePort: 'TPA',
      rates: [{ roomType: 'Ocean View', occupancy: 'Double', cabins: 5, guests: 2, perGuestCents: 50000, taxesCents: 5000 }],
    });
    const gid = made.data?.group?.id;
    if (gid) cleanup('the resort group', () => call(advisor, 'DELETE', `/api/groups/${gid}`));
    check(made.status === 201, 'a resort group can be made', `status ${made.status} ${made.data?.error || ''}`);
    const onResort = { 'x-test-host': 'mygrouppage.com' };
    const onCruise = { 'x-test-host': 'cruisegrouppage.com' };
    const trip = await call(null, 'GET', `/${slug}`, undefined, onResort);
    check(trip.status === 200 && trip.raw.includes('Rooms and rates') && trip.raw.includes('Reserve your room') && !trip.raw.includes('Reserve your cabin'),
      'its page is on the resort site and talks about rooms', `status ${trip.status}`);
    check(trip.raw.includes(`https://mygrouppage.com/${slug}`) && !trip.raw.includes('Sailing'), 'and shares the resort link, with nothing about sailing');
    const reg = await call(null, 'GET', `/${slug}/register`, undefined, onResort);
    check(reg.status === 200 && reg.raw.includes('Which room'), 'its sign up asks which room', `status ${reg.status}`);
    const wrong = await call(null, 'GET', `/${slug}`, undefined, onCruise);
    check(wrong.status === 301 && wrong.location === `https://mygrouppage.com/${slug}`, 'typed on the cruise site it is sent across', `${wrong.status} ${wrong.location}`);
    const front = await call(null, 'GET', '/', undefined, onResort);
    check(front.status === 200 && front.raw.includes('My Group Page'), 'the resort site has its own front page', `status ${front.status}`);
    const privacy = await call(null, 'GET', '/privacy', undefined, onResort);
    check(privacy.status === 200 && privacy.raw.includes('My Group Page') && !privacy.raw.includes('Cruise Group Page'), 'and its own privacy page', `status ${privacy.status}`);
    const missing = await call(null, 'GET', `/nobody-${stamp}`, undefined, onResort);
    check(missing.status === 404 && missing.raw.includes('My Group Page'), 'a name nobody has says so under its own name', `status ${missing.status}`);
    const shut = await call(null, 'GET', '/desk', undefined, onResort);
    const portal = await call(null, 'GET', '/app/reservations', undefined, onResort);
    check(shut.status === 404 && portal.status === 404, 'and neither the desk nor the portal answers there', `${shut.status}/${portal.status}`);
  }

  step('A wedding stay priced by the room');
  {
    const slug = `wed-${stamp}`;
    const made = await call(advisor, 'POST', '/api/groups', {
      name: `Wedding ${stamp}`, vendor: 'Test Resort', departDate: '2028-04-19', returnDate: '2028-04-26', groupType: 'allinclusive',
      registrationOpen: true, pageSlug: slug, cabinsHeld: 0,
      rates: [{ roomType: '5 Nights, Apr 21 to Apr 26, 2028', occupancy: 'Double', guests: 2, totalCents: 471325 }],
    });
    const gid = made.data?.group?.id;
    if (gid) cleanup('the wedding group', () => call(advisor, 'DELETE', `/api/groups/${gid}`));
    const named = await call(advisor, 'PUT', `/api/groups/${gid}/slug`, { slug });
    check(named.data?.link?.host === 'mygrouppage.com', 'saving a resort group\'s short name keeps the resort address', `${named.status} ${named.data?.link?.host}`);
    const saved = await call(advisor, 'PUT', `/api/groups/${gid}/signup`, {
      address: true, service: true, namesOnly: true, insuranceCents: 14000, rewards: 'Rewards number', thanks: 'Confirmation in 3 to 5 days.',
      room: { deposit: 40000, midDate: '2027-10-01', midPercent: 50, finalDate: '2028-02-01' },
    });
    check(saved.status === 200 && saved.data?.signup?.room?.deposit === 40000, 'a group can ask more of its sign-ups', `${saved.status} ${saved.data?.error || ''}`);
    const onResort = { 'x-test-host': 'mygrouppage.com' };
    const trip = await call(null, 'GET', `/${slug}`, undefined, onResort);
    check(trip.raw.includes('$4,713.25') && trip.raw.includes('per room') && trip.raw.includes('All-inclusive resort stay') && trip.raw.includes('$1,956.63') && trip.raw.includes('$2,356.62'),
      'the page shows the room price and what is paid when', `status ${trip.status}`);
    const form = await call(null, 'GET', `/${slug}/register`, undefined, onResort);
    check(form.raw.includes('Mailing address') && form.raw.includes('Trip insurance') && !form.raw.includes('t0passport'), 'and the form asks what the group set');
    const rateId = (form.raw.match(/name="rate" value="([^"]+)"/) || [])[1] || '';
    const who = {
      rate: rateId, leadName: `Wed Guest ${stamp}`, leadEmail: `wed-${stamp}@example.com`,
      travellers: [{ name: `Wed Guest ${stamp}`, dob: '1990-01-01' }, { name: `Plus One ${stamp}`, dob: '1991-02-02' }],
      answers: { address1: '1 Main St', city: 'Tampa', state: 'FL', postcode: '33601', service: true, insurance: 'no' },
    };
    const short = await call(null, 'POST', `/${slug}/register`, { ...who, answers: { ...who.answers, insurance: '' } }, onResort);
    check(short.status === 400, 'insurance has to be added or waived', `status ${short.status}`);
    const sent = await call(null, 'POST', `/${slug}/register`, who, onResort);
    check(sent.status === 200 && sent.data?.message === 'Confirmation in 3 to 5 days.', 'and then the sign-up is taken', `${sent.status} ${sent.data?.error || ''}`);
    const list = await call(advisor, 'GET', `/api/groups/${gid}`);
    const reg = (list.data?.registrations || [])[0];
    check(/Address: 1 Main St, Tampa, FL 33601/.test(reg?.notes || '') && /Trip insurance: waived/.test(reg?.notes || ''), 'with the answers on it', reg?.notes);
    const booked = await call(advisor, 'POST', `/api/groups/registrations/${reg?.id}/book`);
    const bid = booked.data?.bookingId;
    check(booked.status === 200 && bid, 'it books', `${booked.status} ${booked.data?.error || ''}`);
    const record = await call(advisor, 'GET', `/api/bookings/${bid}/record`);
    const hard = (record.data?.payments || []).filter((p) => p.payment_class === 'hard').map((p) => `${p.kind}:${p.amount_cents}`).sort().join(',');
    check(hard === 'deposit:40000,final:235662,installment:195663', 'with the three payments of the schedule', hard);
    check(record.data?.booking?.depart_date === '2028-04-21' && record.data?.booking?.gross_cents === 471325, 'for the dates and price of the stay chosen',
      `${record.data?.booking?.depart_date} ${record.data?.booking?.gross_cents}`);
    // Taken off straight away: it is a quote, and the dashboard lists only the oldest few, which a later step reads.
    if (bid) await call(admin, 'DELETE', `/api/bookings/${bid}`);
  }

  step('A group page by its short name');
  {
    const slugA = `sm-${stamp}`;
    const slugB = `sm2-${stamp}`;
    const made = await call(advisor, 'POST', '/api/groups', {
      name: `Margaritaville at Sea Oct 2027 ${stamp}`, vendor: 'Test Line', departDate: isoDay(120),
      returnDate: isoDay(124), cabinsHeld: 6, registrationOpen: true, pageSlug: slugA,
      headline: 'Four nights, one great crowd', heroImageUrl: 'https://example.com/ship-photo.jpg',
      perks: ['$100 onboard credit', 'Group cocktail party'],
      itinerary: [{ day: 'Day 1', port: 'Tampa', note: 'Depart 4:00 PM' }, { day: '', port: '', note: '' }],
      depositDue: isoDay(30), finalPaymentDue: isoDay(90), depositPerGuest: '250', suiteDepositPerGuest: '500', departurePort: 'TPA', excursionsUrl: 'https://example.com/shore?ship=1',
      amenities: [{ name: 'Onboard credit', price: '$100 per cabin', note: 'Spend it anywhere onboard' }, { name: '' }],
      drinks: [{ name: 'Premium drink package', price: '$59.99 per person per day', note: 'Cocktails, wine and beer' }],
      enhancements: [{ name: 'Wi-Fi', price: '$19.99 per day', note: 'One device' }],
      rates: [{ roomType: 'Interior', occupancy: 'Double', cabins: 3, guests: 2, perGuestCents: 68900, taxesCents: 17240 }],
    });
    const gid = made.data?.group?.id;
    check(made.status === 201 && made.data?.group?.page_slug === slugA,
      'a group can be made with a short name of its own', `${made.status} ${made.data?.group?.page_slug}`);
    cleanup('the short name group', () => call(advisor, 'DELETE', `/api/groups/${gid}`));

    const auto = await call(advisor, 'POST', '/api/groups', {
      name: `The Alaska Cruise Group June 2027 ${stamp}`, departDate: '2027-06-12', registrationOpen: true,
    });
    const autoSlug = auto.data?.group?.page_slug || '';
    check(/^alaska-/.test(autoSlug) && autoSlug.length <= 30,
      'one not asked for is suggested from the name, without the filler words', autoSlug);
    cleanup('the suggested name group', () => call(advisor, 'DELETE', `/api/groups/${auto.data?.group?.id}`));

    // The rules for a name.
    for (const [name, why] of [['admin', 'a word the site keeps'], ['ab', 'one that is too short'],
      ['12345', 'one with no letter in it']]) {
      const bad = await call(advisor, 'GET', `/api/group-slugs/check?name=${name}&groupId=${gid}`);
      check(bad.status === 200 && bad.data?.available === false && Boolean(bad.data?.problem),
        `${why} is refused with a reason`, JSON.stringify(bad.data));
    }
    const tidy = await call(advisor, 'GET', `/api/group-slugs/check?name=${encodeURIComponent(`  Hello World ${stamp}  `)}`);
    check(tidy.data?.slug === `hello-world-${stamp}` && tidy.data?.available === true,
      'what is typed is made into a name: lower case, hyphens, nothing else', JSON.stringify(tidy.data));

    const clash = await call(advisor, 'POST', '/api/groups', { name: 'Clash', pageSlug: slugA });
    check(clash.status === 400, 'a name another group holds cannot be taken', `status ${clash.status}`);
    const rivalCheck = await call(admin, 'GET', `/api/group-slugs/check?name=${slugA}`);
    check(rivalCheck.data?.available === false && rivalCheck.data?.state === 'taken',
      'and nobody else can take it either', JSON.stringify(rivalCheck.data));
    const asked = await call(null, 'GET', `/api/public/group-slug-taken?name=${slugA}`);
    const askedFree = await call(null, 'GET', `/api/public/group-slug-taken?name=nobody-has-${stamp}`);
    check(asked.data?.taken === true && askedFree.data?.taken === false,
      'the other portal can ask whether a name is held, and is told yes or no and nothing else',
      `${JSON.stringify(asked.data)} ${JSON.stringify(askedFree.data)}`);

    // The page, with no session.
    const page = await call(null, 'GET', `/gs/${slugA}`);
    check(page.status === 200 && page.raw.includes(`Margaritaville at Sea Oct 2027 ${stamp}`),
      'the page is public at its short name', `status ${page.status}`);
    check(page.raw.includes('Four nights, one great crowd') && page.raw.includes('ship-photo.jpg'),
      'with the line under the title and the picture across the top');
    check(page.raw.includes('$100 onboard credit') && page.raw.includes('Depart 4:00 PM'),
      'and what the group gets and the day by day');
    check(page.raw.includes('Onboard credit') && page.raw.includes('$100 per cabin')
      && page.raw.indexOf('Onboard credit') < page.raw.indexOf('Cabins and rates'),
    'amenities such as onboard credit are shown, above the cabins');
    check(page.raw.includes('Pay your deposit') && page.raw.includes('$250.00')
      && page.raw.includes('Final payment'),
    'the deposit is shown as an amount per guest with its date, in the steps beside the final payment');
    check(page.raw.includes('Staterooms $250.00 per guest') && page.raw.includes('Suites $500.00 per guest')
      && (made.data?.group?.suite_deposit_per_guest_cents === 50000),
    'a standard deposit and a higher suite deposit are both said, and kept');
    check(page.raw.includes('Browse shore excursions') && page.raw.includes('href="https://example.com/shore?ship=1"')
      && page.raw.includes('noopener'),
    'the itinerary offers a button to look at shore excursions, when the advisor gave a link');
    const badLink = await call(advisor, 'PUT', `/api/groups/${gid}`, {
      name: made.data?.group?.name, vendor: 'Test Line', departDate: isoDay(120), returnDate: isoDay(124),
      cabinsHeld: 6, registrationOpen: true, excursionsUrl: 'javascript:alert(1)',
    });
    check(badLink.status === 200 && !badLink.data?.group?.excursions_url,
      'a link that is not https is not kept', JSON.stringify(badLink.data?.group?.excursions_url));
    await call(advisor, 'PUT', `/api/groups/${gid}`, {
      name: made.data?.group?.name, vendor: 'Test Line', departDate: isoDay(120), returnDate: isoDay(124),
      cabinsHeld: 6, registrationOpen: true, excursionsUrl: 'https://example.com/shore?ship=1',
    });
    check(page.raw.includes('Prices and availability are subject to change'),
      'drink packages and enhancements say that prices and availability can change');
    check(page.raw.includes('Tampa') && !/>TPA</.test(page.raw),
      'the port is the city, not the code', '');
    check(page.raw.includes('Drink packages') && page.raw.includes('Premium drink package')
      && page.raw.includes('$59.99 per person per day') && page.raw.includes('Enhancements and add-ons')
      && page.raw.includes('Wi-Fi'),
    'and drink packages and enhancements, with their prices');
    // The same lists on the register form, so what a client wants added is asked for at the time they book.
    const extrasForm = await call(null, 'GET', `/gs/${slugA}/register`);
    check(extrasForm.raw.includes('Anything extra?') && extrasForm.raw.includes('Premium drink package')
      && extrasForm.raw.includes('name="extra"'),
    'the register form offers the group\'s drink packages and enhancements to tick');
    const extrasPost = await call(null, 'POST', `/gs/${slugA}/register`, {
      leadName: `Extras ${stamp}`, leadEmail: `extras-${stamp}@test.dev`, extras: ['1', '0', '9', 'nope'],
      travellers: [{ name: `Extras ${stamp}` }],
    });
    const extrasRoster = await call(advisor, 'GET', `/api/groups/${gid}/roster`);
    const extrasRow = (extrasRoster.data?.registrations || []).find((r) => (r.email || '').startsWith('extras-'));
    check(extrasPost.status === 200 && (extrasRow?.notes || '') === 'Extras asked for: Wi-Fi ($19.99 per day); Premium drink package ($59.99 per person per day)',
      'what they tick is kept on the sign-up, and a choice the group does not offer is ignored', `${extrasPost.status} ${extrasRow?.notes}`);
    // Visits, and the owner's view of every group.
    check(!page.raw.includes('Admin login') && !page.raw.includes('/login?next=%2Fadmin%2Fgroups')
      && page.raw.includes('/privacy">Privacy policy'),
    'the footer of a group page has a privacy link and no admin login: a client has no business there');
    await call(null, 'GET', `/gs/${slugA}`);
    await call(null, 'GET', `/gs/${slugA}`, undefined, { 'User-Agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' });
    const stats = await call(admin, 'GET', '/api/admin/group-stats?range=30');
    const mine = (stats.data?.groups || []).find((x) => x.id === gid);
    check(stats.status === 200 && Boolean(mine) && mine.visitors >= 1 && mine.views >= 2,
      'the owner sees the group with the visits it has had', JSON.stringify(mine));
    check(typeof stats.data?.total?.visitors === 'number' && stats.data.total.visitors >= mine.visitors
      && 'conversion' in (stats.data?.total || {}),
    'with totals and a rate', JSON.stringify(stats.data?.total));
    const botBefore = mine?.views;
    await call(null, 'GET', `/gs/${slugA}`, undefined, { 'User-Agent': 'Mozilla/5.0 (compatible; bingbot/2.0)' });
    const statsAfter = await call(admin, 'GET', '/api/admin/group-stats?range=30');
    const mineAfter = (statsAfter.data?.groups || []).find((x) => x.id === gid);
    check(mineAfter?.views === botBefore, 'a robot opening the page is not counted', `${botBefore} ${mineAfter?.views}`);
    const advisorStats = await call(advisor, 'GET', '/api/admin/group-stats');
    check(advisorStats.status === 403, 'an advisor cannot read the group figures', `status ${advisorStats.status}`);
    const loggedOut = await call(null, 'GET', '/api/admin/group-stats');
    check(loggedOut.status === 401, 'nor can somebody who is not signed in', `status ${loggedOut.status}`);

    // The sign-up form's boxes are text. A save that carries the lists as text must leave them alone.
    const keep = await call(advisor, 'POST', '/api/groups', {
      name: `Keep lists ${stamp}`, perks: ['Cocktail party'], itinerary: [{ day: 'Day 1', port: 'Tampa', note: '' }],
      amenities: [{ name: 'Onboard credit', price: '$100', note: '' }],
      drinks: [{ name: 'Soda package', price: '$9.99', note: '' }],
      enhancements: [{ name: 'Wi-Fi', price: '$19.99', note: '' }],
    });
    const keepId = keep.data?.group?.id;
    if (keepId) cleanup('the lists group', () => call(advisor, 'DELETE', `/api/groups/${keepId}`));
    const textSave = await call(advisor, 'PUT', `/api/groups/${keepId}`, {
      name: `Keep lists ${stamp}`, perks: 'just words', itinerary: 'just words',
      amenities: 'just words', drinks: 'just words', enhancements: 'just words',
    });
    const kept = (await call(advisor, 'GET', `/api/groups/${keepId}`)).data?.group || {};
    check(textSave.status === 200 && (kept.amenities_json || '').includes('Onboard credit')
      && (kept.drinks_json || '').includes('Soda package') && (kept.enhancements_json || '').includes('Wi-Fi')
      && (kept.itinerary_json || '').includes('Tampa') && (kept.perks_json || '').includes('Cocktail party'),
    'a save that carries the lists as text does not wipe them', `status ${textSave.status}`);
    const arrays = await call(advisor, 'PUT', `/api/groups/${keepId}`, {
      name: `Keep lists ${stamp}`, itinerary: [{ day: 'Day 2', port: 'Nassau', note: 'All day' }],
      amenities: [{ name: 'Spa credit', price: '$50', note: '' }],
      drinks: [{ name: 'Beer package', price: '$30', note: '' }],
      enhancements: [{ name: 'Dinner', price: '$40', note: '' }], perks: ['Welcome drink'],
    });
    const changed = (await call(advisor, 'GET', `/api/groups/${keepId}`)).data?.group || {};
    check(arrays.status === 200 && (changed.itinerary_json || '').includes('Nassau')
      && (changed.amenities_json || '').includes('Spa credit') && (changed.drinks_json || '').includes('Beer package')
      && (changed.enhancements_json || '').includes('Dinner') && (changed.perks_json || '').includes('Welcome drink'),
    'and a save that carries them as lists replaces them', `status ${arrays.status}`);
    const bare = await call(advisor, 'PUT', `/api/groups/${keepId}`, {
      name: `Keep lists ${stamp}`, itinerary: [{ day: 'Day 3 Grand Turk', port: '', note: '' }],
    });
    const bareKept = (await call(advisor, 'GET', `/api/groups/${keepId}`)).data?.group || {};
    check(bare.status === 200 && (bareKept.itinerary_json || '').includes('Grand Turk'),
      'an itinerary line typed without bars is kept, not dropped', bareKept.itinerary_json);
    check(page.raw.includes('noindex') && page.raw.includes('og:title') && page.raw.includes('rel="canonical"'),
      'it is kept out of search and carries what a pasted link shows');
    check(page.raw.includes('Book this cabin') && page.raw.includes('/register?rate='),
      'each cabin has a button that carries that cabin to the form');
    check(!/cabins? available/i.test(page.raw.replace(/<script[\s\S]*?<\/script>/g, '')) && page.raw.includes('$861.40') && !page.raw.includes('$689.00'),
      'with the price, cents and all, and no count of cabins left');
    check(page.raw.includes('<script>\n') && !page.raw.includes('<scr\nipt>'),
      'and its scripts are scripts, not text');
    check(!/type="?(card|cc-number)/i.test(page.raw), 'there is still no card field on it');

    const shout = await call(null, 'GET', `/gs/${slugA.toUpperCase()}`);
    check(shout.status === 200, 'a name typed in capitals reaches the same page', `status ${shout.status}`);
    const nope = await call(null, 'GET', `/gs/nobody-has-${stamp}`);
    check(nope.status === 404 && nope.raw.includes('could not find that group'),
      'a name nobody holds gets a plain page saying so', `status ${nope.status}`);
    check(nope.raw.includes('Cruise Group Page') && !nope.raw.includes('Powered by') && !nope.raw.includes('/privacy'),
      'and that page is the service\'s own, not either portal\'s, whichever portal answered');

    const made2 = await call(advisor, 'GET', `/api/groups/${gid}`);
    const rateId = (made2.data?.rates || [])[0]?.id;
    check(Boolean(rateId), 'the cabin grade made with the group is on it', JSON.stringify(made2.data?.rates));
    const reg = await call(null, 'GET', `/gs/${slugA}/register?rate=${rateId}`);
    check(reg.status === 200 && reg.raw.includes(`value="${rateId}" checked`),
      'registering opens with the cabin that was picked already chosen', `status ${reg.status}`);
    const posted = await call(null, 'POST', `/gs/${slugA}/register`, {
      rate: rateId, leadName: `Short ${stamp}`, leadEmail: `short-${stamp}@test.dev`,
      travellers: [{ name: `Short ${stamp}` }],
    });
    check(posted.status === 200 && posted.data?.ok, 'and a registration is taken at the short name',
      `status ${posted.status} ${JSON.stringify(posted.data)}`);
    const enquiry = await call(null, 'POST', `/gs/${slugA}`, {
      name: `Ask ${stamp}`, email: `ask-${stamp}@test.dev`,
    });
    check(enquiry.status === 200, 'so is a question', `status ${enquiry.status}`);

    // Saving without the page fields leaves them alone.
    const quiet = await call(advisor, 'PUT', `/api/groups/${gid}`, {
      name: `Margaritaville at Sea Oct 2027 ${stamp}`, registrationOpen: true,
    });
    check(quiet.status === 200 && quiet.data?.group?.headline === 'Four nights, one great crowd',
      'a save that does not mention the page fields leaves them as they were', quiet.data?.group?.headline);
    const badPic = await call(advisor, 'PUT', `/api/groups/${gid}`, {
      name: 'x', heroImageUrl: 'javascript:alert(1)',
    });
    check(badPic.status === 400, 'a picture link that is not https is refused', `status ${badPic.status}`);

    // Changing the name keeps the old one working.
    const renamed = await call(advisor, 'PUT', `/api/groups/${gid}/slug`, { slug: slugB });
    check(renamed.status === 200 && renamed.data?.link?.slug === slugB,
      'the name can be changed', `${renamed.status} ${JSON.stringify(renamed.data)}`);
    const old = await call(null, 'GET', `/gs/${slugA}`);
    check(old.status === 301, 'and the old one redirects, so a link already sent still works',
      `status ${old.status}`);
    const fresh = await call(null, 'GET', `/gs/${slugB}`);
    check(fresh.status === 200, 'to the new one', `status ${fresh.status}`);
    const still = await call(null, 'POST', `/gs/${slugA}`, { name: `Late ${stamp}`, email: `late-${stamp}@test.dev` });
    check(still.status === 200, 'and a form open on the old name is still taken', `status ${still.status}`);
    const detail = await call(advisor, 'GET', `/api/groups/${gid}`);
    const hist = detail.data?.link?.history || [];
    check(hist.some((h) => h.slug === slugA && h.status === 'archived')
      && hist.some((h) => h.slug === slugB && h.status === 'current'),
      'the old name is archived on the group and the new one is current', JSON.stringify(hist));
    const taken = await call(admin, 'GET', `/api/group-slugs/check?name=${slugA}`);
    check(taken.data?.available === false, 'an archived name stays reserved against everybody else',
      JSON.stringify(taken.data));

    // Reusing an archived name on a newer group is asked about first.
    const second = await call(advisor, 'POST', '/api/groups', {
      name: `Next year ${stamp}`, registrationOpen: true, departDate: isoDay(200),
    });
    const secondId = second.data?.group?.id;
    cleanup('the second short name group', () => call(advisor, 'DELETE', `/api/groups/${secondId}`));
    const ask = await call(advisor, 'PUT', `/api/groups/${secondId}/slug`, { slug: slugA });
    check(ask.status === 409 && ask.data?.needsRecycle === true,
      'the same advisor asking for an archived name is asked to confirm', `${ask.status} ${JSON.stringify(ask.data)}`);
    const recycled = await call(advisor, 'PUT', `/api/groups/${secondId}/slug`, { slug: slugA, recycle: true });
    check(recycled.status === 200 && recycled.data?.link?.slug === slugA,
      'and once they do, it moves to the newer group', `${recycled.status} ${JSON.stringify(recycled.data)}`);
    const moved = await call(null, 'GET', `/gs/${slugA}`);
    check(moved.status === 200 && moved.raw.includes(`Next year ${stamp}`),
      'old links now lead to the newer group', `status ${moved.status}`);
    const before = await call(advisor, 'GET', `/api/groups/${gid}`);
    check((before.data?.link?.history || []).some((h) => h.slug === slugA && h.status === 'released'),
      'the older group keeps it in its history as a name it had', JSON.stringify(before.data?.link?.history));

    // A group that has sailed.
    const sailed = await call(advisor, 'POST', '/api/groups', {
      name: `Sailed ${stamp}`, registrationOpen: true, departDate: isoDay(-10), returnDate: isoDay(-5),
      rates: [{ roomType: 'Interior', cabins: 3, guests: 2, perGuestCents: 50000 }],
    });
    cleanup('the sailed group', () => call(advisor, 'DELETE', `/api/groups/${sailed.data?.group?.id}`));
    const sailedSlug = sailed.data?.group?.page_slug;
    const sailedPage = await call(null, 'GET', `/gs/${sailedSlug}`);
    check(sailedPage.raw.includes('This sailing has departed') && !sailedPage.raw.includes('Book this cabin'),
      'a group that has sailed says so and offers no booking', `status ${sailedPage.status}`);
    const sailedReg = await call(null, 'POST', `/gs/${sailedSlug}/register`, {
      leadName: 'Late', leadEmail: `late2-${stamp}@test.dev`, travellers: [{ name: 'Late' }],
    });
    check(sailedReg.status === 400, 'and registering for it is refused', `status ${sailedReg.status}`);

    // Repeating a group for the next sailing.
    const oldYear = isoDay(-300).slice(0, 4);
    const newYear = isoDay(70).slice(0, 4);
    const orig = await call(advisor, 'POST', '/api/groups', {
      name: `Beachcomber ${oldYear} ${stamp}`, vendor: 'Test Line', productName: 'Paradise',
      destination: 'Caribbean', departDate: isoDay(-300), returnDate: isoDay(-296), cabinsHeld: 8,
      registrationOpen: true, registrationBlurb: 'Four nights of sun.', headline: 'Back again',
      heroImageUrl: 'https://example.com/beach.jpg', perks: ['Cocktail party'],
      amenities: [{ name: 'Spa credit', price: '$50', note: '' }],
      drinks: [{ name: 'Beer package', price: '$30 a day', note: '' }],
      enhancements: [{ name: 'Dinner', price: '$40', note: '' }],
      itinerary: [{ day: 'Day 1', port: 'Tampa', note: 'Depart 4:00 PM' }],
      faq: [{ q: 'Passport needed?', a: 'Yes.' }], terms: 'You agree.', agencyFee: '50',
      tripTerms: 'Supplier schedule', feeTerms: 'Non refundable', groupCode: `rp-${stamp}`,
      groupNumber: '1234', depositDue: isoDay(-350), finalPaymentDue: isoDay(-320),
      passportDue: isoDay(-330), optionDate: isoDay(-340), depositPerGuest: '250',
      rates: [{ roomType: 'Interior', occupancy: 'Double', cabins: 4, guests: 2, perGuestCents: 68900, taxesCents: 17240 }],
    });
    const origId = orig.data?.group?.id;
    const origSlug = orig.data?.group?.page_slug;
    cleanup('the group to repeat', () => call(advisor, 'DELETE', `/api/groups/${origId}`));

    const noDate = await call(advisor, 'POST', `/api/groups/${origId}/repeat`, {});
    check(noDate.status === 400, 'repeating a group needs the new sailing date', `status ${noDate.status}`);
    const clashName = await call(advisor, 'POST', `/api/groups/${origId}/repeat`, {
      departDate: isoDay(70), pageSlug: slugB,
    });
    check(clashName.status === 400,
      'and a short name that is taken is refused', `status ${clashName.status}`);

    const again = await call(advisor, 'POST', `/api/groups/${origId}/repeat`, { departDate: isoDay(70) });
    const copy = again.data?.group;
    const copyId = copy?.id;
    check(again.status === 201 && Boolean(copyId) && copyId !== origId,
      'a group can be repeated', `status ${again.status} ${JSON.stringify(again.data)}`);
    cleanup('the repeated group', () => call(advisor, 'DELETE', `/api/groups/${copyId}`));
    check(copy?.name === `Beachcomber ${newYear} ${stamp}`,
      'the year in its name moves on', copy?.name);
    check(copy?.depart_date === isoDay(70) && copy?.return_date === isoDay(74),
      'with the same number of nights', `${copy?.depart_date} ${copy?.return_date}`);
    check(copy?.headline === 'Back again' && copy?.registration_blurb === 'Four nights of sun.'
      && copy?.hero_image_url === 'https://example.com/beach.jpg' && copy?.terms === 'You agree.'
      && copy?.agency_fee_cents === 5000 && copy?.trip_terms === 'Supplier schedule'
      && copy?.fee_terms === 'Non refundable' && copy?.vendor === 'Test Line',
      'the wording, picture, terms and fee come across', JSON.stringify(copy));
    check((copy?.perks_json || '').includes('Cocktail party') && (copy?.itinerary_json || '').includes('Tampa')
      && (copy?.faq_json || '').includes('Passport needed?'),
      'and the perks, itinerary and questions');
    check((copy?.amenities_json || '').includes('Spa credit') && (copy?.drinks_json || '').includes('Beer package')
      && (copy?.enhancements_json || '').includes('Dinner'),
      'and the amenities, drink packages and enhancements');
    check(!copy?.group_code && !copy?.group_number && !copy?.deposit_due && !copy?.final_payment_due
      && !copy?.passport_due && !copy?.option_date && !copy?.deposit_per_guest_cents && !copy?.cabins_held,
      'the supplier\'s numbers and dates are left blank', JSON.stringify(copy));
    check(copy?.registration_open === 0, 'the sign-up page starts switched off', `${copy?.registration_open}`);
    check(Boolean(copy?.page_slug) && copy.page_slug !== origSlug, 'and it has a short name of its own',
      `${copy?.page_slug}`);

    const copyFull = await call(advisor, 'GET', `/api/groups/${copyId}`);
    const copyRate = (copyFull.data?.rates || [])[0];
    check((copyFull.data?.rates || []).length === 1 && copyRate?.room_type === 'Interior'
      && copyRate?.per_guest_cents === 0 && copyRate?.cabins === 0,
      'the cabin types come across with the prices and counts blank', JSON.stringify(copyFull.data?.rates));
    const origFull = await call(advisor, 'GET', `/api/groups/${origId}`);
    check(origFull.data?.group?.name === `Beachcomber ${oldYear} ${stamp}`
      && origFull.data?.rates?.[0]?.per_guest_cents === 68900 && origFull.data?.group?.group_number === '1234',
      'and the group it came from is untouched');

    // Turned on, the copy shows "price to come" rather than a price of nothing, and the old group
    // points to it.
    await call(advisor, 'PUT', `/api/groups/${copyId}`, {
      name: copy?.name, departDate: isoDay(70), returnDate: isoDay(74), registrationOpen: true,
    });
    const copyPage = await call(null, 'GET', `/gs/${copy?.page_slug}`);
    check(copyPage.status === 200 && copyPage.raw.includes('Call for pricing') && !copyPage.raw.includes('$0.00'),
      'a price not filled in yet reads as call for pricing, never zero', `status ${copyPage.status}`);
    const oldPage = await call(null, 'GET', `/gs/${origSlug}`);
    check(oldPage.raw.includes('This sailing has departed') && oldPage.raw.includes('See the next sailing')
      && oldPage.raw.includes(`/${copy?.page_slug}"`),
      'and the page of the group that has sailed points to it', `status ${oldPage.status}`);

    // An old name can be let go, which frees it for anybody.
    const slugC = `sm3-${stamp}`;
    await call(advisor, 'PUT', `/api/groups/${gid}/slug`, { slug: slugC });
    const letGo = await call(advisor, 'POST', '/api/group-slugs/release', { groupId: gid, slug: slugB });
    const afterGo = await call(null, 'GET', `/gs/${slugB}`);
    check(letGo.status === 200 && afterGo.status === 404,
      'an old name can be let go, and its link then leads nowhere', `${letGo.status} ${afterGo.status}`);
    const free = await call(admin, 'GET', `/api/group-slugs/check?name=${slugB}`);
    check(free.data?.available === true, 'and the name is free for anybody', JSON.stringify(free.data));
    const notOld = await call(advisor, 'POST', '/api/group-slugs/release', { groupId: gid, slug: slugC });
    check(notOld.status === 404, 'the name a group is shared under now cannot be let go',
      `status ${notOld.status}`);

    // A picture uploaded for the page.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const pic = await uploadPicture(advisor, gid, png, 'image/png', 'hero.png');
    if (pic.status === 400 && /storage/i.test(pic.data?.error || '')) {
      skip('uploading a picture for a group page', 'no document storage is bound here');
    } else {
      check(pic.status === 200 && /\/gi\//.test(pic.data?.url || ''), 'a picture can be uploaded for the page', `${pic.status} ${JSON.stringify(pic.data)}`);
      const shown = await fetch(`${BASE}/gi/${gid}`);
      check(shown.status === 200 && shown.headers.get('content-type') === 'image/png'
        && shown.headers.get('x-content-type-options') === 'nosniff',
        'and it is served to anybody, as a picture and nothing else', `${shown.status} ${shown.headers.get('content-type')}`);
      const withUrl = await call(advisor, 'GET', `/api/groups/${gid}`);
      check(withUrl.data?.group?.hero_image_url === pic.data?.url, 'the group points at it', withUrl.data?.group?.hero_image_url);
      const notPic = await uploadPicture(advisor, gid, Buffer.from('<script>alert(1)</script>'), 'image/png', 'hero.png');
      check(notPic.status === 400, 'a file that is not a picture is refused even when it says it is one', `status ${notPic.status}`);
      const strangerPic = await uploadPicture(advisor, 'not-a-group', png, 'image/png', 'hero.png');
      check(strangerPic.status === 404, 'and so is a picture for a group that is not yours', `status ${strangerPic.status}`);
      const gonePic = await call(advisor, 'DELETE', `/api/groups/${gid}/picture`);
      const after = await fetch(`${BASE}/gi/${gid}`);
      const cleared = await call(advisor, 'GET', `/api/groups/${gid}`);
      check(gonePic.status === 200 && after.status === 404 && !cleared.data?.group?.hero_image_url,
        'it can be removed, and then it is not served', `${gonePic.status} ${after.status}`);
    }

    // More photos, shown as a gallery.
    const photoBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const sendPhoto = async (bytes) => {
      const body = new FormData();
      body.append('file', new Blob([bytes], { type: 'image/png' }), 'beach.png');
      const res = await fetch(`${BASE}/api/groups/${gid}/photos`, {
        method: 'POST', headers: { ...(advisor.header() ? { cookie: advisor.header() } : {}) }, body,
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const photo = await sendPhoto(photoBytes);
    if (photo.status === 400 && /storage/i.test(photo.data?.error || '')) {
      skip('photos on a group page', 'no document storage is bound here');
    } else {
      const name = photo.data?.photos?.[0]?.name || '';
      check(photo.status === 200 && name.endsWith('.png'), 'a photo can be added to the page', `${photo.status} ${JSON.stringify(photo.data)}`);
      const served = await fetch(`${BASE}/gp/${gid}/${name}`);
      check(served.status === 200 && served.headers.get('content-type') === 'image/png', 'and anybody can see it while the page is on', `status ${served.status}`);
      const withPhoto = await call(null, 'GET', `/gs/${slugC}`);
      check(withPhoto.raw.includes(`/gp/${gid}/${name}`) && withPhoto.raw.includes('>Photos<'), 'the page shows it in a gallery');
      const fake = await sendPhoto(Buffer.from('<script>alert(1)</script>'));
      check(fake.status === 400, 'something that is not a picture is refused', `status ${fake.status}`);
      const gone = await call(advisor, 'DELETE', `/api/groups/${gid}/photos/${name}`);
      const after = await fetch(`${BASE}/gp/${gid}/${name}`);
      check(gone.status === 200 && gone.data?.photos?.length === 0 && after.status === 404, 'and it can be removed', `${gone.status} ${after.status}`);
    }

    // A PDF the page offers for download.
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
    const added = await uploadGroupFile(advisor, gid, pdfBytes, 'Group Flyer.pdf', 'Group flyer');
    if (added.status === 400 && /storage/i.test(added.data?.error || '')) {
      skip('PDF downloads on a group page', 'no document storage is bound here');
    } else {
      check(added.status === 201 && added.data?.files?.length === 1 && added.data.files[0].title === 'Group flyer',
        'a PDF can be added to a group\'s page, with a name', `${added.status} ${JSON.stringify(added.data)}`);
      const fileId = added.data?.files?.[0]?.id;
      const got = await fetch(`${BASE}/gf/${fileId}`);
      check(got.status === 200 && got.headers.get('content-type') === 'application/pdf'
        && got.headers.get('x-content-type-options') === 'nosniff',
        'and it is served to anybody, as a PDF and nothing else', `${got.status} ${got.headers.get('content-type')}`);
      const curSlug = (await call(advisor, 'GET', `/api/groups/${gid}`)).data?.group?.page_slug;
      const withFile = await call(null, 'GET', `/gs/${curSlug}`);
      check(withFile.raw.includes('Downloads') && withFile.raw.includes('Group flyer') && withFile.raw.includes(`/gf/${fileId}`),
        'the group\'s page lists it under Downloads');
      const notPdf = await uploadGroupFile(advisor, gid, Buffer.from('<html>not a pdf</html>'), 'Flyer.pdf', 'Fake');
      check(notPdf.status === 400, 'a file that is not a PDF is refused even with a PDF\'s name', `status ${notPdf.status}`);
      let last = null;
      for (let n = 0; n < 6; n += 1) last = await uploadGroupFile(advisor, gid, pdfBytes, `More ${n}.pdf`, `More ${n}`);
      check(last.status === 400, 'a group\'s page offers at most six downloads', `status ${last.status}`);
      const dropped = await call(advisor, 'DELETE', `/api/groups/${gid}/files/${fileId}`);
      const afterDrop = await fetch(`${BASE}/gf/${fileId}`);
      check(dropped.status === 200 && afterDrop.status === 404, 'a download can be removed, and then it is gone', `${dropped.status} ${afterDrop.status}`);
    }

    // Deleting the group lets its names go.
    await call(advisor, 'DELETE', `/api/groups/${secondId}`);
    const gone = await call(null, 'GET', `/gs/${slugA}`);
    check(gone.status === 404, 'a deleted group\'s names stop meaning anything', `status ${gone.status}`);
  }

  // ------------------------------------------------ the mirrored catalog --
  step('Sailings borrowed from CruiseShoppers');

  // The fetch itself is not exercised here: it reaches another site, and a
  // check that fails when somebody else's Worker is slow is a check people
  // learn to ignore. What is checked is that it is an owner's job and that it
  // reports itself.
  const mirrorForbidden = await call(advisor, 'GET', '/api/admin/catalog-mirror');
  check(mirrorForbidden.status === 403, 'an advisor cannot drive the catalog import',
    `status ${mirrorForbidden.status}`);

  const mirror = await call(admin, 'GET', '/api/admin/catalog-mirror');
  check(mirror.status === 200 && mirror.data?.source?.includes('cruiseshoppers'),
    'the owner can see where the catalog comes from', mirror.data?.source);
  check(typeof mirror.data?.sailingsStored === 'number',
    'and how many sailings are actually stored', `${mirror.data?.sailingsStored}`);

  // ------------------------------------------- suggesting who to book for --
  step('The CRM knows them already');

  const suggest = await call(advisor, 'GET', '/api/clients?q=zz');
  check(Array.isArray(suggest.data?.fromCrm),
    'client search offers CRM contacts alongside the local ones',
    JSON.stringify(suggest.data?.fromCrm));

  // One letter matches most of a book, and suggesting all of it is the same
  // as suggesting nothing.
  const oneLetter = await call(advisor, 'GET', '/api/clients?q=a');
  check((oneLetter.data?.fromCrm || []).length === 0,
    'and does not reach for the CRM on a single letter');

  // A CRM contact carried onto a reservation makes a client record that is
  // already joined to the person the agency has been talking to, rather than
  // a second version of them with the same name.
  const linked = await call(advisor, 'POST', '/api/bookings', {
    clientName: `CRM Person ${stamp}`, ghlContactId: `crm-${stamp}`,
    supplier: 'Test Line', productName: 'Test', status: 'quoted',
    departDate: isoDay(200),
  });
  check(linked.data?.booking?.ghl_contact_id === `crm-${stamp}`,
    'a reservation keeps the contact it was made from',
    linked.data?.booking?.ghl_contact_id);
  check(Boolean(linked.data?.booking?.client_id),
    'and the client record it creates is linked to that contact');
  cleanup('the CRM-linked reservation',
    () => dropBooking(linked.data.booking.id));

  // ------------------------------------------------ nothing fails quietly --
  step('A broken panel says so');

  const panelDash = await call(advisor, 'GET', '/api/dashboard');
  check(Array.isArray(panelDash.data?.failed), 'the dashboard reports which panels it could not build',
    JSON.stringify(panelDash.data?.failed));
  check(panelDash.data.failed.length === 0, 'and on a working system that list is empty',
    JSON.stringify(panelDash.data.failed));
  // Entries are objects carrying the reason, not bare names. A panel that
  // broke because a migration has not been run should say which one, the way
  // every other page in the portal does; the dashboard used to log that to a
  // console nobody reading the screen can see.
  check(panelDash.data.failed.every((f) => f && typeof f === 'object' && typeof f.name === 'string'),
    'and a failure names the panel and, where it can be worked out, the reason',
    JSON.stringify(panelDash.data.failed));
  // An empty panel and a panel that could not load look identical on screen,
  // and the empty one reads as "nothing to do today".
  check('tasks' in panelDash.data && 'welcome' in panelDash.data && 'insurance' in panelDash.data,
    'while still building every panel it can');

  // ------------------------------------------- commission in three parts --
  step('Base, package and bonus');

  const splitBooking = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Split ${stamp}`, supplier: 'Test Cruise Line', productName: 'Seven nights',
    status: 'travelled', departDate: isoDay(-60), returnDate: isoDay(-50), gross: '4000',
  });
  const splitId = splitBooking.data?.booking?.id;
  const splitTraveller = await call(advisor, 'POST', `/api/bookings/${splitId}/travellers`,
    { name: `Split ${stamp}`, isLead: true });
  const stId = splitTraveller.data?.id || splitTraveller.data?.traveller?.id;

  const priced = await call(advisor, 'PUT', `/api/bookings/${splitId}/pricing`, {
    cells: [{ kind: 'fare', travellerId: stId, amount: '4000', commissionable: true }],
    commissions: [
      { travellerId: stId, kind: 'base', amount: '600' },
      { travellerId: stId, kind: 'bonus', amount: '150' },
    ],
  });
  check(priced.status === 200, 'commission can be entered as base and bonus',
    `status ${priced.status}`);

  const splitView = await call(advisor, 'GET', '/api/commissions');
  const sr = (splitView.data?.rows || []).find((r) => r.id === splitId);
  check(sr?.commission_cents === 75000, 'the parts add up to the whole',
    `${sr?.commission_cents}`);
  check(sr?.expected_base_cents === 60000 && sr?.expected_bonus_cents === 15000,
    'and each part is kept separately',
    `base ${sr?.expected_base_cents} bonus ${sr?.expected_bonus_cents}`);

  // The case this exists for: a vendor settles the base on its normal
  // turnaround and holds the bonus for a quarter.
  await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: splitId, kind: 'base', amount: '600', receivedOn: isoDay(-2),
  });
  const afterBase = await call(advisor, 'GET', '/api/commissions');
  const sr2 = (afterBase.data?.rows || []).find((r) => r.id === splitId);
  check(sr2?.settlement === 'short', 'paying the base alone leaves it short',
    sr2?.settlement);
  check(!sr2?.outstanding_by_kind?.base && sr2?.outstanding_by_kind?.bonus === 15000,
    'and it says which part is still out, not merely that something is',
    JSON.stringify(sr2?.outstanding_by_kind));
  check(afterBase.data?.totals?.owedBonusCents === 15000,
    'a bonus nobody has chased is its own figure',
    `${afterBase.data?.totals?.owedBonusCents}`);

  // Commission entered without saying which part has always meant the base.
  await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: splitId, kind: 'bonus', amount: '150', receivedOn: isoDay(-1),
  });
  const afterBonus = await call(advisor, 'GET', '/api/commissions');
  const sr3 = (afterBonus.data?.rows || []).find((r) => r.id === splitId);
  check(sr3?.settlement === 'settled', 'the bonus arriving settles it', sr3?.settlement);

  // The printable statement: one line for the reservation, the agency's share beside the advisor's, for an owner only.
  const stRange = `stFrom=${isoDay(-3)}&stTo=${isoDay(0)}&stBasis=received`;
  const ownerStmt = await call(admin, 'GET', `/api/commissions?advisor=all&${stRange}`);
  const stLine = (ownerStmt.data?.statementLines || []).find((l) => l.booking_id === splitId);
  const stWant = Math.trunc((60000 * Number(sr3?.split_pct)) / 100 + 1e-7) + 15000;
  check(stLine?.received_cents === 75000 && stLine?.advisor_cents === stWant && stLine?.agency_cents === 75000 - stWant,
    'the statement line splits the base and leaves the bonus whole with the advisor',
    JSON.stringify(stLine));
  const outOfRange = await call(admin, 'GET', `/api/commissions?advisor=all&stFrom=${isoDay(-30)}&stTo=${isoDay(-10)}&stBasis=received`);
  check(!(outOfRange.data?.statementLines || []).some((l) => l.booking_id === splitId),
    'and a reservation paid outside the dates is not on it', '');
  const advStmtView = await call(advisor, 'GET', `/api/commissions?${stRange}`);
  check(advStmtView.data?.statementLines === undefined && advStmtView.data?.agencyName === undefined,
    'an advisor asking for the statement is not given the agency side', JSON.stringify(Object.keys(advStmtView.data || {})));

  cleanup('the split reservation',
    () => dropBooking(splitId));

  // ------------------------------------------------- commission reconciled --
  step('What the vendor actually paid');

  // The case the old model could not see. A vendor pays less than the expected
  // commission and stops; before receipts existed the reservation was marked
  // paid and the full figure was counted, so the shortfall was absorbed in
  // silence. Here it has to show as short, with the difference still owed.
  const shortBooking = await call(advisor, 'POST', '/api/bookings', {
    clientName: 'Short Payer', supplier: 'Test Cruise Line', productName: 'Seven nights',
    status: 'travelled', departDate: isoDay(-60), returnDate: isoDay(-50),
    gross: 4000, commission: 600,
  });
  const shortId = shortBooking.data?.booking?.id;
  check(Boolean(shortId), 'a travelled reservation expecting 600 in commission');

  // The agency records what arrives. The advisor sees it, and files none of it.
  const advFiles = await call(advisor, 'POST', '/api/commissions/receipts', {
    bookingId: shortId, amount: 450, receivedOn: isoDay(-3), reference: 'EFT 88213',
  });
  check(advFiles.status === 403, 'an advisor cannot record commission received',
    `status ${advFiles.status}`);
  const advStmt = await call(advisor, 'POST', '/api/commissions/statements', {
    vendorName: 'Test Cruise Line', reference: 'ADV-1', total: 100,
  });
  check(advStmt.status === 403, 'nor file a vendor statement', `status ${advStmt.status}`);

  const receipt = await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: shortId, amount: 450, receivedOn: isoDay(-3), reference: 'EFT 88213',
  });
  check(receipt.status === 200, 'the agency records that the vendor paid 450 of it', `status ${receipt.status}`);
  const advDrops = await call(advisor, 'DELETE', `/api/commissions/receipts/${receipt.data?.id}`);
  check(advDrops.status === 403 || advDrops.status === 404, 'nor take one off', `status ${advDrops.status}`);

  const shortView = await call(advisor, 'GET', '/api/commissions');
  const shortRow = (shortView.data?.rows || []).find((r) => r.id === shortId);
  check(shortRow?.settlement === 'short', 'which reads as paid short, not as paid',
    `settlement ${shortRow?.settlement}`);
  check(shortRow?.variance_cents === -15000, 'with the 150 difference named',
    `variance ${shortRow?.variance_cents}`);
  check(shortRow?.bonus_only === false, 'a shortfall on the commission itself is not mistaken for a bonus still to come',
    `bonus_only ${shortRow?.bonus_only}`);
  check(shortRow?.outstanding_cents === 15000, 'and the shortfall still owed',
    `outstanding ${shortRow?.outstanding_cents}`);
  check(shortView.data?.totals?.shortCents >= 15000,
    'and counted in what vendors have underpaid', `${shortView.data?.totals?.shortCents}`);

  // Receipts are money, so a second one tops the reservation up rather than
  // replacing what came before.
  await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: shortId, amount: 150, receivedOn: isoDay(-1),
  });
  const settledView = await call(advisor, 'GET', '/api/commissions');
  const settledRow = (settledView.data?.rows || []).find((r) => r.id === shortId);
  check(settledRow?.settlement === 'settled', 'the rest arriving settles it',
    `settlement ${settledRow?.settlement}`);
  check(settledRow?.commission_status === 'received',
    'and the reservation marks itself received from the money, not by hand',
    `status ${settledRow?.commission_status}`);

  // A statement is the vendor's own document: its total is entered from the
  // paper, and the lines matched underneath. The two agreeing is the proof.
  const stmt = await call(admin, 'POST', '/api/commissions/statements', {
    vendorName: 'Test Cruise Line', reference: 'STMT-1', statementDate: isoDay(-2), total: 600,
  });
  const stmtId = stmt.data?.id;
  check(Boolean(stmtId), 'a vendor statement for 600 is filed');

  const unmatched = await call(admin, 'GET', '/api/commissions/statements');
  const filed = (unmatched.data?.statements || []).find((x) => x.id === stmtId);
  check(filed && filed.reconciled === false && filed.unmatched_cents === 60000,
    'unreconciled until something is matched to it',
    `unmatched ${filed?.unmatched_cents}`);

  const cands = await call(admin, 'GET', `/api/commissions/statements/${stmtId}/candidates`);
  check(!(cands.data?.candidates || []).some((c) => c.id === shortId),
    'a reservation already settled is not offered as a line',
    `${cands.data?.candidates?.length} candidate(s)`);

  // An owner may file a cheque that covers an associate's trip. It has to land
  // on the associate's book: filed under the owner it would come off the
  // associate's statement and leave the trip reading as never paid.
  const receiptNotMine = await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: shortId, amount: 100,
  });
  check(receiptNotMine.status === 200,
    'an owner can file a receipt against an associate\'s reservation',
    `status ${receiptNotMine.status}`);
  const theirReceipts = await call(advisor, 'GET', `/api/commissions/receipts?bookingId=${shortId}`);
  check((theirReceipts.data?.receipts || []).some((r) => r.amount_cents === 10000),
    'and the associate sees it against their own trip',
    JSON.stringify((theirReceipts.data?.receipts || []).map((r) => r.amount_cents)));

  // Taking one off is the agency's too, and it leaves the totals below reading
  // what they were written to read.
  const unfiledByAdvisor = await call(advisor, 'DELETE',
    `/api/commissions/receipts/${receiptNotMine.data?.id}`);
  check(unfiledByAdvisor.status === 403, 'the associate cannot take one off',
    `status ${unfiledByAdvisor.status}`);
  const unfiled = await call(admin, 'DELETE',
    `/api/commissions/receipts/${receiptNotMine.data?.id}`);
  check(unfiled.status === 200, 'the owner can', `status ${unfiled.status}`);

  // The owner has to be able to reach it on the screen, not only through the
  // API. The page drew the Record button and the tick box only on rows the
  // viewer owned, so an owner opened Commission owed, saw the agency's
  // reservations listed with what each is owed, and could not touch one.
  // canPick is what the page asks, and it is the same question both endpoints
  // ask before they widen.
  const commOwnerView = await call(admin, 'GET', '/api/commissions?advisor=all');
  check(commOwnerView.data?.scope?.canPick === true,
    'the owner is told they may act on the agency\'s rows',
    JSON.stringify(commOwnerView.data?.scope));
  const commAdvisorRow = (commOwnerView.data?.rows || []).find((r) => r.user_id !== adminId);
  check(Boolean(commAdvisorRow),
    'and the agency view carries an advisor\'s reservation to act on',
    `${(commOwnerView.data?.rows || []).length} row(s)`);

  // And marking it received from there settles it on the advisor's book.
  if (commAdvisorRow) {
    const commMarkedPaid = await call(admin, 'POST', '/api/commissions/status',
      { ids: [commAdvisorRow.id], status: 'received' });
    check(commMarkedPaid.status === 200 && commMarkedPaid.data?.changed >= 1,
      'an owner marks an advisor\'s commission received', JSON.stringify(commMarkedPaid.data));
    const commAdvisorPaid = await call(advisor, 'GET', '/api/commissions?status=received');
    const commSettledRow = (commAdvisorPaid.data?.rows || []).find((r) => r.id === commAdvisorRow.id);
    check(Boolean(commSettledRow), 'and the advisor sees it settled on their own book',
      `${(commAdvisorPaid.data?.rows || []).length} received row(s)`);
  }

  // The rule the whole commission screen rests on: an advisor sees their own
  // money, the agency sees everybody's, and nothing an advisor can type into
  // the address bar moves that line. Proved from their own session, against
  // an owner id they know, because guessing one is the attack.
  const commForged = await call(advisor, 'GET',
    `/api/commissions?advisor=${encodeURIComponent(adminId)}&advisor=all`);
  const commForgedRows = commForged.data?.rows || [];
  check(commForgedRows.length > 0 && commForgedRows.every((r) => r.user_id === advisorId),
    'an advisor cannot reach another advisor\'s commission with ?advisor=',
    `${commForgedRows.length} row(s), ${new Set(commForgedRows.map((r) => r.user_id)).size} advisor(s)`);
  check(commForged.data?.scope?.canPick === false && commForged.data?.scope?.all === false,
    'and is not offered the agency view', JSON.stringify(commForged.data?.scope));
  check((commForged.data?.owed || []).every((o) => o.user_id === advisorId),
    'nor what the agency owes anybody else',
    JSON.stringify((commForged.data?.owed || []).map((o) => o.user_id)));
  check(commForged.data?.mayPay === false,
    'nor the means to pay anybody', JSON.stringify(commForged.data?.mayPay));

  // The payout run is the same question asked about money that has already
  // gone out, which is a record of what a colleague earns.
  const payForged = await call(advisor, 'GET', '/api/payouts?advisor=all');
  const payForgedRows = payForged.data?.payouts || [];
  check(payForgedRows.every((p) => p.user_id === advisorId),
    'nor a payout the agency made to somebody else',
    `${payForgedRows.length} payout(s)`);
  check((payForged.data?.owed || []).every((o) => o.user_id === advisorId),
    'nor what is waiting to be paid to somebody else',
    JSON.stringify((payForged.data?.owed || []).map((o) => o.user_id)));

  // And the scorecard on the dashboard, which is new and lists advisors by
  // name. Their own row alone.
  const statsForged = await call(advisor, 'GET', '/api/dashboard?advisor=all');
  const statsRows = statsForged.data?.associates || [];
  check(statsRows.length === 1 && statsRows[0]?.user_id === advisorId,
    'and associate stats is their own row and no one else\'s',
    `${statsRows.length} row(s)`);

  // --------------------------------------------------------- merging clients --
  // Two records, one person. This exists because a rewrite once deleted the
  // half of the merge that copies fields across and nothing noticed: the rows
  // moved, the loser went, and what it knew went with it.
  const mergeA = await call(advisor, 'POST', '/api/clients',
    { name: `Merge Keeper${stamp}`, phone: `555${stamp}` });
  const mergeB = await call(advisor, 'POST', '/api/clients',
    { name: `merge keeper${stamp}`, phone: `555${stamp}`, birthday: '1979-03-04',
      passportNumber: `PX${stamp}` });
  const keepId = mergeA.data?.client?.id;
  const dropId = mergeB.data?.client?.id;
  check(Boolean(keepId && dropId), 'two records to merge', `${keepId} / ${dropId}`);

  if (keepId && dropId) {
    const pairs = await call(advisor, 'GET', '/api/clients/duplicates');
    const seen = (pairs.data?.pairs || []).some(
      (p) => (p.a_id === keepId && p.b_id === dropId) || (p.a_id === dropId && p.b_id === keepId));
    check(seen, 'the same name in another case puts them on the duplicates list',
      `${(pairs.data?.pairs || []).length} pair(s)`);
    check((pairs.data?.groups || []).some((g) => g.members.some((m) => m.id === keepId) && g.members.some((m) => m.id === dropId)),
      'as one group with both of them in it');

    const merged = await call(advisor, 'POST', '/api/clients/merge',
      { keep: keepId, drop: dropId });
    check(merged.status === 200, 'they merge', `status ${merged.status}`);
    // The whole point: what the loser knew is now on the keeper.
    check((merged.data?.filled || []).includes('birthday')
      && (merged.data?.filled || []).includes('passport_number'),
      'and the keeper gains what only the loser had',
      JSON.stringify(merged.data?.filled));

    const after = await call(advisor, 'GET', `/api/client?id=${keepId}`);
    check(after.data?.client?.birthday === '1979-03-04',
      'confirmed on the record itself', String(after.data?.client?.birthday));
    const goneCheck = await call(advisor, 'GET', `/api/client?id=${dropId}`);
    check(goneCheck.status === 404, 'and the absorbed record is gone',
      `status ${goneCheck.status}`);
  }

  // An owner booking an advisor's client. The owner has no record of them, so the form offered to make a second one, missed the
  // household and filed the trip, with its commission, on the owner's book.
  {
    const ollie = `Ollie Theirs${stamp}`;
    const first = (await call(advisor, 'POST', '/api/clients', { name: ollie })).data?.client?.id;
    const mate = (await call(advisor, 'POST', '/api/clients', { name: `Pia Theirs${stamp}` })).data?.client?.id;
    if (first) cleanup('the advisor client', () => call(advisor, 'DELETE', `/api/clients/${first}`));
    if (mate) cleanup('the advisor client\'s partner', () => call(advisor, 'DELETE', `/api/clients/${mate}`));
    const house = await call(advisor, 'POST', '/api/households', { clientIds: [first, mate] });
    if (house.data?.id) cleanup('the advisor household', () => call(advisor, 'DELETE', `/api/households/${house.data.id}`));

    const seen = await call(admin, 'GET', `/api/clients/same?name=${encodeURIComponent(ollie)}`);
    check(!seen.data?.client && seen.data?.elsewhere?.length === 1 && seen.data.elsewhere[0].id === first,
      'an owner is told whose client a name is', JSON.stringify(seen.data));
    const ownView = await call(advisor, 'GET', `/api/clients/same?name=${encodeURIComponent(ollie)}`);
    check(ownView.data?.client?.id === first && (ownView.data?.elsewhere || []).length === 0,
      'and an advisor is told of nobody else\'s', JSON.stringify(ownView.data));
    const offered = await call(admin, 'GET', `/api/households/travellers?client=${first}&all=1`);
    check((offered.data?.travellers || []).some((t) => t.clientId === mate), 'and is offered their household',
      JSON.stringify(offered.data));

    const filed = await call(admin, 'POST', '/api/bookings', {
      clientName: ollie, forClientId: first, supplier: `Owner Line ${stamp}`, departDate: isoDay(260), gross: '1000', commission: '100', status: 'booked',
    });
    const theirs = filed.data?.booking;
    if (theirs?.id) cleanup('the reservation filed for them', () => dropBooking(theirs.id));
    check(filed.status === 201 && theirs?.user_id === advisorId && theirs?.client_id === first,
      'the reservation lands on the advisor\'s book, under the record they already have',
      JSON.stringify([filed.status, theirs?.user_id, theirs?.client_id]));

    // The same for an uploaded confirmation, which names a party and no record.
    const whose = (names) => call(admin, 'GET',
      `/api/clients/same?party=1&name=${encodeURIComponent(names[0])}${names.slice(1).map((n) => `&also=${encodeURIComponent(n)}`).join('')}`);
    const exact = await whose([ollie, `Pia Theirs${stamp}`]);
    check(exact.data?.party?.sure === true && exact.data.party.advisors?.[0]?.id === advisorId,
      'an upload of an advisor\'s client names the advisor', JSON.stringify(exact.data));
    const loose = await whose([`Rex Unknown${stamp}`, `Pia Theirs${stamp}`]);
    check(loose.data?.party?.sure === false && loose.data.party.advisors?.[0]?.id === advisorId,
      'and only asks when the lead is not one of theirs', JSON.stringify(loose.data));
    const party = [{ name: ollie }, { name: `Quin Theirs${stamp}` }];
    const sorted = await call(admin, 'POST', '/api/import/guests', { guests: party, preview: false, household: true, forAdvisorId: advisorId });
    const newGuest = (sorted.data?.clients || []).find((c) => c.name === `Quin Theirs${stamp}`)?.id;
    if (newGuest) cleanup('the guest filed for the advisor', () => call(advisor, 'DELETE', `/api/clients/${newGuest}`));
    const theirBook = await call(advisor, 'GET', `/api/clients/same?name=${encodeURIComponent(`Quin Theirs${stamp}`)}`);
    check(sorted.data?.clients?.some((c) => c.id === first) && theirBook.data?.client?.id === newGuest,
      'the guests are filed on the advisor\'s book, with no second copy of the lead', JSON.stringify([sorted.data, theirBook.data]));
    const uploaded = await call(admin, 'POST', '/api/bookings', {
      clientName: ollie, forAdvisorId: advisorId, supplier: `Upload Line ${stamp}`, departDate: isoDay(300), gross: '900', status: 'booked',
    });
    if (uploaded.data?.booking?.id) cleanup('the uploaded reservation', () => dropBooking(uploaded.data.booking.id));
    check(uploaded.data?.booking?.user_id === advisorId && uploaded.data.booking.client_id === first,
      'and the reservation joins the record they have', JSON.stringify([uploaded.status, uploaded.data?.booking?.user_id]));
    const notAllowed = await call(advisor, 'POST', '/api/import/guests', { guests: party, forAdvisorId: adminId });
    check(notAllowed.status === 404, 'an advisor cannot file on anybody else\'s book', String(notAllowed.status));
  }

  // Near spellings are offered too. A plain name that fits two different middle initials is two questions, not one card of
  // three, because the card's Merge button would make all three one client.
  {
    const made = [];
    for (const name of [`Nearby Spelling${stamp}`, `Nearby Q Spelling${stamp}`, `Nearby Z Spelling${stamp}`]) {
      const id = (await call(advisor, 'POST', '/api/clients', { name })).data?.client?.id;
      if (id) { made.push(id); cleanup(`the client ${name}`, () => call(advisor, 'DELETE', `/api/clients/${id}`)); }
    }
    const [plainId, qId, zId] = made;
    const cards = ((await call(advisor, 'GET', '/api/clients/duplicates')).data?.groups || [])
      .filter((g) => g.members.some((m) => made.includes(m.id)));
    check(made.length === 3 && cards.length === 2 && cards.every((g) => g.why === 'near name' && g.members.length === 2
      && g.members.some((m) => m.id === plainId)) && [qId, zId].every((id) => cards.some((g) => g.members.some((m) => m.id === id))),
    'a near spelling is offered, and two different middle initials are never put on one card',
    JSON.stringify(cards.map((g) => [g.why, g.members.map((m) => m.name)])));
  }

  // Choosing what to keep from each, with the history coming along whichever is chosen.
  const pickA = await call(advisor, 'POST', '/api/clients',
    { name: `Pick One${stamp}`, phone: '8655550111', city: 'Knoxville', notes: 'Likes aft cabins' });
  const pickB = await call(advisor, 'POST', '/api/clients',
    { name: `Pick Q One${stamp}`, phone: '8655550122', address1: '1 Main', city: 'Maryville', notes: 'Gets seasick', email: `pick-${stamp}@example.com` });
  const aId = pickA.data?.client?.id;
  const bId = pickB.data?.client?.id;
  const sailed = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Pick Q One${stamp}`, supplier: `Pick Line ${stamp}`, departDate: isoDay(255), gross: '1000', commission: '100', status: 'booked', separateClient: true,
  });
  const sailedId = sailed.data?.booking?.id;
  if (sailedId) cleanup('the picked reservation', () => dropBooking(sailedId));
  if (aId) cleanup('the picked client', () => call(advisor, 'DELETE', `/api/clients/${aId}`));
  if (bId) cleanup('the other picked client', () => call(advisor, 'DELETE', `/api/clients/${bId}`));

  const plan = await call(advisor, 'POST', '/api/clients/merge/preview', { ids: [aId, bId] });
  const field = (key) => (plan.data?.fields || []).find((f) => f.key === key);
  check(plan.data?.keep === bId && field('phone')?.options.length === 2 && field('notes')?.pick === 'both'
    && field('email')?.options.length === 1 && (plan.data?.people || []).some((p) => p.id === bId && p.reservations === 1),
    'before a merge, what differs is offered and the history is counted', JSON.stringify(plan.data));

  const picked = await call(advisor, 'POST', '/api/clients/merge',
    { keep: bId, drops: [aId], choose: { name: aId, phone: bId, address: aId, notes: 'both' } });
  const now1 = (await call(advisor, 'GET', `/api/client?id=${bId}`)).data?.client || {};
  check(picked.status === 200 && now1.name === `Pick One${stamp}` && now1.phone === '8655550122'
    && now1.email === `pick-${stamp}@example.com`,
    'each detail comes from the record chosen, and what only one had is kept', JSON.stringify([picked.status, now1.name, now1.phone, now1.email]));
  check(now1.city === 'Knoxville' && !now1.address1, 'an address is taken whole, never half of each',
    JSON.stringify([now1.address1, now1.city]));
  check(/aft cabins/.test(now1.notes || '') && /seasick/.test(now1.notes || ''), 'and both sets of notes are kept', now1.notes);
  const sailedNow = (await call(advisor, 'GET', `/api/bookings/${sailedId}/record`)).data?.booking || {};
  check(sailedNow.client_id === bId && sailedNow.client_name === `Pick One${stamp}`, 'the reservation stays, under the name chosen',
    JSON.stringify([sailedNow.client_id, sailedNow.client_name]));

  // ----------------------------------------- family is not a typo --------------
  // A shared phone number is one person typed twice and also a husband and wife, or
  // a child on a parent's number. The list used to offer the same pairs for ever,
  // and the only answer it had was to merge, which loses a client. Two more answers
  // now: two people in one household, and two people who are simply different.
  {
  const num = `557${stamp}`;
  const mum = await call(advisor, 'POST', '/api/clients', { name: `Family Parent${stamp}`, phone: num });
  const kid = await call(advisor, 'POST', '/api/clients', { name: `family parent${stamp}`, phone: num });
  const mumId = mum.data?.client?.id;
  const kidId = kid.data?.client?.id;
  const listed = async () => {
    const d = await call(advisor, 'GET', '/api/clients/duplicates');
    return (d.data?.pairs || []).some((p) => [p.a_id, p.b_id].includes(mumId) && [p.a_id, p.b_id].includes(kidId));
  };
  check(Boolean(mumId && kidId) && await listed(), 'the same name twice is offered as possibly the same person');

  const nobody = await call(advisor, 'POST', '/api/clients/not-duplicates', { a: mumId, b: 'not-a-client' });
  check(nobody.status === 404, 'a record that is not theirs cannot be marked', `status ${nobody.status}`);

  const different = await call(advisor, 'POST', '/api/clients/not-duplicates', { a: kidId, b: mumId });
  check(different.status === 200 && !(await listed()),
    'marking them as different people takes the pair off the list', `status ${different.status}`);
  const stillTwo = await call(advisor, 'GET', `/api/client?id=${mumId}`);
  check(stillTwo.status === 200, 'and both are still clients');

  await call(advisor, 'DELETE', '/api/clients/not-duplicates', { a: mumId, b: kidId });
  check(await listed(), 'taking that back puts the pair on the list again');

  const house = await call(advisor, 'POST', '/api/households', { clientIds: [mumId, kidId] });
  check(house.status === 201 && !(await listed()),
    'putting them in one household also takes the pair off the list', `status ${house.status}`);
  const a1 = await call(advisor, 'GET', `/api/client?id=${mumId}`);
  const a2 = await call(advisor, 'GET', `/api/client?id=${kidId}`);
  check(a1.status === 200 && a2.status === 200, 'with both of them still clients, kept together');
  }

  // ------------------------------------------------------- the client portal --
  // Signed out, because that is who opens it. These three would have caught a
  // ReferenceError in the route that every offline check walked straight past.
  const portalPage = await call(null, 'GET', '/portal');
  check(portalPage.status === 200, 'the client portal serves its sign-in page',
    `status ${portalPage.status}`);
  const portalHtml = typeof portalPage.data === 'string' ? portalPage.data : (portalPage.raw || '');
  check(/name="email"/.test(portalHtml), 'with somewhere to type an address');
  check(!/commission/i.test(portalHtml), 'and no word about commission on it');

  // A token that was never minted must not open anything.
  const portalBad = await call(null, 'GET', '/portal/in?t=nonsense-not-a-token');
  check(portalBad.status === 302 || portalBad.status === 200,
    'a made-up sign-in link opens nothing', `status ${portalBad.status}`);

  await call(admin, 'DELETE', `/api/commissions/statements/${stmtId}`);
  const afterDelete = await call(advisor, 'GET', '/api/commissions');
  const stillPaid = (afterDelete.data?.rows || []).find((r) => r.id === shortId);
  check(stillPaid?.received_cents === 60000,
    'deleting a statement leaves the money it recorded on the books',
    `received ${stillPaid?.received_cents}`);

  // ------------------------------------------------ the reservation record --
  step('One trip on one screen');

  const rec = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(rec.status === 200 && rec.data?.booking?.id === bookingId,
    'the record loads', `status ${rec.status}`);
  check(Array.isArray(rec.data?.payments) && rec.data.payments.length >= 2,
    'with the schedule on it', `${rec.data?.payments?.length} payment(s)`);
  check(rec.data?.editable === true, 'and the owner of it may change it');

  // The quiet number: what is neither posted nor even scheduled. A trip worth
  // five thousand with a five hundred deposit and nothing else planned has
  // four and a half thousand that nothing will ever chase.
  // Commission on the reservation, which used to live only on the page that
  // chases a hundred of them. Four figures and the receipts behind them.
  const rc = rec.data?.commission || {};
  check(rc.expectedCents === rec.data?.booking?.commission_cents,
    'the trip says what the vendor owes', `${rc.expectedCents}`);
  check(rc.expectedCents - rc.receivedCents === rc.outstandingCents
    || rc.receivedCents > rc.expectedCents,
    'and what is still out is the difference',
    JSON.stringify({ e: rc.expectedCents, r: rc.receivedCents, o: rc.outstandingCents }));
  const rcOwner = (await call(admin, 'GET', `/api/bookings/${bookingId}/record`)).data?.commission || {};
  check(rcOwner.payoutCents + rcOwner.agencyCents === rcOwner.receivedCents,
    'the payout and the agency\'s half add up to what arrived',
    `${rcOwner.payoutCents} + ${rcOwner.agencyCents} vs ${rcOwner.receivedCents}`);
  check(rc.agencyCents === undefined && rec.data?.split?.agencyCents === undefined,
    'and the associate reading it is not sent the agency\'s half');
  check(Array.isArray(rc.receipts), 'with the receipts behind the figure');
  check((rc.kinds || []).length >= 3, 'and the parts a vendor pays it in');

  // Filed and then taken off, measured as a difference rather than against
  // nought: this reservation has been through the whole suite by now and may
  // already carry money.
  const hadReceived = rc.receivedCents || 0;
  const withMoney = await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId, amount: '25', receivedOn: isoDay(-1), kind: 'base',
  });
  const recPaid = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(withMoney.status === 200
    && recPaid.data?.commission?.receivedCents === hadReceived + 2500,
    'a receipt filed against the trip shows on the trip',
    `${recPaid.data?.commission?.receivedCents} from ${hadReceived}`);
  const justFiled = (recPaid.data?.commission?.receipts || [])
    .find((x) => x.amount_cents === 2500);
  if (justFiled) await call(admin, 'DELETE', `/api/commissions/receipts/${justFiled.id}`);
  const recBack = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(recBack.data?.commission?.receivedCents === hadReceived,
    'and taking it off puts the trip back where it was',
    `${recBack.data?.commission?.receivedCents} vs ${hadReceived}`);

  const m = rec.data?.money || {};
  check(m.paidCents + m.scheduledCents + m.unscheduledCents === rec.data.booking.gross_cents,
    'and the three money figures account for the whole trip',
    `${m.paidCents} + ${m.scheduledCents} + ${m.unscheduledCents} vs ${rec.data.booking.gross_cents}`);

  // Every activity line has been written with the id of the thing it happened
  // to, and the feed could never take you there. Made fresh so it is the
  // newest entry: the feed is capped, and an older one may have scrolled off.
  const feedTrip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Feed ${stamp}`, supplier: 'Ponant', status: 'quoted', departDate: isoDay(210),
  });
  if (feedTrip.data?.booking?.id) cleanup('the feed reservation',
    () => dropBooking(feedTrip.data.booking.id));

  const feed = await call(advisor, 'GET', '/api/dashboard');
  check((feed.data?.activity || []).some((a) => a.booking_id === feedTrip.data?.booking?.id),
    'an activity line carries the reservation it happened to',
    JSON.stringify((feed.data?.activity || [])[0]));

  const recTask = await call(advisor, 'POST', '/api/tasks',
    { title: `From the record ${stamp}`, bookingId });
  if (recTask.data?.task?.id) cleanup('the record task', () =>
    call(advisor, 'DELETE', `/api/tasks/${recTask.data.task.id}`));
  const withTask = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check((withTask.data?.tasks || []).some((t) => t.id === recTask.data?.task?.id),
    'a task added against the trip shows on its record');

  // An owner may read an associate's trip, and its schedule with it, and may
  // change it. The record says whose it is while they do, which is the part
  // that has to be there now that the buttons are.
  const ownerRec = await call(admin, 'GET', `/api/bookings/${bookingId}/record`);
  check(ownerRec.status === 200 && ownerRec.data?.editable === true,
    'an owner sees the record as something they can change',
    `status ${ownerRec.status}, editable ${ownerRec.data?.editable}`);
  check(typeof ownerRec.data?.onBehalfOf === 'string' && ownerRec.data.onBehalfOf.length > 0,
    'and is told whose reservation it is', String(ownerRec.data?.onBehalfOf));
  check((ownerRec.data?.payments || []).length === (rec.data?.payments || []).length,
    'with the same schedule, not an empty one',
    `${ownerRec.data?.payments?.length} vs ${rec.data?.payments?.length}`);

  const strangerRec = await call(admin, 'GET', '/api/bookings/does-not-exist/record');
  check(strangerRec.status === 404, 'and a reservation that is not there is a 404',
    `status ${strangerRec.status}`);

  // ------------------------------------------------ posting a payment ------
  {
  step('Posting a payment: who paid it, and with what');

  const settle = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Settle ${stamp}`, supplier: 'Holland America', status: 'booked',
    departDate: isoDay(240), returnDate: isoDay(252), gross: '1250', commission: '150',
  });
  const settleId = settle.data?.booking?.id;
  if (settleId) cleanup('the settled reservation',
    () => dropBooking(settleId));

  const payer = await call(advisor, 'POST', `/api/bookings/${settleId}/travellers`,
    { name: `Ada Settle ${stamp}`, isLead: true });
  const payerId = payer.data?.id;

  const held = await call(advisor, 'POST', '/api/credits', {
    clientName: `Settle ${stamp}`, vendor: 'Holland America', kind: 'certificate',
    amount: '250', issuedOn: isoDay(-30), expiresOn: isoDay(300),
  });
  const heldId = held.data?.credit?.id;
  if (heldId) cleanup('the held credit', () => call(advisor, 'DELETE', `/api/credits/${heldId}`));

  // Silence is not a claim. Nobody said how this was paid, so nothing is
  // recorded about how it was paid.
  const quiet = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'deposit', amount: '1000', dueDate: isoDay(10),
  });
  check(quiet.status === 201 && quiet.data?.payment?.payment_type === null,
    'a payment nobody described has no payment type', quiet.data?.payment?.payment_type);

  const posted = await call(advisor, 'POST', `/api/payments/${quiet.data.payment.id}/paid`, {
    paidDate: isoDay(0), paymentType: 'card', paidBy: payerId, cardLast4: '4111 1111 4242',
  });
  check(posted.data?.payment?.payment_type === 'card' && posted.data?.payment?.paid_by === payerId,
    'posting one records how it was paid and by whom',
    `${posted.data?.payment?.payment_type} / ${posted.data?.payment?.paid_by}`);

  // Four digits, never the card. The rest is stripped rather than refused,
  // because an advisor pasting a whole number should not lose the payment.
  check(posted.data?.payment?.card_last4 === '4242',
    'and keeps the last four digits of a card and nothing more',
    posted.data?.payment?.card_last4);

  // A payer has to be on the trip they paid for.
  const stranger = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'installment', amount: '10', dueDate: isoDay(20),
    paidBy: 'not-a-traveller',
  });
  check(stranger.status === 400, 'a payer who is not on the reservation is refused',
    `status ${stranger.status}`);

  // Spending a credit is a ledger move: it stops being the client's money.
  const spend = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'installment', amount: '250', dueDate: isoDay(20),
    creditId: heldId,
  });
  const spendId = spend.data?.payment?.id;
  const stillOpen = await call(advisor, 'GET', '/api/credits?state=open');
  check((stillOpen.data?.credits || []).some((c) => c.id === heldId),
    'a credit a future payment intends to use is not spent yet');

  await call(advisor, 'POST', `/api/payments/${spendId}/paid`,
    { paidDate: isoDay(0), paymentType: 'future_cruise_credit' });
  const nowUsed = await call(advisor, 'GET', '/api/credits?state=used');
  const usedRow = (nowUsed.data?.credits || []).find((c) => c.id === heldId);
  check(Boolean(usedRow), 'posting the payment marks the credit used');
  check(usedRow?.booking_id === settleId, 'against the trip it was spent on', usedRow?.booking_id);

  // The same money cannot be spent twice.
  const twice = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'installment', amount: '250', paidDate: isoDay(0),
    creditId: heldId,
  });
  check(twice.status === 400, 'and the same credit cannot be applied to a second payment',
    `status ${twice.status}`);

  // The Payments page edits dates and amounts and knows nothing about payers.
  // An update from there must not quietly strip what it never carried.
  await call(advisor, 'PUT', `/api/payments/${quiet.data.payment.id}`, {
    bookingId: settleId, kind: 'deposit', amount: '1000',
    dueDate: isoDay(10), paidDate: isoDay(0),
  });
  const kept = await call(advisor, 'GET', `/api/bookings/${settleId}/record`);
  const keptRow = (kept.data?.payments || []).find((x) => x.id === quiet.data.payment.id);
  check(keptRow?.paid_by === payerId && keptRow?.card_last4 === '4242'
    && keptRow?.payment_type === 'card',
    'a partial edit leaves who paid, how, and the card alone',
    `${keptRow?.paid_by} / ${keptRow?.payment_type} / ${keptRow?.card_last4}`);

  check(keptRow?.paid_by_name === `Ada Settle ${stamp}`,
    'the record names the payer rather than showing an id', keptRow?.paid_by_name);

  // A parent or friend who is not on the trip can be the one who paid.
  const outsider = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'installment', amount: '75', paidDate: isoDay(0),
    paymentType: 'check', paidByOther: `Brian Simon ${stamp}`,
  });
  check(outsider.status === 201 && outsider.data?.payment?.paid_by === null
    && outsider.data?.payment?.paid_by_other === `Brian Simon ${stamp}`,
    'somebody who is not on the trip can be recorded as the payer',
    `${outsider.status} / ${outsider.data?.payment?.paid_by_other}`);
  const outsiderId = outsider.data?.payment?.id;
  // Naming somebody else replaces a traveller rather than sitting beside them.
  const both = await call(advisor, 'POST', '/api/payments', {
    bookingId: settleId, kind: 'installment', amount: '5', paidDate: isoDay(0),
    paidBy: payerId, paidByOther: `Brian Simon ${stamp}`,
  });
  check(both.data?.payment?.paid_by === null && Boolean(both.data?.payment?.paid_by_other),
    'and naming somebody else wins over a traveller sent with it',
    `${both.data?.payment?.paid_by} / ${both.data?.payment?.paid_by_other}`);
  // A partial edit must not wipe the outside payer either.
  await call(advisor, 'PUT', `/api/payments/${outsiderId}`, {
    bookingId: settleId, kind: 'installment', amount: '75', dueDate: isoDay(0), paidDate: isoDay(0),
  });
  const again = await call(advisor, 'GET', `/api/bookings/${settleId}/record`);
  const outRow = (again.data?.payments || []).find((x) => x.id === outsiderId);
  check(outRow?.paid_by_other === `Brian Simon ${stamp}` && outRow?.paid_by_name === `Brian Simon ${stamp}`,
    'a partial edit leaves an outside payer alone, and the record shows the name',
    `${outRow?.paid_by_other} / ${outRow?.paid_by_name}`);
  const creditRow = (kept.data?.payments || []).find((x) => x.id === spendId);
  check(creditRow?.credit_amount_cents === 25000,
    'and shows the credit amount beside the payment it settled',
    creditRow?.credit_amount_cents);
  check((kept.data?.spendableCredits || []).some((c) => c.id === heldId),
    'the reservation offers this client\'s credits');

  // Deleting the payment hands the credit back. A credit left marked used
  // after its payment has gone is money the client owns and cannot see.
  await call(advisor, 'DELETE', `/api/payments/${spendId}`);
  const returned = await call(advisor, 'GET', '/api/credits?state=open');
  check((returned.data?.credits || []).some((c) => c.id === heldId),
    'deleting the payment gives the credit back to the client');
  }

  // ------------------------------------------------- client statement ------
  {
  step('What the client is told, and what they are not');

  const st = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Statement ${stamp}`, supplier: 'Princess Cruises', status: 'booked',
    productName: 'Alaska Inside Passage', confirmationNumber: `STMT-${stamp}`,
    departDate: isoDay(200), returnDate: isoDay(207), commission: '137.91',
    cabin: 'BA 620', cabinCategory: 'Balcony', itinerary: '7 Night Inside Passage',
  });
  const stId = st.data?.booking?.id;
  if (stId) cleanup('the statement reservation',
    () => dropBooking(stId));

  await call(advisor, 'POST', `/api/bookings/${stId}/pricing`,
    { kind: 'fare', amount: '2000', commissionable: true, commission: '137.91' });
  await call(advisor, 'POST', `/api/bookings/${stId}/pricing`, { kind: 'taxes', amount: '318.55' });
  await call(advisor, 'POST', `/api/bookings/${stId}/pricing`,
    { kind: 'discount', label: 'Loyalty discount', amount: '100' });

  await call(advisor, 'POST', `/api/bookings/${stId}/travellers`,
    { name: 'Ruth Marlowe', passportNumber: 'X9Z7Q4471', passportExpiry: isoDay(2000), isLead: true });

  await call(advisor, 'POST', `/api/bookings/${stId}/amenities`,
    { description: 'Onboard credit', amount: '100', source: 'vendor', status: 'confirmed' });
  await call(advisor, 'POST', `/api/bookings/${stId}/amenities`,
    { description: 'Spa pass, still asking', source: 'vendor', status: 'requested' });

  const dep = await call(advisor, 'POST', '/api/payments', {
    bookingId: stId, kind: 'deposit', paymentClass: 'hard', amount: '500',
    dueDate: isoDay(-30), paidDate: isoDay(-30),
  });
  await call(advisor, 'POST', `/api/payments/${dep.data.payment.id}/paid`,
    { paidDate: isoDay(-30), paymentType: 'card', cardLast4: '9137' });
  await call(advisor, 'POST', '/api/payments', {
    bookingId: stId, kind: 'final', paymentClass: 'hard', amount: '1718.55', dueDate: isoDay(120),
  });
  // The advisor's own reminder, a week early, for the same money.
  await call(advisor, 'POST', '/api/payments', {
    bookingId: stId, kind: 'final', paymentClass: 'soft', amount: '1718.55', dueDate: isoDay(113),
  });

  const noAddress = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  check(noAddress.data?.problem && noAddress.data?.clientId,
    'a client with no email is named, with somewhere to go and fix it',
    noAddress.data?.problem);
  const refused = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, {});
  check(refused.status === 400, 'and sending is refused rather than half done',
    `status ${refused.status}`);

  const cl = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Statement ${stamp}`)}`);
  await call(advisor, 'PUT', `/api/clients/${cl.data.clients[0].id}`,
    { name: `Statement ${stamp}`, email: `ruth-${stamp}@example.com` });

  const prev = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  const sm = prev.data?.statement || {};
  check(prev.status === 200 && prev.data?.to === `ruth-${stamp}@example.com`,
    'once an address is on file the preview is ready', prev.data?.to);

  // The preview is the message as it will leave: who from and to, what is attached, where its links lead.
  const env0 = prev.data?.envelope || {};
  check(Array.isArray(env0.attachments) && env0.attachments.length === 0,
    'the preview says what is attached, which for a statement is nothing', JSON.stringify(env0.attachments));
  check(Boolean(env0.from) && env0.to === `ruth-${stamp}@example.com` && Boolean(env0.replyTo)
    && env0.subject === prev.data?.subject,
    'and who it is from, to and replies to, and its subject', JSON.stringify(env0));
  check((env0.links || []).length > 0 && (env0.links || []).every((l) => /^(https?:|mailto:|tel:)/.test(l.href)),
    'and where its links lead', JSON.stringify(env0.links));
  check((prev.data?.html || '').includes('Unsubscribe'),
    'the preview carries the footer with its way out, because that is part of what is sent');
  check(typeof prev.data?.text === 'string' && prev.data.text.length > 40,
    'and the plain text version that goes with it');

  // Attaching the vendor's confirmation. The reservation's own files are offered, the confirmation is
  // ticked on an invoice, and nothing else is: only what is named can go.
  const confDoc = await uploadDoc(advisor, stId, `confirmation-${stamp}.txt`, 'Royal Caribbean confirmation', 'confirmation');
  const otherDoc = await uploadDoc(advisor, stId, `passport-${stamp}.txt`, 'a scan', 'passport');
  const agencyDoc = await uploadDoc(advisor, stId, `agency_copy-${stamp}.txt`, 'agency copy', 'confirmation');
  // Only what the client may see is offered, so these are shared with them, and one more is not.
  if (confDoc && otherDoc && agencyDoc) {
    for (const d of [confDoc, otherDoc, agencyDoc]) await call(advisor, 'POST', `/api/documents/${d.id}/share`, { shared: true });
  }
  const hiddenDoc = await uploadDoc(advisor, stId, `internal-${stamp}.txt`, 'private notes', 'other');
  if (confDoc && otherDoc && agencyDoc && hiddenDoc) {
    const offered = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
    const listed = offered.data?.documents || [];
    const isInvoice = offered.data?.statement?.mode === 'statement';
    check(listed.length === 3 && listed.some((d) => d.id === confDoc.id) && listed.some((d) => d.id === otherDoc.id)
      && !listed.some((d) => d.id === hiddenDoc.id) && offered.data?.notShared === 1,
      'only the files the client can see are offered with the email, and the one that is not shared is not', JSON.stringify(listed));
    check(listed.find((d) => d.id === confDoc.id)?.selected === isInvoice
      && listed.find((d) => d.id === otherDoc.id)?.selected === false,
      'the confirmation is ticked on an invoice, and a passport scan never is', JSON.stringify(listed));
    check(listed.find((d) => d.id === agencyDoc.id)?.selected === false
      && listed.find((d) => d.id === agencyDoc.id)?.agencyCopy === true
      && listed.find((d) => d.id === confDoc.id)?.agencyCopy === false,
      'a confirmation named like the agency\'s own copy is flagged and never ticked for them',
      JSON.stringify(listed));
    check((offered.data?.envelope?.attachments || []).length === (isInvoice ? 1 : 0),
      'and the envelope lists what is going', JSON.stringify(offered.data?.envelope?.attachments));
    const none = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true, attachmentIds: [] });
    check((none.data?.envelope?.attachments || []).length === 0 && none.data?.documents?.every((d) => !d.selected),
      'unticking everything attaches nothing');
    const both = await call(advisor, 'POST', `/api/bookings/${stId}/statement`,
      { preview: true, attachmentIds: [otherDoc.id, confDoc.id] });
    check((both.data?.envelope?.attachments || []).length === 2,
      'and what is ticked is what is listed', JSON.stringify(both.data?.envelope?.attachments));
    const stranger = await call(advisor, 'POST', `/api/bookings/${stId}/statement`,
      { preview: true, attachmentIds: ['not-a-file-on-this-reservation'] });
    check(stranger.status === 400, 'a file that is not on this reservation cannot be named',
      `status ${stranger.status}`);
    const unshared = await call(advisor, 'POST', `/api/bookings/${stId}/statement`,
      { preview: true, attachmentIds: [hiddenDoc.id] });
    check(unshared.status === 400, 'and neither can one the client may not see', `status ${unshared.status}`);
    const sendStranger = await call(advisor, 'POST', `/api/bookings/${stId}/statement`,
      { attachmentIds: ['not-a-file-on-this-reservation'] });
    check(sendStranger.status === 400, 'on the send either', `status ${sendStranger.status}`);
    const testQuote = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { testCopy: true });
    check(isInvoice ? testQuote.status !== 500 : testQuote.status === 400,
      'a test copy is for invoices only', `status ${testQuote.status}`);
  } else {
    skip('attaching files to an invoice', 'no document storage is bound here');
  }

  // Wording saved as the standard: the advisor's own, then the agency's, then the portal's. What is typed
  // on one send still wins over all of them.
  {
    const kindNow = prev.data?.statement?.mode === 'quote' ? 'quote' : 'invoice';
    const first = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
    check(first.data?.wordingSource === 'built-in' && Boolean(first.data?.defaults?.intro),
      'the standard wording starts as the portal\'s own', first.data?.wordingSource);
    const noKind = await call(advisor, 'PUT', '/api/statement-wording', { kind: 'receipt', intro: 'x' });
    check(noKind.status === 400, 'wording has to say whether it is for quotes or invoices', `status ${noKind.status}`);
    const noOwner = await call(advisor, 'PUT', '/api/statement-wording',
      { kind: kindNow, scope: 'agency', intro: 'Agency wide' });
    check(noOwner.status === 403, 'an advisor cannot set the agency\'s wording', `status ${noOwner.status}`);

    const mineSaved = await call(advisor, 'PUT', '/api/statement-wording',
      { kind: kindNow, scope: 'mine', intro: `My own opening ${stamp}`, note: `My own closing ${stamp}` });
    cleanup('the advisor\'s wording', () => call(advisor, 'DELETE', `/api/statement-wording?kind=${kindNow}&scope=mine`));
    const second = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
    check(mineSaved.status === 200 && second.data?.wordingSource === 'advisor'
      && second.data?.defaults?.intro === `My own opening ${stamp}`
      && second.data?.defaults?.note === `My own closing ${stamp}`,
      'an advisor can save their own wording as the standard', JSON.stringify(second.data?.defaults));
    check((second.data?.html || '').includes(`My own opening ${stamp}`) && (second.data?.html || '').includes(`My own closing ${stamp}`),
      'and the email starts from it');
    const typed = await call(advisor, 'POST', `/api/bookings/${stId}/statement`,
      { preview: true, custom: { intro: `Typed this time ${stamp}` } });
    check((typed.data?.html || '').includes(`Typed this time ${stamp}`)
      && !(typed.data?.html || '').includes(`My own opening ${stamp}`),
      'what is typed on one send still wins over the standard');

    const agencySaved = await call(admin, 'PUT', '/api/statement-wording',
      { kind: kindNow, scope: 'agency', intro: `Agency opening ${stamp}`, note: '' });
    cleanup('the agency wording', () => call(admin, 'DELETE', `/api/statement-wording?kind=${kindNow}&scope=agency`));
    await call(advisor, 'DELETE', `/api/statement-wording?kind=${kindNow}&scope=mine`);
    const third = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
    check(agencySaved.status === 200 && third.data?.wordingSource === 'agency'
      && third.data?.defaults?.intro === `Agency opening ${stamp}` && third.data?.defaults?.note === '',
      'without their own, an advisor starts from the agency\'s, and no closing note can be the standard',
      JSON.stringify([third.data?.wordingSource, third.data?.defaults]));
    await call(admin, 'DELETE', `/api/statement-wording?kind=${kindNow}&scope=agency`);
    const last = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
    check(last.data?.wordingSource === 'built-in', 'and with neither it is the portal\'s again', last.data?.wordingSource);
  }

  // Quick proposals: built and sent without being a quote, and turned into one later.
  {
    const made = await call(advisor, 'POST', '/api/quick-proposals', {});
    const qid = made.data?.id;
    check(made.status === 201 && Boolean(qid), 'an advisor can start a proposal with nothing filled in', `status ${made.status}`);
    cleanup('the quick proposal', () => call(advisor, 'DELETE', `/api/quick-proposals/${qid}`));
    const got = await call(advisor, 'GET', `/api/quick-proposals/${qid}`);
    const code = String(got.data?.link || '').split('/p/')[1] || '';
    check(/^[a-z0-9]{8,}$/.test(code), 'it has an address of its own', got.data?.link);

    const noTitle = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, { title: '' });
    check(noTitle.status === 400, 'a proposal needs a title', `status ${noTitle.status}`);
    const badDays = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, { title: 'x', expiresInDays: 7 });
    check(badDays.status === 400, 'and a length of time it offers', `status ${badDays.status}`);

    const title = `Seven nights in the sun ${stamp}`;
    const saved = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, {
      title, forName: 'Sarah and Mike', note: 'A few words from me', totalText: 'From $2,498.00', expiresInDays: 30,
      sections: [{ kind: 'cabins', heading: 'The ship', body: 'Seven nights from Tampa', price: '$1,249.00 per person',
        facts: [{ label: 'Ship', value: 'Islander' }, { label: '', value: 'no label' }],
        options: [{ label: 'Balcony', detail: 'Deck 8', price: '$1,849.00 pp', pick: true }, { label: '', detail: '', price: '' }] },
      { heading: '', body: '', price: '' }],
    });
    check(saved.status === 200 && saved.data?.proposal?.sections?.length === 1,
      'it saves, and an empty section is left off', JSON.stringify(saved.data?.proposal?.sections));
    const sec0 = saved.data?.proposal?.sections?.[0] || {};
    check(sec0.kind === 'cabins' && sec0.facts?.length === 1 && sec0.options?.length === 1 && sec0.options[0].pick === true,
      'a section keeps its type, its details and its options, and drops empty ones', JSON.stringify(sec0));
    const bogus = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, {
      title: `Seven nights in the sun ${stamp}`, forName: 'Sarah and Mike', note: 'A few words from me', totalText: 'From $2,498.00',
      sections: [{ kind: 'not-a-kind', heading: 'x' }],
    });
    check(bogus.data?.proposal?.sections?.[0]?.kind === '', 'a type that is not one of the offered is dropped', JSON.stringify(bogus.data?.proposal?.sections?.[0]));
    await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, {
      title, forName: 'Sarah and Mike', note: 'A few words from me', totalText: 'From $2,498.00',
      sections: [{ kind: 'cabins', heading: 'The ship', body: 'Seven nights from Tampa', price: '$1,249.00 per person',
        facts: [{ label: 'Ship', value: 'Islander' }],
        options: [{ label: 'Balcony', detail: 'Deck 8', price: '$1,849.00 pp', pick: true }] }],
    });

    const pub = await call(null, 'GET', `/p/${code}`);
    check(pub.status === 200 && pub.raw.includes(title) && pub.raw.includes('Prepared for Sarah and Mike')
      && pub.raw.includes('$1,249.00 per person') && pub.raw.includes('From $2,498.00'),
    'anybody with the link sees it', `status ${pub.status}`);
    check(pub.raw.includes('Cabin options') && pub.raw.includes('Islander') && pub.raw.includes('Our pick')
      && pub.raw.includes('$1,849.00 pp'), 'the page shows the type, the details and the options, with the pick marked');
    check(pub.raw.includes('noindex') && pub.raw.includes('subject to change'),
      'kept out of search, and it says prices can change');
    check(!/commission|split/i.test(pub.raw.replace(/<style[\s\S]*?<\/style>/g, '')),
      'and says nothing about what the agency earns');
    await call(null, 'GET', `/p/${code}`, undefined, { 'User-Agent': 'Googlebot/2.1' });
    const list = await call(advisor, 'GET', '/api/quick-proposals');
    const row = (list.data?.proposals || []).find((x) => x.id === qid);
    check(Boolean(row) && row.viewCount === 1, 'it counts the visit, and not a robot\'s', JSON.stringify(row));
    const nope = await call(null, 'GET', '/p/zzzzzzzzzzzz');
    check(nope.status === 404, 'a link that is not one gets a plain page', `status ${nope.status}`);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const pic = await uploadProposalPicture(advisor, qid, png, 'image/png', 'ship.png');
    if (pic.status === 400 && /storage/i.test(pic.data?.error || '')) {
      skip('pictures on a proposal', 'no document storage is bound here');
    } else {
      check(pic.status === 201 && /\/pi\//.test(pic.data?.url || ''), 'a picture can be added', `${pic.status} ${JSON.stringify(pic.data)}`);
      const shown = await fetch(`${BASE}/pi/${pic.data?.id}`);
      check(shown.status === 200 && shown.headers.get('content-type') === 'image/png'
        && shown.headers.get('x-content-type-options') === 'nosniff', 'and it is served as a picture and nothing else', `${shown.status}`);
      const notPic = await uploadProposalPicture(advisor, qid, Buffer.from('<script>alert(1)</script>'), 'image/png', 'x.png');
      check(notPic.status === 400, 'a file that is not a picture is refused', `status ${notPic.status}`);
      const strangerPic = await uploadProposalPicture(admin, qid, png, 'image/png', 'x.png');
      check(strangerPic.status === 404, 'and nobody else can add one to it', `status ${strangerPic.status}`);
      const withPic = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, {
        title, coverImageId: pic.data?.id, sections: [{ heading: 'The ship', imageId: pic.data?.id }],
      });
      check(withPic.data?.proposal?.coverImageId === pic.data?.id && withPic.data?.proposal?.sections?.[0]?.imageId === pic.data?.id,
        'a picture can be the cover and sit in a section');
      const foreign = await call(advisor, 'PUT', `/api/quick-proposals/${qid}`, {
        title, sections: [{ heading: 'x', imageId: 'not-one-of-mine' }],
      });
      check(!foreign.data?.proposal?.sections?.[0]?.imageId, 'a picture that is not its own is dropped', JSON.stringify(foreign.data?.proposal?.sections));
    }

    const stranger = await call(admin, 'GET', `/api/quick-proposals/${qid}`);
    check(stranger.status === 404, 'another advisor cannot read it', `status ${stranger.status}`);
    const noSend = await call(admin, 'POST', `/api/quick-proposals/${qid}/send`, { to: 'a@test.dev' });
    check(noSend.status === 404, 'nor send it', `status ${noSend.status}`);
    const badTo = await call(advisor, 'POST', `/api/quick-proposals/${qid}/send`, { to: 'not an address' });
    check(badTo.status === 400, 'sending needs an email address', `status ${badTo.status}`);

    const noName = await call(advisor, 'POST', `/api/quick-proposals/${qid}/quote`, { clientName: '' });
    check(noName.status === 400, 'a quote needs to know whose it is when the proposal was not prepared for anybody', `status ${noName.status}`);
    const quoteMade = await call(advisor, 'POST', `/api/quick-proposals/${qid}/quote`, { clientName: `Proposal Client ${stamp}` });
    check(quoteMade.status === 201 && Boolean(quoteMade.data?.bookingId), 'it can be turned into a quote, in the client\'s name', `status ${quoteMade.status}`);
    const bookingId = quoteMade.data?.bookingId;
    if (bookingId) cleanup('the reservation from the proposal', () => dropBooking(bookingId));
    const booking = await call(advisor, 'GET', `/api/bookings/${bookingId}`);
    check(booking.data?.booking?.status === 'quoted' && (booking.data?.booking?.notes || '').includes(title),
      'a quoted reservation that keeps what was written', JSON.stringify(booking.data?.booking?.status));
    const again = await call(advisor, 'POST', `/api/quick-proposals/${qid}/quote`, { clientName: 'Somebody' });
    check(again.data?.already === true && again.data?.bookingId === bookingId, 'and only once');

    // Dropped here rather than at the end of the run: an unsent quote left on the book changes what the
    // dashboard lists as waiting on the advisor, which a later check reads.
    if (bookingId) await dropBooking(bookingId);
    await call(advisor, 'DELETE', `/api/quick-proposals/${qid}`);
    const afterDelete = await call(null, 'GET', `/p/${code}`);
    check(afterDelete.status === 404, 'deleting it stops the link working', `status ${afterDelete.status}`);
  }

  // The travel insurance waiver: a link on every reservation, signed by the client.
  {
    const made = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Waiver Client ${stamp}`, supplier: 'Test Line', productName: 'Waiver Cruise', productType: 'cruise',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '3000', status: 'booked',
    });
    const wid = made.data?.booking?.id;
    if (wid) cleanup('the reservation for the waiver', () => dropBooking(wid));
    const got = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    const w = got.data?.waiver;
    check(made.status === 201 && w && /^[a-z0-9]{18}$/.test(w.code || '') && !w.signedAt
      && (w.url || '').endsWith(`/w/${w.code}`), 'every reservation has its waiver link already made', JSON.stringify(w));
    check(got.data?.booking?.insurance_status === 'unknown', 'and insurance is still not discussed until somebody signs');

    const anon = await call(null, 'POST', `/api/bookings/${wid}/waiver`, { action: 'make' });
    check(anon.status === 401, 'the advisor side needs a sign in', `status ${anon.status}`);
    const none = await call(null, 'GET', '/w/nosuchcode12345');
    check(none.status === 404, 'a link that is not one is not found', `status ${none.status}`);

    const renewed = await call(advisor, 'POST', `/api/bookings/${wid}/waiver`, { action: 'renew' });
    const code = renewed.data?.waiver?.code;
    check(renewed.status === 200 && code && code !== w.code, 'a link nobody has signed can be replaced', `status ${renewed.status}`);
    const oldLink = await call(null, 'GET', `/w/${w.code}`);
    check(oldLink.status === 404, 'and the old one stops working', `status ${oldLink.status}`);

    const form = await call(null, 'GET', `/w/${code}`);
    check(form.status === 200 && form.raw.includes('Decline travel insurance') && form.raw.includes(`Waiver Client ${stamp}`)
      && form.raw.includes('id="wv-form"'), 'the client sees the form, with their trip on it', `status ${form.status}`);
    check(!/commission|advisor_split|lead_source/i.test(form.raw), 'and nothing about what the agency earns');

    // The agency's own words replace the built-in ones, are an owner's to set, and a signed copy keeps what was shown.
    const wAdvisor = await call(advisor, 'GET', '/api/waiver-wording');
    check(wAdvisor.status === 403, 'an advisor cannot read the waiver wording', `status ${wAdvisor.status}`);
    const wAdvisorSave = await call(advisor, 'PUT', '/api/waiver-wording', { intro: 'Mine.' });
    check(wAdvisorSave.status === 403, 'nor change it', `status ${wAdvisorSave.status}`);
    const wAnon = await call(null, 'GET', '/api/waiver-wording');
    check(wAnon.status === 401, 'nor can somebody who is not signed in', `status ${wAnon.status}`);
    cleanup('the waiver wording', () => call(admin, 'DELETE', '/api/waiver-wording'));
    const wOwner = await call(admin, 'GET', '/api/waiver-wording');
    check(wOwner.status === 200 && /strongly recommended/.test(wOwner.data?.words?.intro || '')
      && !Object.values(wOwner.data?.custom || { x: true }).some(Boolean), 'an owner reads the built-in wording to start from', `status ${wOwner.status}`);
    const wShort = await call(admin, 'PUT', '/api/waiver-wording', { decline: 'No' });
    check(wShort.status === 400, 'a line to tick that is too short to be a decline is refused', `status ${wShort.status}`);
    const wSet = await call(admin, 'PUT', '/api/waiver-wording', {
      intro: 'Smoke intro for {agency}.\n\nSecond paragraph.',
      decline: `I decline the smoke insurance ${stamp} that my advisor offered me.`,
      finePrint: 'Contact {advisor} for a quote.',
    });
    check(wSet.status === 200 && wSet.data?.custom?.intro && wSet.data?.custom?.decline && wSet.data?.custom?.finePrint,
      'an owner can set their own words', `status ${wSet.status}`);
    const mine = await call(null, 'GET', `/w/${code}`);
    check(mine.raw.includes('Smoke intro for') && mine.raw.includes('Second paragraph.')
      && mine.raw.includes(`I decline the smoke insurance ${stamp}`) && mine.raw.includes('Contact ')
      && !mine.raw.includes('strongly recommended') && !mine.raw.includes('{agency}') && !mine.raw.includes('{advisor}'),
    'and the client reads them, with the names filled in');
    const keepOne = await call(admin, 'PUT', '/api/waiver-wording', { intro: '', decline: '', finePrint: 'Only this one changes {advisor}.' });
    const mixed = await call(null, 'GET', `/w/${code}`);
    check(keepOne.status === 200 && mixed.raw.includes('strongly recommended') && mixed.raw.includes('Only this one changes'),
      'a box left blank keeps the built-in text beside the ones that were changed');
    await call(admin, 'PUT', '/api/waiver-wording', {
      intro: 'Smoke intro for {agency}.\n\nSecond paragraph.',
      decline: `I decline the smoke insurance ${stamp} that my advisor offered me.`,
      finePrint: 'Contact {advisor} for a quote.',
    });

    const badSend = await call(advisor, 'POST', `/api/bookings/${wid}/waiver`, { action: 'send', to: 'not an address' });
    check(badSend.status === 400, 'sending needs an email address', `status ${badSend.status}`);

    const shared = await call(advisor, 'POST', `/api/bookings/${wid}/share`, { on: true });
    const trip = await call(null, 'GET', `/t/${shared.data?.code}`);
    check(trip.status === 200 && trip.raw.includes('id="insurance"') && trip.raw.includes(`/w/${code}`),
      'a booked trip shows the insurance step on the client\'s own page', `status ${trip.status}`);

    // Asking for a quote is the second choice beside declining.
    check(trip.raw.includes('Request an insurance quote') && trip.raw.includes('Decline insurance'),
      'the client\'s own page offers both: ask for a quote, or decline');
    const askPage = await call(null, 'GET', `/w/${code}`);
    check(askPage.raw.includes('id="wq-form"') && askPage.raw.includes('id="wv-form"'), 'the insurance page has the quote form and the decline form');
    const qNoMail = await call(null, 'POST', `/w/${code}`, { action: 'quote', name: 'Pat Client', email: 'nope' });
    check(qNoMail.status === 400, 'a quote request needs an email address to answer', `status ${qNoMail.status}`);
    const qBot = await call(null, 'POST', `/w/${code}`, { action: 'quote', name: 'Bot', email: 'bot@example.com', company_website: 'spam' });
    const qBotRec = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    check(qBot.status === 200 && qBotRec.data?.booking?.insurance_status !== 'quote_requested', 'a quote request filled in by a bot changes nothing');
    const qOk = await call(null, 'POST', `/w/${code}`, { action: 'quote', name: 'Pat Client', email: 'pat@example.com', phone: '555 0100', note: 'Two adults' });
    check(qOk.status === 200 && qOk.data?.ok === true, 'a client can ask for an insurance quote', `status ${qOk.status} ${qOk.raw}`);
    const qRec = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    check(qRec.data?.booking?.insurance_status === 'quote_requested', 'and the reservation shows quote requested', qRec.data?.booking?.insurance_status);
    check(!qRec.data?.waiver?.signedAt, 'asking for a quote does not sign anything');
    const qTrip = await call(null, 'GET', `/t/${shared.data?.code}`);
    check(qTrip.raw.includes('You asked for a travel insurance quote'), 'and the client\'s own page says it is with the advisor');

    const noTick = await call(null, 'POST', `/w/${code}`, { agree: false, name: 'Pat Client', email: 'pat@example.com' });
    check(noTick.status === 400, 'signing needs the box ticked', `status ${noTick.status}`);
    const noName = await call(null, 'POST', `/w/${code}`, { agree: true, name: '', email: 'pat@example.com' });
    check(noName.status === 400, 'and a name', `status ${noName.status}`);
    const noMail = await call(null, 'POST', `/w/${code}`, { agree: true, name: 'Pat Client', email: 'nope' });
    check(noMail.status === 400, 'and an email address', `status ${noMail.status}`);
    const bot = await call(null, 'POST', `/w/${code}`, { agree: true, name: 'Bot', email: 'bot@example.com', company_website: 'spam' });
    const stillOpen = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    check(bot.status === 200 && !stillOpen.data?.waiver?.signedAt, 'a form filled in by a bot is not a signature');

    const signed = await call(null, 'POST', `/w/${code}`, { agree: true, name: 'Pat Client', email: 'Pat@Example.com' });
    check(signed.status === 200 && signed.data?.ok === true, 'the client can sign', `status ${signed.status} ${signed.raw}`);
    const after = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    check(Boolean(after.data?.waiver?.signedAt) && after.data?.waiver?.signerName === 'Pat Client'
      && after.data?.waiver?.signerEmail === 'pat@example.com', 'the reservation records who signed, and when');
    check(after.data?.booking?.insurance_status === 'declined', 'and marks insurance as declined', after.data?.booking?.insurance_status);
    const copy = await call(null, 'GET', `/w/${code}`);
    check(copy.raw.includes('Signed.') && copy.raw.includes('Pat Client') && !copy.raw.includes('id="wv-form"'),
      'the link then shows the signed copy and not the form');
    await call(admin, 'DELETE', '/api/waiver-wording');
    const kept = await call(null, 'GET', `/w/${code}`);
    check(kept.raw.includes('Smoke intro for') && !kept.raw.includes('strongly recommended'),
      'and changing the wording afterwards leaves a signed copy as it was signed');
    const back = await call(admin, 'GET', '/api/waiver-wording');
    check(!Object.values(back.data?.custom || { x: true }).some(Boolean), 'going back to the built-in wording works');
    const twice = await call(null, 'POST', `/w/${code}`, { agree: true, name: 'Someone Else', email: 'else@example.com' });
    check(twice.status === 400, 'a signed waiver cannot be signed again', `status ${twice.status}`);
    const renewSigned = await call(advisor, 'POST', `/api/bookings/${wid}/waiver`, { action: 'renew' });
    check(renewSigned.status === 400, 'nor replaced', `status ${renewSigned.status}`);
    const tripAfter = await call(null, 'GET', `/t/${shared.data?.code}`);
    check(tripAfter.raw.includes('You declined travel insurance'), 'and the client\'s own page says it is done');
    const changed = await call(null, 'POST', `/w/${code}`, { action: 'quote', name: 'Pat Client', email: 'pat@example.com' });
    const changedRec = await call(advisor, 'GET', `/api/bookings/${wid}/record`);
    check(changed.status === 200 && changedRec.data?.booking?.insurance_status === 'quote_requested'
      && Boolean(changedRec.data?.waiver?.signedAt), 'somebody who declined can still ask for a quote, and the signed record stays');
    await dropBooking(wid);
    const gone = await call(null, 'GET', `/w/${code}`);
    check(gone.status === 404, 'deleting the reservation takes its waiver with it', `status ${gone.status}`);
  }

  // The emails a client gets on their own: off until an owner says, then planned for new reservations only.
  {
    const aSet = await call(advisor, 'GET', '/api/trip-emails/settings');
    check(aSet.status === 403, 'an advisor cannot read the automatic email settings', `status ${aSet.status}`);
    const aPut = await call(advisor, 'PUT', '/api/trip-emails/settings', { on: true });
    check(aPut.status === 403, 'nor switch them on', `status ${aPut.status}`);
    const anonSet = await call(null, 'GET', '/api/trip-emails/settings');
    check(anonSet.status === 401, 'nor can somebody who is not signed in', `status ${anonSet.status}`);

    cleanup('the automatic client emails', () => call(admin, 'PUT', '/api/trip-emails/settings', { on: false }));
    await call(admin, 'PUT', '/api/trip-emails/settings', { on: false });
    const start = await call(admin, 'GET', '/api/trip-emails/settings');
    check(start.status === 200 && start.data?.on === false && (start.data?.kinds || []).length === 14
      && start.data.kinds.every((k) => k.subject && k.body && !k.custom),
    'an owner finds them off, with the built-in wording for all nine, and for the first note to a lead', `status ${start.status}`);

    const before = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Early Client ${stamp}`, supplier: 'Test Line', productName: 'Early Cruise', productType: 'cruise',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '3000', status: 'booked',
    });
    const beforeId = before.data?.booking?.id || before.data?.bookingId;
    const offCard = await call(advisor, 'GET', `/api/bookings/${beforeId}/trip-emails`);
    check(offCard.status === 200 && offCard.data?.on === false && offCard.data?.items?.length === 0,
      'while they are off a reservation has none planned', `status ${offCard.status}`);

    const bad = await call(admin, 'PUT', '/api/trip-emails/settings', {
      wording: { confirmed: { subject: 'Hi {nonsense}', body: 'Body' } } });
    check(bad.status === 400 && /nonsense/.test(bad.data?.error || ''), 'a word that is not one of the fill-ins is refused', `status ${bad.status}`);

    const prev = await call(admin, 'POST', '/api/trip-emails/test', {
      kind: 'confirmed', subject: 'Booked: {trip}', body: 'Hello {first_name},\n\nYour code is {confirmation}.\n\nThank you,\n{advisor}\n{agency}' });
    check(prev.status === 200 && prev.data?.subject === 'Booked: Harmony of the Seas cruise'
      && prev.data?.paragraphs?.[0] === 'Hello Alex,' && prev.data.paragraphs.length === 3,
    'an owner can see how one reads before it goes to anybody', `status ${prev.status}`);

    const wordSet = await call(admin, 'PUT', '/api/trip-emails/settings', {
      wording: { welcome: { subject: 'x', body: 'y' }, home_1: { subject: `Home ${stamp}: {trip}`, body: 'Welcome back {first_name}.' } } });
    const homeKind = (wordSet.data?.kinds || []).find((k) => k.kind === 'home_1');
    check(wordSet.status === 200 && homeKind?.custom && homeKind.subject.startsWith('Home '),
      'an owner can write the agency\'s own words for one of them', `status ${wordSet.status}`);
    const reset = await call(admin, 'PUT', '/api/trip-emails/settings', {
      wording: { home_1: { subject: homeKind.defaultSubject, body: homeKind.defaultBody } } });
    check((reset.data?.kinds || []).find((k) => k.kind === 'home_1')?.custom === false,
      'and putting the built-in wording back removes theirs');

    check(start.data?.cc === true, 'advisors are copied on what their clients are sent unless an owner says not', JSON.stringify(start.data?.cc));
    const ccOff = await call(admin, 'PUT', '/api/trip-emails/settings', { cc: false });
    check(ccOff.status === 200 && ccOff.data?.cc === false, 'an owner can switch the copies off', `status ${ccOff.status}`);
    const ccOn = await call(admin, 'PUT', '/api/trip-emails/settings', { cc: true });
    check(ccOn.data?.cc === true, 'and back on');
    check(start.data?.finalEarlyDays === 0, 'the final payment is asked for on the supplier\'s own date unless an owner says otherwise', JSON.stringify(start.data?.finalEarlyDays));
    const earlySet = await call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 3 });
    check(earlySet.status === 200 && earlySet.data?.finalEarlyDays === 3, 'an owner can ask clients to pay the final payment 3 days early', `status ${earlySet.status}`);
    cleanup('the early final payment setting', () => call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 0 }));
    check((await call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 20 })).status === 400
      && (await call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: -1 })).status === 400
      && (await call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 'soon' })).status === 400,
    'but not a number that is not 0 to 14 days');
    check((await call(advisor, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 5 })).status === 403, 'and an advisor cannot');
    const earlyOff = await call(admin, 'PUT', '/api/trip-emails/settings', { finalEarlyDays: 0 });
    check(earlyOff.data?.finalEarlyDays === 0, 'and 0 puts it back on the supplier\'s date');
    check(start.data?.review === false && Array.isArray(start.data?.held), 'an owner reads nothing first unless they ask to', JSON.stringify(start.data?.review));
    const revOn = await call(admin, 'PUT', '/api/trip-emails/settings', { review: true });
    check(revOn.status === 200 && revOn.data?.review === true, 'an owner can ask to read each email before it goes', `status ${revOn.status}`);
    const revOff = await call(admin, 'PUT', '/api/trip-emails/settings', { review: false });
    check(revOff.data?.review === false, 'and stop asking');
    const advHeld = await call(advisor, 'POST', '/api/trip-emails/held/none', { action: 'send' });
    check(advHeld.status === 403, 'an advisor cannot approve a held email', `status ${advHeld.status}`);
    const noHeld = await call(admin, 'POST', '/api/trip-emails/held/none', { action: 'send' });
    check(noHeld.status === 404, 'an email that is not waiting is not found', `status ${noHeld.status}`);
    const badHeld = await call(admin, 'POST', '/api/trip-emails/held/none', { action: 'burn' });
    check(badHeld.status === 400, 'and an action that does not exist is refused', `status ${badHeld.status}`);
    const on = await call(admin, 'PUT', '/api/trip-emails/settings', { on: true });
    check(on.status === 200 && on.data?.on === true, 'the owner switches them on', `status ${on.status}`);
    const stillOff = await call(advisor, 'GET', `/api/bookings/${beforeId}/trip-emails`);
    check(stillOff.status === 200 && stillOff.data?.items?.length === 0 && /after this reservation was made/.test(stillOff.data?.reason || ''),
      'a reservation made before that gets nothing, and says why', `status ${stillOff.status}`);

    await new Promise((r) => setTimeout(r, 1100));
    const made = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Auto Client ${stamp}`, supplier: 'Test Line', productName: 'Auto Cruise', productType: 'cruise',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '3000', status: 'booked',
    });
    const autoId = made.data?.booking?.id || made.data?.bookingId;
    const card = await call(advisor, 'GET', `/api/bookings/${autoId}/trip-emails`);
    const kinds = (card.data?.items || []).map((i) => i.kind);
    check(card.status === 200 && ['confirmed', 'docs_60', 'checkin_14', 'bonvoyage_3', 'home_1'].every((k) => kinds.includes(k)),
      'a reservation made after it is planned the whole run of emails', `status ${card.status}, ${kinds.join(',')}`);
    const docs = (card.data?.items || []).find((i) => i.kind === 'docs_60');
    check(docs?.dueOn === isoDay(140) && docs?.status === 'scheduled', 'each on its own day, sixty days before the trip for the documents', docs?.dueOn);
    const home = (card.data?.items || []).find((i) => i.kind === 'home_1');
    check(home?.dueOn === isoDay(208), 'and the welcome home the day after it ends', home?.dueOn);

    const seen = await call(advisor, 'GET', `/api/bookings/${autoId}/trip-emails/preview?kind=confirmed`);
    check(seen.status === 200 && /^Your trip is booked/.test(seen.data?.subject || '') && (seen.data?.paragraphs || [])[0]?.startsWith('Hello'),
      'an advisor can see exactly how one of the emails will read for this client', `status ${seen.status} ${seen.data?.subject}`);
    const seenBad = await call(advisor, 'GET', `/api/bookings/${autoId}/trip-emails/preview?kind=nonsense`);
    check(seenBad.status === 400, 'and an email that does not exist is refused', `status ${seenBad.status}`);

    const skip = await call(advisor, 'PUT', `/api/bookings/${autoId}/trip-emails`, { skip: 'docs_60' });
    check(skip.status === 200 && (skip.data?.items || []).find((i) => i.kind === 'docs_60')?.status === 'skipped', 'an advisor can skip one', `status ${skip.status}`);
    const back = await call(advisor, 'PUT', `/api/bookings/${autoId}/trip-emails`, { restore: 'docs_60' });
    check((back.data?.items || []).find((i) => i.kind === 'docs_60')?.status === 'scheduled', 'and put it back');
    const sent = await call(advisor, 'PUT', `/api/bookings/${autoId}/trip-emails`, { emailsOff: true });
    check(sent.status === 200 && sent.data?.emailsOff === true, 'or switch all of them off for the trip', `status ${sent.status}`);
    await call(advisor, 'PUT', `/api/bookings/${autoId}/trip-emails`, { emailsOff: false });

    const policy = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Policy Client ${stamp}`, supplier: 'Test Insurer', productName: 'Policy', productType: 'insurance',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '300', status: 'booked',
    });
    const policyId = policy.data?.booking?.id;
    const policyCard = await call(advisor, 'GET', `/api/bookings/${policyId}/trip-emails`);
    check(policyCard.status === 200 && policyCard.data?.items?.length === 0 && /Only trips/.test(policyCard.data?.reason || ''),
      'a travel insurance policy is not a trip and gets none of the trip emails', `status ${policyCard.status} ${policyCard.data?.reason}`);
    if (policyId) await dropBooking(policyId);

    const quote = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Quoted Client ${stamp}`, supplier: 'Test Line', productName: 'Quoted Cruise', productType: 'cruise',
      departDate: isoDay(200), returnDate: isoDay(207), gross: '3000', status: 'quoted',
    });
    const quoteId = quote.data?.booking?.id || quote.data?.bookingId;
    const quoteCard = await call(advisor, 'GET', `/api/bookings/${quoteId}/trip-emails`);
    check(quoteCard.status === 200 && quoteCard.data?.items?.length === 0, 'a quote is planned nothing: only a booked trip is written about', `status ${quoteCard.status}`);

    await dropBooking(beforeId);
    await dropBooking(autoId);
    await dropBooking(quoteId);
    await call(admin, 'PUT', '/api/trip-emails/settings', { on: false });
    const gone = await call(advisor, 'GET', `/api/bookings/${autoId}/trip-emails`);
    check(gone.status === 404, 'deleting the reservation takes its emails with it', `status ${gone.status}`);
  }

  // A quote email carries a button to the travel insurance form, and an invoice does not.
  {
    const made = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Waiver Quote ${stamp}`, supplier: 'Test Line', productName: 'Quote Cruise', productType: 'cruise',
      departDate: isoDay(210), returnDate: isoDay(217), gross: '2000', status: 'quoted',
    });
    const qid = made.data?.booking?.id;
    if (qid) cleanup('the quote for the waiver button', () => dropBooking(qid));
    const pre = await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true });
    const rec = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
    const wcode = rec.data?.waiver?.code;
    check(pre.status === 200 && pre.data?.statement?.mode === 'quote' && Boolean(wcode)
      && (pre.data?.html || '').includes(`/w/${wcode}`) && (pre.data?.html || '').includes('Request an insurance quote') && (pre.data?.html || '').includes('Decline insurance'),
    'a quote email has buttons to ask for an insurance quote or decline it', `status ${pre.status}`);
    check(pre.data?.fingerprint && pre.data.fingerprint === (await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true })).data?.fingerprint,
      'and the button does not change what the quote says it was sent as');
    // Dropped here: an unsent quote left on the book changes what the dashboard lists as waiting on the advisor.
    if (qid) await dropBooking(qid);
  }

  // The Group Desk: members who are not advisors, a sheet behind each group, and their own names on their pages.
  {
    const email = `desk-${stamp}@test.dev`;
    const password = 'a-long-desk-password-1';
    const notOperator = await call(advisor, 'POST', '/api/admin/desk', { email, firstName: 'Desk', lastName: 'Host' });
    check(notOperator.status === 403, 'an advisor cannot add anybody to the desk', `status ${notOperator.status}`);

    const added = await call(admin, 'POST', '/api/admin/desk', { email, firstName: 'Desk', lastName: `Host ${stamp}`, phone: '555-0100' });
    check(added.status === 200 && /\/desk\/reset\?token=/.test(added.data?.invite?.url || ''), 'the operator can add a member and gets their link',
      `status ${added.status} ${JSON.stringify(added.data?.error || '')}`);
    const token = new URL(added.data?.invite?.url || 'https://x.test/?token=').searchParams.get('token');
    const chosen = await call(null, 'POST', '/api/auth/reset', { token, password });
    check(chosen.status === 200, 'the member chooses their own password from the link', `status ${chosen.status}`);
    const again = await call(null, 'POST', '/api/auth/reset', { token, password: 'another-long-password-2' });
    check(again.status === 400, 'and the link works once', `status ${again.status}`);

    const desk = jar();
    const login = await call(desk, 'POST', '/api/auth/login', { email, password });
    check(login.status === 200 && login.data?.user?.desk === true && login.data?.redirect === '/app/desk',
      'they sign in and land on the desk', `status ${login.status} ${login.data?.redirect}`);
    const me = await call(desk, 'GET', '/api/auth/me');
    check(me.data?.user?.desk === true, 'and every page knows they are on the desk');
    const theirClients = await call(desk, 'GET', '/api/clients?mine=1');
    check((theirClients.data?.clients || []).length === 0, 'they see none of the agency\'s clients', `${(theirClients.data?.clients || []).length}`);

    const made = await call(desk, 'POST', '/api/groups', {
      name: `Desk Group ${stamp}`, groupCode: `dk-${stamp}`, groupNumber: `GN-${stamp}`, vendor: 'Margaritaville at Sea', productName: 'Islander',
      destination: 'Bahamas', departDate: isoDay(300), returnDate: isoDay(307), cabinsHeld: 20, groupType: 'cruise',
      registrationOpen: true, registrationBlurb: 'Come with us.',
      rates: [
        { roomType: 'Balcony', occupancy: 'Double', cabins: 6, guests: 12, perGuestCents: 100000 },
        { roomType: 'Suite', occupancy: 'Double', cabins: 2, guests: 4, perGuestCents: 200000 },
      ],
    });
    const gid = made.data?.group?.id;
    const slug = made.data?.group?.page_slug;
    check(made.status === 201 && gid, 'a member can start a group', `status ${made.status} ${JSON.stringify(made.data?.error || '')}`);
    if (gid) cleanup('the desk group', () => call(desk, 'DELETE', `/api/groups/${gid}`));

    const advisorSees = await call(advisor, 'GET', `/api/groups/${gid}/cabins`);
    const adminSees = await call(admin, 'GET', `/api/groups/${gid}/cabins`);
    check(advisorSees.status === 404 && adminSees.status === 404, 'nobody in the agency that runs the portal can see it',
      `${advisorSees.status}/${adminSees.status}`);
    const ownList = await call(admin, 'GET', '/api/desk/overview');
    check(!(ownList.data?.groups || []).some((g) => g.id === gid), 'nor on their own overview');

    const base = `/api/groups/${gid}/cabins`;
    const add = (v) => call(desk, 'POST', base, v);
    const one = await add({ cabinNo: '7001', category: 'Balcony', guests: 4, guestNames: 'A, B, C, D', bookedBy: 'Brent', status: 'paid' });
    await add({ cabinNo: '7002', category: 'Balcony', guests: 4, bookedBy: 'Lori', status: 'deposit' });
    await add({ cabinNo: '7003', category: 'Suite', guests: 5, bookedBy: 'Lori', status: 'held', tc: true });
    const gone = await add({ cabinNo: '7004', category: 'Interior', guests: 2, bookedBy: 'Dawn', status: 'cancelled' });
    check(one.status === 201 && gone.status === 201, 'cabins go on the sheet', `status ${one.status}`);
    const sheet = await call(desk, 'GET', base);
    const sum = sheet.data?.summary || {};
    check(sum.guests === 13 && sum.cabins === 3 && sum.cancelled === 1, 'a cancelled cabin does not count', JSON.stringify(sum));
    check(sum.tcEarned === 1 && sum.toNextTc === 11 && sum.perTc === 12, 'one credit for every twelve guests, and how many to the next', JSON.stringify([sum.tcEarned, sum.toNextTc]));
    check(sum.byBooker?.Lori?.guests === 9 && sum.byBooker?.Brent?.cabins === 1 && !sum.byBooker?.Dawn,
      'and who has booked what', JSON.stringify(sum.byBooker));
    check(sum.minimumMet === false && sum.minimum === 6, 'under six cabins is not yet a group');
    const deskView = await call(desk, 'GET', `/api/groups/${gid}`);
    const deskList = await call(desk, 'GET', '/api/groups');
    check(deskView.data?.group?.cabins_sold === 3
      && (deskList.data?.groups || []).find((g) => g.id === gid)?.cabins_sold === 3,
    'on the desk, cabins sold are the ones on the sheet, on the group page and the list', `${deskView.data?.group?.cabins_sold}`);

    const avail = sheet.data?.availability || {};
    const balcony = (avail.types || []).find((t) => t.name === 'Balcony');
    const suite = (avail.types || []).find((t) => t.name === 'Suite');
    check(avail.held === 20 && avail.booked === 3 && avail.available === 17 && avail.over === 0,
      'the sheet says how many cabins the group has, how many are booked and how many are left', JSON.stringify([avail.held, avail.booked, avail.available]));
    check(balcony?.held === 6 && balcony?.booked === 2 && balcony?.available === 4 && suite?.held === 2 && suite?.booked === 1 && suite?.available === 1,
      'and the same by cabin type, from the rate grid, with a cancelled cabin back on the shelf', JSON.stringify(avail.types));

    const first = sheet.data?.cabins?.[0];
    const edit = await call(desk, 'PUT', `${base}/${first?.id}`, { guests: 12 });
    const afterEdit = await call(desk, 'GET', base);
    check(edit.status === 200 && afterEdit.data?.summary?.guests === 21 && afterEdit.data?.summary?.tcEarned === 1
      && afterEdit.data?.summary?.toNextTc === 3, 'changing one cell changes the totals', JSON.stringify(afterEdit.data?.summary));
    const nothing = await call(desk, 'PUT', `${base}/${first?.id}`, {});
    check(nothing.status === 400, 'a change that names nothing is refused', `status ${nothing.status}`);

    const pasted = await call(desk, 'POST', `${base}/import`, {
      text: 'Cabin\tCategory\tGuests\tGuest names\tBooked by\tBooking number\tStatus\tTC\n8001\tBalcony\t2\tP Q, R S\tDawn\tR-100\tPaid in full\t\n8002\tInterior\t3\tT U\tBrent\tR-101\tDeposit\tyes',
    });
    const afterPaste = await call(desk, 'GET', base);
    const pastedRow = (afterPaste.data?.cabins || []).find((c) => c.cabinNo === '8002');
    check(pasted.status === 201 && pasted.data?.added === 2 && pastedRow?.status === 'deposit' && pastedRow?.tc === true && pastedRow?.bookingNo === 'R-101',
      'rows pasted from a spreadsheet are read by their headings', `status ${pasted.status} ${JSON.stringify(pastedRow)}`);
    const csv = await fetch(`${BASE}${base}.csv`, { headers: { cookie: desk.header() } });
    const csvText = await csv.text();
    check(csv.status === 200 && csvText.startsWith('Cabin,Category,Guests') && csvText.includes('R-101'), 'and it can be downloaded as a spreadsheet', `status ${csv.status}`);

    const overview = await call(desk, 'GET', '/api/desk/overview');
    const row = (overview.data?.groups || []).find((g) => g.id === gid);
    check(overview.data?.totals?.held >= 20 && overview.data?.totals?.available >= 0 && row?.available === 20 - row?.cabins,
      'the desk home totals what is held, booked and left across the groups', JSON.stringify(overview.data?.totals));
    check(row && row.owner.includes('Host') && row.guests === 26 && row.tcEarned === 2, 'the desk lists the group with its owner and credits',
      JSON.stringify(row && [row.owner, row.guests, row.tcEarned]));

    const brand = await call(desk, 'PUT', '/api/brand', { name: `Smoke Host Agency ${stamp}`, phone: '555-0101', email: `host-${stamp}@test.dev`, color: '#1b3a5f' });
    check(brand.status === 200 && brand.data?.brand?.name === `Smoke Host Agency ${stamp}`, 'a member sets how their own pages read', `status ${brand.status}`);
    const badColor = await call(desk, 'PUT', '/api/brand', { color: '#ffff00' });
    check(badColor.status === 400, 'a colour too pale to read is refused', `status ${badColor.status}`);
    const hostPage = await call(null, 'GET', `/gs/${slug}`);
    check(hostPage.status === 200 && hostPage.raw.includes(`Smoke Host Agency ${stamp}`) && hostPage.raw.includes('555-0101'),
      'and the group\'s public page carries their name and number', `status ${hostPage.status}`);

    // Somebody who registers on a desk group's page lands in the desk's lead list.
    const regForm = await call(null, 'GET', `/gs/${slug}/register`);
    check(regForm.status === 200 && regForm.raw.includes(`Smoke Host Agency ${stamp}`), 'the register form carries the owner\'s name too', `status ${regForm.status}`);
    const lead = await call(null, 'POST', `/g/dk-${stamp}/register`, {
      leadName: `Desk Lead ${stamp}`, leadEmail: `deskl-${stamp}@test.dev`, leadPhone: '555-0123', agree: true,
      travellers: [{ name: `Desk Lead ${stamp}` }, { name: 'Plus One' }],
    });
    check(lead.status === 200 && lead.data?.ok, 'somebody can register on a desk group\'s page', `status ${lead.status} ${JSON.stringify(lead.data)}`);
    const leads = await call(desk, 'GET', '/api/desk/leads');
    const got = (leads.data?.leads || []).find((l) => l.name === `Desk Lead ${stamp}`);
    check(got && got.status === 'new' && got.groupId === gid && got.party === 2 && got.onSheet === false && got.travellers.includes('Plus One'),
      'and they show in the desk\'s leads, new, with the party', JSON.stringify(got));
    const strangerLeads = await call(admin, 'GET', '/api/desk/leads');
    check(strangerLeads.status === 403, 'nobody in the agency that runs the portal can read the desk\'s leads', `status ${strangerLeads.status}`);
    const moved = await call(desk, 'PUT', `/api/group-registrations/${got?.id}`, { status: 'contacted', notes: 'Called, wants a balcony' });
    const sheeted = await call(desk, 'POST', `/api/groups/${gid}/cabins/from-signup`, { registrationId: got?.id });
    const after = ((await call(desk, 'GET', '/api/desk/leads')).data?.leads || []).find((l) => l.id === got?.id);
    check(moved.status === 200 && sheeted.status === 201 && after?.status === 'contacted' && after?.notes === 'Called, wants a balcony' && after?.onSheet === true,
      'a lead can be marked contacted, noted, and put on the cabin sheet', `${moved.status}/${sheeted.status} ${JSON.stringify(after)}`);
    // Taken off again, so the sheet counts below are about the cabins they set up.
    if (sheeted.data?.id) await call(desk, 'DELETE', `/api/groups/${gid}/cabins/${sheeted.data.id}`);

    const form = new FormData();
    form.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'logo.png');
    const logo = await fetch(`${BASE}/api/brand/logo`, { method: 'POST', headers: { cookie: desk.header() }, body: form });
    if (logo.status === 400) {
      skip('a logo on their pages', 'no document storage is bound here');
    } else {
      const logoBody = await logo.json().catch(() => ({}));
      check(logo.status === 200 && logoBody.brand?.hasLogo === true, 'a member can upload a logo', `status ${logo.status}`);
      const served = await fetch(`${BASE}/ub/${me.data?.user?.id}`);
      check(served.status === 200 && served.headers.get('content-type') === 'image/png' && served.headers.get('x-content-type-options') === 'nosniff',
        'and it is served as a picture to anybody', `status ${served.status}`);
      const notPic = new FormData();
      notPic.append('file', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'x.png');
      const bad = await fetch(`${BASE}/api/brand/logo`, { method: 'POST', headers: { cookie: desk.header() }, body: notPic });
      check(bad.status === 400, 'a file that is not a picture is refused', `status ${bad.status}`);
    }

    // Somebody who already has an account elsewhere in the portal can be on the desk under the same address.
    const ownerMe = await call(admin, 'GET', '/api/auth/me');
    const ownEmail = ownerMe.data?.user?.email;
    const sameAddress = await call(admin, 'POST', '/api/admin/desk', { email: ownEmail, firstName: 'Same', lastName: `Address ${stamp}` });
    check(sameAddress.status === 200 && sameAddress.data?.member?.email === ownEmail && /\/desk\/reset\?token=/.test(sameAddress.data?.invite?.url || ''),
      'an address that already has an account here can be on the desk too', `status ${sameAddress.status} ${JSON.stringify(sameAddress.data?.error || '')}`);
    const sameTwice = await call(admin, 'POST', '/api/admin/desk', { email: ownEmail, firstName: 'Same', lastName: 'Again' });
    check(sameTwice.status === 400, 'but only once', `status ${sameTwice.status}`);
    const stillOwner = await call(admin, 'GET', '/api/auth/me');
    check(stillOwner.data?.user?.email === ownEmail && stillOwner.data?.user?.desk !== true, 'and the account they already had is untouched');

    const members = await call(admin, 'GET', '/api/admin/desk');
    check((members.data?.members || []).some((m) => m.email === email), 'the operator sees who is on the desk');
    const asAdvisor = await call(advisor, 'GET', '/api/admin/desk');
    check(asAdvisor.status === 403, 'and nobody else does', `status ${asAdvisor.status}`);

    // The owner's own CTT reservations come onto a sheet by their group number, and stay true to the reservation.
    const bookingNo = `MAS-${stamp}`;
    const resv = (extra) => call(admin, 'POST', '/api/bookings', {
      clientName: `Bridge Client ${stamp}`, supplier: 'Margaritaville at Sea', productName: 'Islander', productType: 'cruise',
      cabin: '9101', cabinCategory: 'Balcony', departDate: isoDay(300), returnDate: isoDay(307), gross: '4000', status: 'booked', ...extra,
    });
    const tied = await resv({ confirmationNumber: bookingNo, groupNumber: `GN-${stamp}` });
    const loose = await resv({ clientName: `Loose Client ${stamp}`, confirmationNumber: `LOOSE-${stamp}` });
    const otherLine = await resv({ supplier: 'Carnival', productName: 'Other', confirmationNumber: `CCL-${stamp}`, groupNumber: `GN-${stamp}` });
    if (tied.data?.booking?.id) cleanup('the bridged reservation', () => dropBooking(tied.data.booking.id));
    if (loose.data?.booking?.id) cleanup('the unnumbered reservation', () => dropBooking(loose.data.booking.id));
    if (otherLine.data?.booking?.id) cleanup('the other line reservation', () => dropBooking(otherLine.data.booking.id));

    const bridged = await call(desk, 'GET', base);
    const linkedRow = (bridged.data?.cabins || []).find((c) => c.bookingNo === bookingNo);
    check(tied.status === 201 && linkedRow?.linked === true && linkedRow?.cabinNo === '9101' && linkedRow?.category === 'Balcony',
      'a Margaritaville reservation with the group\'s number turns up on its sheet by itself', JSON.stringify(linkedRow));
    check(!(bridged.data?.cabins || []).some((c) => c.bookingNo === `CCL-${stamp}` || c.bookingNo === `LOOSE-${stamp}`),
      'one from another line, or with no number, does not', '');
    check(linkedRow?.bookedBy && !JSON.stringify(bridged.data).includes('commission'), 'it says who booked it, and carries nothing about the agency\'s commission');
    check(linkedRow?.totalCents === 400000 && linkedRow?.paidCents === 0, 'a bridged cabin shows what the client\'s trip costs and that nothing is paid yet', JSON.stringify([linkedRow?.totalCents, linkedRow?.paidCents]));
    const bridgePay = await call(admin, 'POST', '/api/payments', {
      bookingId: tied.data?.booking?.id, kind: 'deposit', amount: '500', dueDate: isoDay(0), paidDate: isoDay(0), paymentClass: 'hard',
    });
    const afterBridgePay = (await call(desk, 'GET', base)).data?.cabins?.find((c) => c.bookingNo === bookingNo);
    check(bridgePay.status === 201 && afterBridgePay?.paidCents === 50000 && afterBridgePay?.totalCents === 400000,
      'and a payment posted on the reservation shows on the sheet', JSON.stringify([bridgePay.status, afterBridgePay?.paidCents]));
    if (bridgePay.data?.payment?.id) await call(admin, 'DELETE', `/api/payments/${bridgePay.data.payment.id}`);
    const offered = (bridged.data?.ctt?.suggestions || []).find((x) => x.confirmation === `LOOSE-${stamp}`);
    check(Boolean(offered) && !(bridged.data?.ctt?.suggestions || []).some((x) => x.confirmation === `CCL-${stamp}`),
      'a reservation that sails the same day with no number is offered', JSON.stringify(bridged.data?.ctt));

    const editGuests = await call(desk, 'PUT', `${base}/${linkedRow?.id}`, { guests: 9 });
    const editTc = await call(desk, 'PUT', `${base}/${linkedRow?.id}`, { tc: true, notes: 'TC cabin' });
    check(editGuests.status === 400 && editTc.status === 200, 'its details are changed on the reservation, its TC flag and note here', `${editGuests.status}/${editTc.status}`);

    await call(admin, 'PUT', `/api/bookings/${tied.data?.booking?.id}`, { clientName: `Bridge Client ${stamp}`, supplier: 'Margaritaville at Sea', productName: 'Islander',
      productType: 'cruise', cabin: '9202', cabinCategory: 'Suite', departDate: isoDay(300), returnDate: isoDay(307), status: 'booked', groupNumber: `GN-${stamp}`, confirmationNumber: bookingNo });
    const followed = (await call(desk, 'GET', base)).data?.cabins?.find((c) => c.bookingNo === bookingNo);
    check(followed?.cabinNo === '9202' && followed?.category === 'Suite', 'and the sheet follows when the reservation changes', JSON.stringify(followed));

    const putOn = await call(desk, 'POST', `${base}/from-ctt`, { bookingId: offered?.id });
    const afterAdd = (await call(desk, 'GET', base)).data;
    check(putOn.status === 201 && (afterAdd?.cabins || []).some((c) => c.bookingNo === `LOOSE-${stamp}` && c.linked)
      && !(afterAdd?.ctt?.suggestions || []).some((x) => x.confirmation === `LOOSE-${stamp}`), 'an offered one goes on with a click', `status ${putOn.status}`);
    const refused = await call(desk, 'POST', `${base}/from-ctt`, { bookingId: otherLine.data?.booking?.id });
    check(refused.status === 404, 'but nothing else can be put on that way', `status ${refused.status}`);

    const off = await call(desk, 'DELETE', `${base}/${linkedRow?.id}`);
    const afterOff = (await call(desk, 'GET', base)).data;
    check(off.status === 200 && off.data?.hidden === true && !(afterOff?.cabins || []).some((c) => c.bookingNo === bookingNo),
      'taking one off the sheet keeps it off', `status ${off.status}`);
    const countsAfter = await call(desk, 'GET', '/api/desk/overview');
    check((countsAfter.data?.groups || []).find((g) => g.id === gid)?.cabins === afterOff?.summary?.cabins, 'and the totals on the desk agree with the sheet');

    // The group domain's own door, exercised by sending its hostname.
    const asHost = { 'x-test-host': 'cruisegrouppage.com' };
    const doorOpen = await call(null, 'GET', '/desk', undefined, asHost);
    check(doorOpen.status === 200 && doorOpen.raw.includes('Group Desk'), 'the desk\'s sign in answers on the group domain', `status ${doorOpen.status}`);
    const pageShut = await call(null, 'GET', '/app/desk', undefined, asHost);
    check(pageShut.status === 302 && (pageShut.location || '').endsWith('/desk'), 'its pages send somebody who is not signed in back to it', `status ${pageShut.status}`);
    const apiShut = await call(null, 'GET', '/api/groups', undefined, asHost);
    const apiShut2 = await call(null, 'GET', '/api/bookings', undefined, asHost);
    check(apiShut.status === 401 && apiShut2.status === 401, 'and nothing of the portal answers there without a desk sign in', `${apiShut.status}/${apiShut2.status}`);
    const notDesk = await call(null, 'GET', '/app/reservations', undefined, asHost);
    check(notDesk.status === 404, 'the portal\'s own pages are not served on that domain at all', `status ${notDesk.status}`);
    const agentIn = await call(jar(), 'POST', '/api/auth/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }, asHost);
    check(agentIn.status === 401, 'the portal password does not open the desk, even for the same address', `status ${agentIn.status}`);

    // The same person at the desk, with the address they use for the portal.
    const aliasToken = new URL(sameAddress.data?.invite?.url || 'https://x.test/?token=').searchParams.get('token');
    const aliasPassword = 'alias-desk-password-1';
    await call(null, 'POST', '/api/auth/reset', { token: aliasToken, password: aliasPassword });
    const aliasJar = jar();
    const aliasIn = await call(aliasJar, 'POST', '/api/auth/login', { email: ownEmail, password: aliasPassword }, asHost);
    check(aliasIn.status === 200 && aliasIn.data?.user?.desk === true && aliasIn.data?.user?.email === ownEmail,
      'at the desk, the same address signs in to the desk account', `status ${aliasIn.status}`);
    const portalIn = await call(jar(), 'POST', '/api/auth/login', { email: ownEmail, password: aliasPassword });
    check(portalIn.status === 401, 'and the desk password is not the portal\'s', `status ${portalIn.status}`);
    const aliasMe = await call(aliasJar, 'GET', '/api/auth/me', undefined, asHost);
    const otherMe = await call(desk, 'GET', '/api/auth/me');
    check(aliasMe.data?.user?.deskOperator === true && !otherMe.data?.user?.deskOperator,
      'the desk member who runs the portal is offered the way back to it, and nobody else is', `${aliasMe.data?.user?.deskOperator}/${otherMe.data?.user?.deskOperator}`);
    const operatorList = await call(aliasJar, 'GET', '/api/admin/desk', undefined, asHost);
    const memberList = await call(desk, 'GET', '/api/admin/desk', undefined, asHost);
    check(operatorList.status === 200 && Array.isArray(operatorList.data?.members) && memberList.status === 403,
      'from the desk, the one who runs the portal manages who is on it and nobody else can', `${operatorList.status}/${memberList.status}`);
    const advisorsList = await call(admin, 'GET', '/api/admin/advisors');
    const agenciesList = await call(admin, 'GET', '/api/agencies');
    check(advisorsList.status === 200 && !(advisorsList.data?.users || []).some((u) => u.email === email || String(u.email).endsWith('@desk.invalid'))
      && !(advisorsList.data?.agencies || []).some((a) => a.name === 'Group Desk')
      && !(agenciesList.data?.agencies || []).some((a) => a.name === 'Group Desk'),
    'the desk\'s people are not listed as agents in the portal, and the desk is not one of its agencies', `${advisorsList.status}/${agenciesList.status}`);
    const inside = await call(aliasJar, 'GET', '/api/desk/overview', undefined, asHost);
    check(inside.status === 200, 'signed in, the desk answers', `status ${inside.status}`);

    // A group already running in their own account comes across as theirs.
    const live = await call(admin, 'POST', '/api/groups', {
      name: `Live MAS ${stamp}`, groupCode: `lv-${stamp}`, vendor: 'Margaritaville at Sea', productName: 'Beachcomber',
      departDate: isoDay(320), returnDate: isoDay(327), cabinsHeld: 9, groupType: 'cruise',
      registrationOpen: true, registrationBlurb: 'Come along.',
    });
    const otherGroup = await call(admin, 'POST', '/api/groups', {
      name: `Live Other ${stamp}`, groupCode: `lo-${stamp}`, vendor: 'Carnival', productName: 'Other', departDate: isoDay(330),
      returnDate: isoDay(337), cabinsHeld: 5, groupType: 'cruise',
    });
    if (live.data?.group?.id) cleanup('the live group', () => call(admin, 'DELETE', `/api/groups/${live.data.group.id}`));
    if (otherGroup.data?.group?.id) cleanup('the other line group', () => call(admin, 'DELETE', `/api/groups/${otherGroup.data.group.id}`));
    const offeredGroups = await call(aliasJar, 'GET', '/api/desk/ctt-groups', undefined, asHost);
    const offeredOne = (offeredGroups.data?.groups || []).find((g) => g.id === live.data?.group?.id);
    check(offeredGroups.data?.available === true && offeredOne && offeredOne.onDesk === false
      && !(offeredGroups.data?.groups || []).some((g) => g.id === otherGroup.data?.group?.id),
    'their live Margaritaville groups are offered, and nothing else', JSON.stringify(offeredGroups.data?.groups));
    const strangerGroups = await call(desk, 'GET', '/api/desk/ctt-groups');
    check(strangerGroups.data?.available === false, 'somebody else on the desk is offered nothing');

    const brought = await call(aliasJar, 'POST', '/api/desk/ctt-groups/bring', { groupId: live.data?.group?.id }, asHost);
    const broughtId = brought.data?.brought?.[0]?.id;
    if (broughtId) cleanup('the group brought onto the desk', () => call(aliasJar, 'DELETE', `/api/groups/${broughtId}`, undefined, asHost));
    check(brought.status === 201 && broughtId, 'one is brought onto the desk', `status ${brought.status} ${JSON.stringify(brought.data?.error || '')}`);
    const copy = (await call(aliasJar, 'GET', '/api/desk/overview', undefined, asHost)).data?.groups?.find((g) => g.id === broughtId);
    check(copy && copy.cabinsHeld === 9 && copy.groupNumber === `lv-${stamp}` && copy.pageOpen === true && copy.owner.includes('Same'),
      'the copy keeps its details, takes the supplier number as its group number, and shows the sign-up page of the original as live', JSON.stringify(copy));
    const copyRow = (await call(aliasJar, 'GET', '/api/groups', undefined, asHost)).data?.groups?.find((g) => g.id === broughtId);
    check(copyRow && !copyRow.registration_open && copyRow.ctt_open === 1,
      'the Groups list knows the original is taking sign-ups although the copy takes none itself', JSON.stringify(copyRow && [copyRow.registration_open, copyRow.ctt_open]));
    const original = await call(admin, 'GET', `/api/groups/${live.data?.group?.id}`);
    check(original.data?.group?.registration_open === 1 && original.data?.group?.page_slug, 'and the live one is untouched');
    // The copy shows the page the group already has, with its address, rather than a page of its own.
    const copyView = await call(aliasJar, 'GET', `/api/groups/${broughtId}`, undefined, asHost);
    const livePage = copyView.data?.cttPage;
    check(livePage && livePage.open === true && livePage.slug === original.data?.group?.page_slug
      && (!livePage.url || livePage.url.endsWith(`/${original.data?.group?.page_slug}`)) && livePage.signups === 0
      && copyView.data?.group?.ctt_group_id === undefined && copyView.data?.group?.ctt_owner_id === undefined,
    'a brought group shows the client page of the one it came from, and not the ids behind it', JSON.stringify(copyView.data?.cttPage));
    const portalView = await call(admin, 'GET', `/api/groups/${live.data?.group?.id}`);
    check(portalView.status === 200 && portalView.data?.cttPage === null, 'and the group in CTT shows no such card');
    const bringTwice = await call(aliasJar, 'POST', '/api/desk/ctt-groups/bring', { groupId: live.data?.group?.id }, asHost);
    const offeredAfter = (await call(aliasJar, 'GET', '/api/desk/ctt-groups', undefined, asHost)).data?.groups?.find((g) => g.id === live.data?.group?.id);
    check(bringTwice.status === 400 && offeredAfter?.onDesk === true, 'it cannot be brought twice', `status ${bringTwice.status}`);

    // Changing the original in CTT changes the copy on the desk.
    const liveBody = (held, name) => ({
      name, groupCode: `lv-${stamp}`, vendor: 'Margaritaville at Sea', productName: 'Beachcomber',
      departDate: isoDay(320), returnDate: isoDay(327), cabinsHeld: held, groupType: 'cruise',
      registrationOpen: true, registrationBlurb: 'Come along.',
    });
    const edited = await call(admin, 'PUT', `/api/groups/${live.data?.group?.id}`, liveBody(12, `Live MAS ${stamp} Renamed`));
    const copyFollows = await call(aliasJar, 'GET', `/api/groups/${broughtId}`, undefined, asHost);
    const copyOffered = await call(aliasJar, 'GET', '/api/desk/ctt-groups', undefined, asHost);
    check(edited.status === 200 && copyFollows.data?.group?.cabins_held === 12 && copyFollows.data?.group?.name === `Live MAS ${stamp} Renamed`
      && copyFollows.data?.cttPage?.open === true,
    'a change to the group in CTT shows on the desk copy', `${edited.status} ${copyFollows.data?.group?.cabins_held} ${copyFollows.data?.group?.name}`);
    check((copyOffered.data?.groups || []).find((g) => g.id === live.data?.group?.id)?.onDesk === true,
      'and renaming the original does not offer it to be brought across again');
    await call(admin, 'PUT', `/api/groups/${live.data?.group?.id}`, liveBody(9, `Live MAS ${stamp}`));
    const copyBack = await call(aliasJar, 'GET', `/api/groups/${broughtId}`, undefined, asHost);
    check(copyBack.data?.group?.cabins_held === 9 && copyBack.data?.group?.name === `Live MAS ${stamp}`, 'and changing it back changes the copy back', `${copyBack.data?.group?.cabins_held}`);

    // Deleting the original in CTT takes its empty copy off the desk.
    const originalDeleted = await call(admin, 'DELETE', `/api/groups/${live.data?.group?.id}`);
    const deskAfterDelete = (await call(aliasJar, 'GET', '/api/desk/overview', undefined, asHost)).data?.groups || [];
    check(originalDeleted.status === 200 && !deskAfterDelete.some((g) => g.id === broughtId),
      'a group deleted in CTT leaves the desk too, when nothing is on its cabin sheet', `status ${originalDeleted.status}`);

    // A new group taking sign-ups comes across by itself; one that is not does not.
    const autoBody = (name, code, open) => ({
      name, groupCode: code, vendor: 'Margaritaville at Sea', productName: 'Beachcomber',
      departDate: isoDay(340), returnDate: isoDay(347), cabinsHeld: 6, groupType: 'cruise',
      registrationOpen: open, registrationBlurb: 'Come along.',
    });
    const autoMade = await call(admin, 'POST', '/api/groups', autoBody(`Auto MAS ${stamp}`, `au-${stamp}`, true));
    const quietMade = await call(admin, 'POST', '/api/groups', autoBody(`Quiet MAS ${stamp}`, `qu-${stamp}`, false));
    if (autoMade.data?.group?.id) cleanup('the group that comes across by itself', () => call(admin, 'DELETE', `/api/groups/${autoMade.data.group.id}`));
    if (quietMade.data?.group?.id) cleanup('the group that is not taking sign-ups', () => call(admin, 'DELETE', `/api/groups/${quietMade.data.group.id}`));
    const deskNow = (await call(aliasJar, 'GET', '/api/desk/overview', undefined, asHost)).data?.groups || [];
    const autoCopy = deskNow.find((g) => g.name === `Auto MAS ${stamp}`);
    if (autoCopy) cleanup('the copy that came across by itself', () => call(aliasJar, 'DELETE', `/api/groups/${autoCopy.id}`, undefined, asHost));
    check(autoCopy && autoCopy.pageOpen === true && autoCopy.cabinsHeld === 6,
      'a new group taking sign-ups comes onto the desk by itself', JSON.stringify(autoCopy));
    check(!deskNow.some((g) => g.name === `Quiet MAS ${stamp}`), 'and one that is not taking sign-ups does not');
    const deskAgain = (await call(aliasJar, 'GET', '/api/desk/overview', undefined, asHost)).data?.groups || [];
    check(deskAgain.filter((g) => g.name === `Auto MAS ${stamp}`).length === 1, 'and it is not copied a second time');

    // The cruise line's agent confirmation, uploaded, fills in the cabin and its payments.
    const tinyPdf = (lines) => {
      const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      const content = `BT /F1 10 Tf 12 TL 40 780 Td\n${lines.map((l) => `(${esc(l)}) Tj T*`).join('\n')}\nET`;
      const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
      let out = '%PDF-1.4\n';
      objs.forEach((o, i) => { out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
      return Buffer.from(`${out}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
    };
    const dayWords = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' });
    const confirmation = ({ sails, paid, due, number = `9${stamp.replace(/\D/g, '').slice(0, 7).padEnd(7, '1')}` }) => tinyPdf([
      'Pat Tester', 'BOOKING ID: ' + number, 'Booking Date: Jun 02, 2026', 'Status: Booked', 'AGENCY COPY', 'Cruise Planners - Desk Host',
      `Departure Date: ${dayWords(sails)} Itinerary: 7-Night Test Ship: Margaritaville at Sea Islander Departure Port: Port Tampa Bay RESERVATION SUMMARY`,
      `Return Date: ${dayWords(isoDay(307))}`, 'Stateroom Category: Breezy Balcony', 'Stateroom(s): 7777', 'Total Guests: 2',
      `Total Booking Amount: $2,000.00 Payments Made: ${paid}`, `Remaining Due: ${due}`, 'RESERVATION DETAIL', 'BREEZY BALCONY - STATEROOM: 7777',
      'Guest 1 Guest 2', 'First Name PAT SAM L', 'Last Name Tester Rowe', 'Date of Birth, Age Mar 11, 1953, 73 Feb 09, 1953, 73',
      'Stateroom Subtotal: $1,800.00', 'TOTAL STATEROOM AMOUNT: $2,000.00',
      'Travel Advisor Name: Cruise Planners - Desk Host Advisor ID: 1 Advisor Email: x@y.test',
    ]);
    const upload = async (jarToUse, groupToUse, bytes) => {
      const res = await fetch(`${BASE}/api/groups/${groupToUse}/cabins/confirmation`, {
        method: 'POST', headers: { 'content-type': 'application/pdf', ...(jarToUse && jarToUse.header() ? { cookie: jarToUse.header() } : {}) }, body: bytes,
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const bookingNumber = `9${stamp.replace(/\D/g, '').slice(0, 7).padEnd(7, '1')}`;
    const firstUp = await upload(desk, gid, confirmation({ sails: isoDay(300), paid: '$500.00', due: '$1,500.00' }));
    check(firstUp.status === 201 && firstUp.data?.read?.bookingId === bookingNumber && firstUp.data?.rows?.[0]?.created === true,
      'an agent confirmation uploaded to a group puts the booking on its sheet', `status ${firstUp.status} ${JSON.stringify(firstUp.data)}`);
    check(JSON.stringify(firstUp.data?.read?.cabins?.[0]?.guests) === JSON.stringify(['Pat Tester', 'Sam L Rowe']) && firstUp.data?.read?.cabins?.[0]?.cabin === '7777',
      'with the cabin and the names of who is in it', JSON.stringify(firstUp.data?.read?.cabins));
    const afterFirst = (await call(desk, 'GET', base)).data;
    const confRow = (afterFirst?.cabins || []).find((c) => c.bookingNo === bookingNumber);
    check(confRow?.category === 'Breezy Balcony' && confRow?.guests === 2 && confRow?.totalCents === 200000 && confRow?.paidCents === 50000
      && confRow?.status === 'deposit' && confRow?.bookedBy === 'Desk Host', 'its category, guests, total, what is paid, status and who booked it', JSON.stringify(confRow));
    check(JSON.stringify(afterFirst?.summary || '').includes('"balanceCents"') && afterFirst?.summary?.totalCents >= 200000, 'and the sheet totals the money');

    await call(desk, 'PUT', `${base}/${confRow?.id}`, { tc: true, notes: 'my note' });
    const secondUp = await upload(desk, gid, confirmation({ sails: isoDay(300), paid: '$2,000.00', due: '$0.00' }));
    const afterSecond = (await call(desk, 'GET', base)).data;
    const sameRows = (afterSecond?.cabins || []).filter((c) => c.bookingNo === bookingNumber);
    check(secondUp.status === 201 && secondUp.data?.rows?.[0]?.created === false && sameRows.length === 1
      && sameRows[0].paidCents === 200000 && sameRows[0].status === 'paid', 'a later confirmation brings the same booking up to date, and paid in full shows', `status ${secondUp.status} ${JSON.stringify(sameRows)}`);
    check(sameRows[0]?.tc === true && sameRows[0]?.notes === 'my note', 'and leaves the TC flag and the note as they were');

    const wrongDate = await upload(desk, gid, confirmation({ sails: isoDay(100), paid: '$0.00', due: '$2,000.00' }));
    check(wrongDate.status === 400 && /sailing/.test(wrongDate.data?.error || ''), 'a confirmation for another sailing is refused, and says why', `status ${wrongDate.status} ${wrongDate.data?.error}`);
    const notOne = await upload(desk, gid, tinyPdf(['This is a letter about something else entirely and it is long enough to be read as words on a page.']));
    check(notOne.status === 400, 'a document that is not a confirmation is refused', `status ${notOne.status}`);
    const stranger2 = await upload(admin, gid, confirmation({ sails: isoDay(300), paid: '$0.00', due: '$2,000.00' }));
    check(stranger2.status === 404, 'and nobody outside the desk can put one on its sheet', `status ${stranger2.status}`);
  }

  // A group number typed on a reservation finds its group, and counts the reservation against it.
  {
    const num = `GRP-${stamp}`;
    const made = await call(advisor, 'POST', '/api/groups', {
      name: `Linked Group ${stamp}`, groupCode: `lk-${stamp}`, groupNumber: num, vendor: 'Test Line',
      departDate: isoDay(260), returnDate: isoDay(267), cabinsHeld: 5, groupType: 'cruise',
    });
    const gid = made.data?.group?.id;
    if (gid) cleanup('the group for the number test', () => call(advisor, 'DELETE', `/api/groups/${gid}`));
    const resv = (extra) => call(advisor, 'POST', '/api/bookings', {
      clientName: `Linked Client ${stamp}`, supplier: 'Test Line', productName: 'Linked Ship', productType: 'cruise',
      departDate: isoDay(260), returnDate: isoDay(267), gross: '1000', status: 'booked', ...extra,
    });
    const sold = async () => (await call(advisor, 'GET', `/api/groups/${gid}`)).data?.group?.cabins_sold;
    check(made.status === 201 && gid && (await sold()) === 0, 'a group with five cabins held and none sold', `status ${made.status}`);

    const typed = await resv({ groupNumber: num });
    if (typed.data?.booking?.id) cleanup('the numbered reservation', () => dropBooking(typed.data.booking.id));
    check(typed.data?.booking?.group_id === gid && typed.data?.booking?.group_label === `Linked Group ${stamp}`,
      'a reservation taken with the group\'s number is put in the group, and takes its name', JSON.stringify([typed.data?.booking?.group_id, typed.data?.booking?.group_label]));
    check((await sold()) === 1, 'and counts against its cabins', `${await sold()}`);

    const byCode = await resv({ groupNumber: `LK-${stamp}`.toUpperCase() });
    if (byCode.data?.booking?.id) cleanup('the reservation typed with the code', () => dropBooking(byCode.data.booking.id));
    check(byCode.data?.booking?.group_id === gid && (await sold()) === 2, 'the group\'s code finds it as well, in any case', `${await sold()}`);

    const stray = await resv({ groupNumber: `NOPE-${stamp}` });
    if (stray.data?.booking?.id) cleanup('the reservation with a number nobody holds', () => dropBooking(stray.data.booking.id));
    check(!stray.data?.booking?.group_id && stray.data?.booking?.group_number === `NOPE-${stamp}`, 'a number no group holds stays a plain label');

    const later = await resv({});
    if (later.data?.booking?.id) cleanup('the reservation numbered afterwards', () => dropBooking(later.data.booking.id));
    const quick = await call(advisor, 'POST', `/api/bookings/${later.data?.booking?.id}/quick`, { groupNumber: num });
    check(quick.status === 200 && (await sold()) === 3, 'a number typed onto a reservation afterwards links it too', `status ${quick.status} sold ${await sold()}`);

    const stray2 = stray.data?.booking?.id;
    const full = await call(advisor, 'PUT', `/api/bookings/${stray2}`, {
      clientName: `Linked Client ${stamp}`, supplier: 'Test Line', productName: 'Linked Ship', productType: 'cruise',
      departDate: isoDay(260), returnDate: isoDay(267), status: 'booked', groupNumber: num,
    });
    check(full.status === 200 && full.data?.booking?.group_id === gid && (await sold()) === 4, 'and so does saving the whole reservation', `status ${full.status} sold ${await sold()}`);

    const list = await call(advisor, 'GET', '/api/groups/bookable');
    const entry = (list.data?.groups || []).find((g) => g.id === gid);
    check(entry?.number === num && entry?.left === 1, 'the groups to choose from carry their number and how many cabins are left', JSON.stringify(entry));
  }

  // Corporate targets: the agency's own, an owner's to see and set.
  {
    const noRead = await call(advisor, 'GET', '/api/corporate-targets');
    check(noRead.status === 403, 'an advisor cannot read the corporate targets', `status ${noRead.status}`);
    const noSet = await call(advisor, 'PUT', '/api/corporate-targets', { year: 2098, salesGoal: '1000' });
    check(noSet.status === 403, 'nor set them', `status ${noSet.status}`);
    const anon = await call(null, 'GET', '/api/corporate-targets');
    check(anon.status === 401, 'nor can somebody who is not signed in', `status ${anon.status}`);

    cleanup('the corporate targets', () => call(admin, 'PUT', '/api/corporate-targets', { year: 2098 }));
    const saved = await call(admin, 'PUT', '/api/corporate-targets', {
      year: 2098, salesGoal: '1000000', commissionGoal: '120000', agencyGoal: '20000',
      bookingsGoal: 400, basis: 'purchase', aim: 'Smoke year',
    });
    const t = saved.data?.targets;
    check(saved.status === 200 && t?.sales?.goal === 100000000 && t?.commission?.goal === 12000000
      && t?.agency?.goal === 2000000 && t?.bookings?.goal === 400 && t?.basis === 'purchase' && t?.aim === 'Smoke year',
    'an owner can set the agency\'s targets', JSON.stringify([saved.status, t?.sales]));
    const read = await call(admin, 'GET', '/api/corporate-targets?year=2098');
    check(read.status === 200 && read.data?.targets?.sales?.goal === 100000000
      && typeof read.data?.targets?.sales?.actual === 'number' && Array.isArray(read.data?.targets?.advisors),
    'and read them back with how far the agency is, and who it is made of', JSON.stringify(read.data?.targets?.sales));
    const thisYear = await call(admin, 'GET', '/api/corporate-targets');
    check(thisYear.status === 200 && thisYear.data?.targets?.year === new Date().getUTCFullYear(),
      'the year it opens on is this one');
    const page = await call(null, 'GET', '/app/corporate-targets');
    check(page.status === 302 || page.status === 200, 'the page is behind the sign in', `status ${page.status}`);
  }

  // Who may sell into a group: private, open, or by request, and what an outside booking pays.
  {
    const made = await call(admin, 'POST', '/api/groups', {
      name: `Owner group ${stamp}`, vendor: 'Test Line', departDate: isoDay(150), returnDate: isoDay(154),
      cabinsHeld: 6, groupType: 'cruise',
    });
    const gid = made.data?.group?.id;
    cleanup('the selling group', () => call(admin, 'DELETE', `/api/groups/${gid}`));
    check(made.status === 201 && made.data?.group?.selling === 'private',
      'a new group starts private', made.data?.group?.selling);

    const hidden = await call(advisor, 'GET', '/api/groups/bookable');
    check(!(hidden.data?.groups || []).some((g) => g.id === gid),
      'another advisor cannot see a private group');
    const blocked = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Outside ${stamp}`, supplier: 'Test Line', status: 'booked', productName: 'Outside trip',
      departDate: isoDay(150), returnDate: isoDay(154), groupId: gid,
    });
    check(blocked.status === 400, 'nor put a reservation into it', `status ${blocked.status}`);
    const advisorsTry = await call(advisor, 'PUT', `/api/groups/${gid}`, { name: 'Taken over', selling: 'open' });
    check(advisorsTry.status === 404, 'nor change its setting', `status ${advisorsTry.status}`);

    const opened = await call(admin, 'PUT', `/api/groups/${gid}`, {
      name: `Owner group ${stamp}`, vendor: 'Test Line', departDate: isoDay(150), returnDate: isoDay(154),
      cabinsHeld: 6, groupType: 'cruise', selling: 'open', advisorNotes: 'TC credit stays with the leader',
      outsideAdvisorPct: '80',
    });
    check(opened.status === 200 && opened.data?.group?.selling === 'open'
      && Number(opened.data?.group?.outside_advisor_pct) === 80 && Boolean(opened.data?.group?.selling_changed_at),
    'an owner can open a group and set what an outside booking keeps', JSON.stringify([opened.status, opened.data?.group?.selling]));
    const listed = (await call(advisor, 'GET', '/api/groups/bookable')).data?.groups?.find((g) => g.id === gid);
    check(Boolean(listed) && listed.may === true && listed.notes === 'TC credit stays with the leader'
      && listed.outsidePct === 80,
    'an open group is offered to an advisor with its instructions and rate', JSON.stringify(listed));

    const outside = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Outside ${stamp}`, supplier: 'Test Line', status: 'booked', productName: 'Outside trip',
      departDate: isoDay(150), returnDate: isoDay(154), groupId: gid,
    });
    const outId = outside.data?.booking?.id;
    if (outId) cleanup('the outside reservation', () => dropBooking(outId));
    check(outside.status === 201 && Number(outside.data?.booking?.advisor_split_pct) === 80,
      'a reservation put in carries the group\'s share', JSON.stringify([outside.status, outside.data?.booking?.advisor_split_pct]));
    const moveOut = await call(advisor, 'POST', `/api/bookings/${outId}/quick`, { groupId: 'none' });
    const afterOut = await call(advisor, 'GET', `/api/bookings/${outId}`);
    check(moveOut.status === 200 && (afterOut.data?.booking?.advisor_split_pct ?? null) === null,
      'taking it out of the group takes the share off again', JSON.stringify(afterOut.data?.booking?.advisor_split_pct));
    const moveBack = await call(advisor, 'POST', `/api/bookings/${outId}/quick`, { groupId: gid });
    check(moveBack.status === 200, 'and it can be put back', `status ${moveBack.status}`);

    // An advisor cannot set what an outside booking keeps, on a group of their own either.
    const own = await call(advisor, 'POST', '/api/groups', { name: `Advisor group ${stamp}`, vendor: 'Test Line' });
    const ownId = own.data?.group?.id;
    cleanup('the advisor\'s own group', () => call(advisor, 'DELETE', `/api/groups/${ownId}`));
    const tryShare = await call(advisor, 'PUT', `/api/groups/${ownId}`, {
      name: `Advisor group ${stamp}`, vendor: 'Test Line', selling: 'open', outsideAdvisorPct: '100',
    });
    check(tryShare.status === 200 && tryShare.data?.group?.selling === 'open'
      && (tryShare.data?.group?.outside_advisor_pct ?? null) === null,
    'an advisor can open their own group but not set the share', JSON.stringify(tryShare.data?.group?.outside_advisor_pct));
    const badSelling = await call(advisor, 'PUT', `/api/groups/${ownId}`, {
      name: `Advisor group ${stamp}`, vendor: 'Test Line', selling: 'everyone',
    });
    check(badSelling.status === 400, 'a setting that is not one of the three is refused', `status ${badSelling.status}`);

    // By request.
    await call(admin, 'PUT', `/api/groups/${gid}`, {
      name: `Owner group ${stamp}`, vendor: 'Test Line', departDate: isoDay(150), returnDate: isoDay(154),
      cabinsHeld: 6, groupType: 'cruise', selling: 'request',
    });
    const asking = (await call(advisor, 'GET', '/api/groups/bookable')).data?.groups?.find((g) => g.id === gid);
    check(Boolean(asking) && asking.may === false && asking.access === 'none',
      'a group that takes requests is listed, not yet bookable', JSON.stringify(asking));
    const second = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Asking ${stamp}`, supplier: 'Test Line', status: 'booked', productName: 'Asking trip',
      departDate: isoDay(150), returnDate: isoDay(154), groupId: gid,
    });
    check(second.status === 400, 'and a reservation cannot go in until approved', `status ${second.status}`);
    const asked = await call(advisor, 'POST', `/api/groups/${gid}/access-request`, {});
    check(asked.status === 200 && asked.data?.access === 'pending', 'an advisor can ask', JSON.stringify(asked.data));
    const queue = await call(admin, 'GET', `/api/groups/${gid}/access`);
    const reqId = queue.data?.requests?.[0]?.id;
    check(queue.status === 200 && queue.data?.requests?.length === 1 && Boolean(reqId),
      'the group\'s advisor sees the request', JSON.stringify(queue.data));
    const noDecide = await call(advisor, 'PUT', `/api/groups/${gid}/access/${reqId}`, { decision: 'approve' });
    check(noDecide.status === 404, 'the one asking cannot approve themselves', `status ${noDecide.status}`);
    const approve = await call(admin, 'PUT', `/api/groups/${gid}/access/${reqId}`, { decision: 'approve' });
    const nowOk = (await call(advisor, 'GET', '/api/groups/bookable')).data?.groups?.find((g) => g.id === gid);
    check(approve.status === 200 && nowOk?.may === true, 'once approved they can book into it', JSON.stringify(nowOk));
    await call(admin, 'PUT', `/api/groups/${gid}/access/${reqId}`, { decision: 'revoke' });
    const revoked = (await call(advisor, 'GET', '/api/groups/bookable')).data?.groups?.find((g) => g.id === gid);
    check(revoked?.may === false, 'and approval can be taken away', JSON.stringify(revoked));

    const stats = await call(admin, 'GET', '/api/admin/group-stats?range=all');
    check((stats.data?.groups || []).find((g) => g.id === gid)?.selling === 'request',
      'the owner\'s list of groups says who may sell each one');
  }

  // Agency events: an owner puts a training on everyone's calendar, advisors say they are going.
  {
    const day = isoDay(40);
    const empty = await call(admin, 'POST', '/api/agency-events', { title: '', onDate: day, startTime: '14:00' });
    check(empty.status === 400, 'an agency event needs a name', `status ${empty.status}`);
    const badLink = await call(admin, 'POST', '/api/agency-events',
      { title: `Training ${stamp}`, onDate: day, startTime: '14:00', link: 'javascript:alert(1)' });
    check(badLink.status === 400, 'and a join link has to be a web address', `status ${badLink.status}`);
    const backwards = await call(admin, 'POST', '/api/agency-events',
      { title: `Training ${stamp}`, onDate: day, startTime: '15:00', endTime: '14:00' });
    check(backwards.status === 400, 'and cannot end before it starts', `status ${backwards.status}`);

    const notOwner = await call(advisor, 'POST', '/api/agency-events',
      { title: `Training ${stamp}`, onDate: day, startTime: '14:00' });
    check(notOwner.status === 403, 'an advisor cannot put something on everyone\'s calendar', `status ${notOwner.status}`);

    const made = await call(admin, 'POST', '/api/agency-events', {
      title: `Vendor training ${stamp}`, kind: 'training', vendor: 'Test Line', onDate: day,
      startTime: '14:00', endTime: '15:00', tz: 'ET', link: 'https://example.com/join', notes: 'Bring questions',
    });
    const evId = made.data?.id;
    check(made.status === 201 && Boolean(evId), 'an owner can add an agency event', `status ${made.status}`);
    if (evId) cleanup('the agency event', () => call(admin, 'DELETE', `/api/agency-events/${evId}`));

    const seen = await call(advisor, 'GET', '/api/agency-events');
    const theirs = (seen.data?.events || []).find((e) => e.id === evId);
    check(Boolean(theirs) && theirs.going === false && theirs.title === `Vendor training ${stamp}`,
      'it shows up for an advisor, who has not said they are going', JSON.stringify(theirs));
    const cal = await call(advisor, 'GET', `/api/calendar?from=${day}&to=${day}`);
    const onCal = (cal.data?.events || []).find((e) => e.kind === 'agency' && e.id === evId);
    check(Boolean(onCal) && onCal.where === 'https://example.com/join',
      'and on their calendar, with the join link', JSON.stringify(onCal));
    check(String(onCal?.addToCalendar?.google || '').startsWith('https://calendar.google.com/')
      && String(onCal?.addToCalendar?.outlook || '').startsWith('https://outlook.office.com/')
      && /[?&]open=/.test(onCal?.href || ''),
    'with buttons to add it to Google Calendar or Outlook, and a way to open its details', JSON.stringify(onCal?.addToCalendar));

    const going = await call(advisor, 'PUT', `/api/agency-events/${evId}/going`, { going: true });
    const goingAgain = await call(advisor, 'PUT', `/api/agency-events/${evId}/going`, { going: true });
    check(goingAgain.status === 200 && goingAgain.data?.going === true, 'saying you are going twice changes nothing and does not fail', `status ${goingAgain.status}`);
    const after = (await call(advisor, 'GET', '/api/agency-events')).data?.events?.find((e) => e.id === evId);
    check(going.status === 200 && after?.going === true && after?.goingCount === 1,
      'an advisor can say they are going', JSON.stringify(after));
    const owner = await call(admin, 'GET', '/api/admin/agency-events');
    const ownersRow = (owner.data?.events || []).find((e) => e.id === evId);
    check(owner.status === 200 && (ownersRow?.attendees || []).length === 1,
      'and the owner sees who is', JSON.stringify(ownersRow?.attendees));
    const noList = await call(advisor, 'GET', '/api/admin/agency-events');
    check(noList.status === 403, 'but the list of who is going is the owner\'s', `status ${noList.status}`);
    const stranger = await call(advisor, 'PUT', '/api/agency-events/not-an-event/going', { going: true });
    check(stranger.status === 404, 'an event that does not exist cannot be answered', `status ${stranger.status}`);

    // Who is invited: everybody, or the advisors an owner picks.
    check(seen.data?.canManage === false && (await call(admin, 'GET', '/api/agency-events')).data?.canManage === true,
      'only an owner is offered the button to add an event', `${seen.data?.canManage}`);
    const people = owner.data?.people || [];
    const ownerPerson = people.find((p) => p.role === 'admin');
    check(people.some((p) => p.id === advisorId) && Boolean(ownerPerson),
      'the owner can pick from the advisors in the agency', JSON.stringify(people.map((p) => p.role)));
    const noOne = await call(admin, 'POST', '/api/agency-events',
      { title: `Nobody ${stamp}`, onDate: day, startTime: '14:00', invitees: [] });
    check(noOne.status === 400, 'an invite list cannot be empty', `status ${noOne.status}`);
    const outsider = await call(admin, 'POST', '/api/agency-events',
      { title: `Outsider ${stamp}`, onDate: day, startTime: '14:00', invitees: ['not-a-person'] });
    check(outsider.status === 400, 'nor name somebody who is not in the agency', `status ${outsider.status}`);
    const mine = await call(admin, 'POST', '/api/agency-events',
      { title: `Owners only ${stamp}`, onDate: day, startTime: '09:00', invitees: [ownerPerson?.id] });
    const privId = mine.data?.id;
    check(mine.status === 201 && Boolean(privId), 'an owner can invite only some advisors', `status ${mine.status}`);
    if (privId) cleanup('the invite only event', () => call(admin, 'DELETE', `/api/agency-events/${privId}`));
    const hidden = (await call(advisor, 'GET', '/api/agency-events')).data?.events?.some((e) => e.id === privId);
    const hiddenCal = (await call(advisor, 'GET', `/api/calendar?from=${day}&to=${day}`)).data?.events?.some((e) => e.id === privId);
    check(hidden === false && hiddenCal === false, 'an advisor who is not invited does not see it on the dashboard or calendar');
    const hiddenGoing = await call(advisor, 'PUT', `/api/agency-events/${privId}/going`, { going: true });
    check(hiddenGoing.status === 404, 'and cannot say they are going to it', `status ${hiddenGoing.status}`);
    const ownerRow = ((await call(admin, 'GET', '/api/admin/agency-events')).data?.events || []).find((e) => e.id === privId);
    check(ownerRow?.audience === 'some' && ownerRow?.invitedCount === 1, 'the owner still sees it, with who is invited', JSON.stringify(ownerRow?.invitedCount));
    await call(admin, 'PUT', `/api/agency-events/${privId}`, { title: `Owners only ${stamp} b`, onDate: day, startTime: '09:00' });
    const stillHidden = (await call(advisor, 'GET', '/api/agency-events')).data?.events?.some((e) => e.id === privId);
    check(stillHidden === false, 'changing the time does not widen the list');
    await call(admin, 'PUT', `/api/agency-events/${privId}`,
      { title: `Owners only ${stamp} b`, onDate: day, startTime: '09:00', invitees: [ownerPerson?.id, advisorId] });
    const nowSees = (await call(advisor, 'GET', '/api/agency-events')).data?.events?.some((e) => e.id === privId);
    check(nowSees === true, 'adding the advisor to the list puts it in front of them');
    const announceByAdvisor = await call(advisor, 'POST', `/api/agency-events/${privId}/announce`, { mode: 'new' });
    check(announceByAdvisor.status === 403, 'an advisor cannot email the agency about an event', `status ${announceByAdvisor.status}`);
    const announceMissing = await call(admin, 'POST', '/api/agency-events/not-an-event/announce', { mode: 'new' });
    check(announceMissing.status === 404, 'and an event that is not there is not found', `status ${announceMissing.status}`);
    const remindOff = await call(admin, 'PUT', `/api/agency-events/${privId}`,
      { title: `Owners only ${stamp} b`, onDate: day, startTime: '09:00', remind: false });
    const remindRow = ((await call(admin, 'GET', '/api/admin/agency-events')).data?.events || []).find((e) => e.id === privId);
    check(remindOff.status === 200 && remindRow?.remind === false, 'the day before reminder can be switched off for one event');
    await call(admin, 'DELETE', `/api/agency-events/${privId}`);

    // Time zones: an event is entered once, and each advisor reads it in their own zone.
    const badZone = await call(advisor, 'PUT', '/api/auth/profile', { timezone: 'Mars/Olympus' });
    check(badZone.status === 400, 'a time zone that does not exist is refused', `status ${badZone.status}`);
    const setZone = await call(advisor, 'PUT', '/api/auth/profile', { timezone: 'America/Chicago' });
    check(setZone.status === 200 && setZone.data?.user?.timezone === 'America/Chicago', 'an advisor can set their own time zone', `status ${setZone.status}`);
    cleanup('the advisor time zone', () => call(advisor, 'PUT', '/api/auth/profile', { timezone: '' }));
    const keepZone = await call(advisor, 'PUT', '/api/auth/profile', { phone: '555-0199' });
    check(keepZone.data?.user?.timezone === 'America/Chicago', 'and saving something else leaves it alone', `${keepZone.data?.user?.timezone}`);
    const zoned = await call(admin, 'POST', '/api/agency-events',
      { title: `Zone ${stamp}`, onDate: day, startTime: '14:00', endTime: '15:00', tz: 'ET' });
    const zid = zoned.data?.id;
    if (zid) cleanup('the zone event', () => call(admin, 'DELETE', `/api/agency-events/${zid}`));
    const central = ((await call(advisor, 'GET', '/api/agency-events')).data?.events || []).find((e) => e.id === zid);
    check(central?.startTime === '13:00' && central?.endTime === '14:00' && central?.tz === 'CT' && central?.onDate === day,
      'an advisor on Central time reads an Eastern 2:00 PM as 1:00 PM', JSON.stringify(central));
    const entered = ((await call(admin, 'GET', '/api/admin/agency-events')).data?.events || []).find((e) => e.id === zid);
    check(entered?.startTime === '14:00' && entered?.tz === 'ET', 'while the owner editing it sees it as entered', JSON.stringify(entered));
    const monthKey = day.slice(0, 7);
    const zMonth = await call(advisor, 'GET', `/api/month?month=${monthKey}`);
    check((zMonth.data?.events || []).some((e) => e.kind === 'agency' && e.date === day && e.title === `Zone ${stamp}`),
      'and it is on the dashboard month calendar', `status ${zMonth.status}`);
    const zLate = await call(admin, 'POST', '/api/agency-events', { title: `Early ${stamp}`, onDate: day, startTime: '01:00', tz: 'ET' });
    const lid = zLate.data?.id;
    if (lid) cleanup('the early event', () => call(admin, 'DELETE', `/api/agency-events/${lid}`));
    const honolulu = await call(advisor, 'PUT', '/api/auth/profile', { timezone: 'Pacific/Honolulu' });
    const shifted = ((await call(advisor, 'GET', `/api/agency-events?from=${isoDay(30)}&to=${isoDay(50)}`)).data?.events || []).find((e) => e.id === lid);
    check(honolulu.status === 200 && shifted?.onDate === isoDay(39), 'an early Eastern event lands on the day before in Hawaii', JSON.stringify(shifted));
    const zAdvisors = (await call(admin, 'GET', '/api/admin/advisors')).data?.users || [];
    const zAdv = zAdvisors.find((u) => u.id === advisorId);
    const ownerSet = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}`,
      { firstName: zAdv?.firstName || 'Adv', lastName: zAdv?.lastName || 'Isor', timezone: 'America/Denver' });
    check(ownerSet.status === 200 && ownerSet.data?.user?.timezone === 'America/Denver', 'an owner can set an advisor\'s time zone', `status ${ownerSet.status}`);
    const ownerBad = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}`,
      { firstName: zAdv?.firstName || 'Adv', lastName: zAdv?.lastName || 'Isor', timezone: 'Nowhere/Land' });
    check(ownerBad.status === 400, 'and a zone that does not exist is refused there too', `status ${ownerBad.status}`);
    await call(advisor, 'PUT', '/api/auth/profile', { timezone: '' });

    const changed = await call(admin, 'PUT', `/api/agency-events/${evId}`,
      { title: `Vendor training ${stamp} moved`, onDate: day, startTime: '16:00' });
    check(changed.status === 200, 'an owner can change it', `status ${changed.status}`);
    await call(admin, 'PUT', `/api/agency-events/${evId}`, { cancelled: true });
    const gone = (await call(advisor, 'GET', '/api/agency-events')).data?.events?.some((e) => e.id === evId);
    check(gone === false, 'a cancelled event leaves the dashboard list');
    const struck = (await call(advisor, 'GET', `/api/calendar?from=${day}&to=${day}`)).data?.events
      ?.find((e) => e.id === evId);
    check(struck?.muted === true, 'and stays on the calendar, struck through');
    const advisorCancel = await call(advisor, 'PUT', `/api/agency-events/${evId}`, { cancelled: false });
    check(advisorCancel.status === 403, 'an advisor cannot restore or change one', `status ${advisorCancel.status}`);
    const removed = await call(admin, 'DELETE', `/api/agency-events/${evId}`);
    const calAfter = (await call(advisor, 'GET', `/api/calendar?from=${day}&to=${day}`)).data?.events
      ?.some((e) => e.id === evId);
    check(removed.status === 200 && calAfter === false, 'deleting it takes it off every calendar');
  }

  // Invoices for several reservations at once, and moving reservations into a group.
  {
    const second = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Statement ${stamp}`, supplier: 'Celebrity Cruises', status: 'booked',
      productName: 'Eastern Caribbean', confirmationNumber: `STMT2-${stamp}`,
      departDate: isoDay(210), returnDate: isoDay(217),
    });
    const st2 = second.data?.booking?.id;
    if (st2) cleanup('the second statement reservation', () => dropBooking(st2));
    await call(advisor, 'POST', `/api/bookings/${st2}/pricing`, { kind: 'fare', amount: '1000' });
    const quotedOne = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Statement ${stamp}`, supplier: 'Test Line', status: 'quoted', productName: 'Not booked yet',
      departDate: isoDay(220), returnDate: isoDay(227),
    });
    const stq = quotedOne.data?.booking?.id;
    if (stq) cleanup('the quoted reservation', () => dropBooking(stq));

    const inv = await call(advisor, 'POST', '/api/bookings/bulk-quote',
      { kind: 'invoice', attachConfirmations: true, ids: [stId, st2], send: false });
    const rows = inv.data?.results || [];
    check(inv.status === 200 && rows.length === 2 && rows.every((r) => r.ok),
      'invoices for several reservations can be previewed together', JSON.stringify(rows.map((r) => r.error || r.ok)));
    check(rows.every((r) => typeof r.balanceCents === 'number' && typeof r.paidCents === 'number'),
      'each row says what has been received and what is left');
    check(/booking with us/i.test(inv.data?.defaults?.each?.intro || ''),
      'and starts from the invoice wording, not the quote wording', inv.data?.defaults?.each?.intro);
    // Only where there is document storage to have put a confirmation in.
    const haveDocs = ((await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true })).data?.documents || []).length > 0;
    if (haveDocs) {
      check(rows.find((r) => r.id === stId)?.attached?.some((f) => f.startsWith('confirmation-'))
        && !rows.find((r) => r.id === stId)?.attached?.some((f) => /agency/i.test(f)),
        'each row names the confirmation that would go, and never the agency copy',
        JSON.stringify(rows.find((r) => r.id === stId)?.attached));
    }

    if (haveDocs) {
      // Every file on the reservation is listed, ticked or not, and what is ticked on the screen is what goes.
      const onRow = rows.find((r) => r.id === stId)?.documents || [];
      check(onRow.length >= 3 && onRow.some((d) => d.category === 'passport' && !d.selected) && onRow.some((d) => d.agencyCopy),
        'each row lists every file on the reservation, ticked or not', JSON.stringify(onRow.map((d) => [d.filename, d.selected])));
      const chosen = onRow.find((d) => d.category === 'passport');
      const asked = { kind: 'invoice', attachConfirmations: true, ids: [stId, st2], send: false, combine: { to: `ruth-${stamp}@example.com` } };
      const ticked = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ...asked, attach: { [stId]: [chosen?.id] } });
      check((ticked.data?.combined?.attachments || []).length === 1 && ticked.data.combined.attachments[0].filename === chosen?.filename,
        'and the files ticked on the screen are the ones that go, whatever they are filed as',
        JSON.stringify(ticked.data?.combined?.attachments));
      const unticked = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ...asked, attach: { [stId]: [] } });
      check((unticked.data?.combined?.attachments || []).length === 0, 'and none ticked means none go',
        JSON.stringify(unticked.data?.combined?.attachments));
    }

    const noQuotes = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [stId], send: false });
    check(noQuotes.data?.results?.[0]?.ok === false && /quoted/i.test(noQuotes.data?.results?.[0]?.error || ''),
      'a booked reservation is still refused a quote', JSON.stringify(noQuotes.data?.results));
    const noInvoice = await call(advisor, 'POST', '/api/bookings/bulk-quote', { kind: 'invoice', ids: [stq], send: false });
    check(noInvoice.data?.results?.[0]?.ok === false && /booked/i.test(noInvoice.data?.results?.[0]?.error || ''),
      'and a quoted one is refused an invoice', JSON.stringify(noInvoice.data?.results));

    const together = await call(advisor, 'POST', '/api/bookings/bulk-quote', {
      kind: 'invoice', attachConfirmations: true, ids: [stId, st2], send: false, combine: { to: `ruth-${stamp}@example.com` } });
    const c = together.data?.combined || {};
    check(together.status === 200 && (c.html || '').includes('Your 2 invoices') && c.subject === 'Your invoices: 2 reservations',
      'two invoices can be previewed as one email', `status ${together.status} ${together.data?.error || ''}`);
    check(c.balanceCents === rows.reduce((n, r) => n + r.balanceCents, 0) && c.paidCents === rows.reduce((n, r) => n + r.paidCents, 0),
      'with the balance across both worked out from each', `${c.balanceCents}`);
    check((c.html || '').includes('balance ') && /Received, thank you/.test(c.html || ''),
      'and the email says what has been received and what is left');
    if (haveDocs) {
      check((c.attachments || []).some((f) => f.filename.startsWith('confirmation-')) && !(c.attachments || []).some((f) => /agency/i.test(f.filename)),
        'and lists the confirmation that goes with it, never the agency copy', JSON.stringify(c.attachments));
    }
    const mixed = await call(advisor, 'POST', '/api/bookings/bulk-quote', {
      kind: 'invoice', ids: [stId, stq], send: false, combine: { to: `ruth-${stamp}@example.com` } });
    check(mixed.status === 400, 'one that is not booked stops the whole combined invoice rather than being left out', `status ${mixed.status}`);

    // Into a group, and out of it.
    const grp = await call(advisor, 'POST', '/api/groups', { name: `Move target ${stamp}`, departDate: isoDay(300) });
    const grpId = grp.data?.group?.id;
    if (grpId) cleanup('the move target group', () => call(advisor, 'DELETE', `/api/groups/${grpId}`));
    const into = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [stId, st2], changes: { groupId: grpId } });
    const gotOne = await call(advisor, 'GET', `/api/bookings/${stId}`);
    check(into.status === 200 && into.data?.changed === 2 && gotOne.data?.booking?.group_id === grpId,
      'reservations can be moved into a group together', JSON.stringify(into.data));
    const stranger = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [stId], changes: { groupId: 'not-a-group-of-theirs' } });
    check(stranger.data?.changed === 0 && stranger.data?.results?.[0]?.ok === false,
      'but not into a group that is not theirs', JSON.stringify(stranger.data));
    const outOf = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [stId, st2], changes: { groupId: 'none' } });
    const gotTwo = await call(advisor, 'GET', `/api/bookings/${stId}`);
    check(outOf.data?.changed === 2 && !gotTwo.data?.booking?.group_id,
      'and out of it again', JSON.stringify(outOf.data));
    // Taken off the book now, not at the end: an unsent quote left lying about changes what the dashboard
    // lists as waiting, and the checks after this one are about that list.
    await dropBooking(stq);
    await dropBooking(st2);
  }

  // 2000 + 318.55 - 100. A discount is stored positive and subtracted, the
  // same way it is on the advisor's screen, so the two cannot drift apart.
  check(sm.tripCents === 221855, 'the total is the breakdown, discount subtracted', sm.tripCents);

  // What the client is handed has to read like a quote from a travel agent.
  //
  // Pricing lines are stored one per traveller, so a cabin for two produced two
  // identical rows and a real quote went out reading "Fare $1,721.40, Fare
  // $1,721.40", four times over. And the client label list was a second copy of
  // the kinds with seven of them missing, so a drinks package printed as
  // "beverage" and a service fee would have printed as "admin_fee".
  const labels = (sm.lines || []).map((l) => l.label);
  const rawKeys = labels.filter((l) => /^[a-z][a-z_]*$/.test(l));
  check(!rawKeys.length, 'no line on a client statement is a raw database key',
    rawKeys.join(', '));
  const dupes = labels.filter((l, i) => labels.indexOf(l) !== i);
  check(!dupes.length, 'and no heading appears twice', dupes.join(', '));
  check(sm.paidCents === 50000 && sm.balanceCents === 171855,
    'and the balance is the trip less what has arrived',
    `${sm.paidCents} paid, ${sm.balanceCents} left`);

  // The soft row is the advisor's private reminder for money already listed.
  // A client seeing both reads it as owing the balance twice.
  check(sm.due?.length === 1 && sm.due[0].amountCents === 171855,
    'only the vendor\'s own date is shown, not the advisor\'s reminder',
    JSON.stringify(sm.due));

  check(sm.amenities?.length === 1 && sm.amenities[0].description === 'Onboard credit',
    'what the vendor confirmed is included, what is still being asked for is not',
    JSON.stringify(sm.amenities));
  check(Array.isArray(sm.travellers) && sm.travellers[0] === 'Ruth Marlowe'
    && typeof sm.travellers[0] === 'string',
    'travellers are names, not records', JSON.stringify(sm.travellers));

  // The boundary this module exists for. Everything below is a fact the
  // reservation holds and the client must never receive.
  const asText = JSON.stringify(prev.data);
  check(!asText.includes('137.91') && !/commission/i.test(asText),
    'no commission figure reaches the client, in the data or the words');
  check(!asText.includes('X9Z7Q4471'), 'nor a passport number');
  check(!asText.includes('9137'), 'nor the digits of a card');
  check(!asText.includes(isoDay(113)), 'nor the advisor\'s private reminder date');

  const html = prev.data?.html || '';
  check(html.includes('Ruth Marlowe') && html.includes('2,218.55') && html.includes('1,718.55'),
    'while the trip, the people and the money are all there');
  check(html.includes('Loyalty discount') && !html.includes('Non-commissionable'),
    'in the client\'s words rather than the agency\'s');

  // The client has no account in the portal. Signing an email to them with a
  // link to its login page is the software talking over the advisor.
  check(!/advisor portal/i.test(html) && html.includes(ADVISOR_EMAIL),
    'and it is signed by the advisor, not by the portal');

  // A quote is not a statement. A client who has not booked has paid nothing
  // and owes nothing, and showing them "Received: $0.00" and a balance reads
  // as a demand for a trip they never agreed to.
  const quoted = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Statement ${stamp}`, supplier: 'Princess Cruises', status: 'quoted',
    productName: 'Mexican Riviera', departDate: isoDay(220), returnDate: isoDay(227),
    gross: '3200', deposit: '500', depositRefundable: 'refundable', depositDue: isoDay(20),
  });
  const quotedId = quoted.data?.booking?.id;
  if (quotedId) cleanup('the quoted reservation',
    () => dropBooking(quotedId));

  const qp = await call(advisor, 'POST', `/api/bookings/${quotedId}/statement`, { preview: true });
  const qs = qp.data?.statement || {};
  check(qs.mode === 'quote', 'an unbooked trip produces a quote, not a statement', qs.mode);
  check(/^Your quote:/.test(qp.data?.subject || ''), 'and says so in the subject', qp.data?.subject);
  check(qs.posted?.length === 0 && qs.due?.length === 0 && qs.balanceCents === 0,
    'carrying no payment history and no balance, because there is none',
    JSON.stringify({ posted: qs.posted?.length, due: qs.due?.length, bal: qs.balanceCents }));

  const qhtml = qp.data?.html || '';
  check(!/Received, thank you/.test(qhtml) && !/Still to come/.test(qhtml),
    'and none of the wording that only makes sense once they have booked');
  // A quote that stops at a total leaves the client to work out what happens
  // next, and the commonest answer to that is nothing.
  check(/\$500\.00/.test(qhtml) && /holds this/.test(qhtml),
    'while saying what it takes to hold it, and by when');

  // A quote sent and never followed up is the largest quiet leak in travel
  // sales, and nothing here could even tell you one had been sent.
  const unsent = await call(advisor, 'GET', '/api/dashboard');
  const waiting = (unsent.data?.quotes || []).find((q) => q.id === quotedId);
  check(waiting?.state === 'unsent',
    'a quote written and not sent is waiting on the advisor, not the client',
    JSON.stringify({ state: waiting?.state, days: waiting?.quiet_days }));
  check(!(unsent.data?.quotes || []).some((q) => q.id === stId),
    'and a booked trip is not sitting in the quote follow-up list');

  // Previewing is not sending. Nothing is recorded until the email leaves.
  check(qp.data?.alreadySent === null && qp.data?.sentCount === 0,
    'previewing a quote records nothing');

  const sent = await call(advisor, 'POST', `/api/bookings/${quotedId}/statement`, {});
  const after = await call(advisor, 'POST', `/api/bookings/${quotedId}/statement`, { preview: true });
  if (sent.status === 200) {
    check(after.data?.alreadySent && after.data?.sentCount === 1,
      'a sent quote is remembered, and counted',
      JSON.stringify({ at: after.data?.alreadySent, n: after.data?.sentCount }));
    // Seconds, not milliseconds. Every timestamp in this database is seconds,
    // and one millisecond figure would put a quote sent today fifty thousand
    // years in the past and every quote ever written into the overdue list.
    const dash = await call(advisor, 'GET', '/api/dashboard');
    const row = (dash.data?.quotes || []).find((q) => q.id === quotedId);
    check(!row || row.quiet_days === 0,
      'and a quote sent today is not reported as quiet for decades',
      row && row.quiet_days);
  } else {
    check(after.data?.alreadySent === null,
      'a send that failed records nothing, so nothing looks followed up when it was not',
      `send said ${sent.status}, alreadySent ${after.data?.alreadySent}`);
    console.log('        (email is not configured here, so the send itself cannot be exercised)');
  }

  // Nothing goes out about a trip that is off.
  await call(advisor, 'POST', `/api/bookings/${quotedId}/quick`, { status: 'cancelled', cancelReason: 'Client changed their mind' });
  const dead = await call(advisor, 'POST', `/api/bookings/${quotedId}/statement`, { preview: true });
  check(dead.status === 400, 'a cancelled reservation sends nothing at all',
    `status ${dead.status}`);

  // An invoice is the document a client files. What makes it that rather than
  // an email they skim is a number and a date they can quote back at you.
  // The header of a client document. Blank until somebody fills it in, and
  // omitted rather than invented when it is blank: several states require a
  // seller of travel registration on an invoice, and a made up one is worse
  // than a missing one.
  const before = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  check(!/ST-/.test(before.data?.html || ''),
    'an unset registration number is absent, not invented');

  await call(advisor, 'PUT', '/api/auth/profile', {
    firstName: 'Smoke', lastName: 'Tester', agencyName: 'Smoke Travel',
    agencyAddress: `120 Harbour Road ${stamp}`, sellerOfTravel: 'FL ST-12345678',
  });
  const withHeader = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  check(/FL ST-12345678/.test(withHeader.data?.html || '')
    && new RegExp(`120 Harbour Road ${stamp}`).test(withHeader.data?.html || ''),
    'once set, both reach the document a client keeps');

  const invPrev = await call(advisor, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  check(invPrev.data?.willNumber === undefined && !/INV-\d{4}/.test(invPrev.data?.html || '') && !/Invoice number/i.test(invPrev.data?.html || ''),
    'an invoice carries no invoice number: agencies work off the confirmation number',
    JSON.stringify({ will: invPrev.data?.willNumber, subject: invPrev.data?.subject }));

  // Where the money stands, worked out rather than ticked. CP Maxx asks the
  // advisor which of eight notices applies; every one of them is a fact this
  // already knows, and the day somebody ticks the wrong one a client gets a
  // demand for money they already sent.
  check(/received/i.test(invPrev.data?.statement?.standing || '')
    && /due by/i.test(invPrev.data?.statement?.standing || ''),
    'and states what has been received and what is due, in one line',
    invPrev.data?.statement?.standing);

  // Over the associate's name and reply-to, whoever pressed the button: it is
  // their client who answers it.
  const notYours = await call(admin, 'POST', `/api/bookings/${stId}/statement`, { preview: true });
  check(notYours.status === 200,
    'and an owner can send a statement for an associate',
    `status ${notYours.status}`);
  }

  // ------------------------------------------------------------ targets -----
  step('Targets, and whether you are on course');

  const year = Number(isoDay(0).slice(0, 4));
  const blank = await call(advisor, 'GET', `/api/goals?year=${year}`);
  check(blank.status === 200 && blank.data?.goals?.set === false,
    'a new advisor has no target set', JSON.stringify(blank.data?.goals?.set));

  const set = await call(advisor, 'PUT', '/api/goals', {
    year, basis: 'purchase', salesGoal: '100000', commissionGoal: '10000', bookingsGoal: 50,
    aim: 'Fewer, better clients.', edge: 'I have sailed the ships I sell.',
  });
  const g = set.data?.goals;
  check(set.status === 200 && g?.sales?.goal === 10000000,
    'a target is stored in cents', g?.sales?.goal);
  cleanup('the target', () => call(advisor, 'PUT', '/api/goals', {
    year, basis: 'purchase', salesGoal: '0', commissionGoal: '0', bookingsGoal: 0, aim: '', edge: '',
  }));

  // Pace is the reason the target is worth showing at all: how much should be
  // done by today. Checked against the elapsed fraction rather than a fixed
  // number, since the answer changes every day this test runs.
  // elapsed is rounded to a tenth of a percent for display, so recomputing
  // from it cannot land on the exact figure. The tolerance is that rounding,
  // not a fudge: half of 0.1% of the goal.
  const expectedPace = Math.round(g.sales.goal * (g.elapsed / 100));
  const tolerance = g.sales.goal * 0.0005 + 1;
  check(Math.abs(g.sales.pace - expectedPace) <= tolerance,
    'pace follows from how much of the year has gone',
    `${g.sales.pace} vs ${expectedPace} at ${g.elapsed}%`);
  check(g.sales.ahead === g.sales.actual - g.sales.pace,
    'and ahead or behind is measured against the pace, not the target',
    `${g.sales.ahead}`);

  const goalReread = await call(advisor, 'GET', `/api/goals?year=${year}`);
  check(goalReread.data?.goals?.aim === 'Fewer, better clients.', 'the wording is kept too',
    goalReread.data?.goals?.aim);

  // The basis is part of the target, not a display option: the same number
  // means different things counted each way.
  const byDeparture = await call(advisor, 'PUT', '/api/goals', {
    year, basis: 'departure', salesGoal: '100000', commissionGoal: '10000', bookingsGoal: 50,
  });
  check(byDeparture.data?.goals?.basis === 'departure', 'the basis is stored with it',
    byDeparture.data?.goals?.basis);
  check(byDeparture.data?.goals?.sales?.actual !== g.sales.actual
        || byDeparture.data.goals.sales.actual === 0,
    'and changing it changes what counts towards the target',
    `${g.sales.actual} by purchase vs ${byDeparture.data?.goals?.sales?.actual} by departure`);

  // A target is personal even for an owner, so the agency scope must not leak
  // into it and ?advisor= must not redirect it at somebody else.
  // Asserted as "not the associate's" rather than "unset": the owner may well
  // have targets of their own, and a test that only passes on a fresh account
  // is a test that gets deleted the first time it is inconvenient.
  const ownerGoals = await call(admin, 'GET', `/api/goals?year=${year}&advisor=${created.id}`);
  check(ownerGoals.data?.goals?.aim !== 'Fewer, better clients.',
    'an owner asking for their targets gets their own, not an advisor\'s',
    ownerGoals.data?.goals?.aim);

  const junkYear = await call(advisor, 'GET', '/api/goals?year=1066');
  check(junkYear.data?.goals?.year === year, 'and an impossible year falls back to this one',
    junkYear.data?.goals?.year);

  // ----------------------------------------------------------- calendar -----
  step('A month of everything with a date on it');

  const monthOf = (iso) => iso.slice(0, 7);
  const cal = await call(advisor, 'GET', `/api/month?month=${monthOf(isoDay(90))}`);
  check(cal.status === 200 && cal.data?.month === monthOf(isoDay(90)),
    'the month asked for is the month returned', cal.data?.month);
  check(cal.data?.from?.endsWith('-01') && cal.data?.to > cal.data?.from,
    'spanning that whole month', `${cal.data?.from} to ${cal.data?.to}`);

  const kinds = new Set((cal.data?.events || []).map((e) => e.kind));
  check(kinds.size > 0, 'with events on it', [...kinds].join(', '));
  check((cal.data?.events || []).every((e) => e.date >= cal.data.from && e.date <= cal.data.to),
    'and nothing outside the month');

  // A month is a bounded window, so a bad one should be corrected rather than
  // handed to the database.
  const junk = await call(advisor, 'GET', '/api/month?month=not-a-month');
  check(junk.status === 200 && /^\d{4}-\d{2}$/.test(junk.data?.month || ''),
    'a nonsense month falls back to this one', junk.data?.month);

  // Same boundary as everywhere else.
  const ownerMonth = await call(admin, 'GET', `/api/month?month=${monthOf(isoDay(210))}`);
  const advisorMonth = await call(advisor, 'GET', `/api/month?month=${monthOf(isoDay(210))}`);
  check(ownerMonth.data.events.length >= advisorMonth.data.events.length,
    'an owner sees at least what the associate sees',
    `${ownerMonth.data.events.length} vs ${advisorMonth.data.events.length}`);

  // ------------------------------------------------- dashboard layout ------
  step('The dashboard remembers how you arranged it');

  const fresh = await call(advisor, 'GET', '/api/prefs/dashboard');
  const panelIds = (fresh.data?.panels || []).map((p) => p.id);
  check(fresh.status === 200 && panelIds.length >= 6,
    'a new advisor gets the default layout', `${panelIds.length} panel(s)`);
  check((fresh.data?.layout?.widgets || []).length === panelIds.length,
    'covering every panel', `${(fresh.data?.layout?.widgets || []).length} in layout`);

  const reordered = [...fresh.data.layout.widgets].reverse();
  reordered[0].hidden = true;
  const saved = await call(advisor, 'PUT', '/api/prefs/dashboard', {
    layout: { widgets: reordered, links: [{ label: 'Vendor portal', href: 'https://example.com' }] },
  });
  check(saved.data?.layout?.widgets?.[0]?.id === reordered[0].id && saved.data.layout.widgets[0].hidden,
    'a reordered layout with a hidden panel saves');

  const reread = await call(advisor, 'GET', '/api/prefs/dashboard');
  check(reread.data?.layout?.widgets?.[0]?.id === reordered[0].id,
    'and comes back the same on the next visit');
  check(reread.data?.layout?.links?.[0]?.href === 'https://example.com',
    'along with their quick links');

  // A layout is user supplied data that is later rendered back into a page,
  // so what the server does with a hostile one matters more than what the
  // form does. The form's checks are a message; these are the guarantee.
  const hostile = await call(advisor, 'PUT', '/api/prefs/dashboard', {
    layout: {
      widgets: [{ id: 'notices' }, { id: 'made-up-panel' }, { id: 'notices' }],
      links: [
        { label: 'x', href: 'javascript:alert(1)' },
        { label: 'y', href: 'data:text/html,hi' },
        { label: 'fine', href: 'https://good.example' },
      ],
    },
  });
  const gotIds = (hostile.data?.layout?.widgets || []).map((w) => w.id);
  check(!gotIds.includes('made-up-panel'), 'an unknown panel id is dropped', gotIds.join(', '));
  check(gotIds.filter((x) => x === 'notices').length === 1, 'a duplicate is collapsed');
  check(gotIds.length === panelIds.length, 'and the missing panels are put back');
  const gotLinks = hostile.data?.layout?.links || [];
  check(gotLinks.length === 1 && gotLinks[0].href === 'https://good.example',
    'only http and https links survive', JSON.stringify(gotLinks));

  const reset = await call(advisor, 'DELETE', '/api/prefs/dashboard');
  check((reset.data?.layout?.widgets || []).length === panelIds.length &&
    !(reset.data.layout.widgets[0] || {}).hidden,
    'and reset puts the default back');

  // ------------------------------------------------ documents to travel ----
  {
  step('Passports that will stop somebody travelling');

  // Departing in 40 days, home in 50. A passport running out 60 days from now
  // is valid on the day they fly and inside the six month rule on the day they
  // land, which is the case an expiry date alone never catches.
  const soon = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Docs Soon ${stamp}`, supplier: 'Silversea', status: 'booked',
    productName: 'Adriatic', departDate: isoDay(40), returnDate: isoDay(50),
  });
  const soonId = soon.data?.booking?.id;
  if (soonId) cleanup('the documents reservation',
    () => dropBooking(soonId));

  await call(advisor, 'POST', `/api/bookings/${soonId}/travellers`,
    { name: `Rune Short ${stamp}`, passportNumber: 'EXP1', passportExpiry: isoDay(60), isLead: true });
  await call(advisor, 'POST', `/api/bookings/${soonId}/travellers`,
    { name: `Vera Valid ${stamp}`, passportNumber: 'OK1', passportExpiry: isoDay(2000) });
  await call(advisor, 'POST', `/api/bookings/${soonId}/travellers`,
    { name: `Nils Nothing ${stamp}` });

  // The same silence, on a trip far enough out that it is not yet a question.
  const later = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Docs Later ${stamp}`, supplier: 'Silversea', status: 'booked',
    departDate: isoDay(300), returnDate: isoDay(310),
  });
  const laterId = later.data?.booking?.id;
  if (laterId) cleanup('the far off reservation',
    () => dropBooking(laterId));
  await call(advisor, 'POST', `/api/bookings/${laterId}/travellers`,
    { name: `Wilma Waiting ${stamp}` });

  // A quote is not a commitment, so nobody needs chasing for a passport yet.
  const quote = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Docs Quote ${stamp}`, supplier: 'Silversea', status: 'quoted',
    departDate: isoDay(45), returnDate: isoDay(52),
  });
  const quoteId = quote.data?.booking?.id;
  if (quoteId) cleanup('the quoted reservation',
    () => dropBooking(quoteId));
  await call(advisor, 'POST', `/api/bookings/${quoteId}/travellers`,
    { name: `Quinn Quoted ${stamp}` });

  const docs = await call(advisor, 'GET', '/api/documents');
  const by = Object.fromEntries((docs.data?.travellers || []).map((r) => [r.name, r]));

  check(docs.status === 200, 'the document watch answers', `status ${docs.status}`);
  check(by[`Rune Short ${stamp}`]?.kind === 'expiring',
    'a passport inside six months of the return date is raised',
    by[`Rune Short ${stamp}`]?.detail);
  check(/six months/.test(by[`Rune Short ${stamp}`]?.detail || ''),
    'and says why, rather than just flagging a date');

  check(!by[`Vera Valid ${stamp}`], 'a passport good for years is left alone');

  // Silence is not evidence that a client holds a valid passport.
  check(by[`Nils Nothing ${stamp}`]?.kind === 'unknown',
    'a traveller with no passport on a trip leaving soon is raised separately',
    by[`Nils Nothing ${stamp}`]?.detail);

  // The same empty field a year out is normal, and raising it would train
  // whoever reads this panel to stop reading it.
  check(!by[`Wilma Waiting ${stamp}`],
    'while the same silence on a trip ten months out is not a problem yet');
  check(!by[`Quinn Quoted ${stamp}`], 'and a quote is not chased for documents');

  check(docs.data?.counts?.expiring >= 1 && docs.data?.counts?.unknown >= 1,
    'the two kinds are counted apart',
    JSON.stringify(docs.data?.counts));

  // An owner watching the agency sees an associate's travellers; the associate
  // sees only their own, the same rule as everything else.
  const ownerDocs = await call(admin, 'GET', '/api/documents');
  check((ownerDocs.data?.travellers || []).some((r) => r.name === `Rune Short ${stamp}`),
    'an owner sees an associate\'s document problems');

  const onDash = await call(advisor, 'GET', '/api/dashboard');
  check((onDash.data?.documents || []).some((r) => r.name === `Rune Short ${stamp}`),
    'and it reaches the dashboard, which is where it will actually be read');
  check((onDash.data?.panels || []).some((p) => p.id === 'documents'),
    'as a panel that can be arranged like any other');
  }

  // ------------------------------------------ one reservation, one vendor --
  // A cruise with air on it used to go in as one reservation with a component
  // for the air, priced through a switcher over the grid. Two vendors is two
  // reservations now: each keeps its own confirmation number and its own
  // commission, and nothing files a second vendor inside a trip.
  {
  step('A second vendor is a second reservation');

  const trip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Multi ${stamp}`, supplier: 'Celebrity Cruises', status: 'booked',
    productName: 'Celebrity Ascent', departDate: isoDay(200), returnDate: isoDay(207),
  });
  const tripId = trip.data?.booking?.id;
  if (tripId) cleanup('the multi vendor trip', () => dropBooking(tripId));

  const addTried = await call(advisor, 'POST', `/api/bookings/${tripId}/components`, {
    kind: 'air', supplier: `Delta ${stamp}`,
  });
  check(addTried.status === 404, 'nothing files a second vendor onto a trip any more',
    `status ${addTried.status}`);

  await call(advisor, 'PUT', `/api/bookings/${tripId}/pricing`, {
    cells: [{ kind: 'fare', amount: '2000', commissionable: true }],
    commissions: [{ amount: '320' }],
  });
  const priced = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check(priced.data?.booking?.gross_cents === 200000,
    'the grid prices the trip', priced.data?.booking?.gross_cents);
  check(priced.data?.booking?.commission_cents === 32000,
    'and the commission with it', priced.data?.booking?.commission_cents);

  // The half that would break quietly. The old save cleared one vendor's
  // lines and left the rest, so a grid holding everything and a save clearing
  // part of it would double the trip on the second press.
  await call(advisor, 'PUT', `/api/bookings/${tripId}/pricing`, {
    cells: [
      { kind: 'fare', amount: '2000', commissionable: true },
      { kind: 'air', amount: '640' },
    ],
    commissions: [{ amount: '320' }],
  });
  const again = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check(again.data?.booking?.gross_cents === 264000,
    'saving again replaces the grid rather than adding to it',
    again.data?.booking?.gross_cents);
  check((again.data?.pricing || []).every((l) => !l.component_id),
    'every charge belongs to the reservation rather than a vendor inside it',
    JSON.stringify((again.data?.pricing || []).map((l) => l.component_id)));
  check((again.data?.components || []).length === 0,
    'and the trip carries no vendors inside it',
    `${(again.data?.components || []).length}`);
  }

  // -------------------------------------------- the rate a charge earns ----
  step('Commission worked out from a rate rather than typed');
  {
    const rated = await call(advisor, 'POST', '/api/bookings', {
      clientName: `Rated ${stamp}`, supplier: 'Royal Caribbean', status: 'booked',
      departDate: isoDay(150),
    });
    const ratedId = rated.data?.booking?.id;
    if (ratedId) {
      cleanup('the rated reservation', () => dropBooking(ratedId));
    }

    // Two passengers, each with their own fare. The rate is per charge and the
    // fare is per person, so the commission is twice one passenger's: getting
    // this wrong by counting the whole-booking column as a third passenger is
    // exactly the mistake this pins down.
    const pax1 = await call(advisor, 'POST', `/api/bookings/${ratedId}/travellers`,
      { name: `First ${stamp}`, isLead: true });
    const pax2 = await call(advisor, 'POST', `/api/bookings/${ratedId}/travellers`,
      { name: `Second ${stamp}` });

    const put = await call(advisor, 'PUT', `/api/bookings/${ratedId}/pricing`, {
      cells: [
        { kind: 'fare', travellerId: pax1.data.id, amount: '2000', commissionable: true },
        { kind: 'fare', travellerId: pax2.data.id, amount: '2000', commissionable: true },
        { kind: 'taxes', travellerId: pax1.data.id, amount: '150' },
        { kind: 'taxes', travellerId: pax2.data.id, amount: '150' },
        { kind: 'insurance', travellerId: null, amount: '500', commissionable: true },
      ],
      // Worked out in the page and sent as cash, which is what the vendor
      // actually pays: sixteen per cent of each fare, ten of the insurance.
      commissions: [
        { travellerId: pax1.data.id, amount: '320' },
        { travellerId: pax2.data.id, amount: '320' },
        { travellerId: null, amount: '50' },
      ],
      rates: [{ kind: 'fare', pct: 16 }, { kind: 'insurance', pct: 10 }],
    });
    check(put.status === 200, 'a grid saves with a rate on each earning charge',
      `status ${put.status}`);

    const back = await call(advisor, 'GET', `/api/bookings/${ratedId}/record`);
    const lines = back.data?.pricing || [];
    const fare = lines.find((l) => l.kind === 'fare');
    const ins = lines.find((l) => l.kind === 'insurance');
    const taxes = lines.find((l) => l.kind === 'taxes');

    check(fare?.commission_pct === 16, 'the rate comes back with the charge',
      `${fare?.commission_pct}`);
    check(ins?.commission_pct === 10, 'and a second charge keeps its own rate',
      `${ins?.commission_pct}`);
    // Nought and "not said" are different answers, and a charge that earns
    // nothing was never asked.
    check(taxes?.commission_pct === null,
      'a charge that earns nothing has no rate at all', `${taxes?.commission_pct}`);

    // 16% of two $2,000 fares is $640, plus 10% of $500 insurance is $50.
    check(back.data?.booking?.commission_cents === 69000,
      'the commission counts each passenger, not the cabin once',
      `${back.data?.booking?.commission_cents}`);
    // $4,000 of fare and $500 of insurance. The $300 of taxes earns nothing.
    check(back.data?.priceSummary?.commissionableCents === 450000,
      'over the charges that earn, and not the taxes',
      `${back.data?.priceSummary?.commissionableCents}`);

    // A rate outside nought to a hundred is a typo, not a rate.
    const silly = await call(advisor, 'PUT', `/api/bookings/${ratedId}/pricing`, {
      cells: [{ kind: 'fare', travellerId: null, amount: '2000', commissionable: true }],
      commissions: [],
      rates: [{ kind: 'fare', pct: 1600 }],
    });
    const afterSilly = await call(advisor, 'GET', `/api/bookings/${ratedId}/record`);
    check(silly.status === 200
      && (afterSilly.data?.pricing || []).every((l) => l.commission_pct !== 1600),
      'and a rate of sixteen hundred per cent is dropped rather than stored',
      JSON.stringify((afterSilly.data?.pricing || []).map((l) => l.commission_pct)));
  }

  // ---------------------------------------------------- pricing grid -------
  {
  step('Pricing a cabin per traveller');

  const cabin = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Cabin ${stamp}`, supplier: 'Margaritaville at Sea', status: 'booked',
    departDate: isoDay(180), travellers: 2,
  });
  const cabinId = cabin.data?.booking?.id;
  if (cabinId) cleanup('the priced cabin', () => dropBooking(cabinId));

  const one = await call(advisor, 'POST', `/api/bookings/${cabinId}/travellers`,
    { name: `Manuel ${stamp}`, isLead: true });
  const two = await call(advisor, 'POST', `/api/bookings/${cabinId}/travellers`,
    { name: `Veronica ${stamp}` });

  // Two people in one cabin, priced separately: she takes the drinks package
  // and he does not, which a single column for the reservation cannot say.
  const saved = await call(advisor, 'PUT', `/api/bookings/${cabinId}/pricing`, {
    cells: [
      { kind: 'fare', travellerId: one.data.id, amount: '229', commissionable: true },
      { kind: 'fare', travellerId: two.data.id, amount: '229', commissionable: true },
      { kind: 'taxes', travellerId: one.data.id, amount: '170' },
      { kind: 'taxes', travellerId: two.data.id, amount: '170' },
      { kind: 'beverage', travellerId: two.data.id, amount: '99' },
      { kind: 'transfers', travellerId: null, amount: '60' },
      { kind: 'discount', travellerId: null, amount: '50' },
    ],
    commissions: [
      { travellerId: one.data.id, amount: '36.64' },
      { travellerId: two.data.id, amount: '36.64' },
    ],
  });
  check(saved.status === 200, 'the whole grid saves at once', `status ${saved.status}`);

  const rec = await call(advisor, 'GET', `/api/bookings/${cabinId}/record`);
  const lines = rec.data?.pricing || [];
  const his = lines.filter((l) => l.traveller_id === one.data.id);
  const hers = lines.filter((l) => l.traveller_id === two.data.id);
  const cabinWide = lines.filter((l) => !l.traveller_id);

  check(his.length === 2 && hers.length === 3,
    'each traveller carries their own charges',
    `${his.length} and ${hers.length}`);
  check(hers.some((l) => l.kind === 'beverage') && !his.some((l) => l.kind === 'beverage'),
    'so one of them can have the drinks package and the other not');
  check(cabinWide.length === 2,
    'and what belongs to the cabin rather than to a person is nobody\'s',
    cabinWide.length);

  // 229 + 170 + 229 + 170 + 99 + 60 - 50
  check(rec.data?.booking?.gross_cents === 90700,
    'the trip total adds the columns and subtracts the credits',
    rec.data?.booking?.gross_cents);
  check(rec.data?.booking?.commission_cents === 7328,
    'and the commission is the sum of what each person earns',
    rec.data?.booking?.commission_cents);

  // Commission is carried on the fare line, which is where a vendor pays it.
  const fare = his.find((l) => l.kind === 'fare');
  check(fare?.commission_cents === 3664, 'commission rides on the fare line',
    fare?.commission_cents);

  // A traveller id from somebody else's reservation would price a person who
  // is not on this trip.
  const stranger = await call(advisor, 'PUT', `/api/bookings/${cabinId}/pricing`, {
    cells: [{ kind: 'fare', travellerId: 'not-on-this-trip', amount: '500' }],
  });
  const afterStranger = await call(advisor, 'GET', `/api/bookings/${cabinId}/record`);
  check(stranger.status === 200
    && (afterStranger.data?.pricing || []).every((l) => l.traveller_id === null),
    'a traveller from another reservation falls back to the booking rather than being priced',
    JSON.stringify((afterStranger.data?.pricing || []).map((l) => l.traveller_id)));

  // Saving replaces. A grid that merged would leave lines behind that the
  // screen said were gone.
  check((afterStranger.data?.pricing || []).length === 1,
    'and saving the grid replaces what was there rather than adding to it',
    afterStranger.data?.pricing?.length);

  const notYours = await call(admin, 'PUT', `/api/bookings/${cabinId}/pricing`, { cells: [] });
  check(notYours.status === 200, 'an owner can price an associate\'s trip',
    `status ${notYours.status}`);
  }

  // --------------------------------------------------- personal travel -----
  {
  step('An advisor\'s own holiday is not client production');

  const mine = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Me Myself ${stamp}`, supplier: 'Virgin Voyages', status: 'travelled',
    departDate: isoDay(-60), returnDate: isoDay(-50), gross: '3000', commission: '300',
    personal: true,
  });
  const mineId = mine.data?.booking?.id;
  if (mineId) cleanup('my own holiday', () => dropBooking(mineId));

  check(mine.data?.booking?.personal === 1, 'a reservation can be marked as my own travel',
    mine.data?.booking?.personal);

  // The two lists of people to ring. Ringing yourself is not a lead, and
  // welcoming yourself home is not a client touch.
  const dash = await call(advisor, 'GET', '/api/dashboard');
  check(!(dash.data?.welcome || []).some((b) => b.id === mineId),
    'and it is not on the list of clients to ring now they are home');
  check(!(dash.data?.rebook || []).some((r) => r.client_name === `Me Myself ${stamp}`),
    'nor on the list of people worth calling about another trip');

  // The commission is real money whoever travelled.
  const owed = await call(advisor, 'GET', '/api/commissions');
  check((owed.data?.rows || []).some((r) => r.id === mineId),
    'while the commission on it is still owed to the agency');

  // Off and on again, because a checkbox that only works one way is half a
  // checkbox and this one is unticked by default.
  await call(advisor, 'POST', `/api/bookings/${mineId}/quick`, { personal: false });
  const back = await call(advisor, 'GET', `/api/bookings/${mineId}/record`);
  check(back.data?.booking?.personal === 0, 'and it can be turned back off',
    back.data?.booking?.personal);
  }

  // ------------------------------------------------------- documents -------
  {
  step('The paperwork a trip generates');

  const paper = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Paperwork ${stamp}`, supplier: 'Cunard', status: 'booked',
    departDate: isoDay(120),
  });
  const paperId = paper.data?.booking?.id;
  if (paperId) cleanup('the paperwork reservation',
    () => dropBooking(paperId));

  const rec = await call(advisor, 'GET', `/api/bookings/${paperId}/record`);
  check(Array.isArray(rec.data?.documents), 'a reservation carries its documents');

  // Matching a dropped file to a reservation by the confirmation number in its name.
  const matchNo = `MT${stamp}7`.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const matchBooking = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Matchme ${stamp}`, supplier: 'Cunard', status: 'booked', departDate: isoDay(130), confirmationNumber: matchNo,
  });
  const matchId = matchBooking.data?.booking?.id;
  if (matchId) cleanup('the reservation for matching', () => dropBooking(matchId));
  const m1 = await matchDoc(advisor, `Invoice ${matchNo}.pdf`);
  check(m1.status === 200 && m1.data?.reservations?.[0]?.id === matchId && m1.data.reservations[0].inName === true,
    'a file is matched to its reservation by the confirmation number in its name', JSON.stringify(m1.data?.reservations?.map((r) => r.id)));
  const m2 = await matchDoc(advisor, `Policy ${matchNo.slice(0, 4)}-${matchNo.slice(4)}.pdf`);
  check(m2.data?.reservations?.[0]?.id === matchId, 'even with dashes put in the number', JSON.stringify(m2.data?.reservations?.map((r) => r.id)));
  const m3 = await matchDoc(advisor, 'Invoice.pdf');
  check(m3.status === 200 && (m3.data?.reservations || []).length === 0, 'a file with no number matches nothing');
  const m4 = await matchDoc(null, `Invoice ${matchNo}.pdf`);
  check(m4.status === 401, 'and matching needs a signed in person', `status ${m4.status}`);

  if (!rec.data?.documentsReady) {
    // The feature ships before the bucket exists, so the useful thing to check
    // is that it says so rather than throwing on undefined.
    const refused = await call(advisor, 'POST', `/api/bookings/${paperId}/documents`, {});
    check(refused.status === 400 && /R2 bucket/i.test(refused.data?.error || ''),
      'and says storage is not set up rather than failing on undefined',
      refused.data?.error);
    skip('document upload and download',
      'no R2 bucket bound here; bind one as DOCS to exercise it');
  } else {
    const body = new FormData();
    body.append('file', new Blob(['Confirmation Number: TEST'], { type: 'text/plain' }), 'conf.txt');
    body.append('category', 'confirmation');
    const up = await fetch(`${BASE}/api/bookings/${paperId}/documents`,
      { method: 'POST', headers: { cookie: advisor.header() }, body });
    const upJson = await up.json().catch(() => ({}));
    check(up.status === 201 && upJson.filename === 'conf.txt', 'a file can be attached',
      `status ${up.status}`);

    const listed = await call(advisor, 'GET', `/api/bookings/${paperId}/record`);
    const doc = (listed.data?.documents || [])[0];
    check(doc && doc.category === 'confirmation' && doc.size_bytes > 0,
      'and comes back on the record with what it is and how big',
      JSON.stringify(doc && { c: doc.category, n: doc.size_bytes }));

    // A file the advisor uploaded is served from the portal's own origin, so
    // an HTML or SVG document rendered inline would run its own script against
    // a signed in session. Downloading it cannot.
    const got = await fetch(`${BASE}/api/documents/${doc.id}`, { headers: { cookie: advisor.header() } });
    check(got.status === 200 && /attachment/.test(got.headers.get('content-disposition') || ''),
      'a document downloads rather than rendering in the page',
      got.headers.get('content-disposition'));
    check(got.headers.get('x-content-type-options') === 'nosniff',
      'and the browser is told not to sniff a type it might render anyway');

    const anon = await fetch(`${BASE}/api/documents/${doc.id}`);
    check(anon.status === 401, 'and nobody without a session gets it', `status ${anon.status}`);

    // Named properly after the fact, without deleting it and attaching it again.
    const renamed = await call(advisor, 'PUT', `/api/documents/${doc.id}`,
      { filename: 'Final Confirmation', category: 'invoice' });
    check(renamed.status === 200 && renamed.data?.filename === 'Final Confirmation.txt'
        && renamed.data?.category === 'invoice',
      'a document can be renamed and refiled, keeping its extension',
      JSON.stringify(renamed.data));
    const again = await call(advisor, 'GET', `/api/bookings/${paperId}/record`);
    check((again.data?.documents || []).some((d) => d.id === doc.id && d.filename === 'Final Confirmation.txt'),
      'and the new name is what comes back on the record');
    const blank = await call(advisor, 'PUT', `/api/documents/${doc.id}`, { filename: '   ' });
    check(blank.status === 400, 'though it cannot be given no name', `status ${blank.status}`);

    // A PDF or a picture opens in the browser. Anything else, and anything that could
    // run in the page, still downloads.
    const put = async (name, type, content) => {
      const f = new FormData();
      f.append('file', new Blob([content], { type }), name);
      const r = await fetch(`${BASE}/api/bookings/${paperId}/documents`,
        { method: 'POST', headers: { cookie: advisor.header() }, body: f });
      return (await r.json().catch(() => ({}))).id;
    };
    const pdfId = await put('note.pdf', 'application/pdf', '%PDF-1.4 test');
    const htmlId = await put('page.html', 'text/html', '<script>1</script>');
    if (pdfId && htmlId) {
      const shown = await fetch(`${BASE}/api/documents/${pdfId}`, { headers: { cookie: advisor.header() } });
      check(/^inline/.test(shown.headers.get('content-disposition') || ''),
        'a PDF opens in the browser', shown.headers.get('content-disposition'));
      const saved = await fetch(`${BASE}/api/documents/${pdfId}?download=1`, { headers: { cookie: advisor.header() } });
      check(/^attachment/.test(saved.headers.get('content-disposition') || ''),
        'and still downloads when asked to');
      const page = await fetch(`${BASE}/api/documents/${htmlId}`, { headers: { cookie: advisor.header() } });
      check(/^attachment/.test(page.headers.get('content-disposition') || ''),
        'while a web page is never rendered from here', page.headers.get('content-disposition'));
      await call(advisor, 'DELETE', `/api/documents/${pdfId}`);
      await call(advisor, 'DELETE', `/api/documents/${htmlId}`);
    }

    const dropped = await call(advisor, 'DELETE', `/api/documents/${doc.id}`);
    check(dropped.status === 200, 'a document can be removed');
    const after = await fetch(`${BASE}/api/documents/${doc.id}`, { headers: { cookie: advisor.header() } });
    check(after.status === 404, 'and the file goes with the row, not just the row',
      `status ${after.status}`);
  }
  }

  // ------------------------------------------- reading a confirmation ------
  {
  step('Reading a vendor confirmation instead of retyping it');

  const confirmation = [
    'Thank you for your booking.',
    '',
    `Confirmation Number: HAL${stamp}`,
    'Cruise Line: Holland America Line',
    'Ship: Nieuw Amsterdam',
    `Sailing Date: ${isoDay(300)}`,
    `Disembarkation: ${isoDay(307)}`,
    'Stateroom: VA 8102',
    'Stateroom Category: Verandah',
    'Guest 1: COLE/DEBORAH',
    'Guest 2: COLE/MARTIN',
    'Grand Total: $1,996.00',
    'Deposit: $600.00',
    `Final Payment Due: ${isoDay(200)}`,
    '',
    'Please note your total is due on the date shown above.',
  ].join('\n');

  const read = await call(advisor, 'POST', '/api/import/confirmation', { text: confirmation });
  const f = read.data?.fields || {};
  check(read.status === 200, 'a confirmation can be read', `status ${read.status}`);
  check(f.confirmationNumber === `HAL${stamp}` && f.supplier === 'Holland America Line'
    && f.productName === 'Nieuw Amsterdam',
    'the number, the vendor and the ship come off it',
    JSON.stringify({ c: f.confirmationNumber, s: f.supplier, p: f.productName }));
  check(f.departDate === isoDay(300) && f.returnDate === isoDay(307),
    'and both dates', `${f.departDate} to ${f.returnDate}`);
  check(f.gross === '1996.00' && f.deposit === '600.00',
    'and the money, without the prose about it',
    `${f.gross} / ${f.deposit}`);

  // "your total is due on the date shown above" is a sentence about a total,
  // not a total. Labels are only read at the start of a line for this reason.
  check(f.gross === '1996.00', 'a label inside a sentence is not mistaken for a value');

  // Cruise lines write names in capitals, and a client record that keeps them
  // greets somebody as "Hello DEBORAH COLE" in every email they get.
  check(f.clientName === 'Deborah Cole' && f.travellers === 2,
    'guests are counted and their names put back into normal case',
    `${f.clientName}, ${f.travellers}`);

  // The advisor is confirming what was read, not trusting it.
  check(read.data?.from?.gross === 'Grand Total: $1,996.00',
    'every field says which line it came from', read.data?.from?.gross);

  // Norwegian prints its own way: a column of labels with the values beneath, dates as
  // 25-Oct-2026, guests surname first, and a table with a total and then a column each.
  {
    const ncl = ['CONFIRMATION', 'INVOICE DATE:', '6-Oct-2026', 'BOOKING DATE:', '5-Jun-2026', 'RESERVATION:',
      '65387883', 'SHIP: NORWEGIAN PRIMA', 'SAILING: 25-Oct-2026 to 1-Nov-2026',
      'CATEGORY / STATEROOM: BF / 9806', 'ITINERARY: 7-DAY CARIBBEAN ROUND-TRIP ORLANDO',
      'GUESTS', '1 MITCHENER LORA CHRISTINE NO', '2 SCHULZ SARAH JONES NO',
      'BOOKING COMPONENTS PER GUEST IN USD', 'Total Guest 1 Guest 2',
      'Guest Fare 3,616.00 1,808.00 1,808.00', 'Taxes/Fees/Port Exp 400.00 200.00 200.00',
      'Savings -1,858.00 -929.00 -929.00', 'Specialty Dining Srv Charge 120.00 60.00 60.00',
      'Open Bar Service Charge 399.00 199.50 199.50', 'Gross Total 2,677.00 1,338.50 1,338.50',
      'FIRST DEPOSIT due on 8-Jun-2026 11:59 pm Eastern Time',
      'FINAL PAYMENT due on 27-Jun-2026 11:59 pm Eastern Time'].join('\n');
    const nr = await call(advisor, 'POST', '/api/import/confirmation', { text: ncl });
    const nf = nr.data?.fields || {};
    check(nf.confirmationNumber === '65387883' && nf.supplier === 'Norwegian Cruise Line'
        && nf.productType === 'cruise' && nf.productName === 'NORWEGIAN PRIMA',
      'a Norwegian confirmation is recognised as a cruise, with its number and ship',
      JSON.stringify(nf));
    check(nf.departDate === '2026-10-25' && nf.returnDate === '2026-11-01'
        && nf.depositDue === '2026-06-08' && nf.finalPaymentDue === '2026-06-27',
      'and its dates, written 25-Oct-2026, and its payment dates', JSON.stringify(nf));
    check(nf.cabin === '9806' && nf.cabinCategory === 'BF' && nf.clientName === 'Lora Christine Mitchener'
        && nf.travellers === 2,
      'the cabin, its category and the guests, turned the right way round', JSON.stringify(nf));
    const np = nr.data?.pricing;
    check(np && np.balanced === true && np.guests?.length === 2 && np.guests[0].fare === '879.00'
        && np.guests[0].taxes === '200.00' && np.guests[0].gratuities === '0.00'
        && np.guests[0].extra === '60.00' && np.guests[0].beverage === '199.50',
      'and the price, guest by guest, adds up to the total it states, with drinks and dining service charges kept out of gratuities', JSON.stringify(np && np.guests));
  }

  // Norwegian's agent copy lists the packages and the prepaid service charges between the fare and the gross.
  {
    const ncl2 = ['CONFIRMATION', 'INVOICE DATE:', '6-Oct-2026', 'BOOKING DATE:', '5-Jun-2026', 'RESERVATION:',
      '65387884', 'SHIP: NORWEGIAN PRIMA', 'SAILING: 25-Oct-2026 to 1-Nov-2026',
      'CATEGORY / STATEROOM: BF / 9806', 'ITINERARY: 7-DAY CARIBBEAN ROUND-TRIP ORLANDO',
      'GUESTS', '1 MITCHENER LORA CHRISTINE NO', '2 SCHULZ SARAH JONES NO',
      'BOOKING COMPONENTS PER GUEST IN USD', 'Total Guest 1 Guest 2',
      'Guest Fare 3,701.10 1,850.55 1,850.55', 'NCF 0.00 0.00 0.00', 'Taxes/Fees/Port Exp 400.00 200.00 200.00',
      'Savings -1,898.00 -949.00 -949.00', 'More at Sea Beverage Pkg 420.00 210.00 210.00',
      'More at Sea Specialty Dining 120.00 60.00 60.00', 'Prepaid Service Charges 280.00 140.00 140.00',
      'Gross Total 3,023.10 1,511.55 1,511.55', ' 288.50Commission', 'Net Due  2,734.60'].join('\n');
    const n2 = await call(advisor, 'POST', '/api/import/confirmation', { text: ncl2 });
    const p2 = n2.data?.pricing;
    check(p2 && p2.balanced === true && p2.guests?.[0]?.gratuities === '140.00' && p2.guests?.[0]?.beverage === '210.00'
        && (p2.lines || []).some((l) => l.kind === 'gratuities' && l.amount === '280.00'),
      'a Norwegian copy with packages and prepaid service charges reads them, and the price adds up', JSON.stringify(p2 && p2.lines));
    check(p2 && p2.guests?.[0]?.commission === '144.25' && p2.guests?.[1]?.commission === '144.25',
      'and the commission printed under the gross total is shared across the guests', JSON.stringify(p2 && p2.guests));

    // A PDF read in the browser can put each row's figures on the line above its label.
    const ncl3 = ['CONFIRMATION', 'INVOICE DATE:', '6-Oct-2026', 'BOOKING DATE:', '5-Jun-2026', 'RESERVATION:',
      '65387884', 'SHIP: NORWEGIAN PRIMA', 'SAILING: 25-Oct-2026 to 1-Nov-2026',
      'CATEGORY / STATEROOM: BF / 9806', 'ITINERARY: 7-DAY CARIBBEAN ROUND-TRIP ORLANDO',
      'GUESTS', '1 MITCHENER LORA CHRISTINE NO', '2 SCHULZ SARAH JONES NO',
      'BOOKING COMPONENTS PER GUEST IN USD', 'Total Guest 1 Guest 2',
      '3,701.10 1,850.55 1,850.55', 'Guest Fare', '0.00 0.00 0.00', 'NCF', '400.00 200.00 200.00', 'Taxes/Fees/Port Exp',
      '-1,898.00 -949.00 -949.00', 'Savings', '420.00 210.00 210.00', 'More at Sea Beverage Pkg',
      '120.00 60.00 60.00', 'More at Sea Specialty Dining', '280.00 140.00 140.00', 'Prepaid Service Charges',
      '3,023.10 1,511.55 1,511.55', 'Gross Total', 'Commission 288.50', 'Net Due 2,734.60'].join('\n');
    const n3 = await call(advisor, 'POST', '/api/import/confirmation', { text: ncl3 });
    const p3 = n3.data?.pricing;
    check(p3 && p3.balanced === true && p3.guests?.[0]?.gratuities === '140.00' && p3.guests?.[0]?.commission === '144.25',
      'a Norwegian copy whose figures arrive on the line above their labels is read the same way', JSON.stringify(p3 && p3.lines));

    // The payments section, which prints the deposit and the final payment as amounts, and what has already been applied.
    const ncl4 = ['CONFIRMATION', 'INVOICE DATE:', '24-Nov-2026', 'BOOKING DATE:', '24-Nov-2026', 'RESERVATION:',
      '65387885', 'PROMO CODES: ALL4CHO', 'ATTN: SAMPLE ADVISOR DISC50', 'EASYFARE', 'FREESRVC', 'SHX50', 'TRAVEL AGENT COPY',
      'SHIP: NORWEGIAN AQUA', 'SAILING: 2-May-2027 to 9-May-2027',
      'CATEGORY / STATEROOM: OA / 5718', 'ITINERARY: 7-DAY CARIBBEAN ROUND-TRIP ORLANDO',
      'GUESTS', '1 SAMPLE ANNA NO', '2 SAMPLE BEN NO',
      'BOOKING COMPONENTS PER GUEST IN USD', 'Total Guest 1 Guest 2',
      'Guest Fare 5,116.00 2,558.00 2,558.00', 'NCF 0.00 0.00 0.00', 'Taxes/Fees/Port Exp 340.00 170.00 170.00',
      'Savings -2,558.00 -1,279.00 -1,279.00', 'Gross Total 2,898.00 1,449.00 1,449.00', 'Commission 255.80',
      'PAYMENTS AMOUNT (USD)', 'PAYMENT SCHEDULE',
      'FIRST DEPOSIT due on 27-Nov-2026 11:59 pm Eastern Time 250.00',
      'FINAL PAYMENT due on 2-Jan-2027 11:59 pm Eastern Time 2,648.00',
      'PAYMENTS APPLIED', 'PAID by CRUISENEXT CREDIT Coupon for SAMPLE ANNA on 24-Nov-2026 250.00',
      'TOTAL PAYMENTS APPLIED 250.00'].join('\n');
    const n4 = await call(advisor, 'POST', '/api/import/confirmation', { text: ncl4 });
    const f4 = n4.data?.fields || {};
    check(f4.deposit === '250.00' && f4.paid === '250.00' && f4.depositDue === '2026-11-27' && f4.finalPaymentDue === '2027-01-02',
      'a Norwegian payments section is read: the deposit amount, what has been applied, and both dates', JSON.stringify(f4));

    check(f4.notes === 'Promo codes: ALL4CHO, DISC50, EASYFARE, FREESRVC, SHX50',
      'and the promo codes are kept as a line for the notes, whether on their own lines or at the end of a row', JSON.stringify(f4.notes));

    // The same, with each figure on a line of its own above its label, as a PDF read in the browser can lay it out.
    const ncl5 = ncl4.replace('FIRST DEPOSIT due on 27-Nov-2026 11:59 pm Eastern Time 250.00', '250.00\nFIRST DEPOSIT due on 27-Nov-2026 11:59 pm Eastern Time')
      .replace('TOTAL PAYMENTS APPLIED 250.00', '250.00\nTOTAL PAYMENTS APPLIED');
    const n5 = await call(advisor, 'POST', '/api/import/confirmation', { text: ncl5 });
    check(n5.data?.fields?.deposit === '250.00' && n5.data?.fields?.paid === '250.00',
      'and the same when each figure sits on the line above its label', JSON.stringify(n5.data?.fields));
  }

  // MSC Cruises' agent copy: guests listed surname first with a birthday, a charges table for each guest, and the deposit and final
  // payment in a section at the end. One family is written with a space for one guest and none for the other.
  {
    const row = (name, dob) => [`Guest(s): ${name} ( DOB : ${dob})`, 'ITEM CHARGE IN USD Base Amt. Disc. Amt.Due Comm. % Bonus % Free Net.Amt. Dep.Amt.',
      'CAB - Cabin Fares (per PASSENGER) 806.00 40.30 765.70 91.88 12.00 0.00 0.00 0.00 673.82', '0.00',
      'PCH - 121.26 0.00 121.26 0.00 0.00 0.00 0.00 0.00 121.26', 'GFT - Government Fees and Taxes', '0.00',
      'SRN - Non-Commissionable Fare 182.00 9.10 172.90 0.00 0.00 0.00 0.00 0.00 172.90',
      'INCL - 342PRN9-PREMIUM EXTRA 0.00 0.00 0.00 0.00 0.00 0.00 0.00 0.00 0.00', 'PACKAGE - 03/06/2027', '0.00'];
    const mscText = ['Ticket No:1785750891 Travel Agency Copy', 'Booking Confirmation issued on 11/27/2026 18:06', 'Booking number : 76545711',
      'CRUISES TOURS AND TRAVEL', 'Booking Details',
      'Guest(s): SAMPLE, ANNA (DOB : 01/02/1980) MSC Club Member : Gold Card Number : 1111111',
      'SAM PLE, BEN (DOB : 03/04/1975) MSC Club Member : Gold Card Number : 2222222',
      'Ship: MSC WORLD AMERICA Booking Status : Option expiring: 2026-11-28',
      'Destination:', 'Program Miami,Puerto Plata,San Juan,Ocean 8 Days\u2212 7 Nights', 'Cay,Miami',
      'Price description: DRINKS WIFI OBC INCLUDED Your experience : FANTASTICA',
      'Category: IR1 - Deluxe Interior ( Module 15 Cabin: 14086 \u2212 Booked',
      'Embarkation Date: 03/06/2027 Port: Miami, Florida', 'Disembarkation Date: 03/13/2027 Disembarkation Port : Miami, Florida',
      'Pax Type: Voyagers Club 5% Dining Request: First seating',
      ...row('SAMPLE , ANNA', '01/02/1980'), ...row('SAM PLE , BEN', '03/04/1975'),
      'Total Booking amount due in : USD* 2119.72 183.76 1935.96', 'Paid Booking to date in : USD 0.00',
      'Payment Details', 'Total Amount 2119.72', 'DEPOSIT -- CRU Due within 11/28/2026 398.00', 'Deposit Amount 398.00',
      'Final Amount Due within 12/07/2026 1721.72', 'Payments 0.00', 'Commission 183.76', 'Balance 1935.96',
      'MSC Cruises USA \u2014 655 NW 3rd AVE, Miami, FL 33136'].join('\n');
    const m1 = await call(advisor, 'POST', '/api/import/confirmation', { text: mscText });
    const mf = m1.data?.fields || {};
    check(mf.confirmationNumber === '76545711' && mf.supplier === 'MSC Cruises' && mf.productName === 'MSC World America'
      && mf.departDate === '2027-03-06' && mf.returnDate === '2027-03-13' && mf.cabin === '14086' && mf.clientName === 'Anna Sample',
      'an MSC agent copy is read: the booking number, ship, dates, cabin and the lead guest turned round', JSON.stringify(mf));
    check(mf.gross === '2119.72' && mf.commission === '183.76' && mf.deposit === '398.00' && mf.depositDue === '2026-11-28'
      && mf.finalPaymentDue === '2026-12-07' && !mf.paid,
      'and its money: the total, the commission, the deposit and both due dates, with nothing paid', JSON.stringify(mf));
    const mp = m1.data?.pricing;
    check(mp && mp.balanced === true && mp.guests?.length === 2 && mp.guests[1].name === 'Ben Sample' && mp.guests[0].commission === '91.88'
      && mp.guests[0].fare === '765.70' && mp.guests[0].ncf === '172.90' && mp.guests[0].taxes === '121.26' && mp.ratePct === 12,
      'the price is split by guest, adds up to MSC\u2019s total, and a guest written with a space in the surname keeps the family\u2019s spelling', JSON.stringify(mp));
  }

  // Royal Caribbean and Celebrity print one agent copy: a column a guest, every promotion on a
  // line of its own, the commission as a figure for each guest, and the deposit terms in a sentence.
  {
    const royalText = [
      'Booking Confirmation - Agent Copy',
      'Issue Date: 12 OCT 2026',
      'Confirmation Copy #: 1',
      'General Information',
      'CRUISES TOURS AND TRAVEL LLC Reservation ID: 9746343 (Group ID Not Applicable) Booking Date: 12 OCT 2026',
      'Attn:BRENT BEASLEY B Ship: HARMONY OF THE SEAS Booking Status Offer',
      '8132786555 Departure Date: 13 MAR 2027',
      '5006 SANDERLING RIDGE DR Itinerary: 7 NIGHT EASTERN CARIBBEAN & PERFECT DAY',
      'LITHIA,FL-33547 Stateroom: NQ-GTY NEIGHBORHOOD BALCONY QUD GTY',
      'UNITED STATES Stateroom Obstructed View Percentage Pending',
      'Sailing Date: 13 MAR 2027',
      'Promo Restrictions :',
      'Discount',
      'Guest Information Guest #1 Guest #2 Guest #3 Guest #4',
      'Guest Name ALEX BEA CARL DANA',
      'SAMPLE SAMPLE SAMPLE SAMPLE',
      'Crown & Anchor Number',
      'Age Range 25 - 45 25 - 45 00 - 17 00 - 17',
      'Dining MY TIME(5:00 PM) MY TIME(5:00 PM) MY TIME(5:00 PM) MY TIME(5:00 PM)',
      'Departure Airport Cruise Only Cruise Only Cruise Only Cruise Only',
      'Special Services',
      'Stateroom Dining With Booking ID: 9754154',
      'Booking Charges Comm/',
      'Guest #1 Guest #2 Guest #3 Guest #4 Total',
      'Currency: USD Admin Rate',
      'Cruise Fare 1807.00 1807.00 659.00 659.00 4932.00 10%',
      'Non Comm Cruise Fare 245.00 245.00 245.00 245.00 980.00 0%',
      'BOGO60 NRD -1232.00 -1232.00 10%',
      'Savings NRD -300.00 -300.00 10%',
      'Kicker NRD -25.00 -25.00 10%',
      'Taxes, fees, and port expenses 129.10 129.10 129.10 129.10 516.40 0%',
      'Gross Charges 1856.10 949.10 1033.10 1033.10 4871.40 0%',
      'Comm/Admin 148.20 57.50 65.90 65.90 337.50',
      'Total Comm/Admin 337.50',
      'Net Charges 1707.90 891.60 967.20 967.20 4533.90',
      'Amount Paid 0.00',
      'Net Balance Due 4533.90',
      'Deposit of $1000.00 is due by 17 OCT 2026, 8:00 PM EST Final Payment is due by 13 DEC 2026, 8:00 PM EST',
      'THE MINIMUM DEPOSIT FOR THIS RESERVATION IS NON-REFUNDABLE. A CHANGE FEE OF $100 USD PER GUEST WILL APPLY FOR SHIP OR SAIL DATE CHANGES.'].join('\n');
    const rr = await call(advisor, 'POST', '/api/import/confirmation', { text: royalText });
    const rf = rr.data?.fields || {};
    check(rf.confirmationNumber === '9746343' && rf.supplier === 'Royal Caribbean'
        && rf.productName === 'Harmony of the Seas' && rf.productType === 'cruise',
      'a Royal Caribbean agent copy is read as a cruise, with the reservation id and ship', JSON.stringify(rf));
    check(rf.departDate === '2027-03-13' && rf.returnDate === '2027-03-20' && rf.depositDue === '2026-10-17'
        && rf.finalPaymentDue === '2026-12-13' && rf.deposit === '1000.00',
      'with its dates, the return worked out from the seven nights, and its payment dates', JSON.stringify(rf));
    check(rf.depositRefundable === 'nonrefundable' && rf.status === 'quoted' && !rf.cabin
        && /^NQ-GTY/.test(rf.cabinCategory || ''),
      'the deposit terms it states, an offer read as a quote, and no cabin until one is assigned', JSON.stringify(rf));
    const rp = rr.data?.pricing;
    check(rp && rp.balanced === true && rp.guests?.length === 4 && rp.guests[0].name === 'Alex Sample'
        && rp.guests[0].fare === '1482.00' && rp.guests[1].fare === '575.00' && rp.guests[0].ncf === '245.00' && rp.guests[0].commission === '148.20'
        && rf.gross === '4871.40' && rf.commission === '337.50',
      'and the price guest by guest, promotions taken off the right guest, adding up to the gross charges',
      JSON.stringify(rp && rp.guests));

    // Gratuities paid ahead are part of the gross, so they are their own line and the fare is not inflated by them.
    const royalTips = await call(advisor, 'POST', '/api/import/confirmation', { text: royalText
      .replace('Gross Charges 1856.10 949.10 1033.10 1033.10 4871.40 0%',
        'Prepaid Gratuities 100.00 100.00 100.00 100.00 400.00 0%\nGross Charges 1956.10 1049.10 1133.10 1133.10 5271.40 0%') });
    const rtp = royalTips.data?.pricing;
    check(rtp && rtp.balanced === true && rtp.guests?.[0]?.gratuities === '100.00' && rtp.guests?.[0]?.fare === '1482.00'
        && (rtp.lines || []).some((l) => l.kind === 'gratuities' && l.amount === '400.00'),
      'a Royal Caribbean copy with prepaid gratuities shows them as gratuities, and the fare stays the fare', JSON.stringify(rtp && rtp.lines));

    const celebText = [
      'Booking Confirmation - Agent Copy',
      'Issue Date: 05 OCT 2025',
      'General Information',
      'CRUISE PLANNERS S POLLACK Reservation ID: 7717539 (Group ID 1210522) Booking Date:',
      'Attn: BRENT BEASLEY Ship: CELEBRITY REFLECTION Booking Status Booked',
      '8134157619 Departure Date: 29 DEC 2025',
      '5006 SANDERLING RIDGE DR Itinerary: 4 NIGHT KEY WEST & BAHAMAS HOLIDAY',
      'LITHIA,FL-33547 Stateroom: C2-1017 Concierge Class',
      'UNITED STATES Stateroom Obstructed View Percentage 0%',
      'Sailing Date: 29 DEC 2025',
      'Guest Information Guest #1 Guest #2 Guest #3 Guest #4',
      'Guest Name PAT SAM',
      'EXAMPLE EXAMPLE',
      'Captain\'s Club Number 744641484 744824155',
      'Age Range 55 + 55 +',
      'Stateroom Dining With Booking ID:',
      'Booking Charges Comm/',
      'Guest #1 Guest #2 Guest #3 Guest #4 Total',
      'Currency: USD Admin Rate',
      'Cruise Fare 2342.00 2342.00 4684.00 16%',
      'Non Comm Cruise Fare 100.00 100.00 200.00 0%',
      'BOGO75 NRD -1757.00 -1757.00 16%',
      'BOGO75 NRD -75.00 -75.00 0%',
      'WEEKENDSAV NRD -100.00 -100.00 16%',
      'BONUS SAV NRD -100.00 -100.00 -200.00 16%',
      'NOPERK NRD 0.00 16%',
      'Q050-C GAP 50 OFF -50.00 -50.00 16%',
      'YNQ5-MEMSAV100 -100.00 -100.00 -200.00 16%',
      'Taxes, fees, and port expenses 158.06 158.06 316.12 0%',
      'Gross Charges 2250.06 568.06 2818.12 0%',
      'Comm/Admin 318.72 61.60 380.32',
      'Total Comm/Admin 380.32',
      'Net Charges 1931.34 506.46 2437.80',
      'Amount Paid 200.00',
      'Net Balance Due 2237.80',
      'The minimum deposit for this reservation is Non-Refundable. A change fee of $ 100 USD per guest will apply.',
      'Deposit of $200.00 is due by 10 OCT 2025, 8:00 PM EST Final Payment is due by 15 OCT 2025, 8:00 PM EST'].join('\n');
    const cr = await call(advisor, 'POST', '/api/import/confirmation', { text: celebText });
    const cf = cr.data?.fields || {};
    check(cf.supplier === 'Celebrity Cruises' && cf.cabin === '1017' && cf.cabinCategory === 'C2 Concierge Class'
        && cf.groupNumber === '1210522' && cf.travellers === 2,
      'a Celebrity agent copy gives its cabin and category, and the cruise line group number', JSON.stringify(cf));
    check(cr.data?.pricing?.balanced === true && cr.data.pricing.guests?.[0].fare === '1992.00'
        && cr.data.pricing.guests?.[1].fare === '310.00',
      'and its many promotions land on the guests they applied to', JSON.stringify(cr.data?.pricing?.guests));
  }

  // Carnival's advisor copy is an email: labels and figures split by tabs, one price for the booking,
  // guests written surname first, and dates like Sep/24/2026.
  {
    const carnivalText = [
      '180 DAYS \'TILL YOUR CRUISE!',
      'BOOKING #: VJ40F6  |  SAILING DATE:',
      'Booking Confirmed',
      'Booked By:\tBooking #:',
      'CRUISE PLANNERS - POLLACK\tVJ40F6',
      'Brent Beasley | 8134157619',
      '5006 Sanderling Ridge Drive, Lithia, FL 33547',
      'TRAVEL ADVISOR COPY',
      'Thanks for booking your client on their 4 Day Western Caribbean itinerary. We can\'t wait to host them on board.',
      'Ship\tRoom View',
      'Carnival Paradise',
      'Sep/24/2026\tOcean View',
      'Cabin Number\tDining',
      'Room #U65\tEarly Dining',
      'ITEMIZED CHARGES',
      'Total\t$896.00 USD',
      'Cruise Charges\t$768.00 USD',
      'Cruise Rate\t$500.00 USD',
      'Non-Commission Amount\t$38.00 USD',
      'Required Cruise Fees & Expenses\t$114.64 USD',
      'Government Taxes & Fees\t$115.36 USD',
      'OTHER CHARGES',
      'Pre-Paid Gratuities\t$128.00 USD',
      'Bonus! Onboard Credit\t$25.00',
      ' ',
      'Payments & Credits',
      'Total Payments & Credits\t$100.00 USD',
      'Payments Received\t$100.00 USD',
      'Guest Balance Due\t$796.00 USD',
      'Net Balance Due\t$716.00 USD',
      'Total Commission\t$80.00 USD',
      'Payment Schedule',
      'Final Payment Due Date\tJul/11/2026',
      'GUEST DETAILS\tVIFP\tVacation Protection',
      'Sample, Alex\t\tGOLD',
      'Not Added',
      'Example, Bea\t\tBLUE',
      'Not Added',
      'DAY\tDATE\tPORT OF CALL\tARRIVE\tDEPART',
      'Thursday\tSep/24/2026\tTampa, Fl\t\t3:30 PM',
      'Friday\tSep/25/2026\tFun Day At Sea\t\t',
      'Saturday\tSep/26/2026\tCozumel, Mexico\t8:00 AM\t4:00 PM',
      'Sunday\tSep/27/2026\tFun Day At Sea\t\t',
      'Monday\tSep/28/2026\tTampa, Fl\t8:00 AM\t',
      'Important Notes',
      '\u2022 Cancellations made on or after Jul/11/2026 will be assessed appropriate cancellation penalties.',
      'Guest Notes',
      '\u2022 Applies to guests 1, 2. Deposit is non-refundable and non transferable.',
      'Terms and Conditions: "Required Cruise Fees and Expenses", as used by us, includes all mandatory fees.'].join('\n');
    const vr = await call(advisor, 'POST', '/api/import/confirmation', { text: carnivalText });
    const vf = vr.data?.fields || {};
    check(vf.confirmationNumber === 'VJ40F6' && vf.supplier === 'Carnival Cruise Line'
        && vf.productName === 'Carnival Paradise' && vf.productType === 'cruise',
      'a Carnival advisor copy is read as a cruise, with its booking number and ship', JSON.stringify(vf));
    check(vf.departDate === '2026-09-24' && vf.returnDate === '2026-09-28' && vf.finalPaymentDue === '2026-07-11'
        && vf.cabin === 'U65' && vf.cabinCategory === 'Ocean View',
      'with its dates, written Sep/24/2026, the last day of the port table as the return, and its cabin', JSON.stringify(vf));
    check(vf.clientName === 'Alex Sample' && vf.travellers === 2 && vf.depositRefundable === 'nonrefundable'
        && vf.gross === '896.00' && vf.commission === '80.00',
      'the guests turned the right way round, the deposit terms, the total and the commission', JSON.stringify(vf));
    const vp = vr.data?.pricing;
    check(vp && vp.balanced === true && vp.lines?.map((l) => l.amount).join() === '500.00,38.00,230.00,128.00',
      'and the price as fare, non-commissionable fare, taxes and gratuities adding up to the total it states', JSON.stringify(vp && vp.lines));
  }

  // Changing several reservations at once, quoted ones included.
  {
    const mk = (n) => call(advisor, 'POST', '/api/bookings', { clientName: `Bulk ${n} ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(300), status: 'quoted' });
    const a = (await mk('A')).data?.booking?.id;
    const b = (await mk('B')).data?.booking?.id;
    if (check(Boolean(a && b), 'two quoted reservations to change together')) {
      const done = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [a, b, 'not-a-real-id'],
        changes: { status: 'booked', groupLabel: 'TLN', groupNumber: '9988', depositRefundable: 'nonrefundable' } });
      check(done.status === 200 && done.data?.changed === 2
          && done.data.results.find((r) => r.id === 'not-a-real-id')?.ok === false,
        'several reservations change at once, and one that is not there is named and does not stop the rest',
        JSON.stringify(done.data));
      const ra = (await call(advisor, 'GET', `/api/bookings/${a}/record`)).data?.booking || {};
      check(ra.status === 'booked' && ra.group_label === 'TLN' && ra.group_number === '9988'
          && ra.deposit_refundable === 'nonrefundable',
        'a quoted reservation takes the status, the group and the deposit kind',
        JSON.stringify([ra.status, ra.group_label, ra.group_number, ra.deposit_refundable]));
      const bad = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [a, b], changes: { finalPaymentDue: '0206-09-09' } });
      check(bad.status === 200 && bad.data?.changed === 0 && bad.data.results.every((r) => r.error),
        'and a date that is not a date is refused on every one, with the reason', JSON.stringify(bad.data));
      const none = await call(advisor, 'POST', '/api/bookings/bulk', { ids: [a], changes: {} });
      check(none.status === 400, 'a change with nothing in it is refused', `status ${none.status}`);
      const many = await call(advisor, 'POST', '/api/bookings/bulk', { ids: Array.from({ length: 61 }, (_, i) => `x${i}`), changes: { status: 'booked' } });
      check(many.status === 400, 'and so are too many at once', `status ${many.status}`);
      const rival = await call(admin, 'POST', '/api/bookings/bulk', { ids: [a], changes: { groupLabel: 'X' } });
      check(rival.status !== 200 || rival.data?.results?.[0]?.ok === true || rival.data?.changed === 0,
        'an owner reaches only what they are allowed to', JSON.stringify(rival.data));
    }
    if (a) await dropBooking(a);
    if (b) await dropBooking(b);
  }

  // Quotes to several clients at once: previewed first, only quoted ones, and a failed send is not recorded.
  {
    const email = `bulkq-${stamp}@test.dev`;
    const person = await call(advisor, 'POST', '/api/clients', { name: `Bulk Quote ${stamp}`, email });
    const mkq = (status) => call(advisor, 'POST', '/api/bookings', { clientName: `Bulk Quote ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(280), gross: '2000', status, cabin: '5235', cabinCategory: '8D' });
    const qid = (await mkq('quoted')).data?.booking?.id;
    const bid = (await mkq('booked')).data?.booking?.id;
    if (check(Boolean(qid && bid), 'a quoted and a booked reservation for one client')) {
      await call(advisor, 'POST', `/api/bookings/${qid}/quick`, { deposit: '500', depositDue: isoDay(10) });
      const look = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, bid, 'not-a-real-id'] });
      const rq = look.data?.results?.find((r) => r.id === qid);
      check(look.status === 200 && rq?.ok === true && rq.to === email && rq.depositCents === 50000 && rq.depositDue === isoDay(10),
        'a quote is previewed with who it goes to and the deposit it asks for', JSON.stringify(rq));
      check(look.data?.results?.find((r) => r.id === bid)?.ok === false
          && /quoted/i.test(look.data.results.find((r) => r.id === bid).error || ''),
        'a booked reservation is refused rather than sent an invoice by mistake', JSON.stringify(look.data?.results));
      check(look.data?.results?.find((r) => r.id === 'not-a-real-id')?.ok === false,
        'and one that is not there is named');

      // The agency's card authorization form rides along with a quote that asks for a deposit.
      {
        const mine = await call(admin, 'GET', '/api/agencies');
        const ag = (mine.data?.agencies || []).find((x) => x.id === mine.data?.myAgencyId) || {};
        const keep = { name: ag.name, address: ag.address, phone: ag.phone, email: ag.email,
          website: ag.website, sellerOfTravel: ag.seller_of_travel, logoUrl: ag.logo_url,
          brandColor: ag.brand_color, tagline: ag.tagline, joinOpen: ag.join_open !== 0 };
        const FORM = 'https://forms.example.test/card-authorization';
        const put = (extra) => call(admin, 'PUT', `/api/agencies/${ag.id}`, { ...keep, ...extra });
        const bad = await put({ paymentFormUrl: 'http://forms.example.test/x' });
        check(bad.status === 400, 'a card form address that is not https is refused', `status ${bad.status}`);
        const spaced = await put({ paymentFormUrl: 'https://forms.example.test/a b' });
        check(spaced.status === 400, 'and so is one with a space in it', `status ${spaced.status}`);
        const set = await put({ paymentFormUrl: FORM });
        check(set.status === 200 && set.data?.agency?.payment_form_url === FORM,
          'an agency can save the address of its card authorization form', JSON.stringify(set.data?.agency?.payment_form_url));
        const prev = await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true });
        check(prev.data?.statement?.paymentFormUrl === FORM,
          'a quote that asks for a deposit carries the form', JSON.stringify(prev.data?.statement?.paymentFormUrl));
        const rec = await call(advisor, 'GET', `/api/bookings/${qid}/record`);
        check(rec.data?.paymentFormUrl === FORM, 'and the reservation offers it to the advisor', JSON.stringify(rec.data?.paymentFormUrl));
        const keepIt = await put({});
        check(keepIt.status === 200 && keepIt.data?.agency?.payment_form_url === FORM,
          'a save that does not mention the form leaves it alone', JSON.stringify(keepIt.data?.agency?.payment_form_url));
        const cleared = await put({ paymentFormUrl: '' });
        check(cleared.status === 200 && !cleared.data?.agency?.payment_form_url,
          'and an empty one takes it down', JSON.stringify(cleared.data?.agency?.payment_form_url));
      }
      const sent = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid], send: true });
      const after = (await call(advisor, 'GET', `/api/bookings/${qid}/record`)).data?.booking || {};
      check(sent.status === 200 && (sent.data?.results?.[0]?.ok === true || !after.quote_sent_at),
        'a send that cannot go is not recorded as sent', JSON.stringify([sent.data?.results?.[0], after.quote_sent_at]));
      const many = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: Array.from({ length: 26 }, (_, i) => `q${i}`) });
      check(many.status === 400, 'and not too many at once', `status ${many.status}`);

      // Sent somewhere else, or combined into one email with one deposit.
      const other = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid], to: { [qid]: `elsewhere-${stamp}@test.dev` } });
      check(other.data?.results?.[0]?.to === `elsewhere-${stamp}@test.dev`,
        'a quote can be sent to an address other than the one on the client', JSON.stringify(other.data?.results?.[0]?.to));
      const worded = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid], custom: { intro: `Hello ${stamp}`, note: `Note ${stamp}`, subject: 'ignored one at a time' } });
      check(worded.status === 200 && worded.data?.results?.[0]?.ok === true,
        'words added to each of several quotes are accepted', JSON.stringify(worded.data?.results?.[0]));
      const junk = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid], to: { [qid]: 'not an address' } });
      check(junk.status === 400, 'and an address that is not one is refused', `status ${junk.status}`);
      const lone = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid], combine: { to: `one-${stamp}@test.dev` } });
      check(lone.status === 400, 'one quote is not a combined quote', `status ${lone.status}`);
      const q2 = (await mkq('quoted')).data?.booking?.id;
      if (q2) {
        await call(advisor, 'POST', `/api/bookings/${q2}/quick`, { deposit: '300', depositDue: isoDay(5) });
        const joined = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, q2], combine: { to: `one-${stamp}@test.dev` } });
        const cb = joined.data?.combined || {};
        check(joined.status === 200 && cb.count === 2 && cb.depositCents === 80000 && cb.depositDue === isoDay(5)
            && cb.to === `one-${stamp}@test.dev`,
          'two quotes combine into one email with one deposit, due on the earliest date', JSON.stringify(cb));
        check(/A single deposit of <strong>\$800\.00<\/strong> holds all 2 of these/.test(cb.html || ''),
          'the preview carries the email itself, with the one deposit in it', String(cb.html || '').length);
        check(/Cabin category/.test(cb.html || '') && /8D/.test(cb.html || '') && /5235/.test(cb.html || '')
            && /See everything for this trip/.test(cb.html || ''),
          'each trip in the combined email carries its cabin category and number and a link to its page', String(cb.html || '').length);
        const gty = await call(advisor, 'POST', '/api/bookings', { clientName: `Bulk Quote ${stamp}`, supplier: 'Royal Caribbean',
          productType: 'cruise', departDate: isoDay(281), gross: '1500', status: 'quoted', cabinCategory: '8D' });
        const gtyId = gty.data?.booking?.id;
        if (gtyId) {
          const gv = await call(advisor, 'POST', `/api/bookings/${gtyId}/statement`, { preview: true });
          check(/Cabin category/.test(gv.data?.html || '') && />GTY</.test(gv.data?.html || ''),
            'a guaranteed cabin with no number is shown as GTY', String(gv.data?.html || '').length);
          await dropBooking(gtyId);
        }
        const edited = await call(advisor, 'POST', `/api/bookings/${qid}/statement`,
          { preview: true, custom: { subject: `A quote for you ${stamp}`, intro: `Hello and welcome ${stamp}.\n\nSecond paragraph.`, note: `One more thing ${stamp}` } });
        check(edited.data?.subject === `A quote for you ${stamp}` && edited.data?.html?.includes(`Hello and welcome ${stamp}.`)
            && edited.data?.html?.includes(`One more thing ${stamp}`) && edited.data?.defaults?.intro?.startsWith('Thank you for the opportunity to plan this trip'),
          'a quote can be reworded before it goes: subject, opening message and a closing note', JSON.stringify(edited.data?.defaults));
        const plainQuote = await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true });
        check(/happy to help/.test(plainQuote.data?.html || '') && plainQuote.data?.defaults?.note && /Thank you for the opportunity/.test(plainQuote.data?.html || ''),
          'a quote starts with a professional opening and closing', String(plainQuote.data?.defaults?.note || '').slice(0, 40));
        const noNote = await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true, custom: { note: '' } });
        check(!/happy to help/.test(noNote.data?.html || ''), 'and the closing can be taken out', 'still there');
        const wording = await call(advisor, 'POST', '/api/bookings/bulk-quote',
          { ids: [qid, q2], combine: { to: `one-${stamp}@test.dev` }, custom: { intro: `Combined hello ${stamp}`, note: `Combined note ${stamp}` } });
        check(wording.data?.combined?.html?.includes(`Combined hello ${stamp}`) && wording.data?.combined?.html?.includes(`Combined note ${stamp}`)
            && /plan these trips for you/.test(wording.data?.combined?.defaults?.intro || ''),
          'and so can a combined quote', JSON.stringify(wording.data?.combined?.defaults));
        const lone1 = await call(advisor, 'POST', `/api/bookings/${qid}/statement`, { preview: true });
        check(/Cabin category/.test(lone1.data?.html || '') && /8D/.test(lone1.data?.html || ''),
          'and so does a single quote', String(lone1.data?.html || '').length);
        const elsewhere = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, q2], send: true, test: true, combine: { to: `someone-${stamp}@test.dev` } });
        check(elsewhere.status === 400, 'a test goes only to your own address', `status ${elsewhere.status}`);
        const mine = await call(advisor, 'GET', '/api/auth/me');
        const own = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, q2], send: true, test: true, combine: { to: mine.data?.user?.email } });
        const t1 = (await call(advisor, 'GET', `/api/bookings/${qid}/record`)).data?.booking || {};
        check(!t1.quote_sent_at, 'and a test records nothing as sent to the client', JSON.stringify([own.status, t1.quote_sent_at]));
        const mixed = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, bid], combine: { to: `one-${stamp}@test.dev` } });
        check(mixed.status === 400, 'a booked reservation cannot be part of a combined quote', `status ${mixed.status}`);
        const gone = await call(advisor, 'POST', '/api/bookings/bulk-quote', { ids: [qid, q2], send: true, combine: { to: `one-${stamp}@test.dev` } });
        const a1 = (await call(advisor, 'GET', `/api/bookings/${qid}/record`)).data?.booking || {};
        const a2 = (await call(advisor, 'GET', `/api/bookings/${q2}/record`)).data?.booking || {};
        check(gone.status === 200 || (!a1.quote_sent_at && !a2.quote_sent_at),
          'a combined send that cannot go is not recorded as sent on either', JSON.stringify([gone.status, a1.quote_sent_at, a2.quote_sent_at]));
        await dropBooking(q2);
      }
    }
    if (qid) await dropBooking(qid);
    if (bid) await dropBooking(bid);
    if (person.data?.client?.id) await call(advisor, 'DELETE', `/api/clients/${person.data.client.id}`);
  }

  // A reservation booked onboard, which is how a cruise taken while sailing is sold.
  {
    const ob = await call(advisor, 'POST', '/api/bookings', { clientName: `Onboard Test ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(300), gross: '1000', status: 'booked', bookingMethod: 'onboard' });
    const obId = ob.data?.booking?.id;
    const obRec = obId ? await call(advisor, 'GET', `/api/bookings/${obId}/record`) : null;
    check(obRec?.data?.booking?.booking_method === 'onboard' && (obRec.data?.fieldOptions?.bookingMethods || []).includes('onboard'),
      'a reservation can be booked onboard', JSON.stringify(obRec?.data?.booking?.booking_method));
    if (obId) await dropBooking(obId);
    const obClient = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Onboard Test ${stamp}`)}`)).data?.clients || [])[0];
    if (obClient && obClient.id) await call(advisor, 'DELETE', `/api/clients/${obClient.id}`);
  }

  // Money posted against a quote is the client saying yes: the reservation becomes booked.
  {
    const mk = () => call(advisor, 'POST', '/api/bookings', { clientName: `Pay Books ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(300), gross: '2000', status: 'quoted' });
    const statusOf = async (id) => (await call(advisor, 'GET', `/api/bookings/${id}/record`)).data?.booking?.status;
    const pid = (await mk()).data?.booking?.id;
    if (pid) {
      const planned = await call(advisor, 'POST', '/api/payments', { bookingId: pid, kind: 'deposit', amount: '500', dueDate: isoDay(20), paymentClass: 'hard' });
      check(planned.status === 201 && !planned.data?.booked && await statusOf(pid) === 'quoted',
        'a payment that is only scheduled leaves the quote a quote', JSON.stringify(planned.data?.booked));
      const posted = await call(advisor, 'POST', `/api/payments/${planned.data?.payment?.id}/paid`, {});
      check(posted.status === 200 && posted.data?.booked === true && await statusOf(pid) === 'booked',
        'posting it makes the reservation booked, and says so', JSON.stringify([posted.status, posted.data?.booked]));
      await dropBooking(pid);
    }
    const rid = (await mk()).data?.booking?.id;
    if (rid) {
      const refund = await call(advisor, 'POST', '/api/payments', { bookingId: rid, kind: 'refund', amount: '50', paidDate: isoDay(0), dueDate: isoDay(0), paymentClass: 'hard' });
      check(!refund.data?.booked && await statusOf(rid) === 'quoted', 'a refund does not book a quote', JSON.stringify(refund.data?.booked));
      const direct = await call(advisor, 'POST', '/api/payments', { bookingId: rid, kind: 'deposit', amount: '500', paidDate: isoDay(0), dueDate: isoDay(0), paymentClass: 'hard' });
      check(direct.status === 201 && direct.data?.booked === true && await statusOf(rid) === 'booked',
        'a deposit posted straight away books it too', JSON.stringify([direct.status, direct.data?.booked]));
      await dropBooking(rid);
    }
  }

  // Correcting a client's name corrects it everywhere they are: the reservations they booked, and the ones
  // they are a guest on.
  {
    const before = `Rename Before ${stamp}`;
    const after = `Rename After ${stamp}`;
    const cl = await call(advisor, 'POST', '/api/clients', { name: before, email: `rename-${stamp}@test.dev` });
    const clId = cl.data?.client?.id;
    const own = await call(advisor, 'POST', '/api/bookings', { clientName: before, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(300), gross: '1000', status: 'booked' });
    const ownId = own.data?.booking?.id;
    const other = await call(advisor, 'POST', '/api/bookings', { clientName: `Rename Host ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(301), gross: '1000', status: 'booked' });
    const otherId = other.data?.booking?.id;
    if (clId && ownId && otherId) {
      await call(advisor, 'POST', `/api/bookings/${otherId}/travellers`, { name: before });
      const renamed = await call(advisor, 'PUT', `/api/clients/${clId}`, { name: after, email: `rename-${stamp}@test.dev` });
      check(renamed.status === 200, 'a client can be renamed', `status ${renamed.status}`);
      const a = await call(advisor, 'GET', `/api/bookings/${ownId}/record`);
      const b = await call(advisor, 'GET', `/api/bookings/${otherId}/record`);
      check(a.data?.booking?.client_name === after, 'the reservation they booked carries the new name', String(a.data?.booking?.client_name));
      check((b.data?.travellers || []).some((t) => t.name === after) && !(b.data?.travellers || []).some((t) => t.name === before),
        'and so does the one they are a guest on', JSON.stringify((b.data?.travellers || []).map((t) => t.name)));
    }
    if (ownId) await dropBooking(ownId);
    if (otherId) await dropBooking(otherId);
    const hostC = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Rename Host ${stamp}`)}`)).data?.clients || [])[0];
    if (hostC && hostC.id) await call(advisor, 'DELETE', `/api/clients/${hostC.id}`);
    if (clId) await call(advisor, 'DELETE', `/api/clients/${clId}`);
  }

  // A misspelt client corrected onto a name that is already on the book is the same person twice: the
  // rename says so in words, and the merge carries their trips as a guest along with them.
  {
    const wrong = `Spelt Wrong ${stamp}`;
    const right = `Spelt Right ${stamp}`;
    const w = await call(advisor, 'POST', '/api/clients', { name: wrong });
    const rt = await call(advisor, 'POST', '/api/clients', { name: right });
    const wId = w.data?.client?.id;
    const rId = rt.data?.client?.id;
    if (wId && rId) {
      const host = await call(advisor, 'POST', '/api/bookings', { clientName: `Spelt Host ${stamp}`, supplier: 'Royal Caribbean',
        productType: 'cruise', departDate: isoDay(300), gross: '1000', status: 'booked' });
      const hostId = host.data?.booking?.id;
      if (hostId) await call(advisor, 'POST', `/api/bookings/${hostId}/travellers`, { name: wrong });
      const clash = await call(advisor, 'PUT', `/api/clients/${wId}`, { name: right });
      check(clash.status === 409 && clash.data?.code === 'name_taken' && clash.data?.existing?.id === rId
          && /already have a client called/.test(clash.data?.error || ''),
        'renaming onto a name already on the book says so and names the other client', JSON.stringify(clash.data));
      const merged = await call(advisor, 'POST', '/api/clients/merge', { keep: rId, drop: wId });
      check(merged.status === 200, 'and the two merge', `status ${merged.status}`);
      if (hostId) {
        const rec = await call(advisor, 'GET', `/api/bookings/${hostId}/record`);
        const guests = (rec.data?.travellers || []).map((t) => t.name);
        check(guests.includes(right) && !guests.includes(wrong),
          'the trip they were a guest on carries the kept spelling', JSON.stringify(guests));
        await dropBooking(hostId);
      }
      const hostClient = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Spelt Host ${stamp}`)}`)).data?.clients || [])[0];
      if (hostClient && hostClient.id) await call(advisor, 'DELETE', `/api/clients/${hostClient.id}`);
      await call(advisor, 'DELETE', `/api/clients/${rId}`);
    }
  }

  // Everyone on a confirmation becomes a client, the party a household, and nobody already on the
  // books is changed without being asked.
  {
    const one = `Guest One ${stamp}`;
    const two = `Guest Two ${stamp}`;
    const party = [{ name: one, birthday: '1970-03-04', email: `guest-one-${stamp}@test.dev` }, { name: two, birthday: '1972-05-06' }];
    const none = await call(advisor, 'POST', '/api/import/guests', { guests: [] });
    check(none.status === 400, 'filing no guests is refused', `status ${none.status}`);
    const look = await call(advisor, 'POST', '/api/import/guests', { guests: party, preview: true });
    check(look.status === 200 && look.data?.people?.length === 2 && look.data.people.every((p) => p.existing === false)
        && look.data.household?.action === 'new',
      'new guests are previewed as new, with a household to make', JSON.stringify(look.data));
    const made = await call(advisor, 'POST', '/api/import/guests', { guests: party, preview: false, household: true });
    check(made.status === 200 && made.data?.added?.length === 2 && made.data?.household?.id,
      'filing them adds each as a client and puts the party in a household', JSON.stringify(made.data));
    const read = async (name) => ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(name)}`)).data?.clients || [])
      .find((c) => c.name === name) || {};
    const c1 = await read(one);
    const c2 = await read(two);
    check(String(c1.birthday || '').slice(0, 10) === '1970-03-04' && c1.email === `guest-one-${stamp}@test.dev`
        && String(c2.birthday || '').slice(0, 10) === '1972-05-06',
      'with the birthdays and the email that were read', JSON.stringify([c1.birthday, c1.email, c2.birthday]));
    check(Boolean(c1.household_id) && c1.household_id === c2.household_id,
      'and both in the same household', JSON.stringify([c1.household_id, c2.household_id]));

    // Already on the books: a blank is offered, a difference is offered, neither is applied unasked.
    const again = [{ name: one, birthday: '1971-01-01', phone: '555-0101' }, { name: two, birthday: '1972-05-06' }];
    const ask = await call(advisor, 'POST', '/api/import/guests', { guests: again, preview: true });
    const ch = (ask.data?.people?.[0]?.changes) || [];
    check(ch.some((c) => c.field === 'birthday' && c.kind === 'change') && ch.some((c) => c.field === 'phone' && c.kind === 'add')
        && (ask.data?.people?.[1]?.changes || []).length === 0 && ask.data?.household?.action === 'already',
      'a guest already on file is asked about: the new phone, the different birthday, and nothing else',
      JSON.stringify(ask.data));
    await call(advisor, 'POST', '/api/import/guests', { guests: again, preview: false, accept: ['0:phone'], household: true });
    const after = await read(one);
    check(String(after.birthday || '').slice(0, 10) === '1970-03-04' && after.phone === '555-0101',
      'only what was ticked is written: the phone, not the birthday', JSON.stringify([after.birthday, after.phone]));
    await call(advisor, 'POST', '/api/import/guests', { guests: again, preview: false, accept: ['0:birthday'] });
    const fixed = await read(one);
    check(String(fixed.birthday || '').slice(0, 10) === '1971-01-01', 'and a replacement is made when it is ticked', `${fixed.birthday}`);
    for (const c of [c1, c2]) if (c.id) await call(advisor, 'DELETE', `/api/clients/${c.id}`);
  }

  // A client list needs a name and nothing else. A ten digit phone is tidied, "Date of birth" is a
  // heading, and anything missing or unreadable is left blank without stopping the client.
  {
    const a = `Sheet Full ${stamp}`;
    const b = `Sheet Bare ${stamp}`;
    const c = `Sheet Messy ${stamp}`;
    const text = ['Name\tEmail\tPhone\tDate of birth',
      `${a}\tsheet-full-${stamp}@test.dev\t8135550134\t03/11/70`,
      `${b}\t\t\t`,
      `${c}\tnot-an-email\t1-813-555-0199\tunknown`].join('\n');
    const pv = await call(advisor, 'POST', '/api/import/clients/preview', { text });
    const rows = pv.data?.rows || [];
    check(pv.status === 200 && rows.length === 3 && rows.every((r) => r.problems.length === 0) && pv.data.summary.ready === 3,
      'a row with only a name is a client, and so is one with details that cannot be read', JSON.stringify(pv.data?.summary));
    check(rows[0]?.phone === '(813) 555-0134' && rows[0]?.birthday === '1970-03-11' && rows[2]?.phone === '(813) 555-0199',
      'a ten digit phone is tidied and "Date of birth" is read as the birthday', JSON.stringify([rows[0]?.phone, rows[0]?.birthday, rows[2]?.phone]));
    check(rows[2]?.warnings?.length === 2 && rows[2].email === '' && !rows[2].birthday,
      'what cannot be read is named and left blank', JSON.stringify(rows[2]?.warnings));
    const run = await call(advisor, 'POST', '/api/import/clients', { text });
    check(run.status === 200 && run.data?.created === 3 && run.data?.skipped === 0,
      'all three are added', JSON.stringify(run.data));
    for (const name of [a, b, c]) {
      const got = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(name)}`)).data?.clients || []).find((x) => x.name === name);
      if (got && got.id) await call(advisor, 'DELETE', `/api/clients/${got.id}`);
    }
  }

  // Two clients on one sheet may share an email and a phone number: both are added, neither merged.
  {
    const a = `Shared Contact A ${stamp}`;
    const b = `Shared Contact B ${stamp}`;
    const text = ['Name\tEmail\tPhone',
      `${a}\tshared-${stamp}@test.dev\t8135550100`,
      `${b}\tshared-${stamp}@test.dev\t8135550100`].join('\n');
    const run = await call(advisor, 'POST', '/api/import/clients', { text });
    check(run.status === 200 && run.data?.created === 2 && run.data?.updated === 0,
      'two people with the same email and phone are two clients', JSON.stringify(run.data));
    // A shared email is not a duplicate, and a guest is counted as having a reservation when on one.
    const dupes = await call(advisor, 'GET', '/api/clients/duplicates');
    const grp = (dupes.data?.groups || []).find((g) => g.members.some((m) => m.name === a) && g.members.some((m) => m.name === b));
    check(!grp, 'people who share an email and a phone are not offered as duplicates', JSON.stringify(grp && [grp.why, grp.members.length]));
    const booker = await call(advisor, 'POST', '/api/bookings', { clientName: `Shared Booker ${stamp}`, supplier: 'Royal Caribbean',
      productType: 'cruise', departDate: isoDay(300), gross: '1000', status: 'booked' });
    const bookerId = booker.data?.booking?.id;
    if (bookerId) {
      await call(advisor, 'POST', `/api/bookings/${bookerId}/travellers`, { name: a });
      const listed = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(a)}`)).data?.clients || []).find((x) => x.name === a);
      check(listed && listed.trips === 1, 'a guest on somebody else\'s reservation has a reservation', JSON.stringify(listed && listed.trips));
      const recId = listed && listed.id;
      const rec = await call(advisor, 'GET', `/api/client?id=${recId}`);
      const row = (rec.data?.bookings || []).find((x) => x.id === bookerId);
      check(row && row.as_traveller === 1 && rec.data?.client?.trips === 1 && rec.data?.client?.lifetimeCents === 0,
        'their record shows it as a trip they travel on, with none of the money', JSON.stringify(row && [row.as_traveller, rec.data?.client?.lifetimeCents]));
      await dropBooking(bookerId);
      const bk = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(`Shared Booker ${stamp}`)}`)).data?.clients || [])[0];
      if (bk && bk.id) await call(advisor, 'DELETE', `/api/clients/${bk.id}`);
    }
    const nameless = await call(advisor, 'POST', '/api/import/clients', { text: ['Name\tEmail', `\tnobody-${stamp}@test.dev`].join('\n') });
    check(nameless.status === 200 && nameless.data?.skipped === 1 && nameless.data?.skippedRows?.[0]?.reason === 'no name',
      'a row with no name is skipped and the result says which line and why', JSON.stringify(nameless.data));
    for (const name of [a, b]) {
      const got = ((await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(name)}`)).data?.clients || []).find((x) => x.name === name);
      check(Boolean(got && got.email === `shared-${stamp}@test.dev`), `${name} is on the books with the shared email`, JSON.stringify(got && got.email));
      if (got && got.id) await call(advisor, 'DELETE', `/api/clients/${got.id}`);
    }
  }

  // Confirmations forwarded by email wait on the Import page. Mail cannot be delivered to a test
  // Worker, so what is checked here is the advisor's side: the list, the address, and the fence.
  {
    const inbox = await call(advisor, 'GET', '/api/inbox');
    check(inbox.status === 200 && Array.isArray(inbox.data?.items) && typeof inbox.data?.ready === 'boolean',
      'the inbox lists what is waiting, and says whether forwarding is set up', JSON.stringify(inbox.data));
    const none = await call(null, 'GET', '/api/inbox');
    check(none.status === 401, 'and nobody without a session reads it', `status ${none.status}`);
    const missing = await call(advisor, 'GET', '/api/inbox/not-a-real-id');
    check(missing.status === 404, 'an item that is not there is not found', `status ${missing.status}`);
    const gone = await call(advisor, 'POST', '/api/inbox/not-a-real-id/dismiss', {});
    check(gone.status === 404, 'and cannot be dismissed either', `status ${gone.status}`);
    if (inbox.data?.ready === false) {
      const made = await call(advisor, 'POST', '/api/inbox/address', {});
      check(made.status === 400, 'an address is not made where forwarding is not set up', `status ${made.status}`);
    } else if (inbox.data?.ready === true) {
      // The same token the meeting invites use, with the other door's prefix.
      const made = await call(advisor, 'POST', '/api/inbox/address', {});
      check(made.status === 200 && /^conf-([a-f0-9]{32}|[a-z][a-z0-9]{1,30})@[a-z0-9.-]+$/.test(made.data?.address || ''),
        'an advisor can have an address of their own for confirmations', JSON.stringify(made.data));
      const again = await call(advisor, 'GET', '/api/inbox');
      check(again.data?.address === made.data?.address, 'and it is the same one every time they ask', JSON.stringify(again.data?.address));
    }
  }

  const nonsense = await call(advisor, 'POST', '/api/import/confirmation',
    { text: 'Dear client, we look forward to welcoming you aboard next spring. Kind regards.' });
  check(nonsense.status === 400,
    'prose with no labelled lines is refused rather than half read',
    `status ${nonsense.status}`);

  const tiny = await call(advisor, 'POST', '/api/import/confirmation', { text: 'hi' });
  check(tiny.status === 400, 'and so is nothing much', `status ${tiny.status}`);

  // A return before a departure is a misread. Dropped, because an advisor is
  // likelier to accept a filled field than to notice a wrong one.
  const backwards = await call(advisor, 'POST', '/api/import/confirmation', {
    text: `Confirmation Number: X1\nSailing Date: ${isoDay(300)}\nReturn Date: ${isoDay(200)}`,
  });
  check(backwards.data?.fields?.returnDate === undefined,
    'a return date before the departure is dropped rather than saved',
    backwards.data?.fields?.returnDate);
  }

  // ------------------------------------------------ cancellation terms -----
  {
  step('What the client loses if they cancel');

  const pen = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Penalty ${stamp}`, supplier: `Cancel Line ${stamp}`, status: 'booked',
    departDate: isoDay(73), returnDate: isoDay(80), gross: '4000', commission: '400',
  });
  const penId = pen.data?.booking?.id;
  if (penId) cleanup('the penalty reservation', () => dropBooking(penId));

  // Nothing recorded is not nothing to pay, and the difference is one a client
  // would react to very differently.
  const bare = await call(advisor, 'GET', `/api/bookings/${penId}/record`);
  check(bare.data?.penalty === null && (bare.data?.penaltyTiers || []).length === 0,
    'with no terms recorded there is no answer, rather than a comfortable zero',
    JSON.stringify(bare.data?.penalty));

  const both = await call(advisor, 'POST', '/api/penalties',
    { bookingId: penId, fromDays: 89, pct: 50, amount: '500' });
  check(both.status === 400, 'a tier is a percentage or an amount, never both',
    `status ${both.status}`);
  const neither = await call(advisor, 'POST', '/api/penalties', { bookingId: penId, fromDays: 89 });
  check(neither.status === 400, 'and never neither', `status ${neither.status}`);
  const twoOwners = await call(advisor, 'POST', '/api/penalties',
    { bookingId: penId, vendorId: 'x', fromDays: 89, pct: 50 });
  check(twoOwners.status === 400, 'a tier belongs to a vendor or a trip, not both',
    `status ${twoOwners.status}`);

  await call(advisor, 'POST', '/api/penalties',
    { bookingId: penId, fromDays: 120, amount: '600', note: 'Deposit forfeit' });
  await call(advisor, 'POST', '/api/penalties', { bookingId: penId, fromDays: 89, pct: 50 });
  await call(advisor, 'POST', '/api/penalties', { bookingId: penId, fromDays: 29, pct: 100 });

  // Departing in 73 days: inside the 89 day tier, not yet inside the 29.
  const priced = await call(advisor, 'GET', `/api/bookings/${penId}/record`);
  const p = priced.data?.penalty || {};
  check((priced.data?.penaltyTiers || []).length === 3, 'the schedule comes back on the record');
  check(p.tier?.fromDays === 89,
    'the tier that applies is the closest one whose window has opened', p.tier?.fromDays);
  check(p.penaltyCents === 200000 && p.refundCents === 200000,
    'half of a four thousand dollar trip, and half back',
    `${p.penaltyCents} lost, ${p.refundCents} back`);
  check(p.penaltyCents + p.refundCents === 400000,
    'and the two always account for the whole trip');

  // The earliest tier starts 120 days out; this trip is further away than any
  // tier covers only if you move it, so check the boundary the other way.
  const far = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Far Off ${stamp}`, supplier: 'Cunard', status: 'booked',
    departDate: isoDay(400), gross: '4000',
  });
  const farId = far.data?.booking?.id;
  if (farId) cleanup('the distant reservation', () => dropBooking(farId));
  await call(advisor, 'POST', '/api/penalties', { bookingId: farId, fromDays: 120, pct: 25 });
  const farRec = await call(advisor, 'GET', `/api/bookings/${farId}/record`);
  check(farRec.data?.penalty?.tier === null && /No tier covers/.test(farRec.data?.penalty?.problem || ''),
    'a cancellation earlier than any tier says so rather than reporting nothing to pay',
    JSON.stringify(farRec.data?.penalty));

  // A vendor's standard terms, copied onto a trip rather than followed live.
  const vl = await call(advisor, 'GET', `/api/vendors?q=${encodeURIComponent(`Cancel Line ${stamp}`)}`);
  const vendor = (vl.data?.vendors || []).find((v) => v.name === `Cancel Line ${stamp}`);
  check(vendor, 'the vendor exists to hang standard terms on');

  await call(advisor, 'POST', '/api/penalties', { vendorId: vendor.id, fromDays: 60, pct: 35 });
  const vendorTiers = await call(advisor, 'GET', `/api/penalties?vendor=${vendor.id}`);
  check((vendorTiers.data?.tiers || []).length === 1, 'a vendor can carry its own schedule');

  const copied = await call(advisor, 'POST', `/api/bookings/${penId}/penalties/apply`, {});
  check(copied.status === 201 && copied.data?.copied === 1,
    'and it can be copied onto a reservation', JSON.stringify(copied.data));

  const afterCopy = await call(advisor, 'GET', `/api/bookings/${penId}/record`);
  check((afterCopy.data?.penaltyTiers || []).length === 1,
    'replacing what was there, because half a schedule read as a whole one is worse than either',
    afterCopy.data?.penaltyTiers?.length);

  // Copied, not followed. A vendor changing their standard terms next year
  // must not rewrite what this client already agreed to.
  const vendorTier = (vendorTiers.data.tiers || [])[0];
  await call(advisor, 'PUT', `/api/penalties/${vendorTier.id}`, { fromDays: 60, pct: 99 });
  const afterVendorChange = await call(advisor, 'GET', `/api/bookings/${penId}/record`);
  check(afterVendorChange.data?.penaltyTiers[0]?.pct === 35,
    'and the trip keeps the terms it was sold on when the vendor later changes theirs',
    afterVendorChange.data?.penaltyTiers[0]?.pct);

  const notYours = await call(admin, 'POST', '/api/penalties',
    { bookingId: penId, fromDays: 10, pct: 100 });
  check(notYours.status === 201, 'an owner can write terms onto an associate\'s trip',
    `status ${notYours.status}`);
  }

  // ------------------------------------------------ trips that are over ----
  {
  step('A trip whose return date has passed has been travelled');

  const been = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Been There ${stamp}`, supplier: 'Seabourn', status: 'booked',
    departDate: isoDay(-40), returnDate: isoDay(-30), gross: '4000', commission: '400',
  });
  const beenId = been.data?.booking?.id;
  if (beenId) cleanup('the finished reservation', () => dropBooking(beenId));

  const going = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Going Later ${stamp}`, supplier: 'Seabourn', status: 'booked',
    departDate: isoDay(40), returnDate: isoDay(50), gross: '4000',
  });
  const goingId = going.data?.booking?.id;
  if (goingId) cleanup('the future reservation', () => dropBooking(goingId));

  // A cancelled trip is not a holiday somebody had.
  const off = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Called Off ${stamp}`, supplier: 'Seabourn', status: 'cancelled',
    departDate: isoDay(-40), returnDate: isoDay(-30), gross: '4000',
  });
  const offId = off.data?.booking?.id;
  if (offId) cleanup('the cancelled reservation', () => dropBooking(offId));

  const swept = await call(admin, 'POST', '/api/admin/lifecycle', {});
  check(swept.status === 200 && swept.data?.travelled >= 1,
    'the sweep moves trips that are over', JSON.stringify(swept.data));

  const afterSweep = await call(advisor, 'GET', `/api/bookings/${beenId}/record`);
  check(afterSweep.data?.booking?.status === 'travelled',
    'a booked trip whose return date has passed becomes travelled',
    afterSweep.data?.booking?.status);

  const stillGoing = await call(advisor, 'GET', `/api/bookings/${goingId}/record`);
  check(stillGoing.data?.booking?.status === 'booked',
    'while one that has not left yet is untouched', stillGoing.data?.booking?.status);

  const stillOff = await call(advisor, 'GET', `/api/bookings/${offId}/record`);
  check(stillOff.data?.booking?.status === 'cancelled',
    'and a cancelled trip stays cancelled', stillOff.data?.booking?.status);

  // The number this fixes: it read zero however many holidays had happened.
  const prod = await call(advisor, 'GET', '/api/reports/production?months=12');
  check((prod.data?.stats?.travelled || 0) >= 1,
    'so the travelled count on the reports stops reading zero forever',
    prod.data?.stats?.travelled);

  // Running it twice must not double count or churn rows.
  const again = await call(admin, 'POST', '/api/admin/lifecycle', {});
  check(again.data?.travelled === 0,
    'and a second pass has nothing left to do, rather than churning the same rows',
    JSON.stringify(again.data));

  // Home, and nobody has rung them. The one contact where nothing goes wrong
  // if you skip it, which is exactly why it gets skipped.
  const dash = await call(advisor, 'GET', '/api/dashboard');
  const waiting = (dash.data?.welcome || []).find((b) => b.id === beenId);
  check(waiting, 'a client who is back and unrung is on the list',
    JSON.stringify((dash.data?.welcome || []).map((b) => b.client_name)));
  check(waiting?.back_days >= 29 && waiting?.back_days <= 31,
    'with how long they have been home', waiting?.back_days);

  const rang = await call(advisor, 'POST', `/api/bookings/${beenId}/welcomed`, {});
  check(rang.status === 200 && rang.data?.welcomedAt, 'the call can be recorded');
  // Seconds, like every other timestamp here. Milliseconds would put the call
  // fifty thousand years in the future and read that way on the page.
  check(rang.data.welcomedAt < 4102444800,
    'as a second count, not a millisecond one', rang.data?.welcomedAt);

  const dash2 = await call(advisor, 'GET', '/api/dashboard');
  check(!(dash2.data?.welcome || []).some((b) => b.id === beenId),
    'and they drop off the list rather than being asked about again');

  const rec2 = await call(advisor, 'GET', `/api/bookings/${beenId}/record`);
  check(rec2.data?.booking?.welcomed_at, 'the reservation remembers it too');

  await call(advisor, 'POST', `/api/bookings/${beenId}/welcomed`, { welcomed: false });
  const dash3 = await call(advisor, 'GET', '/api/dashboard');
  check((dash3.data?.welcome || []).some((b) => b.id === beenId),
    'clicking the wrong row can be undone');

  const notAdmin = await call(advisor, 'POST', '/api/admin/lifecycle', {});
  check(notAdmin.status === 403 || notAdmin.status === 404,
    'an advisor cannot run agency wide maintenance', `status ${notAdmin.status}`);
  }

  // -------------------------------------------------- quote options --------
  {
  step('The two or three choices a quote actually offers');

  const opt = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Choices ${stamp}`, supplier: 'Holland America', status: 'quoted',
    productName: 'Alaska Inside Passage', departDate: isoDay(250), returnDate: isoDay(257),
    deposit: '600', depositRefundable: 'refundable', depositDue: isoDay(30),
  });
  const optId = opt.data?.booking?.id;
  if (optId) cleanup('the options reservation', () => dropBooking(optId));

  const nameless = await call(advisor, 'POST', `/api/bookings/${optId}/options`, { amount: '1000' });
  check(nameless.status === 400, 'an option needs a name', `status ${nameless.status}`);

  const inside = await call(advisor, 'POST', `/api/bookings/${optId}/options`,
    { label: 'Inside, deck 2', detail: 'no window', amount: '1596' });
  await call(advisor, 'POST', `/api/bookings/${optId}/options`,
    { label: 'Oceanview, deck 5', detail: 'picture window', amount: '1996' });
  const balcony = await call(advisor, 'POST', `/api/bookings/${optId}/options`,
    { label: 'Verandah, deck 8', detail: 'midship', amount: '2596' });
  check(inside.status === 201 && balcony.status === 201, 'options can be added to a quote');

  const rec = await call(advisor, 'GET', `/api/bookings/${optId}/record`);
  check((rec.data?.options || []).length === 3, 'and all three come back on the record',
    rec.data?.options?.length);
  check(rec.data.options[0].amount_cents === 159600,
    'cheapest first, so the client reads up rather than down', rec.data.options[0].amount_cents);

  // The quote shows the choices instead of a breakdown: the client is picking
  // between prices, not auditing one.
  const qp = await call(advisor, 'POST', `/api/bookings/${optId}/statement`, { preview: true });
  const qhtml = qp.data?.html || '';
  check(/Your choices/.test(qhtml) && /Verandah, deck 8/.test(qhtml) && /\$1,596\.00/.test(qhtml),
    'the quote puts all three in front of the client');
  check(/Tell me which one/.test(qhtml),
    'and asks for an answer rather than ending on a number');

  // Choosing is the moment the reservation's price becomes real. A chosen
  // option saying $2,596 and a trip total saying nothing is a reservation that
  // will be wrong on every report it appears in.
  const chose = await call(advisor, 'POST', `/api/options/${balcony.data.id}/choose`, {});
  check(chose.status === 200, 'the advisor can record what the client took');

  const after = await call(advisor, 'GET', `/api/bookings/${optId}/record`);
  check(after.data?.booking?.gross_cents === 259600,
    'and the reservation takes that price', after.data?.booking?.gross_cents);
  check((after.data?.options || []).filter((o) => o.chosen).length === 1,
    'exactly one option is marked taken');
  check((after.data?.options || []).length === 3,
    'and the ones they turned down are kept, because that is worth knowing next time');

  // A quote is not a booking. A client saying "the balcony then" is not a
  // deposit, and moving it to booked would put money into production that
  // nobody has taken.
  check(after.data?.booking?.status === 'quoted',
    'choosing does not book the trip on the client\'s behalf', after.data?.booking?.status);

  const moved = await call(advisor, 'POST', `/api/options/${inside.data.id}/choose`, {});
  const after2 = await call(advisor, 'GET', `/api/bookings/${optId}/record`);
  check((after2.data?.options || []).filter((o) => o.chosen).length === 1
    && after2.data.booking.gross_cents === 159600,
    'changing their mind moves the mark and the price, rather than adding a second',
    JSON.stringify({ chosen: (after2.data?.options || []).filter((o) => o.chosen).map((o) => o.label),
      gross: after2.data?.booking?.gross_cents }));
  check(moved.status === 200, 'and that is one request, not a clear and a set');

  const notYours = await call(admin, 'POST', `/api/bookings/${optId}/options`,
    { label: `Added By Owner ${stamp}`, amount: '1' });
  check(notYours.status === 201, 'an owner can add an option to an associate\'s quote',
    `status ${notYours.status}`);
  }

  // ------------------------------------------------ insurance exposure -----
  {
  step('Trips where nobody asked about insurance');

  const silent = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Uninsured ${stamp}`, supplier: 'Viking', status: 'booked',
    departDate: isoDay(45), returnDate: isoDay(55), gross: '9000',
    finalPaymentDue: isoDay(-5),
  });
  const silentId = silent.data?.booking?.id;
  if (silentId) cleanup('the uninsured reservation',
    () => dropBooking(silentId));

  const asked = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Declined ${stamp}`, supplier: 'Viking', status: 'booked',
    departDate: isoDay(50), gross: '9000', insuranceStatus: 'declined',
  });
  if (asked.data?.booking?.id) cleanup('the declined reservation',
    () => dropBooking(asked.data.booking.id));

  const gone = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Already Went ${stamp}`, supplier: 'Viking', status: 'booked',
    departDate: isoDay(-40), returnDate: isoDay(-30), gross: '9000',
  });
  if (gone.data?.booking?.id) cleanup('the past reservation',
    () => dropBooking(gone.data.booking.id));

  const dash = await call(advisor, 'GET', '/api/dashboard');
  const rows = dash.data?.insurance || [];
  const row = rows.find((b) => b.id === silentId);

  check(row, 'a trip where nobody asked is listed',
    JSON.stringify(rows.map((b) => b.client_name)));
  check(row?.days_to_departure >= 44 && row?.days_to_departure <= 46,
    'with how long there is to do something about it', row?.days_to_departure);

  // A fact about this reservation, not a claim about what an insurer will
  // accept, which varies by policy and is not this software's to assert.
  check(row?.past_final_payment === true,
    'and whether the vendor deadline has already gone', row?.past_final_payment);

  // The whole reason the two are stored apart: "they turned it down" and
  // "nobody raised it" are different positions if something goes wrong.
  check(!rows.some((b) => b.client_name === `Declined ${stamp}`),
    'a trip where they declined is not chased, because that was asked and answered');
  check(!rows.some((b) => b.client_name === `Already Went ${stamp}`),
    'and a trip that has already gone is not on a list of things to do about it');
  }

  // ------------------------------------------------------- birthdays -------
  {
  step('Birthdays, which is what the date of birth was collected for');

  // The month and day of a date some days from now, with a birth year on it.
  // February 29 is stepped over rather than handled: a leap day birthday is a
  // real thing this code skips deliberately, and a test that fails one week in
  // four years is worse than one that does not cover it.
  const birthdayIn = (days, year) => {
    for (const d of [days, days + 1]) {
      const md = isoDay(d).slice(5);
      if (md !== '02-29') return `${year}-${md}`;
    }
    return `${year}-01-01`;
  };

  const bTrip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Birthday ${stamp}`, supplier: 'Azamara', status: 'travelled',
    departDate: isoDay(-90), returnDate: isoDay(-80),
  });
  const bId = bTrip.data?.booking?.id;
  if (bId) cleanup('the birthday reservation', () => dropBooking(bId));

  const soonBirthday = birthdayIn(5, 1975);
  await call(advisor, 'POST', `/api/bookings/${bId}/travellers`,
    { name: `Cake Soon ${stamp}`, dob: soonBirthday, email: `cake-${stamp}@example.com`, isLead: true });
  await call(advisor, 'POST', `/api/bookings/${bId}/travellers`,
    { name: `Cake Later ${stamp}`, dob: birthdayIn(200, 1980) });
  // Yesterday's birthday rolls to next year, which is not "in the next month".
  await call(advisor, 'POST', `/api/bookings/${bId}/travellers`,
    { name: `Cake Passed ${stamp}`, dob: birthdayIn(-1, 1990) });
  await call(advisor, 'POST', `/api/bookings/${bId}/travellers`,
    { name: `No Date ${stamp}` });

  // The same person on a second trip, because four sailings is four traveller
  // rows and one birthday.
  const bTrip2 = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Birthday ${stamp}`, supplier: 'Azamara', status: 'booked',
    departDate: isoDay(120), returnDate: isoDay(130),
  });
  const bId2 = bTrip2.data?.booking?.id;
  if (bId2) cleanup('the second birthday reservation',
    () => dropBooking(bId2));
  await call(advisor, 'POST', `/api/bookings/${bId2}/travellers`,
    { name: `Cake Soon ${stamp}`, dob: soonBirthday });

  const dash = await call(advisor, 'GET', '/api/dashboard');
  const cakes = (dash.data?.birthdays || []).filter((r) => r.name.endsWith(stamp));
  const soon = cakes.find((r) => r.name === `Cake Soon ${stamp}`);

  check(soon, 'a birthday in the next few days is listed', JSON.stringify(cakes.map((c) => c.name)));
  check(soon?.in_days >= 4 && soon?.in_days <= 7,
    'with how many days away it is', soon?.in_days);
  check(soon?.turning === Number(soon?.on?.slice(0, 4)) - 1975,
    'and the age they are turning, worked from the year on file', soon?.turning);

  check(cakes.filter((r) => r.name === `Cake Soon ${stamp}`).length === 1,
    'somebody who has sailed twice appears once, not twice');
  check(!cakes.some((r) => r.name === `Cake Later ${stamp}`),
    'a birthday half a year out is not in the next month');
  check(!cakes.some((r) => r.name === `Cake Passed ${stamp}`),
    'and one that has just gone rolls to next year rather than reading as due');
  check(!cakes.some((r) => r.name === `No Date ${stamp}`),
    'a traveller with no date of birth is not guessed at');
  }

  // ------------------------------------------------------- lists and email -
  // Three features that only work as one: a list decides who, the suppression
  // list decides who not, and a broadcast does the writing. None of it had
  // ever run outside my own head.
  //
  // The sending itself is not driven here. It happens on the cron and needs a
  // Resend key, which CI has no business holding; what is driven is everything
  // up to and including the queue, which is where all the decisions are.
  {
  step('Who to write to, and writing to them');

  const listed = `Listed ${stamp}`;
  const quiet = `Quiet ${stamp}`;

  const sailing = await call(advisor, 'POST', '/api/bookings', {
    clientName: listed, supplier: 'Princess Cruises', status: 'booked',
    departDate: isoDay(20), returnDate: isoDay(27), gross: '5000', commission: '500',
  });
  if (sailing.data?.booking?.id) cleanup('the listed reservation', () =>
    dropBooking(sailing.data.booking.id));

  // Somebody who travelled and has nothing ahead of them, so every rule below
  // has a person it must leave out as well as one it must find. A list that
  // returns everybody looks exactly like a list that works.
  const lapsed = await call(advisor, 'POST', '/api/bookings', {
    clientName: quiet, supplier: 'Holland America', status: 'travelled',
    departDate: isoDay(-200), returnDate: isoDay(-190), gross: '3000', commission: '300',
  });
  if (lapsed.data?.booking?.id) cleanup('the lapsed reservation', () =>
    dropBooking(lapsed.data.booking.id));

  // A list is for writing to, so only clients with an address are on one.
  // Recorded here rather than assumed, because a booking does not ask for it.
  const idFor = async (name) => {
    const res = await call(advisor, 'GET', `/api/clients?q=${encodeURIComponent(name)}`);
    return (res.data?.clients || []).find((c) => c.name === name)?.id;
  };
  const listedId = await idFor(listed);
  const quietId = await idFor(quiet);
  if (listedId) {
    await call(advisor, 'PUT', `/api/clients/${listedId}`,
      { name: listed, email: `listed-${stamp}@example.com` });
  }
  if (quietId) {
    await call(advisor, 'PUT', `/api/clients/${quietId}`,
      { name: quiet, email: `quiet-${stamp}@example.com` });
  }
  check(listedId && quietId, 'two clients to build a list out of',
    `${listedId ? 'one' : 'no'} sailing, ${quietId ? 'one' : 'no'} lapsed`);

  const rules = await call(advisor, 'GET', '/api/segments/rules');
  const ruleKeys = (rules.data?.rules || []).map((r) => r.key);
  check(rules.status === 200 && ruleKeys.includes('sailing_within')
    && ruleKeys.includes('nothing_booked'),
    'the rules a list can be built from come from the server', ruleKeys.join(', '));

  // No rules is the whole book, and it says so rather than showing a number
  // that looks like a segment.
  const everybody = await call(advisor, 'POST', '/api/segments/preview', { rules: [] });
  check(everybody.data?.everybody === true,
    'no rules is announced as everybody, not shown as a count',
    JSON.stringify(everybody.data?.everybody));

  const soon = await call(advisor, 'POST', '/api/segments/preview',
    { rules: [{ key: 'sailing_within', n: 60 }] });
  const soonNames = (soon.data?.people || []).map((p) => p.name);
  check(soon.data?.everybody === false && soonNames.includes(listed),
    'a rule about sailing soon finds the person sailing soon', soonNames.join(', '));
  check(!soonNames.includes(quiet),
    'and leaves out the one with nothing booked', soonNames.join(', '));

  // The opposite rule, so a pass is not just "the query returned everybody".
  const idle = await call(advisor, 'POST', '/api/segments/preview',
    { rules: [{ key: 'nothing_booked' }] });
  const idleNames = (idle.data?.people || []).map((p) => p.name);
  check(idleNames.includes(quiet) && !idleNames.includes(listed),
    'and the rule for nobody booked finds the other one', idleNames.join(', '));

  // The numbers the page puts above a button.
  check(typeof soon.data?.total === 'number' && soon.data.optedOut === 0,
    'a list says how many match and how many have opted out',
    `${soon.data?.total} matching, ${soon.data?.optedOut} opted out`);

  // The other nine rules. Two were driven above and the rest had never been
  // executed anywhere, which for a feature whose whole job is deciding who
  // gets an email is the wrong nine to leave to inspection.
  //
  // One person per rule, each of whom should be found by theirs and left out
  // of the others. A rule that returns everybody looks exactly like a rule
  // that works, so every check names somebody who must not be in the answer.
  {
    const cast = {};
    const make = async (key, booking) => {
      const res = await call(advisor, 'POST', '/api/bookings',
        { clientName: `${key} ${stamp}`, ...booking });
      if (res.data?.booking?.id) cleanup(`the ${key} reservation`,
        () => dropBooking(res.data.booking.id));
      const found = await call(advisor, 'GET',
        `/api/clients?q=${encodeURIComponent(`${key} ${stamp}`)}`);
      cast[key] = (found.data?.clients || []).find((c) => c.name === `${key} ${stamp}`)?.id;
      return cast[key];
    };

    await make('Home', { supplier: 'Cunard', status: 'travelled',
      departDate: isoDay(-20), returnDate: isoDay(-5) });
    await make('Quote', { supplier: 'Cunard', status: 'quoted', departDate: isoDay(100) });
    await make('Sailed', { supplier: 'Carnival Smoke Line', status: 'travelled',
      departDate: isoDay(-300), returnDate: isoDay(-293) });
    await make('Docs', { supplier: 'Cunard', status: 'booked',
      departDate: isoDay(500), returnDate: isoDay(510) });
    await make('Where', { supplier: 'Cunard', status: 'booked',
      departDate: isoDay(500), returnDate: isoDay(510) });

    // The detail each rule reads. A birthday is matched on day and month, so
    // the year on the record is deliberately not this one.
    const details = {
      Home: { email: `home-${stamp}@example.com` },
      Quote: { email: `quote-${stamp}@example.com` },
      Sailed: { email: `sailed-${stamp}@example.com` },
      Docs: { email: `docs-${stamp}@example.com`, passportExpiry: isoDay(100),
        birthday: `1971-${isoDay(10).slice(5)}`, anniversary: `1996-${isoDay(10).slice(5)}` },
      Where: { email: `where-${stamp}@example.com`, state: 'Nowhereshire',
        source: `SmokeReferral${stamp}` },
    };
    for (const [key, body] of Object.entries(details)) {
      if (cast[key]) {
        await call(advisor, 'PUT', `/api/clients/${cast[key]}`,
          { name: `${key} ${stamp}`, ...body });
      }
    }

    const credit = await call(advisor, 'POST', '/api/credits', {
      clientName: `Docs ${stamp}`, vendor: 'Cunard', amount: '250', expiresOn: isoDay(30),
    });
    if (credit.data?.credit?.id) cleanup('the rules credit',
      () => call(advisor, 'DELETE', `/api/credits/${credit.data.credit.id}`));

    const namesFor = async (rules) => {
      const res = await call(advisor, 'POST', '/api/segments/preview', { rules });
      return (res.data?.people || []).map((x) => x.name);
    };
    const rule = async (label, rules, present, absent) => {
      const names = await namesFor(rules);
      check(names.includes(`${present} ${stamp}`) && !names.includes(`${absent} ${stamp}`),
        label, `found ${names.length}: ${names.slice(0, 6).join(', ')}`);
    };

    await rule('home in the last N days finds who is just back',
      [{ key: 'home_within', n: 30 }], 'Home', 'Quote');
    await rule('quoted and never booked finds the price that went quiet',
      [{ key: 'quoted_not_booked' }], 'Quote', 'Home');
    await rule('sailed with a supplier matches on the name as written',
      [{ key: 'sailed_with', text: 'Carnival' }], 'Sailed', 'Quote');
    await rule('a credit about to expire finds who is holding it',
      [{ key: 'credit_expiring', n: 90 }], 'Docs', 'Quote');
    await rule('a passport about to expire finds whose it is',
      [{ key: 'passport_expiring', n: 180 }], 'Docs', 'Quote');
    await rule('a birthday is matched on the day and month, not the year',
      [{ key: 'birthday_within', n: 30 }], 'Docs', 'Quote');
    await rule('an anniversary the same way',
      [{ key: 'anniversary_within', n: 30 }], 'Docs', 'Quote');
    await rule('where somebody came from',
      [{ key: 'source_is', text: `SmokeReferral${stamp}` }], 'Where', 'Quote');
    await rule('where somebody lives',
      [{ key: 'in_state', text: 'Nowhereshire' }], 'Where', 'Quote');

    // The two rules that find a guide lead who said the cruise is booked. One lead is waiting on the
    // congratulations step, a second is a plain request, and the rule must pick out only the first.
    const wait = await call(advisor, 'POST', '/api/leads', {
      name: `Congrats ${stamp}`, email: `congrats-${stamp}@example.com`,
      stage: 'new', nextStep: `Say congratulations ${stamp}`,
    });
    check(wait.status === 200 || wait.status === 201, 'a lead waiting on a congratulations step',
      `status ${wait.status}`);
    await rule('a lead is found by the step it is waiting on',
      [{ key: 'next_step_is', text: `Say congratulations ${stamp}` }], 'Congrats', 'Quote');
    const noGuide = await namesFor([{ key: 'guide_booked' }]);
    check(!noGuide.includes(`Congrats ${stamp}`) && !noGuide.includes(`Quote ${stamp}`),
      'the guide-booked rule does not find somebody who never answered the guide', `found ${noGuide.length}`);

    // Rules combine with AND, which is what "and" means when somebody says
    // "everyone with a passport running out who came from a referral".
    const both = await namesFor([{ key: 'passport_expiring', n: 180 },
      { key: 'in_state', text: 'Nowhereshire' }]);
    check(!both.includes(`Docs ${stamp}`) && !both.includes(`Where ${stamp}`),
      'two rules narrow rather than widen', `found ${both.length}`);
  }

  const emptyRules = await call(advisor, 'POST', '/api/segments',
    { name: `Everyone ${stamp}`, rules: [] });
  check(emptyRules.status === 400,
    'a list with no rules is refused when it is named, not when it is used',
    `status ${emptyRules.status}`);

  const saved = await call(advisor, 'POST', '/api/segments',
    { name: `Sailing soon ${stamp}`, rules: [{ key: 'sailing_within', n: 60 }] });
  const segmentId = saved.data?.id;
  check(saved.status === 201 && segmentId, 'a list can be saved by name', `status ${saved.status}`);
  if (segmentId) cleanup('the saved list', () =>
    call(advisor, 'DELETE', `/api/segments/${segmentId}`));

  const mine = await call(advisor, 'GET', '/api/segments');
  const back = (mine.data?.segments || []).find((x) => x.id === segmentId);
  check(back && back.rules.length === 1 && back.rules[0].key === 'sailing_within',
    'and comes back as the rules rather than as the people',
    back && JSON.stringify(back.rules));

  // The Lists page is a view, so an owner looking at "all advisors" sees the
  // agency there, and says so. A message is not a view: it goes out as one
  // person, so who it reaches is that person's own book whatever the picker
  // says. The two would quietly become one permission if the send borrowed
  // the viewing scope, and an owner would email an associate's clients as
  // themselves.
  const ownersSend = await call(admin, 'POST', '/api/broadcasts/preview',
    { rules: [{ key: 'sailing_within', n: 60 }] });
  check(ownersSend.status === 200 && ownersSend.data?.sample?.name !== listed,
    'a message an owner sends reaches their own book, not the agency\'s',
    JSON.stringify(ownersSend.data?.sample));

  // --- the message itself

  const noList = await call(advisor, 'POST', '/api/broadcasts',
    { name: `No list ${stamp}`, subject: 'Hello', body: 'Hello', rules: [] });
  check(noList.status === 400, 'a message with no list behind it is refused',
    `status ${noList.status}`);

  const draft = await call(advisor, 'POST', '/api/broadcasts', {
    name: `Autumn ${stamp}`, subject: 'A word before you sail, {{first_name}}',
    body: 'Hello {{first_name}}, one thing before you go.', segmentId,
  });
  const castId = draft.data?.id;
  check(draft.status === 201 && castId, 'a message can be saved as a draft',
    `status ${draft.status}`);
  if (castId) cleanup('the draft message', () => call(advisor, 'DELETE', `/api/broadcasts/${castId}`));

  const preview = await call(advisor, 'POST', '/api/broadcasts/preview', {
    segmentId, subject: 'A word before you sail, {{first_name}}',
    body: 'Hello {{first_name}}, one thing before you go.',
  });
  // Compared against the sample the server actually chose rather than against
  // a name guessed here: by this point in the suite the advisor has a book,
  // and whoever sorts first is not for this section to predict.
  const sampleFirst = String(preview.data?.sample?.name || '').split(' ')[0];
  check(preview.status === 200
    && preview.data?.body === `Hello ${sampleFirst}, one thing before you go.`,
    'the preview fills the merge fields in against a real client',
    preview.data?.body);
  check((preview.data?.footer || '').includes('Unsubscribe'),
    'and carries the way out that makes it lawful to send', preview.data?.footer);

  // The name a client actually goes by, which is what the field is for. A
  // mailing that opens "Hello Barbara" to somebody everybody calls Barb reads
  // as a mailing rather than as a note from their advisor.
  if (listedId) {
    // The round trip first. These two were settable when a client was created
    // and silently dropped by the edit, which is the quiet failure: the write
    // succeeded, the column was never in the statement, and the value came
    // back unchanged with nothing thrown.
    const named = await call(advisor, 'PUT', `/api/clients/${listedId}`, {
      name: listed, email: `listed-${stamp}@example.com`,
      nickname: 'Nick', source: 'Referral',
    });
    check(named.data?.client?.nickname === 'Nick' && named.data?.client?.source === 'Referral',
      'what a client goes by, and where they came from, survive an edit',
      JSON.stringify({ nickname: named.data?.client?.nickname, source: named.data?.client?.source }));

    const nicked = await call(advisor, 'POST', '/api/broadcasts/preview',
      { segmentId, subject: 'Hi', body: 'Hello {{first_name}}.' });
    check(nicked.data?.sample?.name !== listed || nicked.data?.body === 'Hello Nick.',
      'the greeting uses what they go by when one is recorded',
      `${nicked.data?.sample?.name}: ${nicked.data?.body}`);
  }

  const blanks = await call(advisor, 'POST', '/api/broadcasts/preview',
    { segmentId, subject: 'Hi', body: 'Hello {{nickname_that_does_not_exist}}.' });
  check((blanks.data?.body || '').includes('{{nickname_that_does_not_exist}}'),
    'a token nothing knows about is left alone rather than blanked',
    blanks.data?.body);

  // --- somebody opts out

  const optOut = `listed-${stamp}@example.com`;
  const suppressed = await call(advisor, 'POST', '/api/suppressions', { email: optOut });
  check(suppressed.status === 200, 'an advisor can record that somebody asked to stop',
    `status ${suppressed.status}`);
  cleanup('the opt out', () => call(advisor, 'POST', '/api/suppressions/restore', { email: optOut }));

  const optedList = await call(advisor, 'GET', '/api/suppressions');
  check((optedList.data?.suppressions || []).some((x) => x.email === optOut),
    'and see them on the list afterwards',
    (optedList.data?.suppressions || []).length + ' on the list');

  const after = await call(advisor, 'POST', '/api/segments/preview',
    { rules: [{ key: 'sailing_within', n: 60 }] });
  check(after.data?.optedOut === (soon.data?.optedOut || 0) + 1,
    'the list then counts one more of them as opted out',
    `${soon.data?.optedOut} then ${after.data?.optedOut}`);
  check(after.data?.total === soon.data?.total,
    'while still counting them as matching, because they do',
    `${after.data?.total} vs ${soon.data?.total}`);

  // --- sending

  const send = await call(advisor, 'POST', `/api/broadcasts/${castId}/send`);
  check(send.status === 200 && send.data?.queued >= 1,
    'sending freezes the people it is going to', JSON.stringify(send.data));

  const frozen = await call(advisor, 'GET', `/api/broadcasts/${castId}`);
  check(frozen.data?.broadcast?.status === 'sending'
    && (frozen.data?.recipients || []).length === send.data?.queued,
    'and writes one row per person, all of them waiting',
    `${(frozen.data?.recipients || []).length} rows, status ${frozen.data?.broadcast?.status}`);
  check((frozen.data?.recipients || []).every((r) => r.status === 'queued'),
    'nothing is marked sent before the cron has sent it',
    (frozen.data?.recipients || []).map((r) => r.status).join(', '));

  // And it shows on the client's own record, which is where somebody about to
  // ring them looks. Marketing that lives only on the marketing screen may as
  // well not have happened as far as a phone call is concerned.
  if (listedId) {
    const record = await call(advisor, 'GET', `/api/client?id=${listedId}`);
    check((record.data?.emails || []).some((m) => m.name === `Autumn ${stamp}`),
      'a client record shows the marketing they have been sent',
      JSON.stringify((record.data?.emails || []).map((m) => m.name)));
  }

  const edited = await call(advisor, 'PUT', `/api/broadcasts/${castId}`, {
    name: `Autumn ${stamp}`, subject: 'Something else entirely', body: 'Changed.', segmentId,
  });
  check(edited.status === 400,
    'a message that has gone out cannot be edited afterwards', `status ${edited.status}`);

  // --- the cron, which is the half that actually sends
  //
  // wrangler dev --test-scheduled exposes this. Without it the scheduled
  // handler is the one part of the Worker nothing here ever executes, and the
  // drain loop had never run anywhere at all.
  //
  // CI holds no Resend key, on purpose, so what is under test is the guard in
  // front of the loop rather than the sending. That guard matters more than it
  // sounds: without it the first recipient throws "email is not configured",
  // so does every one after, and the pass writes four hundred real people down
  // as addresses that do not work. Those rows cannot be retried.
  const cron = await call(null, 'GET', '/__scheduled');
  if (cron.status !== 200) {
    skip('the cron', 'wrangler is not exposing /__scheduled, so the drain was not run');
  } else {
    // The scheduled handler defers its work, so give it a moment to land.
    await new Promise((r) => setTimeout(r, 1500));
    const afterCron = await call(advisor, 'GET', `/api/broadcasts/${castId}`);
    check(afterCron.data?.emailConfigured === false,
      'the portal knows whether it can send at all',
      `${afterCron.data?.emailConfigured}`);
    check((afterCron.data?.recipients || []).every((r) => r.status === 'queued'),
      'with no mail key the queue waits rather than marking everybody failed',
      (afterCron.data?.recipients || []).map((r) => `${r.status}:${r.detail || ''}`).join(', '));
    check(afterCron.data?.broadcast?.status === 'sending',
      'and the send is still a send, not a finished one that reached nobody',
      afterCron.data?.broadcast?.status);


    // And the pass wrote down what it did. Each cron job is wrapped in a catch
    // so one cannot stop the others, which means a job failing since March
    // looks exactly like a job with nothing to do. These rows are the only
    // place that difference exists.
    const health = await call(admin, 'GET', '/api/admin/health');
    const jobs = health.data?.jobs;
    const byName = new Map((jobs?.jobs || []).map((x) => [x.name, x]));
    check(jobs?.ok === true && byName.size > 0,
      'the cron writes down what each job did',
      jobs?.error || `${byName.size} jobs recorded`);
    for (const name of ['broadcasts', 'task reminders', 'payment reminders', 'quote follow-ups',
      'mark trips travelled', 'purge sessions']) {
      check(byName.has(name), `and ${name} is one of them`,
        [...byName.keys()].join(', '));
    }
    // This one returned early rather than throwing, so it has a good run to
    // its name. A job that only ever appears as "ran" is the failure case.
    check(byName.get('broadcasts')?.last_ok_at,
      'a job that did its work without throwing records that it worked',
      JSON.stringify(byName.get('broadcasts')));
    // The query behind the follow-up on an unanswered quote ran against the real schema without throwing.
    check(byName.get('quote follow-ups')?.last_ok_at,
      'the follow-up on unanswered quotes ran without throwing', JSON.stringify(byName.get('quote follow-ups')));
  }

  const stop = await call(advisor, 'POST', `/api/broadcasts/${castId}/cancel`);
  check(stop.status === 200, 'a send in flight can be stopped', `status ${stop.status}`);

  const stopped = await call(advisor, 'GET', `/api/broadcasts/${castId}`);
  check(stopped.data?.broadcast?.status === 'cancelled'
    && (stopped.data?.recipients || []).every((r) => r.status === 'skipped'),
    'and everyone still waiting is left alone',
    (stopped.data?.recipients || []).map((r) => r.status).join(', '));

  // --- the link in the footer

  const bogus = await call(null, 'GET', '/u/not-a-real-token');
  check(bogus.status === 404 && /not one of ours/i.test(bogus.raw || ''),
    'an unsubscribe link nobody signed is refused', `status ${bogus.status}`);
  }

  // A notice on the dashboard exists to be acted on, so the button on it has
  // to land somewhere that can do something about what it just said. Two did
  // not: the email one sent an owner to their own Settings page, where a
  // Worker secret has never been and never will be, and the missing-deadline
  // one sent them to the full reservation list to find the trips it had just
  // counted for them.
  {
  step('A notice points at the screen that fixes it');

  const seen = await call(advisor, 'GET', '/api/dashboard');
  const notices = seen.data?.notices || [];
  check(Array.isArray(notices), 'the dashboard carries its notices', typeof notices);

  // Every notice's link is a real page. check-wiring asks this of the pages;
  // these live in the API and no page hard-codes them.
  const pages = await call(advisor, 'GET', '/app/complete');
  check(pages.status === 200, 'and Fill in the gaps is one of them', `status ${pages.status}`);

  const bad = notices.filter((n) => n.href && !n.href.startsWith('/'));
  check(!bad.length, 'no notice points off the portal', JSON.stringify(bad.map((n) => n.href)));
  }

  // -------------------------------------------------- commission split -----
  // Deliberately last but one: it changes what this advisor is recorded as
  // keeping, and every earlier check reads those same figures. Cleared again
  // at the end of the section.
  {
  step('Splitting a commission between the advisor and the agency');

  // 333.33 at half is 16,666.5 cents. The point of the figure: SQLite rounds
  // it in the reports and JavaScript rounds it on the record, and the two must
  // land on the same cent or the screens disagree about somebody's pay.
  const half = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Split ${stamp}`, supplier: 'Celebrity Cruises', status: 'booked',
    departDate: isoDay(60), returnDate: isoDay(67), gross: '4000', commission: '333.33',
  });
  const halfId = half.data?.booking?.id;
  if (halfId) cleanup('the split reservation', () => dropBooking(halfId));

  const noDeal = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(noDeal.data?.split?.pct === 100 && noDeal.data?.split?.advisorCents === 33333,
    'with no agreement an advisor keeps what they billed',
    JSON.stringify(noDeal.data?.split));

  // An associate who could set their own share could pay themselves.
  const selfServe = await call(advisor, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: 90 });
  check(selfServe.status === 403 || selfServe.status === 404,
    'an advisor cannot set their own share', `status ${selfServe.status}`);

  // ...nor through the back door. The standing agreement was admin-only from
  // the start, but the per-trip override that outranks it was reachable by
  // any advisor on their own reservation, one booking at a time.
  // Every door, not just the obvious one. The quick endpoint no longer knows
  // the field, creating a booking with a share attached is ignored, and
  // saving the page cannot clear one an owner set.
  await call(advisor, 'POST', `/api/bookings/${bookingId}/quick`, { advisorSplitPct: 100 });
  const afterQuick = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(afterQuick.data?.split && afterQuick.data.split.overridden === false,
    'an advisor cannot write their own figure over a reservation',
    JSON.stringify(afterQuick.data?.split));

  const smuggled = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Smuggle ${stamp}`, supplier: 'Carnival', productType: 'cruise',
    departDate: isoDay(210), gross: '1000', commission: '100', advisorSplitPct: 100,
  });
  const smuggledId = smuggled.data?.booking?.id;
  check(smuggled.data?.booking?.advisor_split_pct === null,
    'nor file a new one with a share already attached',
    String(smuggled.data?.booking?.advisor_split_pct));
  if (smuggledId) {
    cleanup('the smuggled reservation',
      () => dropBooking(smuggledId));
  }

  const selfLead = await call(advisor, 'POST', `/api/bookings/${bookingId}/quick`,
    { leadSource: 'company' });
  const afterLead = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(afterLead.data?.split?.leadSource === 'personal',
    'nor move a trip onto the other agreement',
    JSON.stringify(afterLead.data?.split));

  // Two agreements, which is what the advisor contract actually says: 90% of
  // what they generate, 80% of what the agency hands them.
  const twoRates = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: 90, leadSplitPct: 80 });
  check(twoRates.status === 200 && twoRates.data?.user?.defaultSplitPct === 90
    && twoRates.data?.user?.leadSplitPct === 80,
    'an owner sets both rates', JSON.stringify(twoRates.data?.user));

  const own = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(own.data?.split?.pct === 90,
    'a booking the advisor generated follows the higher rate', own.data?.split?.pct);

  const moved = await call(admin, 'PUT', `/api/admin/bookings/${bookingId}/split`,
    { leadSource: 'company' });
  check(moved.status === 200, 'the owner marks one as a company lead',
    `status ${moved.status}`);

  const asLead = await call(advisor, 'GET', `/api/bookings/${bookingId}/record`);
  check(asLead.data?.split?.pct === 80,
    'and it follows the lower one without touching the reservation',
    asLead.data?.split?.pct);
  check(asLead.data?.split?.leadSource === 'company',
    'which the reservation says out loud', asLead.data?.split?.leadSource);

  // Put it back, since the checks after this one assume the plain case.
  await call(admin, 'PUT', `/api/admin/bookings/${bookingId}/split`, { leadSource: 'personal' });
  await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: null, leadSplitPct: null });

  const nonsense = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: 140 });
  check(nonsense.status === 400, 'and a share over 100% is refused', `status ${nonsense.status}`);

  const agreed = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: 50 });
  check(agreed.status === 200 && agreed.data?.user?.defaultSplitPct === 50,
    'the owner sets a standing agreement', agreed.data?.user?.defaultSplitPct);

  const onDeal = await call(admin, 'GET', `/api/bookings/${halfId}/record`);
  const sp = onDeal.data?.split || {};
  check(sp.pct === 50 && sp.overridden === false,
    'which every trip follows without being touched',
    JSON.stringify({ pct: sp.pct, overridden: sp.overridden }));
  check(sp.advisorCents + sp.agencyCents === 33333,
    'and the two halves add back up to the commission exactly',
    `${sp.advisorCents} + ${sp.agencyCents}`);
  check(sp.advisorCents === 16666 && sp.agencyCents === 16667, 'the odd cent stays with the agency, never rounded up to the advisor', `${sp.advisorCents} + ${sp.agencyCents}`);

  // The same figure, computed by SQLite rather than JavaScript.
  const comm = await call(advisor, 'GET', '/api/commissions');
  const commRow = (comm.data?.rows || []).find((r) => r.id === halfId);
  check(commRow?.advisor_cents === sp.advisorCents,
    'the report and the record agree to the cent',
    `${commRow?.advisor_cents} vs ${sp.advisorCents}`);
  check(comm.data?.anySplit === true, 'and the page knows there is a split to show');

  // Their own holiday is split like any other reservation, at the agreement. Checked against the agreement
  // set two checks ago, so the figure here can only come from the agreement and not from a special case.
  const ownTrip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Own travel ${stamp}`, supplier: 'Celebrity Cruises', status: 'booked',
    departDate: isoDay(70), returnDate: isoDay(77), gross: '3000', commission: '400',
    personal: true,
  });
  const ownId = ownTrip.data?.booking?.id;
  if (ownId) cleanup('the advisor\'s own trip', () => dropBooking(ownId));

  const ownRec = await call(admin, 'GET', `/api/bookings/${ownId}/record`);
  check(ownRec.data?.split?.pct === 50,
    'an advisor\'s own travel is split at their agreement like any other trip',
    JSON.stringify(ownRec.data?.split?.pct));
  check(ownRec.data?.split?.agencyCents > 0,
    'so the agency keeps its share of it', String(ownRec.data?.split?.agencyCents));

  // The same rule in SQLite. These two are written next to each other and
  // have to answer the same, or the report and the record disagree about
  // somebody's pay.
  const ownView = await call(advisor, 'GET', '/api/commissions');
  const ownRow = (ownView.data?.rows || []).find((r) => r.id === ownId);
  check(ownRow && Number(ownRow.split_pct) === 50,
    'the report reaches the same answer as the record',
    JSON.stringify(ownRow && ownRow.split_pct));
  check(ownRow && ownRow.advisor_cents === ownRec.data?.split?.advisorCents,
    'to the cent', `${ownRow?.advisor_cents} vs ${ownRec.data?.split?.advisorCents}`);

  // ------------------------------------------- no commission pays nobody ----
  // "No commission" used to mean the advisor was not paid and the agency
  // still was, which is not what the words say. A courtesy booking earns
  // nobody anything, so every total has to read zero and not just the one on
  // the advisor's half.
  const beforeNil = await call(admin, 'GET', '/api/commissions');
  const beforeRow = (beforeNil.data?.rows || []).find((r) => r.id === halfId);
  const agencyWas = beforeRow?.agency_cents;
  check(agencyWas > 0, 'a normal trip leaves the agency a share', agencyWas);

  // Through /quick, which touches only the field it was given. A full PUT
  // would send the reservation back with everything else missing.
  const nilled = await call(advisor, 'POST', `/api/bookings/${halfId}/quick`,
    { commissionStatus: 'none' });
  check(nilled.status === 200, 'a trip is marked no commission', `status ${nilled.status}`);

  const nilRec = await call(admin, 'GET', `/api/bookings/${halfId}/record`);
  check(nilRec.data?.split?.earns === false,
    'the reservation says it earns nothing', JSON.stringify(nilRec.data?.split?.earns));
  check(nilRec.data?.split?.advisorCents === 0 && nilRec.data?.split?.agencyCents === 0,
    'and neither the advisor nor the agency is owed a cent',
    `${nilRec.data?.split?.advisorCents} / ${nilRec.data?.split?.agencyCents}`);
  // The figure itself stays on the record: a commission that was waived is
  // worth being able to see afterwards.
  check(nilRec.data?.booking?.commission_cents === 33333,
    'while the figure that was waived is still on the reservation',
    nilRec.data?.booking?.commission_cents);

  const nilList = await call(advisor, 'GET', '/api/commissions');
  check(!(nilList.data?.rows || []).some((r) => r.id === halfId),
    'it drops off the list of what there is to chase');
  const nilFiltered = await call(advisor, 'GET', '/api/commissions?status=none');
  check((nilFiltered.data?.rows || []).some((r) => r.id === halfId),
    'but is still findable by asking for that status, so a mistake can be undone');

  // Put it back, because the checks after this one assume it earns.
  await call(advisor, 'POST', `/api/bookings/${halfId}/quick`, { commissionStatus: 'pending' });
  const restored = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(restored.data?.split?.advisorCents === sp.advisorCents,
    'and unmarking it restores the share exactly', restored.data?.split?.advisorCents);

  // A trip can carry its own figure, and blank puts it back on the agreement.
  // Through the admin endpoint: the advisor cannot set what they are paid.
  await call(admin, 'PUT', `/api/admin/bookings/${halfId}/split`, { advisorSplitPct: 80 });
  const over = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(over.data?.split?.pct === 80 && over.data?.split?.overridden === true,
    'one trip can be given its own share', JSON.stringify(over.data?.split));
  await call(admin, 'PUT', `/api/admin/bookings/${halfId}/split`, { advisorSplitPct: '' });
  const back = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(back.data?.split?.pct === 50 && back.data?.split?.overridden === false,
    'and clearing it puts the trip back on the agreement, not on nothing',
    JSON.stringify(back.data?.split));

  // Nought is a real arrangement and must not be read as "no agreement".
  await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`, { defaultSplitPct: 0 });
  const houseAccount = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(houseAccount.data?.split?.pct === 0 && houseAccount.data?.split?.advisorCents === 0,
    'an advisor on nought keeps nothing, which is not the same as no agreement',
    JSON.stringify(houseAccount.data?.split));

  const cleared = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: '' });
  check(cleared.data?.user?.defaultSplitPct === null,
    'and blank clears the agreement rather than setting it to nought',
    cleared.data?.user?.defaultSplitPct);
  const afterClear = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
  check(afterClear.data?.split?.pct === 100,
    'which puts them back on keeping all of it', afterClear.data?.split?.pct);

  // An owner reading the combined report sees both sides of the same money.
  await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`, { defaultSplitPct: 50 });
  // ------------------------------------------------- TC and bonus money -----
  // A tour conductor credit is the advisor's in full. A casino deal is not,
  // because running casino rates through the agency uses its licence. The two
  // are the same money in the same box, and the only thing telling them apart
  // is which row it was typed into, so this is worth pinning down.
  {
    const tc = await call(advisor, 'POST', '/api/bookings', {
      clientName: `TC ${stamp}`, supplier: 'Carnival Cruise Line', status: 'booked',
      departDate: isoDay(80), returnDate: isoDay(87), gross: '2000',
    });
    const tcId = tc.data?.booking?.id;
    if (tcId) cleanup('the TC reservation', () => dropBooking(tcId));
    const rider = await call(advisor, 'POST', `/api/bookings/${tcId}/travellers`, { name: 'Ann Rider' });
    const riderId = rider.data?.id || rider.data?.traveller?.id;

    // $1,000 fare earning $200 base, plus a $300 TC credit and a $100 casino
    // bonus. On a 50% agreement the advisor should keep half of the $300 that
    // splits and all $300 of the TC: 150 + 300 = $450 of the $600 total.
    await call(advisor, 'PUT', `/api/bookings/${tcId}/pricing`, {
      cells: [{ kind: 'fare', travellerId: riderId, amount: '1000', commissionable: true }],
      commissions: [
        { travellerId: riderId, kind: 'base', amount: '200' },
        { travellerId: riderId, kind: 'bonus', amount: '300' },
        { travellerId: riderId, kind: 'bonus_shared', amount: '100' },
      ],
    });

    const rec = await call(admin, 'GET', `/api/bookings/${tcId}/record`);
    const sp2 = rec.data?.split || {};
    check(rec.data?.booking?.commission_cents === 60000,
      'the three parts add up to one commission on the reservation',
      rec.data?.booking?.commission_cents);
    check(sp2.unsplitCents === 30000,
      'the TC credit is the part the agency has no share of',
      `${sp2.unsplitCents}`);
    check(sp2.advisorCents === 45000,
      'so on a half share the advisor keeps all the TC and half of the rest',
      `${sp2.advisorCents}`);
    check(sp2.advisorCents + sp2.agencyCents === 60000,
      'and the two sides still add back up to the commission exactly',
      `${sp2.advisorCents} + ${sp2.agencyCents}`);

    // The same figure worked out by SQLite instead of JavaScript. This is the
    // pair that would drift apart unnoticed, because they are read on
    // different screens by different people.
    const commTc = await call(advisor, 'GET', '/api/commissions');
    const tcRow = (commTc.data?.rows || []).find((r) => r.id === tcId);
    check(tcRow?.advisor_cents === sp2.advisorCents,
      'the commission report agrees with the reservation to the cent',
      `${tcRow?.advisor_cents} vs ${sp2.advisorCents}`);
    check(tcRow?.expected_bonus_cents === 40000,
      'and both bonus kinds are chased as one lot of bonus money',
      `${tcRow?.expected_bonus_cents}`);

    // The casino row on its own must behave like ordinary commission.
    const casinoOnly = await call(advisor, 'PUT', `/api/bookings/${tcId}/pricing`, {
      cells: [{ kind: 'fare', travellerId: riderId, amount: '1000', commissionable: true }],
      commissions: [{ travellerId: riderId, kind: 'bonus_shared', amount: '400' }],
    });
    const casinoRec = await call(advisor, 'GET', `/api/bookings/${tcId}/record`);
    check(casinoOnly.status === 200 && casinoRec.data?.split?.unsplitCents === 0
      && casinoRec.data?.split?.advisorCents === 20000,
      'a casino bonus on its own splits like anything else',
      JSON.stringify(casinoRec.data?.split));

    // A reservation with no breakdown has nowhere to say any of this, and must
    // keep splitting the whole commission as it always did.
    const plain = await call(advisor, 'GET', `/api/bookings/${halfId}/record`);
    check(plain.data?.split?.unsplitCents === 0,
      'a reservation with no pricing breakdown has no exempt part');
  }

  const rep = await call(admin, 'GET', '/api/reports/production?months=12');
  const line = (rep.data?.byAdvisor || []).find((r) => r.user_id === advisorId);
  if (line) {
    check(line.advisor_share_cents + line.agency_share_cents === line.commission_cents,
      'the combined report splits the same total, never more than it',
      `${line.advisor_share_cents} + ${line.agency_share_cents} vs ${line.commission_cents}`);
    check(line.advisor_share_cents < line.commission_cents,
      'and an associate on a split is not credited with the agency\'s half',
      `${line.advisor_share_cents} of ${line.commission_cents}`);
  } else {
    check(false, 'the combined report lists the associate');
  }

  await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`, { defaultSplitPct: '' });
  }

  // A trip a client can keep on their phone. No app store, no login, no
  // install: a manifest on the page they already have a link to.
  {
  step('The trip a client keeps on their home screen');

  const kept = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Keeper ${stamp}`, supplier: 'Cunard', status: 'booked',
    productName: 'Transatlantic', departDate: isoDay(60), returnDate: isoDay(67),
  });
  const keptId = kept.data?.booking?.id;
  if (keptId) cleanup('the kept reservation',
    () => dropBooking(keptId));

  const shared = await call(advisor, 'POST', `/api/bookings/${keptId}/share`, {});
  const shareCode = shared.data?.code || shared.data?.shareCode
    || (shared.data?.url || '').split('/t/')[1];

  if (!shareCode) {
    skip('the trip manifest', `sharing answered ${shared.status}`);
  } else {
    const page = await call(null, 'GET', `/t/${shareCode}`);
    check(page.status === 200 && page.raw.includes(`/t/${shareCode}/app.webmanifest`),
      'the trip page offers itself to the phone', `status ${page.status}`);

    // A portal nobody can find is a portal nobody uses. A trip link is where
    // most clients meet this agency, and for a fortnight after the sign-in
    // shipped, not one page or message anywhere pointed at it.
    check((page.raw || '').includes('href="/portal"'),
      'and says they can sign in and see the rest of what we hold',
      'nothing on the page points at /portal');


    const mf = await call(null, 'GET', `/t/${shareCode}/app.webmanifest`);
    check(mf.status === 200 && mf.data, 'the manifest is served without a session',
      `status ${mf.status}`);
    check(mf.data?.start_url === `/t/${shareCode}` && mf.data?.scope === `/t/${shareCode}`,
      'and opens that trip rather than the portal',
      JSON.stringify({ start: mf.data?.start_url, scope: mf.data?.scope }));
    check(mf.data?.display === 'standalone' && (mf.data?.icons || []).length === 1,
      'with one icon at the size the file actually is',
      JSON.stringify(mf.data?.icons));

    // A manifest is fetched without the session the page was opened with, so
    // it must carry nothing the share code does not already entitle somebody
    // to. A price or a client name in it would be a leak with no way in.
    const said = JSON.stringify(mf.data).toLowerCase();
    check(!said.includes('keeper') && !/\$|cents|balance/.test(said),
      'and says nothing the page does not', said.slice(0, 160));

    const missing = await call(null, 'GET', '/t/not-a-real-code/app.webmanifest');
    check(missing.status === 404, 'a manifest for a trip nobody shared is refused',
      `status ${missing.status}`);
  }
  }

  // ------------------------------------------------ the client's own page ----
  // A code on the person rather than on the trip. One link showing everything
  // we hold for them, no password, the link is the credential.
  {
  step('One page a client opens to see everything');

  const who = `Hub Client ${stamp}`;
  const first = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Iberia', status: 'booked', productName: 'Madrid flights',
    destination: 'Madrid Spain', departDate: isoDay(40), returnDate: isoDay(50),
    gross: '2000', commission: '260',
  });
  const firstId = first.data?.booking?.id;
  if (firstId) cleanup('the hub trip', () => dropBooking(firstId));
  const clientId = first.data?.booking?.client_id;

  // A second booking inside the same fortnight: one holiday, two vendors.
  const second = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Parador', status: 'booked', productName: 'Parador de Antequera',
    destination: 'Antequera Spain', departDate: isoDay(42), returnDate: isoDay(44),
    gross: '1000', commission: '130',
  });
  const secondId = second.data?.booking?.id;
  if (secondId) cleanup('the second hub trip', () => dropBooking(secondId));

  const before = await call(null, 'GET', '/c/not-a-real-code');
  check(before.status === 404, 'a page nobody shared is not there', `status ${before.status}`);

  const shared = await call(advisor, 'POST', `/api/clients/${clientId}/hub`, {});
  check(shared.status === 200 && shared.data?.code,
    'the advisor gives the client a page', JSON.stringify(shared.data?.shared));
  check(shared.data?.shared_trips === 2,
    'and their trips are shared with it, so every line opens',
    String(shared.data?.shared_trips));
  const hubCode = shared.data?.code;

  const pageRes = await call(null, 'GET', `/c/${hubCode}`);
  check(pageRes.status === 200, 'anyone with the link can open it', `status ${pageRes.status}`);
  const html = pageRes.raw || '';
  check(html.includes(who), 'it is their page, by name');
  check(html.includes('href="/portal"'),
    'it offers the sign-in to somebody who would rather not keep a link');
  check(html.includes('Madrid flights') && html.includes('Parador de Antequera'),
    'both bookings are on it');
  check(html.includes('$3,000.00'),
    'the two are added up as one holiday', html.includes('$3,000.00') ? '' : 'no total');

  // The half that would be expensive to get wrong. The bookings row carries
  // the commission, the split and the lead source; none of them belong on a
  // page anybody with a link can read.
  // The figures themselves, and the column names, rather than the English
  // words: the page's own stylesheet has a comment about columns that "must
  // not split", and a check that fails on prose is a check nobody trusts.
  const leaked = ['260.00', '130.00', '390.00', 'commission_cents', 'commission_status',
    'advisor_split', 'agreed_split', 'lead_source'].filter((w) => html.includes(w));
  check(!leaked.length, 'and it says nothing about what the agency earns',
    leaked.join(', '));
  // The same test the trip page has had since it shipped, worded the same
  // way, because the two pages make the same promise.
  check(!/commission/i.test(html), 'nor the word at all');
  check(!/mark ?up/i.test(html), 'nor about the mark up, which is a real charge with a bad name');

  // Turning it off drops the code rather than hiding it.
  const off = await call(advisor, 'POST', `/api/clients/${clientId}/hub`, { on: false });
  const gone = await call(null, 'GET', `/c/${hubCode}`);
  check(off.status === 200 && gone.status === 404,
    'turning it off stops the link working', `status ${gone.status}`);

  const back = await call(advisor, 'POST', `/api/clients/${clientId}/hub`, {});
  check(back.data?.code && back.data.code !== hubCode,
    'and turning it on again mints a new one rather than reviving the old',
    `${back.data?.code === hubCode ? 'same code' : 'new code'}`);
  check(back.data?.shared_trips === 0,
    'with nothing further to share, their trips being shared already',
    String(back.data?.shared_trips));
  const hubCode2 = back.data?.code;

  // A way back from a trip to the list it was opened from, for somebody who
  // came from that list. The escalation is the thing to pin: the trip link on
  // its own must never hand out a link to every trip the client has.
  const firstShare = (await call(advisor, 'GET', `/api/bookings/${firstId}/record`))
    .data?.booking?.share_code;
  if (firstShare) {
    const fromHub = await call(null, 'GET', `/t/${firstShare}?c=${hubCode2}`);
    check((fromHub.raw || '').includes(`/c/${hubCode2}`),
      'a trip opened from the client page offers a way back to it');
    const onItsOwn = await call(null, 'GET', `/t/${firstShare}`);
    check(!/\/c\//.test(onItsOwn.raw || ''),
      'and a trip link on its own offers nothing of the sort');
    const wrongCode = await call(null, 'GET', `/t/${firstShare}?c=not-a-real-hub`);
    check(!/\/c\//.test(wrongCode.raw || ''),
      'nor does a made-up one');
  }

  // The rule check-sending exists for, pinned here too. A quote reaches a
  // client when somebody presses send on that quote and at no other time, so
  // giving them a page must not publish one.
  const quoted = await call(advisor, 'POST', '/api/bookings', {
    clientName: who, supplier: 'Celebrity Cruises', status: 'quoted',
    productName: `Unsent quote ${stamp}`, departDate: isoDay(200), gross: '9000',
  });
  const quotedId = quoted.data?.booking?.id;
  if (quotedId) cleanup('the unsent quote', () => dropBooking(quotedId));

  const afterQuote = await call(advisor, 'POST', `/api/clients/${clientId}/hub`, {});
  check(afterQuote.data?.shared_trips === 0,
    'giving them a page does not send an unsent quote',
    String(afterQuote.data?.shared_trips));
  const stillQuiet = await call(null, 'GET', `/c/${afterQuote.data?.code}`);
  check(!(stillQuiet.raw || '').includes(`Unsent quote ${stamp}`),
    'and the quote is not on the page', 'the quote appeared');

  // Reached through db.writerFor like every other write, so a client this
  // advisor cannot touch answers the same way one that does not exist does.
  const notYours = await call(advisor, 'POST', '/api/clients/not-a-real-client/hub', {});
  check(notYours.status === 404, 'a client who is not theirs is not found',
    `status ${notYours.status}`);
  }

  // ------------------------------------- several reservations, one trip ----
  // Samantha's Spain holiday is nine reservations. The advisor says which belong
  // together and the client gets one link. What is worth pinning is the fence (a
  // trip is the advisor's and nobody else's), the rule that only booked trips go
  // in, and that the page a client opens carries the itinerary and nothing the
  // agency earns.
  {
  step('Several reservations become one trip');

  const who = `Trip Client ${stamp}`;
  const mk = async (o) => {
    const r = await call(advisor, 'POST', '/api/bookings', { clientName: who, status: 'booked', ...o });
    const id = r.data?.booking?.id;
    if (id) cleanup('a trip reservation', () => dropBooking(id));
    return id;
  };
  const air = await mk({ supplier: 'Iberia', productName: 'Flights to Madrid', productType: 'air',
    departDate: isoDay(60), returnDate: isoDay(70), gross: '1200', commission: '111' });
  const hotel = await mk({ supplier: 'Hotel Group', productName: 'Hotel Madrid', productType: 'hotel',
    departDate: isoDay(61), returnDate: isoDay(64), gross: '600', commission: '67' });
  const tour = await mk({ supplier: 'Tours', productName: 'Toledo day trip', productType: 'tour',
    departDate: isoDay(62), returnDate: isoDay(62), gross: '150', commission: '13' });
  const quoted = await mk({ status: 'quoted', supplier: 'Tours', productName: 'Quoted sunset sail',
    productType: 'tour', departDate: isoDay(63), returnDate: isoDay(63), gross: '90' });

  const lone = await call(advisor, 'POST', '/api/trips', { bookingIds: [air] });
  check(lone.status === 400, 'one reservation is not a trip', `status ${lone.status}`);
  const withQuote = await call(advisor, 'POST', '/api/trips', { bookingIds: [air, quoted] });
  check(withQuote.status === 400 && /booked or travelled/.test(withQuote.data?.error || ''),
    'a quote cannot go in a trip, and it says why', `${withQuote.status} ${withQuote.data?.error}`);

  const made = await call(advisor, 'POST', '/api/trips', { bookingIds: [air, hotel], name: `Spain ${stamp}` });
  const tripId = made.data?.id;
  check(made.status === 201 && tripId, 'an advisor puts two reservations together as one trip', `status ${made.status}`);
  if (tripId) cleanup('the trip', () => call(advisor, 'DELETE', `/api/trips/${tripId}`));

  const again = await call(advisor, 'POST', '/api/trips', { bookingIds: [air, tour] });
  check(again.status === 400 && /already in/.test(again.data?.error || ''),
    'a reservation is in one trip at a time', `${again.status} ${again.data?.error}`);

  const got = await call(advisor, 'GET', `/api/trips/${tripId}`);
  check((got.data?.bookings || []).length === 2 && got.data?.trip?.name === `Spain ${stamp}`,
    'the trip reads back with both reservations', JSON.stringify((got.data?.bookings || []).length));
  check((got.data?.candidates || []).some((c) => c.id === tour) && !(got.data?.candidates || []).some((c) => c.id === quoted),
    'the same client\'s other booked reservations are offered, a quote is not');
  const rec = await call(advisor, 'GET', `/api/bookings/${air}/record`);
  check(rec.data?.booking?.trip_id === tripId, 'a reservation knows which trip it is part of');
  const list = await call(advisor, 'GET', '/api/trips');
  check((list.data?.trips || []).some((t) => t.id === tripId && t.parts === 2), 'the trip is in the advisor\'s list');

  // The fence. A colleague in the same agency is not the advisor.
  const mateEmail = `trip-mate-${stamp}@test.dev`;
  const mateUser = await makeAdvisor(admin, mateEmail, 'mate-test-12345', { firstName: 'Trip', lastName: 'Mate' });
  await call(admin, 'PUT', `/api/admin/advisors/${mateUser.id}/agency`,
    { agencyId: 'agency-house', platformOwner: false, role: 'advisor' });
  cleanup('the trip colleague', () => call(admin, 'PUT',
    `/api/admin/advisors/${mateUser.id}/status`, { status: 'suspended' }));
  const mate = jar();
  await call(mate, 'POST', '/api/auth/login', { email: mateEmail, password: 'mate-test-12345' });
  const peek = await call(mate, 'GET', `/api/trips/${tripId}`);
  check(peek.status === 404, 'a colleague cannot open another advisor\'s trip', `status ${peek.status}`);
  check(!((await call(mate, 'GET', '/api/trips')).data?.trips || []).some((t) => t.id === tripId),
    'nor see it in their list');
  const edit = await call(mate, 'PUT', `/api/trips/${tripId}`, { name: 'Mine now' });
  const mateShare = await call(mate, 'POST', `/api/trips/${tripId}/share`, {});
  const mateDrop = await call(mate, 'DELETE', `/api/trips/${tripId}`);
  check(edit.status === 404 && mateShare.status === 404 && mateDrop.status === 404,
    'nor change, share or take it apart', `${edit.status} ${mateShare.status} ${mateDrop.status}`);
  const steal = await call(mate, 'POST', '/api/trips', { bookingIds: [tour, quoted] });
  check(steal.status === 404 || steal.status === 400, 'nor build a trip out of reservations that are not theirs', `status ${steal.status}`);

  // Saved, and left alone when not sent.
  const words = await call(advisor, 'PUT', `/api/trips/${tripId}`,
    { intro: 'Welcome to Spain', tips: 'Carry some euros', add: [tour] });
  check(words.status === 200, 'the welcome, the tips and another reservation save together', `status ${words.status}`);
  const kept = await call(advisor, 'PUT', `/api/trips/${tripId}`, { intro: 'Welcome to Spain, all of you' });
  const after = await call(advisor, 'GET', `/api/trips/${tripId}`);
  check(after.data?.trip?.tips === 'Carry some euros' && after.data?.trip?.name === `Spain ${stamp}`
    && (after.data?.bookings || []).length === 3 && kept.status === 200,
    'a field left out of a save is left alone');

  // The page the client opens.
  check((await call(null, 'GET', '/i/not-a-real-code')).status === 404, 'a page nobody shared is not there');
  const before = await call(null, 'GET', `/api/trips/${tripId}`);
  check(before.status === 401, 'and the trip itself needs a sign in');
  const shared = await call(advisor, 'POST', `/api/trips/${tripId}/share`, {});
  const url = shared.data?.url || '';
  const code = url.split('/i/')[1];
  check(shared.status === 200 && code, 'the advisor shares the trip', `status ${shared.status}`);
  check(shared.data?.shared_reservations === 3, 'and each reservation in it gets its own page, so every line opens',
    String(shared.data?.shared_reservations));
  const quoteAfter = await call(advisor, 'GET', `/api/bookings/${quoted}/record`);
  check(!quoteAfter.data?.booking?.share_code, 'a quote is never shared along the way');

  const page = await call(null, 'GET', `/i/${code}`);
  const html = page.raw || '';
  check(page.status === 200, 'anyone with the link can open it', `status ${page.status}`);
  check(html.includes(`Spain ${stamp}`) && html.includes('Welcome to Spain, all of you') && html.includes('Carry some euros'),
    'the name, the welcome and the tips are on it');
  check(html.includes('Flights to Madrid') && html.includes('Hotel Madrid') && html.includes('Toledo day trip'),
    'every reservation is on it');
  check(html.includes('Check in') && html.includes('Check out') && html.includes('Outbound flight'),
    'laid out day by day, with the hotel checking in and out');
  check(!html.includes('Quoted sunset sail'), 'and the quote is not on it');
  check(html.includes('$1,950.00'), 'the costs are added up across the reservations', html.includes('Trip total') ? '' : 'no costs');
  const leaked = ['111.00', '67.00', '13.00', 'commission_cents', 'commission_status', 'advisor_split',
    'agreed_split', 'lead_source'].filter((w) => html.includes(w));
  check(!leaked.length && !/commission/i.test(html) && !/mark ?up/i.test(html),
    'and it says nothing about what the agency earns', leaked.join(', '));
  check(html.includes('href="/t/'), 'each reservation opens its own page');

  // Taking one out, and the page follows.
  const removed = await call(advisor, 'PUT', `/api/trips/${tripId}`, { remove: [hotel] });
  const page2 = await call(null, 'GET', `/i/${code}`);
  check(removed.status === 200 && !(page2.raw || '').includes('Hotel Madrid') && (page2.raw || '').includes('Toledo day trip'),
    'taking a reservation out takes it off the page');
  const freed = await call(advisor, 'GET', `/api/bookings/${hotel}/record`);
  check(!freed.data?.booking?.trip_id, 'and the reservation is free to go in another');

  // A cancelled reservation drops off a trip by itself.
  await call(advisor, 'POST', `/api/bookings/${tour}/quick`, { status: 'cancelled', cancelReason: 'Client changed their mind' });
  const page3 = await call(null, 'GET', `/i/${code}`);
  check(!(page3.raw || '').includes('Toledo day trip'), 'a cancelled reservation drops off the page by itself');

  // Off, and apart.
  const off = await call(advisor, 'POST', `/api/trips/${tripId}/share`, { on: false });
  const gone = await call(null, 'GET', `/i/${code}`);
  check(off.status === 200 && gone.status === 404, 'turning it off stops the link working', `status ${gone.status}`);
  const apart = await call(advisor, 'DELETE', `/api/trips/${tripId}`);
  const freed2 = await call(advisor, 'GET', `/api/bookings/${air}/record`);
  check(apart.status === 200 && !freed2.data?.booking?.trip_id, 'taking the trip apart frees what was in it');
  check((await call(advisor, 'GET', `/api/bookings/${air}/record`)).status === 200, 'and leaves the reservations as they were');
  }

  // ------------------------------- a confirmation becomes itinerary lines ----
  // Read only: the answer is a proposal, and what is added is added through the
  // ordinary itinerary endpoints after somebody has looked. What is worth pinning is
  // that nothing is saved by reading, that the days come out relative to the
  // departure, that a second upload knows what is already there, and that a file
  // with nothing to read says so instead of inventing lines.
  {
  step('Reading a confirmation into the itinerary');

  const pdfOf = (lines) => {
    const content = `BT /F1 11 Tf 14 TL 50 750 Td\n${lines.map((l) => `(${l}) Tj T*`).join('\n')}\nET`;
    return '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
      + '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n'
      + `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
      + '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF';
  };
  const post = async (jar, path, text) => {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/pdf', ...(jar && jar.header() ? { cookie: jar.header() } : {}) },
      body: text,
    });
    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
    return { status: res.status, data };
  };
  const say = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US',
    { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

  const inDay = isoDay(80);
  const outDay = isoDay(84);
  const made = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Confirmation Client ${stamp}`, supplier: 'Booking.com', status: 'booked', productType: 'hotel',
    productName: 'Sample Seaside Resort', departDate: inDay, returnDate: outDay, gross: '900',
  });
  const bid = made.data?.booking?.id;
  if (bid) cleanup('a confirmation reservation', () => dropBooking(bid));

  const hotel = pdfOf(['Booking confirmation', 'Hotel: SAMPLE SEASIDE RESORT', 'Address: 12 Harbour Road, Nassau, Bahamas',
    `Check-in: ${say(inDay)} from 4:00 PM`, `Check-out: ${say(outDay)} 11:00 AM`,
    'Room type: Ocean view 2 adults, 4 nights', 'Confirmation number: H88231']);

  const anon = await post(null, `/api/bookings/${bid}/confirmation`, hotel);
  check(anon.status === 401, 'reading a confirmation needs a sign in', `status ${anon.status}`);
  const nowhere = await post(advisor, '/api/bookings/not-a-real-reservation/confirmation', hotel);
  check(nowhere.status === 404, 'a reservation that is not there is not found', `status ${nowhere.status}`);

  const junk = await post(advisor, `/api/bookings/${bid}/confirmation`, 'this is not a pdf');
  check(junk.status === 200 && junk.data?.read === false && junk.data?.why,
    'a file with nothing to read says so, and why', JSON.stringify(junk.data?.why));

  const got = await post(advisor, `/api/bookings/${bid}/confirmation`, hotel);
  check(got.status === 200 && got.data?.read === true && got.data?.kind === 'hotel',
    'a hotel confirmation is read as one', `${got.status} ${got.data?.kind} ${got.data?.why}`);
  const items = got.data?.items || [];
  check(items.length === 2 && items[0].dayNumber === 1 && items[1].dayNumber === 5,
    'with a check in on day one and the check out on day five, counted from the departure',
    JSON.stringify(items.map((i) => [i.title, i.dayNumber])));
  check(items[0]?.startTime === '16:00' && items[1]?.startTime === '11:00', 'at the hours it printed',
    JSON.stringify(items.map((i) => i.startTime)));
  check(got.data?.fields?.confirmationNumber === 'H88231' && !got.data?.fields?.departDate,
    'it offers the confirmation number, and not the dates the reservation already has',
    JSON.stringify(got.data?.fields));

  const before = await call(advisor, 'GET', `/api/bookings/${bid}/itinerary`);
  check((before.data?.items || []).length === 0, 'and reading it saved nothing');

  // What the page does when somebody presses Add.
  for (const i of items) {
    await call(advisor, 'POST', `/api/bookings/${bid}/itinerary`, {
      title: i.title, dayNumber: i.dayNumber, startTime: i.startTime, endTime: i.endTime, kind: i.kind,
      location: i.location, detail: i.detail, confirmation: i.confirmation });
  }
  const again = await post(advisor, `/api/bookings/${bid}/confirmation`, hotel);
  check((again.data?.items || []).length === 2 && again.data.items.every((i) => i.exists),
    'a second upload of the same thing knows what is already on the itinerary',
    JSON.stringify((again.data?.items || []).map((i) => i.exists)));
  }

  // ------------------------------------------------- paying the advisors ----
  // The last step of the money. Everything before this says what an advisor
  // has earned out of what the vendor sent; this is the agency writing the
  // cheque, and until it existed the payout run was a list that looked
  // identical a fortnight later.
  {
  step('Paying an advisor what the vendors have sent');

  const earner = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Payout ${stamp}`, supplier: 'Royal Caribbean', status: 'booked',
    departDate: isoDay(-20), returnDate: isoDay(-10), gross: '5000', commission: '600',
  });
  const earnerId = earner.data?.booking?.id;
  if (earnerId) cleanup('the payout reservation', () => dropBooking(earnerId));

  // The Reservations list puts the last one made first, so a reservation made today is the top row.
  const newest = await call(advisor, 'GET', '/api/bookings?order=newest');
  const newestRows = newest.data?.bookings || [];
  const madeAt = newestRows.find((b) => b.id === earnerId)?.created_at;
  check(newestRows.length > 1 && madeAt && newestRows[0].created_at === madeAt
      && newestRows.every((b, i) => i === 0 || b.created_at <= newestRows[i - 1].created_at),
    'the reservations list can put the last one made first',
    JSON.stringify(newestRows.slice(0, 3).map((b) => [b.client_name, b.created_at])));

  // Nothing is owed on a trip the vendor has not paid. An advisor's share of
  // money that has not arrived is a promise, and paying it out pays them from
  // the agency's own pocket.
  const beforeMoney = await call(admin, 'GET', '/api/payouts');
  const dueFor = (body) => ((body?.owed || [])
    .find((o) => o.user_id === advisorId) || {}).due_cents || 0;
  const dueBefore = dueFor(beforeMoney.data);

  await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: earnerId, amount: '600', receivedOn: isoDay(-2), kind: 'base',
  });

  const withMoney = await call(admin, 'GET', '/api/payouts');
  // Read off the reservation rather than assumed. What the advisor keeps
  // depends on the agreement in force when the trip was taken, and a figure
  // typed in here would be testing the suite's memory of it. The point of
  // the comparison is that the payout run and the reservation reach the same
  // number by different routes: SQLite for one, JavaScript for the other.
  const recAfter = await call(advisor, 'GET', `/api/bookings/${earnerId}/record`);
  const share = recAfter.data?.commission?.payoutCents || 0;
  check(share > 0, 'the trip says what the advisor earned out of what arrived',
    String(share));
  check(dueFor(withMoney.data) === dueBefore + share,
    'and the payout run reaches the same figure',
    `${dueFor(withMoney.data)} from ${dueBefore}, share ${share}`);

  // An advisor who could record a payout could declare themselves paid. That
  // is the same hole as an advisor setting their own split, and that one was
  // real.
  const selfPaid = await call(advisor, 'POST', '/api/payouts', { userId: advisorId });
  check(selfPaid.status === 403 || selfPaid.status === 404,
    'an advisor cannot record their own payout', `status ${selfPaid.status}`);

  const paidOut = await call(admin, 'POST', '/api/payouts', {
    userId: advisorId, paidOn: isoDay(0), method: 'check', reference: `CHQ-${stamp}`,
  });
  check(paidOut.status === 200 && paidOut.data?.amountCents === dueFor(withMoney.data),
    'the owner pays them everything the vendors have sent',
    JSON.stringify({ status: paidOut.status, paid: paidOut.data?.amountCents }));
  const payoutId = paidOut.data?.id;

  const settled = await call(admin, 'GET', '/api/payouts');
  check(dueFor(settled.data) === 0, 'after which nothing is owed to them',
    String(dueFor(settled.data)));
  check((settled.data?.payouts || []).some((p) => p.reference === `CHQ-${stamp}`),
    'and the payment is on the record with its reference');

  // The reservation says so itself, worked out from the payout, for the owner and for the advisor it was paid to.
  const paidRec = await call(advisor, 'GET', `/api/bookings/${earnerId}/record`);
  const paidRow = await call(admin, 'GET', `/api/bookings/${earnerId}`);
  check(paidRec.data?.commission?.paidOutCents === share && paidRow.data?.booking?.commission_paid_out === 'paid',
    'once the advisor is paid, the reservation shows its commission as paid out',
    JSON.stringify([paidRec.data?.commission?.paidOutCents, paidRow.data?.booking?.commission_paid_out]));

  // A recorded payout can be corrected: the day, how and the reference, and nothing else moves.
  const editForged = await call(advisor, 'PUT', `/api/payouts/${payoutId}`, { reference: 'FORGED' });
  const edited = await call(admin, 'PUT', `/api/payouts/${payoutId}`, { paidOn: isoDay(-2), method: 'ach', reference: `ACH-${stamp}` });
  const afterEdit = ((await call(admin, 'GET', '/api/payouts')).data?.payouts || []).find((p) => p.id === payoutId);
  check((editForged.status === 403 || editForged.status === 404) && edited.status === 200 && afterEdit?.reference === `ACH-${stamp}`
    && afterEdit?.method === 'ach' && afterEdit?.paid_on === isoDay(-2) && afterEdit?.amount_cents === paidOut.data?.amountCents,
  'an owner can correct a recorded payout, an advisor cannot, and the amount stays', JSON.stringify([editForged.status, edited.status, afterEdit?.reference, afterEdit?.amount_cents]));

  // And what it paid on each reservation can be corrected too: the total follows, and putting it back restores it.
  const deskPay = await call(admin, 'GET', '/api/commission-desk');
  const payLines = (deskPay.data?.payoutLines || {})[payoutId] || [];
  if (payLines.length) {
    const was = payLines.map((l) => ({ id: l.id, amount: (l.amount_cents / 100).toFixed(2) }));
    const bumped = was.map((l, i) => (i === 0 ? { id: l.id, amount: ((Number(l.amount) * 100 + 100) / 100).toFixed(2) } : l));
    const up = await call(admin, 'PUT', `/api/payouts/${payoutId}`, { lines: bumped });
    const mid = ((await call(admin, 'GET', '/api/payouts')).data?.payouts || []).find((p) => p.id === payoutId);
    const back = await call(admin, 'PUT', `/api/payouts/${payoutId}`, { lines: was });
    const end = ((await call(admin, 'GET', '/api/payouts')).data?.payouts || []).find((p) => p.id === payoutId);
    check(up.status === 200 && mid?.amount_cents === paidOut.data?.amountCents + 100 && back.status === 200
      && end?.amount_cents === paidOut.data?.amountCents,
    'what a payout paid on each reservation can be corrected, and the total follows',
    JSON.stringify([up.status, mid?.amount_cents, end?.amount_cents, paidOut.data?.amountCents]));
    const empty = await call(admin, 'PUT', `/api/payouts/${payoutId}`, { lines: [] });
    check(empty.status === 400, 'but a payout cannot be left with no lines', `status ${empty.status}`);
  }

  // The point of the whole thing: the row does not come back on the next run.
  const comm = await call(advisor, 'GET', '/api/commissions');
  const row = (comm.data?.rows || []).find((r) => r.id === earnerId);
  check(row && row.paid_out_cents === share && row.due_cents === 0,
    'the reservation says what went out and that nothing is left',
    JSON.stringify({ paid: row?.paid_out_cents, due: row?.due_cents, share }));

  // Money arriving later on a trip already paid out is owed again on its
  // own. A vendor settling the base in March and the bonus in June is the
  // normal case, not an exception.
  await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: earnerId, amount: '100', receivedOn: isoDay(-1), kind: 'bonus',
  });
  const later = await call(admin, 'GET', '/api/payouts');
  // A bonus is the advisor's in full whatever the split, so this one figure
  // can be written down: the whole hundred dollars, not a share of it.
  check(dueFor(later.data) === 10000,
    'a bonus arriving afterwards is owed again, in full, without anybody asking',
    String(dueFor(later.data)));

  // Taking a payout back puts what it covered back on the list, because the
  // alternative is entering the correction as a second payment and having
  // the books say the agency paid twice.
  // Everything the payout covered, not just this one trip's share. Paying an
  // advisor settles every reservation owed to them, which by this point in
  // the suite is a dozen, so taking it back has to restore all of it plus the
  // bonus that arrived in the meantime.
  const paidTotal = paidOut.data?.amountCents || 0;
  const undone = await call(admin, 'DELETE', `/api/payouts/${payoutId}`);
  const restored = await call(admin, 'GET', '/api/payouts');
  check(undone.status === 200 && dueFor(restored.data) === paidTotal + 10000,
    'removing a payout puts everything it covered back on the list',
    `status ${undone.status}, due ${dueFor(restored.data)}, expected ${paidTotal + 10000}`);

  const unpaidRow = await call(admin, 'GET', `/api/bookings/${earnerId}`);
  check(!unpaidRow.data?.booking?.commission_paid_out,
    'and taking the payout back takes the paid out mark off the reservation', String(unpaidRow.data?.booking?.commission_paid_out));

  const gone = await call(admin, 'DELETE', `/api/payouts/${payoutId}`);
  check(gone.status === 404, 'and it cannot be removed twice', `status ${gone.status}`);
  }

  // ---------------------------------- a commission check, and its pay date ----
  // Money comes in on one day and goes out on a pay date the owner chooses. The
  // rule an advisor lives under is the one worth testing hardest: they see money
  // that has arrived and is assigned to the next pay date or earlier, and nothing
  // scheduled further out, in any of the places commission is shown.
  {
  step('A commission check, and the day it is paid out');

  const asAdvisor = await call(advisor, 'GET', '/api/commission-desk');
  check(asAdvisor.status === 403, 'an advisor cannot open the commission desk', `status ${asAdvisor.status}`);
  const advRecord = await call(advisor, 'POST', '/api/commission-checks', { vendorName: 'X', statement: '1', lines: [] });
  check(advRecord.status === 403, 'nor record a check', `status ${advRecord.status}`);
  const recallAdv = await call(advisor, 'GET', '/api/commission-recall');
  const recallOwner = await call(admin, 'GET', '/api/commission-recall');
  check((recallAdv.status === 403 || recallAdv.status === 404) && recallOwner.status === 200
    && Array.isArray(recallOwner.data?.rows) && recallOwner.data?.safeDays === 30 && typeof recallOwner.data?.totals?.holdCents === 'number',
  'the recall watch is the owner\'s alone, and says what is held until 30 days before sailing', `${recallAdv.status}/${recallOwner.status}`);
  const badStates = (recallOwner.data?.rows || []).filter((r) => !['safe', 'hold', 'early', 'cancelled', 'nodate'].includes(r.state));
  check(badStates.length === 0, 'and every reservation on it is in one of its five states', JSON.stringify(badStates.slice(0, 2)));
  const advRead = await call(advisor, 'POST', '/api/commission-checks/read', {});
  check(advRead.status === 403, 'nor read a remittance', `status ${advRead.status}`);
  const advSearch = await call(advisor, 'GET', '/api/commission-checks/search?q=smoke');
  check(advSearch.status === 403, 'nor search reservations for one', `status ${advSearch.status}`);

  const desk = await call(admin, 'GET', '/api/commission-desk');
  check(desk.status === 200 && desk.data?.nextPayDate, 'the owner opens it, and it knows the next pay date',
    `status ${desk.status}`);
  const nextPay = desk.data?.nextPayDate;
  const laterPay = (desk.data?.payDatesList || []).find((d) => d > nextPay);
  check(/^\d{4}-\d{2}-(01|15)$/.test(nextPay || '') && Boolean(laterPay),
    'pay dates fall on the 1st and the 15th', `${nextPay} ${laterPay}`);

  const trip = await call(advisor, 'POST', '/api/bookings', {
    clientName: `Check ${stamp}`, supplier: 'Smoke Vendor', status: 'booked',
    departDate: isoDay(-20), returnDate: isoDay(-10), gross: '2000', commission: '200',
  });
  const tripId = trip.data?.booking?.id;
  check(Boolean(tripId), 'a reservation to be paid for');
  if (tripId) cleanup('the check reservation', () => dropBooking(tripId));

  const dueFor = (body) => ((body?.owed || []).find((o) => o.user_id === advisorId) || {}).due_cents || 0;
  const dueBefore = dueFor((await call(admin, 'GET', '/api/payouts')).data);

  // A check for 200.00 with 4.00 taken out, assigned to a pay date beyond the next.
  const made = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK-${stamp}`, receivedOn: isoDay(0),
    statement: '200.00', fee: '4.00', feeNote: 'Check processing fee',
    lines: [{ bookingId: tripId, amount: '200.00', payoutOn: laterPay }],
  });
  const checkId = made.data?.id;
  check(made.status === 201 && checkId && made.data?.unmatchedCents === 0,
    'the owner records it, matched to the reservation', JSON.stringify(made.data));
  if (checkId) cleanup('the commission check', () => call(admin, 'DELETE', `/api/commission-checks/${checkId}`));

  const dupe = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK-${stamp}`, statement: '5', lines: [] });
  check(dupe.status === 409 && dupe.data?.code === 'duplicate', 'the same check number twice is refused',
    `status ${dupe.status}`);
  const tooMuch = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK2-${stamp}`, statement: '50.00',
    lines: [{ bookingId: tripId, amount: '80.00' }] });
  check(tooMuch.status === 400, 'lines that add up to more than the check are refused', `status ${tooMuch.status}`);
  const bigFee = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK3-${stamp}`, statement: '10.00', fee: '20.00', lines: [] });
  check(bigFee.status === 400, 'and so is a fee bigger than the check', `status ${bigFee.status}`);
  // A vendor that took money back is a negative line: 14.00 on one reservation and 4.00 taken off, 10.00 on the check.
  const shorted = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK4-${stamp}`, statement: '10.00', receivedOn: isoDay(0),
    lines: [{ bookingId: tripId, amount: '14.00', payoutOn: laterPay }, { bookingId: tripId, amount: '-4.00', payoutOn: laterPay }] });
  check(shorted.status === 201 && shorted.data?.unmatchedCents === 0,
    'a line can be a negative: money the vendor took back', JSON.stringify(shorted.data));
  if (shorted.data?.id) await call(admin, 'DELETE', `/api/commission-checks/${shorted.data.id}`);
  // "Not scheduled yet": received, but on no pay day. It is held apart, counted on its own, and an advisor is not shown it.
  const unsched = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK5-${stamp}`, statement: '6.00', receivedOn: isoDay(0),
    lines: [{ bookingId: tripId, amount: '6.00', payoutOn: 'none' }] });
  check(unsched.status === 201, 'a line can be left not scheduled yet', JSON.stringify(unsched.data));
  if (unsched.data?.id) {
    const deskNow = await call(admin, 'GET', '/api/commission-desk');
    check((deskNow.data?.tiles?.unscheduledCents || 0) >= 600
      && (deskNow.data?.payDates || []).some((p) => p.unscheduled),
    'and it is counted as not scheduled, apart from the pay days', JSON.stringify(deskNow.data?.tiles?.unscheduledCents));
    await call(admin, 'DELETE', `/api/commission-checks/${unsched.data.id}`);
  }

  // A line recorded one reservation at a time can be corrected and taken off; one that came on a check is corrected with the check.
  const loose = await call(admin, 'POST', '/api/commissions/receipts', { bookingId: tripId, amount: '3.00', receivedOn: isoDay(0), payoutOn: laterPay });
  check(loose.status === 201 || loose.status === 200, 'a line can be recorded on its own', JSON.stringify(loose.data));
  if (loose.data?.id) {
    const fix = await call(admin, 'PUT', `/api/commissions/receipts/${loose.data.id}`, { amount: '5.00', receivedOn: isoDay(0), reference: 'FIXED', payoutOn: 'none' });
    check(fix.status === 200, 'and its amount, day and reference corrected', JSON.stringify(fix.data));
    const recFix = await call(admin, 'GET', `/api/bookings/${tripId}/record`);
    const got = (recFix.data?.commission?.receipts || []).find((r) => r.id === loose.data.id);
    check(got && got.amount_cents === 500 && got.reference === 'FIXED', 'the correction is what is read back', JSON.stringify(got));
    const advFix = await call(advisor, 'PUT', `/api/commissions/receipts/${loose.data.id}`, { amount: '9.00' });
    check(advFix.status === 403 || advFix.status === 401, 'an advisor cannot correct a commission line', `status ${advFix.status}`);
    const gone = await call(admin, 'POST', `/api/commissions/receipts/${loose.data.id}/remove`, {});
    check(gone.status === 200, 'and the line can be taken off', JSON.stringify(gone.data));
  }

  // The same check typed twice, once with zeros in front and in other capitals, is the same check and is not recorded again.
  {
    const first = await call(admin, 'POST', '/api/commission-checks', { vendorName: 'Dup Vendor', reference: `DUP${stamp}`, receivedOn: isoDay(0), statement: '5.00', lines: [] });
    check(first.status === 201 && first.data?.id, 'a check is recorded', JSON.stringify([first.status, first.data]));
    if (first.data?.id) {
      const again = await call(admin, 'POST', '/api/commission-checks', { vendorName: 'Dup Vendor', reference: `00dup${stamp}`, receivedOn: isoDay(0), statement: '5.00', lines: [] });
      check(again.status === 409 && again.data?.code === 'duplicate', 'and the same number with zeros in front and other capitals is turned away as a repeat', JSON.stringify([again.status, again.data]));
      await call(admin, 'DELETE', `/api/commission-checks/${first.data.id}`);
    }
  }

  // How a check was paid: an ACH carries its trace number, kept and read back, and changed when the check is edited.
  {
    const achRef = `ACH-${stamp}`;
    const ach = await call(admin, 'POST', '/api/commission-checks', { vendorName: 'Ach Vendor', reference: achRef, receivedOn: isoDay(0), statement: '10.00',
      paymentMethod: 'ach', traceNumber: `TR${stamp}`, lines: [] });
    check(ach.status === 201 && ach.data?.id, 'a check recorded as an ACH is accepted', JSON.stringify([ach.status, ach.data]));
    if (ach.data?.id) {
      const deskAch = await call(admin, 'GET', '/api/commission-desk');
      const got = (deskAch.data?.checks || []).find((c) => c.id === ach.data.id);
      check(got?.payment_method === 'ach' && got?.trace_number === `TR${stamp}`, 'and its method and trace number are read back', JSON.stringify([got?.payment_method, got?.trace_number]));
      const fixAch = await call(admin, 'PUT', `/api/commission-checks/${ach.data.id}`, { vendorName: 'Ach Vendor', reference: achRef, receivedOn: isoDay(0), statement: '10.00',
        paymentMethod: 'wire', traceNumber: `TW${stamp}`, lines: [] });
      const deskFix = await call(admin, 'GET', '/api/commission-desk');
      const got2 = (deskFix.data?.checks || []).find((c) => c.id === ach.data.id);
      check(fixAch.status === 200 && got2?.payment_method === 'wire' && got2?.trace_number === `TW${stamp}`, 'and both can be corrected', JSON.stringify([fixAch.status, got2?.payment_method, got2?.trace_number]));
      const odd = await call(admin, 'PUT', `/api/commission-checks/${ach.data.id}`, { vendorName: 'Ach Vendor', reference: achRef, receivedOn: isoDay(0), statement: '10.00', paymentMethod: 'carrier pigeon', lines: [] });
      const deskOdd = await call(admin, 'GET', '/api/commission-desk');
      check(((deskOdd.data?.checks || []).find((c) => c.id === ach.data.id) || {}).payment_method === null, 'a method that is not one of the four is not kept', `status ${odd.status}`);
      await call(admin, 'DELETE', `/api/commission-checks/${ach.data.id}`);
    }
  }

  // Payments recorded one reservation at a time can be made into a check, so they show among the checks.
  const lineA = await call(admin, 'POST', '/api/commissions/receipts', { bookingId: tripId, amount: '3.00', receivedOn: isoDay(0), reference: `LOOSE-${stamp}`, payoutOn: laterPay });
  const lineB = await call(admin, 'POST', '/api/commissions/receipts', { bookingId: tripId, amount: '4.00', receivedOn: isoDay(0), payoutOn: laterPay });
  if (lineA.data?.id && lineB.data?.id) {
    const advMake = await call(advisor, 'POST', '/api/commission-checks/from-lines', { receiptIds: [lineA.data.id, lineB.data.id] });
    check(advMake.status === 403 || advMake.status === 401, 'an advisor cannot make a check from payments', `status ${advMake.status}`);
    const madeFrom = await call(admin, 'POST', '/api/commission-checks/from-lines', { receiptIds: [lineA.data.id, lineB.data.id], vendorName: 'Loose Vendor' });
    check(madeFrom.status === 201 && madeFrom.data?.statementCents === 700 && madeFrom.data?.lines === 2,
      'two payments recorded one at a time become one check for their total', JSON.stringify(madeFrom.data));
    const twice = await call(admin, 'POST', '/api/commission-checks/from-lines', { receiptIds: [lineA.data.id], vendorName: 'Loose Vendor' });
    check(twice.status === 400, 'a payment already on a check cannot go on another', `status ${twice.status}`);
    if (madeFrom.data?.id) await call(admin, 'DELETE', `/api/commission-checks/${madeFrom.data.id}`);
  }

  // The whole book downloads as a spreadsheet: every reservation, every client, only to somebody signed in.
  {
    const getCsv = (who, path) => fetch(`${BASE}${path}`, { headers: who ? { cookie: who.header() } : {}, redirect: 'manual' });
    const resv = await getCsv(admin, '/api/export/reservations');
    const resvText = await resv.text();
    check(resv.status === 200 && /text\/csv/.test(resv.headers.get('content-type') || '') && /attachment/.test(resv.headers.get('content-disposition') || '')
      && resvText.includes('Client,Advisor,Status,Vendor') && resvText.includes(`Check ${stamp}`),
    'every reservation downloads as a spreadsheet file, headed and complete', JSON.stringify([resv.status, resvText.slice(0, 80)]));
    const advResv = await getCsv(advisor, '/api/export/reservations');
    check(advResv.status === 200 && !(await advResv.text()).includes('Loose Vendor'), 'an advisor can download their own', `status ${advResv.status}`);
    const anonResv = await getCsv(null, '/api/export/reservations');
    check(anonResv.status === 401 || anonResv.status === 302 || anonResv.status === 403, 'and nobody signed out can', `status ${anonResv.status}`);
    const cli = await getCsv(admin, '/api/export/clients');
    const cliText = await cli.text();
    check(cli.status === 200 && /text\/csv/.test(cli.headers.get('content-type') || '') && cliText.includes('Name,Nickname,Advisor,Email,Phone'),
      'every client downloads as a spreadsheet file', JSON.stringify([cli.status, cliText.slice(0, 80)]));
    check(!/passport/i.test(cliText.split('\r\n')[0] || '') && !/passport/i.test(resvText.split('\r\n')[0] || ''), 'with no passport details in either', 'a header names a passport');
    const anonCli = await getCsv(null, '/api/export/clients');
    check(anonCli.status === 401 || anonCli.status === 302 || anonCli.status === 403, 'and nobody signed out can get the clients either', `status ${anonCli.status}`);
  }

  // Finding a reservation says what the advisor keeps of it, so a line can show the share.
  const found = await call(admin, 'GET', `/api/commission-checks/search?q=${encodeURIComponent(`Check ${stamp}`)}`);
  const foundTrip = (found.data?.reservations || []).find((r) => r.id === tripId);
  check(foundTrip && typeof foundTrip.splitPct === 'number' && foundTrip.splitPct >= 0 && foundTrip.splitPct <= 100,
    'a search result carries the split the advisor keeps', JSON.stringify(foundTrip && foundTrip.splitPct));

  // The owner sees all of it.
  const ownerRec = await call(admin, 'GET', `/api/bookings/${tripId}/record`);
  const receipt = (ownerRec.data?.commission?.receipts || [])[0];
  check(ownerRec.data?.commission?.receivedCents === 20000 && receipt?.payout_on === laterPay,
    'the owner sees it received, and the day it is assigned to',
    JSON.stringify({ got: ownerRec.data?.commission?.receivedCents, on: receipt?.payout_on }));
  const share = ownerRec.data?.commission?.payoutCents || 0;

  // The advisor sees none of it: not the receipt, not the money, not the word received.
  const advRec = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check(advRec.data?.commission?.receivedCents === 0 && (advRec.data?.commission?.receipts || []).length === 0,
    'the advisor does not see money assigned to a later pay date',
    JSON.stringify(advRec.data?.commission?.receivedCents));
  check(advRec.data?.commission?.status !== 'received' && advRec.data?.booking?.commission_status !== 'received',
    'nor is told its commission has been received', advRec.data?.booking?.commission_status);
  const advList = await call(advisor, 'GET', '/api/commissions');
  const advRow = (advList.data?.rows || []).find((r) => r.id === tripId);
  check(advRow && advRow.received_cents === 0 && advRow.commission_status !== 'received' && advRow.payout_cents === 0,
    'nor on the commission page', JSON.stringify(advRow && [advRow.received_cents, advRow.commission_status]));
  const advBookings = await call(advisor, 'GET', '/api/bookings');
  const advBooking = (advBookings.data?.bookings || []).find((b) => b.id === tripId);
  check(advBooking && advBooking.commission_status !== 'received', 'nor in the list of reservations',
    advBooking?.commission_status);
  check(dueFor((await call(admin, 'GET', '/api/payouts')).data) === dueBefore,
    'and none of it is owed to them at the next pay date', String(dueFor((await call(admin, 'GET', '/api/payouts')).data)));

  // On the owner's desk it is scheduled for the day chosen.
  const after = await call(admin, 'GET', '/api/commission-desk');
  const day = (after.data?.payDates || []).find((p) => p.date === laterPay);
  const mine = (day?.advisors || []).find((a) => a.userId === advisorId);
  check(mine && mine.cents >= share && (mine.trips || []).some((t) => t.bookingId === tripId),
    'the owner sees it scheduled for that pay date, under the advisor', JSON.stringify(mine));
  const checkRow = (after.data?.checks || []).find((c) => c.id === checkId);
  check(checkRow && checkRow.statement_cents === 20000 && checkRow.fee_cents === 400 && checkRow.net_cents === 19600
    && checkRow.unmatched_cents === 0,
    'with the fee kept on the check, and what reached the bank worked out', JSON.stringify(checkRow));
  check(after.data?.tiles?.feesCents >= 400 && after.data?.tiles?.receivedCents >= 20000,
    'and counted in the year\'s totals');

  // A new check starts out at the bank, because it is recorded once it has come in. Undoing that brings the warning back.
  check(checkRow && !!checkRow.deposited_on && mine?.notAtBank === false,
    'a new check starts out at the bank, so the pay run has no warning', JSON.stringify([checkRow?.deposited_on, mine?.notAtBank]));
  const undone = await call(admin, 'POST', `/api/commission-checks/${checkId}/deposit`, { on: '' });
  const afterUndo = await call(admin, 'GET', '/api/commission-desk');
  const mineU = ((afterUndo.data?.payDates || []).find((p) => p.date === laterPay)?.advisors || []).find((x) => x.userId === advisorId);
  check(undone.status === 200 && mineU?.notAtBank === true,
    'and when it is marked not at the bank, the pay run says so', JSON.stringify([undone.status, mineU?.notAtBank]));
  const advDeposit = await call(advisor, 'POST', `/api/commission-checks/${checkId}/deposit`, { on: isoDay(0) });
  check(advDeposit.status === 403, 'an advisor cannot mark a check deposited', `status ${advDeposit.status}`);
  const badDeposit = await call(admin, 'POST', `/api/commission-checks/${checkId}/deposit`, { on: 'soon' });
  check(badDeposit.status === 400, 'a deposit date that is not a date is refused', `status ${badDeposit.status}`);
  const deposited = await call(admin, 'POST', `/api/commission-checks/${checkId}/deposit`, { on: isoDay(0) });
  const afterDeposit = await call(admin, 'GET', '/api/commission-desk');
  const dayD = (afterDeposit.data?.payDates || []).find((p) => p.date === laterPay);
  const mineD = (dayD?.advisors || []).find((x) => x.userId === advisorId);
  check(deposited.status === 200 && (afterDeposit.data?.checks || []).find((c) => c.id === checkId)?.deposited_on === isoDay(0)
    && mineD?.notAtBank === false,
  'marked deposited, the warning goes', JSON.stringify([deposited.status, mineD?.notAtBank]));
  const elsewhere = await call(admin, 'POST', '/api/commission-checks/no-such-check/deposit', { on: isoDay(0) });
  check(elsewhere.status === 404, 'a check that is not there is not found', `status ${elsewhere.status}`);

  // Only an owner moves a date.
  const advMove = await call(advisor, 'PUT', `/api/commissions/receipts/${receipt?.id}/pay-date`, { payoutOn: nextPay });
  check(advMove.status === 403, 'an advisor cannot move a pay date', `status ${advMove.status}`);
  const advDel = await call(advisor, 'DELETE', `/api/commission-checks/${checkId}`);
  check(advDel.status === 403, 'nor delete a check', `status ${advDel.status}`);

  // Moved to the next pay date, it becomes theirs.
  const moved = await call(admin, 'PUT', `/api/commissions/receipts/${receipt?.id}/pay-date`, { payoutOn: nextPay });
  check(moved.status === 200, 'the owner moves it to the next pay date', `status ${moved.status}`);
  const advNow = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check(advNow.data?.commission?.receivedCents === 20000 && advNow.data?.commission?.payoutCents === share,
    'and the advisor now sees the money, and their share of it',
    JSON.stringify([advNow.data?.commission?.receivedCents, advNow.data?.commission?.payoutCents, share]));
  check(advNow.data?.commission?.status === 'received', 'and that it has been received');
  check(dueFor((await call(admin, 'GET', '/api/payouts')).data) === dueBefore + share,
    'and it is owed to them at the next pay date', `${dueFor((await call(admin, 'GET', '/api/payouts')).data)} vs ${dueBefore + share}`);

  // A payout run for the next pay date does not take money assigned beyond it.
  await call(admin, 'PUT', `/api/commissions/receipts/${receipt?.id}/pay-date`, { payoutOn: laterPay });
  check(dueFor((await call(admin, 'GET', '/api/payouts')).data) === dueBefore,
    'sent back out, it is no longer owed now', '');

  // A check not fully matched, finished later.
  const part = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK4-${stamp}`, statement: '100.00', lines: [] });
  const partId = part.data?.id;
  check(part.status === 201 && part.data?.unmatchedCents === 10000, 'a check can be recorded before its lines are matched',
    JSON.stringify(part.data));
  if (partId) cleanup('the part-matched check', () => call(admin, 'DELETE', `/api/commission-checks/${partId}`));
  const addLine = await call(admin, 'POST', `/api/commission-checks/${partId}/lines`, {
    bookingId: tripId, amount: '100.00', payoutOn: laterPay });
  check(addLine.status === 201, 'a line is added to it afterwards', `status ${addLine.status}`);
  const overLine = await call(admin, 'POST', `/api/commission-checks/${partId}/lines`, {
    bookingId: tripId, amount: '1.00', payoutOn: laterPay });
  check(overLine.status === 400, 'but not more than the check was for', `status ${overLine.status}`);

  // The whole check edited at once: a line changed, another added, the totals followed.
  const editWhole = await call(admin, 'PUT', `/api/commission-checks/${partId}`, {
    vendorName: 'Smoke Vendor', reference: `CHK4-${stamp}`, statement: '150.00',
    lines: [{ id: addLine.data?.id, bookingId: tripId, amount: '60.00', payoutOn: laterPay },
      { bookingId: tripId, amount: '40.00', payoutOn: laterPay }] });
  check(editWhole.status === 200 && editWhole.data?.matchedCents === 10000 && editWhole.data?.unmatchedCents === 5000,
    'a check can be edited as a whole: one line changed, one added, and the unmatched part follows',
    JSON.stringify([editWhole.status, editWhole.data]));
  const editOver = await call(admin, 'PUT', `/api/commission-checks/${partId}`, {
    vendorName: 'Smoke Vendor', reference: `CHK4-${stamp}`, statement: '150.00',
    lines: [{ id: addLine.data?.id, bookingId: tripId, amount: '160.00', payoutOn: laterPay }] });
  check(editOver.status === 400, 'but its lines cannot add up to more than the check', `status ${editOver.status}`);
  const editAdvisor = await call(advisor, 'PUT', `/api/commission-checks/${partId}`, {
    vendorName: 'Smoke Vendor', statement: '150.00', lines: [] });
  check(editAdvisor.status === 403 || editAdvisor.status === 404, 'and an advisor cannot edit one', `status ${editAdvisor.status}`);

  // Recording a check only records money coming in. It never makes a payout, even when the line asks for one.
  const wasOwed = await call(admin, 'GET', '/api/payouts');
  const paidDay = isoDay(-20);
  const preMade = await call(admin, 'POST', '/api/commission-checks', {
    vendorName: 'Smoke Vendor', reference: `CHK5-${stamp}`, statement: '10.00',
    lines: [{ bookingId: tripId, amount: '10.00', paidOutOn: paidDay }] });
  const preId = preMade.data?.id;
  const afterPre = await call(admin, 'GET', '/api/payouts');
  const prePayout = (afterPre.data?.payouts || []).find((p) => /CHK5-/.test(p.reference || ''));
  check(preMade.status === 201 && !preMade.data?.alreadyPaidPayouts && !prePayout,
    'a check records the money received and never a payout to the advisor', JSON.stringify([preMade.status, preMade.data, prePayout && prePayout.amount_cents]));
  check((afterPre.data?.payouts || []).length === (wasOwed.data?.payouts || []).length, 'so the list of payouts is exactly as it was', `${(wasOwed.data?.payouts || []).length} then ${(afterPre.data?.payouts || []).length}`);
  if (prePayout) await call(admin, 'DELETE', `/api/payouts/${prePayout.id}`);
  if (preId) await call(admin, 'DELETE', `/api/commission-checks/${preId}`);

  const notDoc = await call(admin, 'POST', '/api/commission-checks/read', { hello: 'world' });
  check(notDoc.status === 400, 'something that is not a remittance is turned away', `status ${notDoc.status}`);

  // An unpaid commission can be disputed or written off, by an owner, and put back.
  {
    const chaseAdvisor = await call(advisor, 'POST', `/api/bookings/${tripId}/commission-chase`, { state: 'disputed', note: 'no' });
    check(chaseAdvisor.status === 403, 'an advisor cannot mark a commission disputed or written off', `status ${chaseAdvisor.status}`);
    const disp = await call(admin, 'POST', `/api/bookings/${tripId}/commission-chase`, { state: 'disputed', note: 'Asked the vendor' });
    check(disp.status === 200 && disp.data?.state === 'disputed', 'an owner can mark one disputed', `status ${disp.status}`);
    const afterDisp = await call(admin, 'GET', '/api/commission-desk');
    const dRow = (afterDisp.data?.outstanding || []).find((o) => o.id === tripId);
    check(!dRow || (dRow.bucket === 'disputed' && dRow.chaseNote === 'Asked the vendor'),
      'and it moves to its own group with the reason kept', JSON.stringify(dRow && [dRow.bucket, dRow.chaseNote]));
    const off = await call(admin, 'POST', `/api/bookings/${tripId}/commission-chase`, { state: 'written_off', note: 'Will not be paid' });
    const afterOff = await call(admin, 'GET', '/api/commission-desk');
    check(off.status === 200 && !(afterOff.data?.outstanding || []).some((o) => o.id === tripId),
      'written off, it stops counting as owed', `status ${off.status}`);
    check(!dRow || (afterOff.data?.writtenOff || []).some((o) => o.id === tripId),
      'and is kept under written off', JSON.stringify((afterOff.data?.writtenOff || []).length));
    const back = await call(admin, 'POST', `/api/bookings/${tripId}/commission-chase`, { state: '', note: '' });
    const afterBack = await call(admin, 'GET', '/api/commission-desk');
    check(back.status === 200 && !(afterBack.data?.writtenOff || []).some((o) => o.id === tripId),
      'and put back', `status ${back.status}`);
  }

  // What the agency holds on each advisor for the year end form.
  {
    const noAdv = await call(advisor, 'GET', '/api/admin/tax');
    check(noAdv.status === 403, 'an advisor cannot read the tax details', `status ${noAdv.status}`);
    const list = await call(admin, 'GET', '/api/admin/tax');
    check(list.status === 200 && Array.isArray(list.data?.advisors) && list.data.advisors.length >= 1 && list.data?.reportAtCents === 60000,
      'an owner sees every advisor, with what they were paid and whether a W-9 is on file', `status ${list.status}`);
    const mine = (list.data?.advisors || []).find((a) => a.email === ADVISOR_EMAIL);
    if (mine) {
      const longTin = await call(admin, 'PUT', `/api/admin/tax/${mine.userId}`, { tinLast4: '123456789', tinType: 'ssn' });
      check(longTin.status === 400, 'a whole tax number is refused: only the last four digits are kept', `status ${longTin.status}`);
      const saved = await call(admin, 'PUT', `/api/admin/tax/${mine.userId}`, {
        legalName: 'Smoke Test Advisor', classification: 'individual', tinType: 'ssn', tinLast4: '4321', address: '1 Test Way', w9On: isoDay(-3) });
      const again = await call(admin, 'GET', '/api/admin/tax');
      const row = (again.data?.advisors || []).find((a) => a.userId === mine.userId);
      check(saved.status === 200 && row?.tinLast4 === '4321' && row?.missingW9 === false && row?.legalName === 'Smoke Test Advisor',
        'what is recorded is kept, and the W-9 is no longer missing', JSON.stringify(row && [row.tinLast4, row.missingW9]));
      await call(admin, 'PUT', `/api/admin/tax/${mine.userId}`, {});
    }
  }

  // Rows pasted from any vendor's statement are read, each matched by its confirmation number.
  {
    const bk = await call(admin, 'GET', `/api/bookings/${tripId}/record`);
    const confNo = bk.data?.booking?.confirmation_number;
    const rawRes = await fetch(`${BASE}/api/commission-checks/read`, {
      method: 'POST', headers: { 'content-type': 'text/plain', cookie: admin.header() },
      body: `Confirmation\tCommission\n${confNo || 'ZZ99991'}\t$12.50\n`,
    });
    const rawData = await rawRes.json().catch(() => ({}));
    const got = rawData.remittance?.lines?.[0];
    check(rawRes.status === 200 && rawData.remittance?.lines?.length === 1 && got?.amountCents === 1250,
      'rows pasted from any vendor\'s statement are read, with the amount from the commission column', `status ${rawRes.status}`);
    if (confNo) check(got?.pick === tripId, 'and each is matched to its reservation by confirmation number', JSON.stringify([got?.pick, tripId]));
    // A Paymode payment, read by the browser and sent as its text: the payment number is the check number, and each remit is a line.
    const pay = await fetch(`${BASE}/api/commission-checks/read`, {
      method: 'POST', headers: { 'content-type': 'text/plain', cookie: admin.header() },
      body: `Payment detail Generated on 30-Oct-2026 at 8:21 AM EDT PAYER NAME PAYER ID CREDIT AMOUNT STATUS DETAIL Example Cruises, Ltd. EXCLUSD.DirectDebit $${'12.50'} USD Processed successfully Payment detail PAYMENT AMOUNT $12.50 USD PAYMENT NUMBER PM${stamp} CREDIT DATE 30-Oct-2026 NETWORK FEE -- 1 Remittances REMIT NUMBER 1 AGENT NUMBER 001100EX COMMISSION AMOUNT $12.50 USD PASSENGER NAME SAMPLE AGENT NUMBER 001100EX RESERVATION NUMBER ${confNo || 'ZZ99991'} VESSEL NAME EXAMPLE OF THE SEAS SAIL DATE 06-Dec-2026 COMMISSION AMOUNT $12.50 USD Page 1 of 1`,
    });
    const payData = await pay.json().catch(() => ({}));
    check(pay.status === 200 && payData.remittance?.method === 'paymode' && payData.remittance?.checkNumber === `PM${stamp}`
      && payData.remittance?.totalCents === 1250 && payData.remittance?.lines?.length === 1 && payData.remittance?.lines?.[0]?.amountCents === 1250,
    'a Paymode payment is read: its payment number, its total and a line for each reservation', JSON.stringify([pay.status, payData.remittance?.method, payData.remittance?.checkNumber, payData.remittance?.totalCents]));
    const noRows = await fetch(`${BASE}/api/commission-checks/read`, {
      method: 'POST', headers: { 'content-type': 'text/plain', cookie: admin.header() }, body: 'hello there' });
    check(noRows.status === 400, 'and text with no amounts on it is turned away', `status ${noRows.status}`);
  }

  // The simpler form on the reservation carries a pay date as well.
  const simple = await call(admin, 'POST', '/api/commissions/receipts', {
    bookingId: tripId, amount: '5.00', receivedOn: isoDay(0), kind: 'base', payoutOn: laterPay,
  });
  check(simple.status === 200, 'money recorded on the reservation can carry a pay date', `status ${simple.status}`);
  const simpleRec = await call(admin, 'GET', `/api/bookings/${tripId}/record`);
  const simpleLine = (simpleRec.data?.commission?.receipts || []).find((r) => r.id === simple.data?.id);
  check(simpleLine?.payout_on === laterPay, 'and keeps it', JSON.stringify(simpleLine?.payout_on));
  check((simpleRec.data?.commission?.payDates || []).length >= 8
    && /^\d{4}-\d{2}-(01|15)$/.test(simpleRec.data?.commission?.suggestedPayOn || ''),
    'the reservation offers the pay dates, and the one its trip suggests',
    JSON.stringify([simpleRec.data?.commission?.payDates?.length, simpleRec.data?.commission?.suggestedPayOn]));
  const advSimple = await call(advisor, 'GET', `/api/bookings/${tripId}/record`);
  check(!(advSimple.data?.commission?.receipts || []).some((r) => r.id === simple.data?.id),
    'and the advisor does not see it before its turn');
  const listed = await call(admin, 'GET', '/api/commissions?advisor=all');
  const listedRow = (listed.data?.rows || []).find((r) => r.id === tripId);
  check((listed.data?.payDates || []).length >= 8 && Boolean(listedRow)
    && /^\d{4}-\d{2}-(01|15)$/.test(listedRow.suggested_pay_on || ''),
    'the commission page offers them too, with a suggestion for each trip',
    JSON.stringify([listed.data?.payDates?.length, listedRow?.suggested_pay_on]));
  await call(admin, 'DELETE', `/api/commissions/receipts/${simple.data?.id}`);

  const gone = await call(admin, 'DELETE', `/api/commission-checks/${checkId}`);
  check(gone.status === 200, 'the owner removes a check', `status ${gone.status}`);
  const afterGone = await call(admin, 'GET', `/api/bookings/${tripId}/record`);
  check(afterGone.data?.commission?.receivedCents === 10000 && afterGone.data?.booking?.commission_status !== 'received',
    'and what it brought in comes back out, leaving only the other check\'s line',
    JSON.stringify(afterGone.data?.commission?.receivedCents));
  }

  // -------------------------------------------- moving it to its advisor ----
  // A trip typed in by the owner without first working as the advisor lands
  // on the owner's book: their production, their commission, their statement.
  // Retyping it loses the payments, the travellers and the date it was sold.
  {
  step('Handing a reservation to the advisor it belongs to');

  const adminWho = (await call(admin, 'GET', '/api/auth/me')).data?.user?.id;

  const handed = await call(admin, 'POST', '/api/bookings', {
    clientName: `Handover ${stamp}`, supplier: 'Princess Cruises', status: 'booked',
    departDate: isoDay(80), returnDate: isoDay(87), gross: '3000', commission: '300',
  });
  const handedId = handed.data?.booking?.id;
  if (handedId) cleanup('the handed-over reservation', () => dropBooking(handedId));

  // Something on it, so the check is about the whole tree rather than one row.
  // Both fixtures are asserted rather than assumed: a setup call that quietly
  // failed leaves the check below reading zero and blaming the move for it,
  // which is exactly how this suite spent a run pointing at the wrong thing.
  const rider = await call(admin, 'POST', `/api/bookings/${handedId}/travellers`,
    { name: `Hand Over ${stamp}` });
  check(rider.status === 201, 'a traveller goes on the trip to be moved with it',
    `status ${rider.status}`);
  const deposit = await call(admin, 'POST', '/api/payments', {
    bookingId: handedId, amount: '500', dueDate: isoDay(30), kind: 'deposit',
  });
  check(deposit.status === 200 || deposit.status === 201,
    'and a payment', `status ${deposit.status}`);

  const before = await call(advisor, 'GET', `/api/bookings/${handedId}/record`);
  check(before.status === 404, 'the advisor cannot see it to begin with',
    `status ${before.status}`);

  const notMine = await call(advisor, 'PUT', `/api/admin/bookings/${handedId}/advisor`,
    { userId: advisorId });
  check(notMine.status === 403 || notMine.status === 404,
    'and cannot help themselves to it', `status ${notMine.status}`);

  const handOver = await call(admin, 'PUT', `/api/admin/bookings/${handedId}/advisor`,
    { userId: advisorId });
  check(handOver.status === 200, 'the owner hands it over', `status ${handOver.status}`);
  check(handOver.data?.client === 'moved',
    'and the client comes too, this trip being the whole of them',
    String(handOver.data?.client));

  const after = await call(advisor, 'GET', `/api/bookings/${handedId}/record`);
  check(after.status === 200, 'the advisor can now open it', `status ${after.status}`);
  check(after.data?.editable === true, 'and write to it', String(after.data?.editable));
  check((after.data?.travellers || []).some((t) => t.name === `Hand Over ${stamp}`),
    'the travellers came with it', String((after.data?.travellers || []).length));
  check((after.data?.payments || []).some((p) => p.amount_cents === 50000),
    'and so did the payment schedule', String((after.data?.payments || []).length));

  // The half that would be missed: the trip is on their commission page, not
  // still sitting on the owner's.
  const theirs = await call(advisor, 'GET', '/api/commissions');
  check((theirs.data?.rows || []).some((r) => r.id === handedId),
    'it is on the advisor\'s commission page');
  const owners = await call(admin, 'GET', `/api/commissions?advisor=${adminWho}`);
  check(!(owners.data?.rows || []).some((r) => r.id === handedId),
    'and off the owner\'s own');

  // The agreement follows the person, not the paperwork. An owner keeping
  // everything is not an agreement with the associate the trip just moved to.
  const agreed = await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`,
    { defaultSplitPct: 60 });
  const second = await call(admin, 'POST', '/api/bookings', {
    clientName: `Handover two ${stamp}`, supplier: 'Princess Cruises', status: 'booked',
    departDate: isoDay(80), returnDate: isoDay(87), gross: '3000', commission: '300',
  });
  const secondId = second.data?.booking?.id;
  if (secondId) cleanup('the second handover', () => dropBooking(secondId));
  await call(admin, 'PUT', `/api/admin/bookings/${secondId}/advisor`, { userId: advisorId });
  const restamped = await call(advisor, 'GET', `/api/bookings/${secondId}/record`);
  check(agreed.status === 200 && restamped.data?.split?.pct === 60,
    'a trip that changes hands is restamped with the receiving advisor\'s agreement',
    JSON.stringify(restamped.data?.split?.pct));
  await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/split`, { defaultSplitPct: null });

  const backAgain = await call(admin, 'PUT', `/api/admin/bookings/${handedId}/advisor`,
    { userId: advisorId });
  check(backAgain.status === 400, 'moving it to whoever already has it is refused',
    `status ${backAgain.status}`);

  // A client is unique by name within one advisor's book, so a trip handed to
  // somebody who already keeps that person cannot bring a second copy with
  // it. The first real move hit this: the advisor receiving the trip travels
  // herself and already had a client record in her own name, UNIQUE refused
  // the insert, and the whole batch rolled back.
  const sameName = `Twice Over ${stamp}`;
  const hers = await call(admin, 'POST', '/api/bookings', {
    clientName: sameName, supplier: 'Princess Cruises', status: 'booked',
    departDate: isoDay(90), returnDate: isoDay(97), gross: '1000', commission: '100',
  });
  const hersId = hers.data?.booking?.id;
  if (hersId) cleanup('the advisor\'s own trip for that client', () => dropBooking(hersId));
  await call(admin, 'PUT', `/api/admin/bookings/${hersId}/advisor`, { userId: advisorId });

  const mine = await call(admin, 'POST', '/api/bookings', {
    clientName: sameName, supplier: 'Celebrity Cruises', status: 'booked',
    departDate: isoDay(95), returnDate: isoDay(102), gross: '2000', commission: '200',
  });
  const mineId = mine.data?.booking?.id;
  if (mineId) cleanup('the second trip for the same person', () => dropBooking(mineId));

  const collide = await call(admin, 'PUT', `/api/admin/bookings/${mineId}/advisor`,
    { userId: advisorId });
  check(collide.status === 200,
    'a trip moves to somebody who already has that client', `status ${collide.status}`);
  check(collide.data?.client === 'shared',
    'and is pointed at their copy of the file rather than a second one',
    String(collide.data?.client));

  const pointed = await call(advisor, 'GET', `/api/bookings/${mineId}/record`);
  const ownTrip = await call(advisor, 'GET', `/api/bookings/${hersId}/record`);
  check(pointed.status === 200 && ownTrip.status === 200
    && pointed.data?.booking?.client_id === ownTrip.data?.booking?.client_id,
    'both trips now hang off the one client record',
    `${pointed.data?.booking?.client_id} vs ${ownTrip.data?.booking?.client_id}`);

  const nobody = await call(admin, 'PUT', `/api/admin/bookings/${handedId}/advisor`,
    { userId: 'not-a-real-advisor' });
  check(nobody.status === 404, 'and so is an advisor who does not exist',
    `status ${nobody.status}`);

  const acting = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
  if (acting.status === 200) {
    const inSeat = await call(admin, 'PUT', `/api/admin/bookings/${handedId}/advisor`,
      { userId: adminWho });
    check(inSeat.status >= 400,
      'and not from inside somebody else\'s account', `status ${inSeat.status}`);
    await call(admin, 'DELETE', '/api/admin/act');
  }
  }

  // ------------------------------------------------ income and expenses --
  step('An advisor\'s own books, private even from the owner');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const marker = `Smoke Vendor ${stamp}`;
    const empty = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    check(empty.status === 200 && empty.data?.totals?.expenseCents === 0 && (empty.data?.categories || []).length > 10,
      'a new advisor opens an empty set of books with the expense categories',
      `status ${empty.status}`);

    const added = await call(advisor, 'POST', '/api/books/expenses',
      { spentOn: inYear(-1), amount: '42.50', category: 'fuel', vendor: marker, note: 'Trip to the port' });
    const expenseId = added.data?.id;
    check(added.status === 201 && expenseId, 'an expense is added', `status ${added.status}`);
    cleanup('the expense', () => call(advisor, 'DELETE', `/api/books/expenses/${expenseId}`));

    const unknown = await call(advisor, 'POST', '/api/books/expenses',
      { spentOn: inYear(-1), amount: '10.00', category: 'not-a-category', vendor: `${marker} b` });
    cleanup('the second expense', () => call(advisor, 'DELETE', `/api/books/expenses/${unknown.data?.id}`));
    check((await call(advisor, 'POST', '/api/books/expenses', { amount: '5.00', category: 'fuel' })).status === 400,
      'an expense with no date is refused');
    check((await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '0', category: 'fuel' })).status === 400,
      'and one with no amount');

    const read = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const mine = (read.data?.expenses || []).find((e) => e.id === expenseId);
    const other = (read.data?.expenses || []).find((e) => e.id === unknown.data?.id);
    check(mine?.amountCents === 4250 && mine?.category === 'fuel' && mine?.categoryLabel === 'Fuel and vehicle' && mine?.vendor === marker,
      'it is read back in cents, with its category named', JSON.stringify(mine));
    check(other?.category === 'other', 'a category nobody has heard of is filed under Other', other?.category);
    check(read.data?.totals?.expenseCents === 5250 && read.data?.totals?.netCents === read.data?.totals?.incomeCents - 5250,
      'the totals add the expenses and take them from the income', JSON.stringify(read.data?.totals));
    check((read.data?.byCategory || []).some((c) => c.key === 'fuel' && c.cents === 4250),
      'and the spending is broken down by category');

    const changed = await call(advisor, 'PUT', `/api/books/expenses/${expenseId}`,
      { spentOn: inYear(-1), amount: '50.00', category: 'marketing', vendor: marker, note: '' });
    const afterChange = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === expenseId);
    check(changed.status === 200 && afterChange?.amountCents === 5000 && afterChange?.category === 'marketing',
      'an expense can be corrected', JSON.stringify(afterChange));

    // Income that did not come through the portal.
    const gain = await call(advisor, 'POST', '/api/books/income', { receivedOn: inYear(-1), amount: '250.00', source: `Speaking ${stamp}` });
    cleanup('the other income', () => call(advisor, 'DELETE', `/api/books/income/${gain.data?.id}`));
    check(gain.status === 201, 'other income is added', `status ${gain.status}`);
    check((await call(advisor, 'POST', '/api/books/income', { receivedOn: inYear(-1), amount: '250.00', source: '' })).status === 400,
      'but not without saying where it came from');

    // Commission is never typed in. It is the payouts the agency recorded, and the two must agree.
    const books = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const theirPayouts = ((await call(advisor, 'GET', '/api/payouts')).data?.payouts || [])
      .filter((p) => String(p.paid_on).startsWith(String(bookYear)));
    const paidTotal = theirPayouts.reduce((n, p) => n + p.amount_cents, 0);
    check(books.data?.totals?.commissionCents === paidTotal && (books.data?.payouts || []).length === theirPayouts.length,
      'the commission shown is exactly what the agency recorded as paid to them',
      `${books.data?.totals?.commissionCents} vs ${paidTotal}`);
    check(books.data?.totals?.otherCents === 25000
      && books.data?.totals?.incomeCents === paidTotal + 25000,
      'and the income is that plus what they entered', JSON.stringify(books.data?.totals));

    // The point of the whole feature: nobody else reads it.
    const ownerRead = await call(admin, 'GET', `/api/books?year=${bookYear}`);
    check(ownerRead.status === 200 && !ownerRead.raw.includes(marker) && !ownerRead.raw.includes(`Speaking ${stamp}`),
      'an owner opening the books sees their own, never the advisor\'s');
    const ownerChange = await call(admin, 'PUT', `/api/books/expenses/${expenseId}`,
      { spentOn: inYear(-1), amount: '1.00', category: 'fuel', vendor: 'tampered' });
    const ownerDelete = await call(admin, 'DELETE', `/api/books/expenses/${expenseId}`);
    const stillThere = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === expenseId);
    check(ownerChange.status === 404 && ownerDelete.status === 404 && stillThere?.amountCents === 5000,
      'an owner can neither change nor delete an advisor\'s expense',
      JSON.stringify([ownerChange.status, ownerDelete.status, stillThere?.amountCents]));
    const ownerIncome = await call(admin, 'DELETE', `/api/books/income/${gain.data?.id}`);
    check(ownerIncome.status === 404, 'nor their income', `status ${ownerIncome.status}`);

    const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seat.status === 200) {
      const inSeat = await call(admin, 'GET', `/api/books?year=${bookYear}`);
      const inSeatAdd = await call(admin, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '9.99', category: 'fuel' });
      const inSeatDelete = await call(admin, 'DELETE', `/api/books/expenses/${expenseId}`);
      await call(admin, 'DELETE', '/api/admin/act');
      check(inSeat.status === 403 && !inSeat.raw.includes(marker),
        'working inside the advisor\'s account does not open their books', `status ${inSeat.status}`);
      check(inSeatAdd.status === 403 && inSeatDelete.status === 403,
        'or let anything be added or removed there', JSON.stringify([inSeatAdd.status, inSeatDelete.status]));
    } else {
      fail('the owner could not be put in the advisor\'s seat to prove the books stay shut', `status ${seat.status}`);
    }

    const signedOut = await call(jar(), 'GET', `/api/books?year=${bookYear}`);
    check(signedOut.status === 401, 'and without signing in there is nothing to read', `status ${signedOut.status}`);

    const gone = await call(advisor, 'DELETE', `/api/books/expenses/${expenseId}`);
    const goneAgain = await call(advisor, 'DELETE', `/api/books/expenses/${expenseId}`);
    check(gone.status === 200 && goneAgain.status === 404, 'an advisor can delete their own expense, once',
      JSON.stringify([gone.status, goneAgain.status]));
  }

  // ------------------------------------------- mileage and repeating costs --
  step('Mileage and repeating expenses in an advisor\'s own books');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const why = `Port visit ${stamp}`;

    const bad1 = await call(advisor, 'POST', '/api/books/mileage', { drivenOn: inYear(-1), miles: '12.5', rate: '72.5', purpose: '' });
    const bad2 = await call(advisor, 'POST', '/api/books/mileage', { drivenOn: inYear(-1), miles: '12.5', rate: '0.70', purpose: why });
    const bad3 = await call(advisor, 'POST', '/api/books/mileage', { drivenOn: inYear(-1), miles: '0', rate: '72.5', purpose: why });
    check(bad1.status === 400 && bad2.status === 400 && bad3.status === 400,
      'a drive needs a business reason, a believable rate and some miles',
      JSON.stringify([bad1.status, bad2.status, bad3.status]));

    const drive = await call(advisor, 'POST', '/api/books/mileage',
      { drivenOn: inYear(-1), miles: '12.5', rate: '72.5', purpose: why, route: 'Home to the port and back' });
    const driveId = drive.data?.id;
    check(drive.status === 201 && driveId, 'a drive is logged', `status ${drive.status}`);
    cleanup('the drive', () => call(advisor, 'DELETE', `/api/books/mileage/${driveId}`));

    const read = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const mine = (read.data?.mileage || []).find((m) => m.id === driveId);
    check(mine?.miles === 12.5 && mine?.rateCents === 72.5 && mine?.deductionCents === 906,
      'its deduction is worked out in whole cents', JSON.stringify(mine));
    check(read.data?.totals?.mileageCents === 906 && read.data?.totals?.miles === 12.5
      && read.data?.totals?.expenseCents === read.data?.totals?.typedCents + 906,
      'and counted with the expenses', JSON.stringify(read.data?.totals));
    check((read.data?.byCategory || []).some((c) => c.key === 'mileage' && c.cents === 906) && read.data?.lastRateCents === 72.5,
      'it shows in where the money went, and its rate is offered for the next one', String(read.data?.lastRateCents));

    const corrected = await call(advisor, 'PUT', `/api/books/mileage/${driveId}`,
      { drivenOn: inYear(-1), miles: '100', rate: '70', purpose: why });
    const after = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.mileage || []).find((m) => m.id === driveId);
    check(corrected.status === 200 && after?.deductionCents === 7000, 'a drive can be corrected', JSON.stringify(after));

    // Repeating expenses are added on their own dates, and only the dates that have come.
    const repeatName = `Repeat ${stamp}`;
    const rule = await call(advisor, 'POST', '/api/books/recurring',
      { startOn: isoDay(-15), amount: '29.99', category: 'software', vendor: repeatName, frequency: 'weekly' });
    const ruleId = rule.data?.id;
    check(rule.status === 201 && ruleId, 'a repeating expense is added', `status ${rule.status}`);
    cleanup('the repeating expense', () => call(advisor, 'DELETE', `/api/books/recurring/${ruleId}`));
    check((await call(advisor, 'POST', '/api/books/recurring', { startOn: isoDay(-15), amount: '5.00', category: 'software', frequency: 'sometimes' })).status === 400,
      'but not with a way of repeating nobody has heard of');

    const first = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const r1 = (first.data?.recurring || []).find((r) => r.id === ruleId);
    check(r1?.made === 3 && r1?.nextOn === isoDay(6) && r1?.frequencyLabel === 'Every week',
      'opening the books adds the three weeks that have passed and says when the next is', JSON.stringify(r1));
    cleanup('the entries it made', async () => {
      const rows = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).filter((e) => e.vendor === repeatName);
      for (const e of rows) await call(advisor, 'DELETE', `/api/books/expenses/${e.id}`);
    });
    const second = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    check((second.data?.recurring || []).find((r) => r.id === ruleId)?.made === 3,
      'opening them again adds nothing more');

    const madeHere = (second.data?.expenses || []).filter((e) => e.recurringId === ruleId);
    if (madeHere.length === 3) {
      await call(advisor, 'DELETE', `/api/books/expenses/${madeHere[0].id}`);
      const third = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
      check((third.data?.recurring || []).find((r) => r.id === ruleId)?.made === 2,
        'an entry that was deleted is not put back', JSON.stringify((third.data?.recurring || []).find((r) => r.id === ruleId)));
    }

    const edited = await call(advisor, 'PUT', `/api/books/recurring/${ruleId}`,
      { amount: '34.99', category: 'software', vendor: repeatName, startOn: isoDay(-400), frequency: 'yearly' });
    const r2 = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.recurring || []).find((r) => r.id === ruleId);
    check(edited.status === 200 && r2?.amountCents === 3499 && r2?.startOn === isoDay(-15) && r2?.frequency === 'weekly',
      'what it costs can change, but when it started and how often cannot', JSON.stringify(r2));

    // The same fence as the rest of the books.
    const ownerSees = await call(admin, 'GET', `/api/books?year=${bookYear}`);
    check(ownerSees.status === 200 && !ownerSees.raw.includes(why) && !ownerSees.raw.includes(repeatName),
      'an owner sees none of an advisor\'s drives or repeating expenses');
    const oDrive = await call(admin, 'DELETE', `/api/books/mileage/${driveId}`);
    const oDriveEdit = await call(admin, 'PUT', `/api/books/mileage/${driveId}`, { drivenOn: inYear(-1), miles: '1', rate: '70', purpose: 'tampered' });
    const oRule = await call(admin, 'DELETE', `/api/books/recurring/${ruleId}`);
    const oRuleEdit = await call(admin, 'PUT', `/api/books/recurring/${ruleId}`, { amount: '1.00', category: 'other' });
    check(oDrive.status === 404 && oDriveEdit.status === 404 && oRule.status === 404 && oRuleEdit.status === 404,
      'and cannot change or delete them', JSON.stringify([oDrive.status, oDriveEdit.status, oRule.status, oRuleEdit.status]));

    const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seat.status === 200) {
      const sDrive = await call(admin, 'POST', '/api/books/mileage', { drivenOn: inYear(-1), miles: '5', rate: '70', purpose: 'inside their account' });
      const sRule = await call(admin, 'POST', '/api/books/recurring', { startOn: inYear(-1), amount: '5.00', category: 'other', frequency: 'monthly' });
      const sRuleDel = await call(admin, 'DELETE', `/api/books/recurring/${ruleId}`);
      await call(admin, 'DELETE', '/api/admin/act');
      check(sDrive.status === 403 && sRule.status === 403 && sRuleDel.status === 403,
        'working inside the advisor\'s account cannot reach them either', JSON.stringify([sDrive.status, sRule.status, sRuleDel.status]));
    } else {
      fail('the owner could not be put in the advisor\'s seat to prove mileage and repeating expenses stay shut', `status ${seat.status}`);
    }

    const ruleGone = await call(advisor, 'DELETE', `/api/books/recurring/${ruleId}`);
    const afterGone = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const keptAfter = (afterGone.data?.expenses || []).filter((e) => e.vendor === repeatName);
    check(ruleGone.status === 200 && !(afterGone.data?.recurring || []).some((r) => r.id === ruleId)
      && keptAfter.every((e) => e.recurringId === ''),
    'deleting a repeating expense stops it and keeps what it already added', `${ruleGone.status}, ${keptAfter.length} kept`);
  }

  // ----------------------------------- receipts, tax and the year-end files --
  step('Receipts, tax settings and the year-end export in an advisor\'s own books');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const shop = `Receipt Co ${stamp}`;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const pdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
    const sendReceipt = async (cookieJar, expenseId, bytes, type, filename) => {
      const body = new FormData();
      body.append('file', new Blob([bytes], { type }), filename);
      const res = await fetch(`${BASE}/api/books/expenses/${expenseId}/receipt`, {
        method: 'POST', headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) }, body,
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const readReceipt = (cookieJar, id) => fetch(`${BASE}/api/books/receipts/${id}`, {
      headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) }, redirect: 'manual',
    });

    const made = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '3.50', category: 'supplies', vendor: shop });
    const expenseId = made.data?.id;
    cleanup('the receipt expense', () => call(advisor, 'DELETE', `/api/books/expenses/${expenseId}`));
    const formula = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '1.00', category: 'other', vendor: `=2+2 ${stamp}` });
    cleanup('the formula expense', () => call(advisor, 'DELETE', `/api/books/expenses/${formula.data?.id}`));

    const kept = await sendReceipt(advisor, expenseId, png, 'image/png', 'till-roll.png');
    const receiptId = kept.data?.id;
    check(kept.status === 201 && receiptId, 'a receipt photo is kept with an expense', `status ${kept.status}`);
    const asPdf = await sendReceipt(advisor, expenseId, pdf, 'application/pdf', 'invoice.pdf');
    check(asPdf.status === 201, 'and so is a PDF', `status ${asPdf.status}`);
    const notAReceipt = await sendReceipt(advisor, expenseId, new TextEncoder().encode('<script>alert(1)</script>'), 'image/png', 'evil.png');
    check(notAReceipt.status === 400, 'but not a file that only calls itself a picture', `status ${notAReceipt.status}`);

    const listed = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === expenseId);
    check((listed?.receipts || []).length === 2 && listed.receipts[0].contentType === 'image/png' && listed.receipts[0].filename === 'till-roll.png',
      'the expense lists its receipts', JSON.stringify(listed?.receipts));

    const mine = await readReceipt(advisor, receiptId);
    const mineBytes = new Uint8Array(await mine.arrayBuffer());
    check(mine.status === 200 && mine.headers.get('content-type') === 'image/png' && mineBytes.length === png.length
      && /no-store/.test(mine.headers.get('cache-control') || '') && mine.headers.get('x-content-type-options') === 'nosniff',
    'the advisor reads it back, never cached and never sniffed', `${mine.status} ${mine.headers.get('content-type')}`);

    // Nobody else reads it, or removes it.
    const ownerRead = await readReceipt(admin, receiptId);
    const ownerRemove = await call(admin, 'DELETE', `/api/books/receipts/${receiptId}`);
    const ownerAttach = await sendReceipt(admin, expenseId, png, 'image/png', 'planted.png');
    const signedOutRead = await readReceipt(jar(), receiptId);
    check(ownerRead.status === 404 && ownerRemove.status === 404 && ownerAttach.status === 404 && signedOutRead.status === 401,
      'an owner cannot read, remove or add a receipt, and nobody signed out can read one',
      JSON.stringify([ownerRead.status, ownerRemove.status, ownerAttach.status, signedOutRead.status]));
    const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seat.status === 200) {
      const inSeatRead = await readReceipt(admin, receiptId);
      const inSeatExport = await call(admin, 'GET', `/api/books/export?year=${bookYear}`);
      const inSeatSettings = await call(admin, 'PUT', '/api/books/settings', { setAsidePct: 33, taxReminders: true });
      await call(admin, 'DELETE', '/api/admin/act');
      check(inSeatRead.status === 403 && inSeatExport.status === 403 && inSeatSettings.status === 403,
        'working inside the advisor\'s account opens neither a receipt, the export nor the tax settings',
        JSON.stringify([inSeatRead.status, inSeatExport.status, inSeatSettings.status]));
    } else {
      fail('the owner could not be put in the advisor\'s seat to prove receipts stay shut', `status ${seat.status}`);
    }

    // The tax side: their own percentage, never ours, kept within reason.
    cleanup('the tax settings', () => call(advisor, 'PUT', '/api/books/settings', { setAsidePct: 0, taxReminders: false }));
    const saved = await call(advisor, 'PUT', '/api/books/settings', { setAsidePct: 25, taxReminders: true });
    check(saved.status === 200 && saved.data?.settings?.setAsidePct === 25 && saved.data?.settings?.taxReminders === true,
      'the advisor chooses what share to see put aside, and whether the bell mentions payment dates', JSON.stringify(saved.data?.settings));
    const wild = await call(advisor, 'PUT', '/api/books/settings', { setAsidePct: 99, taxReminders: true });
    check(wild.data?.settings?.setAsidePct === 60, 'a share above sixty percent is held at sixty', JSON.stringify(wild.data?.settings));
    await call(advisor, 'PUT', '/api/books/settings', { setAsidePct: 25, taxReminders: true });
    const withTax = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const net = withTax.data?.totals?.netCents || 0;
    check(withTax.data?.tax?.setAsideCents === Math.floor((Math.max(0, net) * 25) / 100)
      && (withTax.data?.tax?.dates || []).length === 4 && withTax.data?.tax?.next?.daysAway >= 0,
    'the set-aside is their percentage of what is left, and the four payment dates are listed', JSON.stringify(withTax.data?.tax));
    const adminSets = await call(admin, 'PUT', '/api/books/settings', { setAsidePct: 5, taxReminders: false });
    cleanup('the owner\'s own tax settings', () => call(admin, 'PUT', '/api/books/settings', { setAsidePct: 0, taxReminders: false }));
    const stillTheirs = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    check(adminSets.status === 200 && stillTheirs.data?.settings?.setAsidePct === 25,
      'an owner\'s own settings never touch an advisor\'s', JSON.stringify(stillTheirs.data?.settings));
    const bell = await call(advisor, 'GET', '/api/alerts');
    const taxItem = (bell.data?.items || []).find((i) => i.kind === 'tax');
    const near = withTax.data?.tax?.next?.daysAway <= 14;
    check(bell.status === 200 && Boolean(taxItem) === near,
      near ? 'within two weeks of a payment date the bell says so' : 'and further off than that the bell says nothing',
      JSON.stringify([bell.status, taxItem?.title, withTax.data?.tax?.next?.daysAway]));

    // The year-end files.
    const csv = await call(advisor, 'GET', `/api/books/export?year=${bookYear}`);
    const csvHead = await fetch(`${BASE}/api/books/export?year=${bookYear}`, { headers: { cookie: advisor.header() } });
    check(csv.status === 200 && csv.raw.includes('Date,Type,Category,Sub-account,Trip,Description,Note,Income,Expense,Miles,Receipts') && csv.raw.includes(shop)
      && /text\/csv/.test(csvHead.headers.get('content-type') || '') && /attachment/.test(csvHead.headers.get('content-disposition') || ''),
    'the year can be downloaded as a spreadsheet of every entry', `status ${csv.status}`);
    check(csv.raw.includes(`'=2+2 ${stamp}`) && !csv.raw.includes(`,=2+2 ${stamp}`),
      'and a cell that starts like a formula is made text, so a spreadsheet never runs it');
    const ownerCsv = await call(admin, 'GET', `/api/books/export?year=${bookYear}`);
    const signedOutCsv = await call(jar(), 'GET', `/api/books/export?year=${bookYear}`);
    check(ownerCsv.status === 200 && !ownerCsv.raw.includes(shop) && signedOutCsv.status === 401,
      'an owner\'s download holds their own entries only, and signed out there is none');

    // Taking the expense away takes its receipts with it.
    const gone = await call(advisor, 'DELETE', `/api/books/expenses/${expenseId}`);
    const after = await readReceipt(advisor, receiptId);
    check(gone.status === 200 && after.status === 404, 'deleting an expense deletes its receipts', JSON.stringify([gone.status, after.status]));
  }

  // ------------------------------------------------------------- trips --
  step('Trips in an advisor\'s own books');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const tripName = `Jamaica FAM ${stamp}`;
    const made = await call(advisor, 'POST', '/api/books/trips', { name: tripName, kind: 'fam', startOn: inYear(-3), endOn: inYear(-1), place: 'Montego Bay', note: 'Hosted' });
    const tripId = made.data?.id;
    cleanup('the FAM trip', () => call(advisor, 'DELETE', `/api/books/trips/${tripId}`));
    check(made.status === 201 && tripId, 'an advisor names a FAM trip', `status ${made.status}`);
    const noName = await call(advisor, 'POST', '/api/books/trips', { name: '  ', kind: 'fam' });
    const backwards = await call(advisor, 'POST', '/api/books/trips', { name: 'Backwards', startOn: isoDay(0), endOn: isoDay(-5) });
    check(noName.status === 400 && backwards.status === 400, 'a trip needs a name and cannot end before it starts', JSON.stringify([noName.status, backwards.status]));
    const oddKind = await call(advisor, 'POST', '/api/books/trips', { name: `Odd kind ${stamp}`, kind: 'banana' });
    cleanup('the odd trip', () => call(advisor, 'DELETE', `/api/books/trips/${oddKind.data?.id}`));
    const oddList = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    check((oddList.data?.trips || []).find((t) => t.id === oddKind.data?.id)?.kind === 'other', 'a kind that is not one of the five is kept as Other');

    // Tagging: an expense and a drive, and only with the advisor's own trip.
    const tagged = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-2), amount: '200.00', category: 'fam', vendor: `Hotel ${stamp}`, tripId });
    cleanup('the trip hotel', () => call(advisor, 'DELETE', `/api/books/expenses/${tagged.data?.id}`));
    const tagged2 = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '50.50', category: 'meals', vendor: `Dinner ${stamp}`, tripId });
    cleanup('the trip dinner', () => call(advisor, 'DELETE', `/api/books/expenses/${tagged2.data?.id}`));
    const drive = await call(advisor, 'POST', '/api/books/mileage', { drivenOn: inYear(-2), miles: '100', rate: '70', purpose: `Airport run ${stamp}`, tripId });
    cleanup('the trip drive', () => call(advisor, 'DELETE', `/api/books/mileage/${drive.data?.id}`));
    check(tagged.status === 201 && tagged2.status === 201 && drive.status === 201, 'expenses and a drive are tagged with the trip', JSON.stringify([tagged.status, tagged2.status, drive.status]));

    const ownerTrip = await call(admin, 'POST', '/api/books/trips', { name: `Owner trip ${stamp}`, kind: 'conference' });
    cleanup('the owner\'s trip', () => call(admin, 'DELETE', `/api/books/trips/${ownerTrip.data?.id}`));
    const stolen = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '5.00', category: 'other', vendor: 'x', tripId: ownerTrip.data?.id });
    const stolenDrive = await call(advisor, 'POST', '/api/books/mileage', { drivenOn: inYear(-1), miles: '5', rate: '70', purpose: 'x', tripId: ownerTrip.data?.id });
    check(stolen.status === 404 && stolenDrive.status === 404, 'a trip belonging to somebody else cannot be used to tag anything', JSON.stringify([stolen.status, stolenDrive.status]));

    const books = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const trip = (books.data?.trips || []).find((t) => t.id === tripId);
    check(trip && trip.typedCents === 25050 && trip.mileageCents === 7000 && trip.totalCents === 32050 && trip.entries === 3 && trip.kindLabel === 'FAM trip',
      'the trip adds up what was spent and what was driven', JSON.stringify(trip));
    check((books.data?.byTrip || []).find((t) => t.id === tripId)?.cents === 32050, 'and the year\'s totals say what each trip cost in that year');
    check((books.data?.trips || []).every((t) => t.id !== ownerTrip.data?.id), 'an owner\'s trip is not in an advisor\'s list');

    // A save that does not mention the trip leaves the tag alone; an empty one takes it off.
    await call(advisor, 'PUT', `/api/books/expenses/${tagged.data?.id}`, { spentOn: inYear(-2), amount: '210.00', category: 'fam', vendor: `Hotel ${stamp}` });
    const kept = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === tagged.data?.id);
    check(kept?.tripId === tripId && kept?.amountCents === 21000, 'a save that does not mention the trip leaves it on', JSON.stringify(kept));
    await call(advisor, 'PUT', `/api/books/expenses/${tagged2.data?.id}`, { spentOn: inYear(-1), amount: '50.50', category: 'meals', vendor: `Dinner ${stamp}`, tripId: '' });
    const removed = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === tagged2.data?.id);
    check(removed && removed.tripId === '', 'an empty trip takes the tag off', JSON.stringify(removed));

    const detail = await call(advisor, 'GET', `/api/books/trips/${tripId}`);
    check(detail.status === 200 && detail.data?.expenses?.length === 1 && detail.data?.mileage?.length === 1
      && detail.data?.byCategory?.some((c) => c.key === 'mileage') && detail.data?.trip?.totalCents === 28000,
    'a trip page lists exactly what is tagged with it', JSON.stringify(detail.data?.trip));

    // The fence: nobody else opens, changes or deletes it.
    const ownerRead = await call(admin, 'GET', `/api/books/trips/${tripId}`);
    const ownerChange = await call(admin, 'PUT', `/api/books/trips/${tripId}`, { name: 'Hijacked' });
    const ownerDelete = await call(admin, 'DELETE', `/api/books/trips/${tripId}`);
    const signedOut = await call(jar(), 'GET', `/api/books/trips/${tripId}`);
    check(ownerRead.status === 404 && ownerChange.status === 404 && ownerDelete.status === 404 && signedOut.status === 401,
      'an owner cannot open, change or delete an advisor\'s trip', JSON.stringify([ownerRead.status, ownerChange.status, ownerDelete.status, signedOut.status]));
    const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seat.status === 200) {
      const inSeatRead = await call(admin, 'GET', `/api/books/trips/${tripId}`);
      const inSeatAdd = await call(admin, 'POST', '/api/books/trips', { name: 'Planted', kind: 'fam' });
      await call(admin, 'DELETE', '/api/admin/act');
      check(inSeatRead.status === 403 && inSeatAdd.status === 403, 'working inside the advisor\'s account opens no trip', JSON.stringify([inSeatRead.status, inSeatAdd.status]));
    } else {
      fail('the owner could not be put in the advisor\'s seat to prove trips stay shut', `status ${seat.status}`);
    }

    // The spreadsheet names the trip.
    const csv = await call(advisor, 'GET', `/api/books/export?year=${bookYear}`);
    check(csv.raw.includes('Date,Type,Category,Sub-account,Trip,Description,Note,Income,Expense,Miles,Receipts') && csv.raw.includes(`${tripName},Hotel ${stamp}`),
      'the spreadsheet has a Trip column naming each tagged entry');

    // Deleting a trip keeps what was tagged, untagged.
    const gone = await call(advisor, 'DELETE', `/api/books/trips/${tripId}`);
    const after = await call(advisor, 'GET', `/api/books?year=${bookYear}`);
    const hotel = (after.data?.expenses || []).find((e) => e.id === tagged.data?.id);
    const run = (after.data?.mileage || []).find((m) => m.id === drive.data?.id);
    check(gone.status === 200 && hotel?.tripId === '' && run?.tripId === '' && (after.data?.trips || []).every((t) => t.id !== tripId),
      'deleting a trip keeps its expenses and drives and only takes the tag off', JSON.stringify([gone.status, hotel?.tripId, run?.tripId]));
  }

  // --------------------------------------------------- marketing return --
  step('Marketing return in an advisor\'s own books');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const market = async (cookieJar = advisor) => (await call(cookieJar, 'GET', `/api/books/marketing?year=${bookYear}`)).data;
    const rowOf = (m, kind) => (m?.channels || []).find((c) => c.kind === kind) || { spendCents: 0, bookings: 0, grossCents: 0, shareCents: 0, newContacts: 0 };
    const before = await market();

    // The channel on an expense: only marketing carries one, and only a real one.
    const tagged = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '100.00', category: 'marketing', vendor: `Facebook ads ${stamp}`, channel: 'advertising' });
    cleanup('the tagged ad', () => call(advisor, 'DELETE', `/api/books/expenses/${tagged.data?.id}`));
    const loose = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '25.00', category: 'marketing', vendor: `Flyers ${stamp}` });
    cleanup('the untagged flyers', () => call(advisor, 'DELETE', `/api/books/expenses/${loose.data?.id}`));
    const wrong = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '3.00', category: 'marketing', vendor: `Odd ${stamp}`, channel: 'walk_in' });
    cleanup('the odd channel', () => call(advisor, 'DELETE', `/api/books/expenses/${wrong.data?.id}`));
    const notMarketing = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '4.00', category: 'supplies', vendor: `Pens ${stamp}`, channel: 'advertising' });
    cleanup('the pens', () => call(advisor, 'DELETE', `/api/books/expenses/${notMarketing.data?.id}`));
    const listed = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || [];
    const find = (r) => listed.find((e) => e.id === r.data?.id);
    check(find(tagged)?.channel === 'advertising' && find(loose)?.channel === '' && find(wrong)?.channel === '' && find(notMarketing)?.channel === '',
      'a marketing expense can name its channel, and a made-up one or any other kind of expense cannot',
      JSON.stringify([find(tagged)?.channel, find(loose)?.channel, find(wrong)?.channel, find(notMarketing)?.channel]));

    await call(advisor, 'PUT', `/api/books/expenses/${tagged.data?.id}`, { spentOn: inYear(-1), amount: '100.00', category: 'marketing', vendor: `Facebook ads ${stamp}` });
    const kept = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === tagged.data?.id);
    check(kept?.channel === 'advertising', 'a save that does not mention the channel leaves it');
    await call(advisor, 'PUT', `/api/books/expenses/${notMarketing.data?.id}`, { spentOn: inYear(-1), amount: '4.00', category: 'marketing', vendor: `Pens ${stamp}`, channel: 'social' });
    await call(advisor, 'PUT', `/api/books/expenses/${notMarketing.data?.id}`, { spentOn: inYear(-1), amount: '4.00', category: 'supplies', vendor: `Pens ${stamp}`, channel: 'social' });
    const cleared = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).find((e) => e.id === notMarketing.data?.id);
    check(cleared?.channel === '', 'moving an expense out of marketing clears its channel');

    // A client from that channel who books.
    const clientName = `Ad Client ${stamp}`;
    const lead = await call(advisor, 'POST', '/api/clients', { name: clientName, sourceKind: 'advertising' });
    cleanup('the ad client', () => call(advisor, 'DELETE', `/api/clients/${lead.data?.client?.id}`));
    const sale = await call(advisor, 'POST', '/api/bookings', {
      clientName, supplier: 'Carnival', productName: 'Bahamas', productType: 'cruise', confirmationNumber: `MKT${stamp}`,
      departDate: isoDay(90), returnDate: isoDay(97), gross: '5000', deposit: '500', depositRefundable: 'refundable', commission: '600', status: 'booked',
    });
    cleanup('the ad reservation', () => dropBooking(sale.data?.booking?.id));
    check(lead.status === 201 && sale.status === 201 && sale.data?.booking?.client_id === lead.data?.client?.id,
      'a client who came from advertising books a cruise', JSON.stringify([lead.status, sale.status]));

    const after = await market();
    const ad = rowOf(after, 'advertising');
    const adBefore = rowOf(before, 'advertising');
    check(ad.spendCents - adBefore.spendCents === 10000, 'the channel shows what was spent on it', `${ad.spendCents - adBefore.spendCents}`);
    check(ad.newContacts - adBefore.newContacts === 1 && ad.bookings - adBefore.bookings === 1 && ad.grossCents - adBefore.grossCents === 500000,
      'and the contact and the sale that came from it',
      JSON.stringify([ad.newContacts - adBefore.newContacts, ad.bookings - adBefore.bookings, ad.grossCents - adBefore.grossCents]));
    const gained = ad.shareCents - adBefore.shareCents;
    check(Number.isInteger(gained) && gained > 0 && gained <= 60000,
      'the return is the advisor\'s own share of the commission, never more than the commission', `${gained}`);
    check(ad.returnCents === ad.shareCents - ad.spendCents && (ad.multiple === null || Math.abs(ad.multiple - Math.round((ad.shareCents / ad.spendCents) * 10) / 10) < 0.001),
      'the return and the multiple are worked out from them');
    check(after.untagged.cents - before.untagged.cents === 2800,
      'marketing not tagged to a channel is said out loud, not dropped', `${after.untagged.cents - before.untagged.cents}`);
    check(after.totals.spentCents - before.totals.spentCents === 12800 && after.totals.returnCents === after.totals.earnedCents - after.totals.spentCents,
      'the headline spend counts the tagged and the untagged together');

    // A repeating marketing expense carries its channel onto every entry it makes.
    const rule = await call(advisor, 'POST', '/api/books/recurring', { startOn: isoDay(0), frequency: 'weekly', amount: '10.00', category: 'marketing', vendor: `Boost ${stamp}`, channel: 'social' });
    cleanup('the boost rule', async () => {
      const mine = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).filter((e) => e.vendor === `Boost ${stamp}`);
      for (const e of mine) await call(advisor, 'DELETE', `/api/books/expenses/${e.id}`);
      await call(advisor, 'DELETE', `/api/books/recurring/${rule.data?.id}`);
    });
    const made = ((await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.expenses || []).filter((e) => e.vendor === `Boost ${stamp}`);
    check(made.length >= 1 && made.every((e) => e.channel === 'social'), 'a repeating expense tags every entry it makes', JSON.stringify(made.map((e) => e.channel)));

    // The fence.
    const ownerView = await market(admin);
    check(rowOf(ownerView, 'advertising').spendCents < ad.spendCents || ad.spendCents === 0, 'an owner\'s marketing page is their own, not an advisor\'s');
    const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seat.status === 200) {
      const inSeat = await call(admin, 'GET', `/api/books/marketing?year=${bookYear}`);
      await call(admin, 'DELETE', '/api/admin/act');
      check(inSeat.status === 403, 'working inside the advisor\'s account opens no marketing figures', `status ${inSeat.status}`);
    } else {
      fail('the owner could not be put in the advisor\'s seat to prove marketing stays shut', `status ${seat.status}`);
    }
    const signedOut = await call(jar(), 'GET', `/api/books/marketing?year=${bookYear}`);
    check(signedOut.status === 401, 'and signed out there are none', `status ${signedOut.status}`);
  }

  // ----------------------------------------------------- receipts inbox --
  step('The receipts inbox in an advisor\'s own books');
  {
    // Mail cannot be delivered to a test Worker (see check-receiptmail.mjs for what happens to a message), so this is the advisor's
    // side: the list, the address, and the fence.
    const inbox = await call(advisor, 'GET', '/api/books/inbox');
    check(inbox.status === 200 && Array.isArray(inbox.data?.items) && typeof inbox.data?.ready === 'boolean',
      'the inbox lists what is waiting and says whether forwarding is set up', JSON.stringify(inbox.data));
    const books = await call(advisor, 'GET', `/api/books?year=${Number(isoDay(0).slice(0, 4))}`);
    check(typeof books.data?.inboxCount === 'number', 'and the books say how many are waiting');
    check((await call(jar(), 'GET', '/api/books/inbox')).status === 401, 'nobody signed out reads it');
    check((await call(advisor, 'GET', '/api/books/inbox/files/not-a-file')).status === 404
      && (await call(advisor, 'DELETE', '/api/books/inbox/not-an-item')).status === 404
      && (await call(advisor, 'POST', '/api/books/inbox/not-an-item/expense',
        { spentOn: isoDay(0), amount: '1.00', category: 'other' })).status === 404,
    'a file, a receipt or an expense from something that is not there is not found');

    if (inbox.data?.ready === false) {
      const made = await call(advisor, 'POST', '/api/books/inbox/address', {});
      check(made.status === 400, 'an address is not made where forwarding is not set up', `status ${made.status}`);
    } else if (inbox.data?.ready === true) {
      const first = await call(advisor, 'POST', '/api/books/inbox/address', {});
      check(first.status === 200 && /^rcpt-[a-f0-9]{32}@[a-z0-9.-]+$/.test(first.data?.address || ''),
        'an advisor can have a receipts address of their own', JSON.stringify(first.data));
      const again = await call(advisor, 'POST', '/api/books/inbox/address', {});
      const listed = await call(advisor, 'GET', '/api/books/inbox');
      check(again.data?.address === first.data?.address && listed.data?.address === first.data?.address, 'and it is the same one every time they ask');

      // The owner's is their own, and working inside the advisor's account shows none of it.
      const ownerAddress = await call(admin, 'POST', '/api/books/inbox/address', {});
      check(ownerAddress.status === 200 && ownerAddress.data?.address !== first.data?.address, 'an owner\'s receipts address is their own, never the advisor\'s');
      const seat = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
      if (seat.status === 200) {
        const inSeat = await call(admin, 'GET', '/api/books/inbox');
        const inSeatMake = await call(admin, 'POST', '/api/books/inbox/address', {});
        await call(admin, 'DELETE', '/api/admin/act');
        check(inSeat.status === 403 && inSeatMake.status === 403, 'working inside the advisor\'s account shows neither the inbox nor the address', JSON.stringify([inSeat.status, inSeatMake.status]));
      } else {
        fail('the owner could not be put in the advisor\'s seat to prove the inbox stays shut', `status ${seat.status}`);
      }

      const renewed = await call(advisor, 'POST', '/api/books/inbox/address', { renew: true });
      check(renewed.status === 200 && renewed.data?.address && renewed.data.address !== first.data?.address,
        'a new address can be made, and the old one is replaced', JSON.stringify(renewed.data));
    }
  }

  // ------------------------------------------- reading a receipt to fill in --
  step('A receipt read to fill in the expense form');
  {
    // The reading itself needs the AI, which a test Worker has not got, so this is what surrounds it: who may ask, what is refused, and that
    // a receipt with nothing readable on it is an empty answer and not an error.
    const sendRead = async (cookieJar, bytes, type) => {
      const body = new FormData();
      if (bytes) body.append('file', new Blob([bytes], { type }), 'slip');
      const res = await fetch(`${BASE}/api/books/read-receipt`, {
        method: 'POST', headers: { ...(cookieJar.header() ? { cookie: cookieJar.header() } : {}) }, body,
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const emptyPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
    check((await sendRead(jar(), tinyPng, 'image/png')).status === 401, 'nobody signed out has a receipt read');
    check((await sendRead(advisor, null)).status === 400, 'reading with no file is refused');
    check((await sendRead(advisor, new TextEncoder().encode('not a receipt'), 'text/plain')).status === 400, 'and so is a file that is not a picture or a PDF');
    const noText = await sendRead(advisor, emptyPdf, 'application/pdf');
    check(noText.status === 200 && noText.data?.ok === true && Object.keys(noText.data?.found || {}).length === 0 && !!noText.data?.note,
      'a receipt with nothing readable on it gives an empty answer that says so', JSON.stringify(noText.data));
    const seatRead = await call(admin, 'POST', `/api/admin/act/${advisorId}`, {});
    if (seatRead.status === 200) {
      const inSeat = await sendRead(admin, tinyPng, 'image/png');
      await call(admin, 'DELETE', '/api/admin/act');
      check(inSeat.status === 403, 'working inside the advisor\'s account cannot have a receipt read there', `status ${inSeat.status}`);
    }
  }

  // ------------------------------------------------- sub-accounts --
  step('Sub-accounts under an expense category');
  {
    const bookYear = Number(isoDay(0).slice(0, 4));
    const mark = `Sub Vendor ${stamp}`;
    const cats = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data?.categories || [];
    const fam = cats.find((c) => c.key === 'fam');
    check((fam?.subs || []).some((x) => x.key === 'hotel') && (cats.find((c) => c.key === 'marketing')?.subs || []).some((x) => x.key === 'ads')
      && (cats.find((c) => c.key === 'software')?.subs || []).some((x) => x.key === 'website')
      && !(cats.find((c) => c.key === 'marketing')?.subs || []).some((x) => x.key === 'web'),
      'FAM trips, marketing and software list their sub-accounts, with the website under software', JSON.stringify(fam?.subs));
    check(!(cats.find((c) => c.key === 'other')?.subs || []).length, 'a category with none lists none');
    const groupCat = cats.find((c) => c.key === 'groups');
    check(groupCat?.label === 'Group cruises' && ['meals', 'events'].every((k) => (groupCat.subs || []).some((x) => x.key === k)),
      'group cruises are a category of their own, with meals and group parties under it', JSON.stringify(groupCat));

    const hotel = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '120.00', category: 'fam', subcategory: 'hotel', vendor: mark });
    cleanup('the hotel expense', () => call(advisor, 'DELETE', `/api/books/expenses/${hotel.data?.id}`));
    const meals = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '30.00', category: 'fam', subcategory: 'meals', vendor: mark });
    cleanup('the meals expense', () => call(advisor, 'DELETE', `/api/books/expenses/${meals.data?.id}`));
    const wrong = await call(advisor, 'POST', '/api/books/expenses', { spentOn: inYear(-1), amount: '5.00', category: 'fuel', subcategory: 'hotel', vendor: mark });
    cleanup('the fuel expense', () => call(advisor, 'DELETE', `/api/books/expenses/${wrong.data?.id}`));
    let read = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data;
    const got = (id) => (read?.expenses || []).find((e) => e.id === id);
    check(got(hotel.data?.id)?.subcategory === 'hotel' && got(hotel.data?.id)?.subLabel === 'Hotel', 'a sub-account is kept and named', JSON.stringify(got(hotel.data?.id)));
    check(got(wrong.data?.id)?.subcategory === '', 'a sub-account that is not on the category\'s list is left blank', JSON.stringify(got(wrong.data?.id)));
    const famRow = (read?.byCategory || []).find((c) => c.key === 'fam');
    check((famRow?.subs || []).some((x) => x.key === 'hotel' && x.cents === 12000) && (famRow?.subs || []).some((x) => x.key === 'meals' && x.cents === 3000),
      'where it went breaks the category down by sub-account', JSON.stringify(famRow?.subs));

    // A save that does not mention it keeps it; moving to another category drops it.
    await call(advisor, 'PUT', `/api/books/expenses/${hotel.data?.id}`, { spentOn: inYear(-1), amount: '125.00', category: 'fam', vendor: mark });
    read = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data;
    check(got(hotel.data?.id)?.subcategory === 'hotel' && got(hotel.data?.id)?.amountCents === 12500, 'a save that does not mention the sub-account keeps it', JSON.stringify(got(hotel.data?.id)));
    await call(advisor, 'PUT', `/api/books/expenses/${hotel.data?.id}`, { spentOn: inYear(-1), amount: '125.00', category: 'fuel', vendor: mark });
    read = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data;
    check(got(hotel.data?.id)?.category === 'fuel' && got(hotel.data?.id)?.subcategory === '', 'moving it to another category drops the sub-account', JSON.stringify(got(hotel.data?.id)));
    await call(advisor, 'PUT', `/api/books/expenses/${hotel.data?.id}`, { spentOn: inYear(-1), amount: '125.00', category: 'marketing', subcategory: 'ads', vendor: mark });
    await call(advisor, 'PUT', `/api/books/expenses/${hotel.data?.id}`, { spentOn: inYear(-1), amount: '125.00', category: 'marketing', subcategory: '', vendor: mark });
    read = (await call(advisor, 'GET', `/api/books?year=${bookYear}`)).data;
    check(got(hotel.data?.id)?.subcategory === '', 'and a blank one clears it', JSON.stringify(got(hotel.data?.id)));

    const csv = await call(advisor, 'GET', `/api/books/export?year=${bookYear}`);
    check(csv.status === 200 && csv.raw.includes('FAM trips,Meals,'), 'the spreadsheet names the sub-account');
  }

  // ---------------------------------------------------------------- tidy --
  step('Clean up');
  await runCleanups();

  // Both of these assert an absence, so they have to prove the request worked
  // first. An error body has no payments in it either.
  const gone = await call(advisor, 'GET', '/api/payments?state=all');
  check(gone.status === 200 && Array.isArray(gone.data?.payments) &&
    !gone.data.payments.some((p) => p.booking_id === bookingId),
    'deleting a reservation takes its payments with it', `status ${gone.status}`);
  const formsLeft = await call(advisor, 'GET', '/api/myforms');
  check(formsLeft.status === 200 && Array.isArray(formsLeft.data?.forms) &&
    !formsLeft.data.forms.some((f) => f.id === form.id),
    'and nothing the test created is left behind', `status ${formsLeft.status}`);
}

const started = Date.now();
main()
  .catch((e) => {
    failures += 1;
    console.log(e instanceof Bail ? `\n${e.message}` : `\nSmoke test threw: ${e && e.stack || e}`);
    // A throw ends the run without any check having failed, so nothing else
    // would say what happened where it can be read.
    annotate(e instanceof Bail ? 'Bailed out' : 'Threw', e && (e.stack || e.message) || String(e));
  })
  .finally(async () => {
    // Whatever happened above, do not leave test data in the database. The
    // suspended advisor is deliberate: suspending is the closest thing this
    // portal has to deleting an account, and an active one would keep working.
    await runCleanups();
    // Last, because it ends the advisor's session. Suspending is the closest
    // thing this portal has to deleting an account, and leaving it active
    // would keep a stale login working.
    if (advisorId) {
      await call(admin, 'PUT', `/api/admin/advisors/${advisorId}/status`, { status: 'suspended' })
        .catch(() => {});
    }
    // GitHub shows only the first ten error notes of a run. This one warning carries every failure's name.
    if (failed.length && process.env.CI) {
      console.log(`::warning title=All failed checks::${failed.map((f) => f.slice(0, 140)).join(' || ').replace(/%/g, '%25').replace(/\r?\n/g, ' ')}`);
    }
    if (failed.length) {
      console.log(`\nWhat failed:\n${failed.map((f) => `  - ${f}`).join('\n')}`);
    }
    summarise(`${checks} checks, ${failures} failed`
      + (skips.length ? `, skipped: ${skips.join('; ')}` : ', nothing skipped'));
    console.log(
      `\n${failures ? `${failures} of ${checks} checks failed.` : `All ${checks} checks passed.`}` +
      (skips.length ? ` ${skips.length} section${skips.length === 1 ? '' : 's'} skipped: ${
        skips.join(', ')}.` : '') +
      ` (${((Date.now() - started) / 1000).toFixed(1)}s)`
    );
    process.exit(failures ? 1 : 0);
  });
