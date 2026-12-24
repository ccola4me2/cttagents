// The page a client can open.
//
// Everything this portal knows about a trip stopped at the advisor's screen.
// The client got a PDF in an email and, three weeks later, asked what they had
// paid and when the balance was due, because the answer was in an inbox rather
// than anywhere they could look. This is that answer, on a link.
//
// Read only, deliberately, and there is nothing to pay here even in principle:
// the client pays the supplier, and the money never passes through the agency.
// The schedule on this page is a record of what the supplier is owed and when,
// not an invoice from the advisor. Saying that plainly matters, because a page
// that lists amounts and due dates without saying who they are paid to reads
// like a bill from whoever's name is at the top.
//
// A client can see what is booked, what is paid, what is due and which options
// were offered; they cannot accept or change anything. What they can do is say
// something, which lands as a message on the reservation and an email to the
// advisor, because "tell me" only works if telling you is easier than not
// bothering.
//
// Three things it must never show, and the reason each is easy to leak:
//   - Commission. It sits on the booking, on every pricing line, and on the
//     agent confirmation PDF the importer reads.
//   - The price breakdown. Every kind is a real charge the client pays, but
//     one of them is called Mark up, and a page that lists it is a page that
//     starts an argument. The total and the schedule are what a client needs.
//   - Passport numbers. Travellers carry them; this shows names.

import { json, badRequest, notFound, clean, cleanText, oneOf, uid, now, sha256Hex, readJson,
  escapeHtml as esc, usDate } from './util.js';
import { brandForUser, DEFAULT_BRAND, HEX_COLOR, readableOnWhite, paymentFormFor } from './brand.js';
import { listPricing, clientLines } from './pricing.js';
import { currentClient } from './clientauth.js';
import { requireUser, borrowedSeat, SESSION_COOKIE } from './auth.js';
import { tenantFor } from './tenant.js';
import * as db from './db.js';
import { fireTrigger } from './automations.js';
import { ITEM_KINDS } from './itinerary.js';
import {
  sendTripMessageEmail, sendOptionChosenEmail, sendQuoteDeclinedEmail,
  sendQuoteAcceptedEmail, sendTripReplyEmail, sendTripViewedEmail,
} from './email.js';
import { docsReady, safeName, MAX_BYTES } from './documents.js';
import { submitReview, reviewFor, tripIsOver } from './reviews.js';
import { ensureWaiver } from './waiverdata.js';
import { checkinFor, checkinReminderDays } from './checkin.js';

// Both digits, always, including on nought. A client's own page is the last
// place a column of money should fail to line up.
export const money = (cents) => ((Number(cents) || 0) / 100).toLocaleString('en-US',
  { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function sayDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '';
  const weekday = new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return `${weekday} ${usDate(iso)}`;
}

export function shortDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '';
  return usDate(iso);
}

function nights(from, to) {
  if (!from || !to) return null;
  const n = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  return n > 0 && n < 400 ? n : null;
}

/**
 * The address, which is not the booking id.
 *
 * A trip page reachable by counting is not a page, and the id already appears
 * in links the advisor opens with somebody looking over their shoulder.
 */
export function shareCode() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

// ---------------------------------------------------------------------------
// The advisor's side: turning it on, and choosing what the client sees
// ---------------------------------------------------------------------------

export async function handleShareTrip(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerForBooking(env, user, id);
  if (!owner) return notFound('Reservation not found.');

  const body = await readJson(request);
  const on = body.on !== false;

  const booking = await db.getBooking(env, id, owner.id);
  if (!booking) return notFound('Reservation not found.');

  if (!on) {
    // The code is dropped rather than kept and hidden. A link that stops
    // working and then starts working again months later, pointing at a trip
    // whose details have moved on, is worse than a link that is gone.
    await env.DB.prepare(
      'UPDATE bookings SET share_code = NULL, shared_at = NULL, updated_at = ? WHERE id = ? AND user_id = ?'
    ).bind(now(), id, owner.id).run();
    await db.logActivity(env, owner.id, 'trip.unshare',
      db.byHand(`Stopped sharing ${booking.client_name}'s trip`, user, owner), { id });
    return json({ ok: true, shared: false, code: null });
  }

  const code = booking.share_code || shareCode();
  await env.DB.prepare(
    'UPDATE bookings SET share_code = ?, shared_at = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(code, booking.shared_at || now(), now(), id, owner.id).run();
  await db.logActivity(env, owner.id, 'trip.share',
    db.byHand(`Shared ${booking.client_name}'s trip`, user, owner), { id });

  return json({ ok: true, shared: true, code, url: `${appUrl(env)}/t/${code}` });
}

/** Which documents the client may download. Off until said otherwise. */
export async function handleShareDocument(request, env, docId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'documents', docId);
  if (!owner) return notFound('Document not found.');
  const body = await readJson(request);
  const res = await env.DB.prepare(
    'UPDATE documents SET shared = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(body.shared ? 1 : 0, now(), docId, owner.id).run();
  if (!res.meta || res.meta.changes === 0) return notFound('Document not found.');
  return json({ ok: true, shared: Boolean(body.shared) });
}

/** What the client has said back. */
export async function handleTripMessages(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const scope = db.scopeFor(env, user, request);
  const scoped = db.scopeWhere(scope, 'm.user_id');
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.body, m.read_at, m.created_at FROM trip_messages m
      WHERE m.booking_id = ? AND ${scoped.sql} ORDER BY m.created_at DESC LIMIT 100`
  ).bind(id, ...scoped.binds).all();
  return json({ messages: results || [] });
}

/**
 * POST /api/bookings/:id/messages
 *
 * The advisor answering. The other half of the note box a client has been
 * writing into since this shipped, which until now went nowhere they could
 * see: the reply happened in an inbox, where the next person to pick the trip
 * up could not find it and neither could the client a week later.
 *
 * Saved first and emailed second, the same order and for the same reason as
 * the client's side: a reply that is saved but not announced is one they find
 * on the page; one that is announced but not saved is gone.
 *
 * Refused while acting as somebody, exactly as chat is. A message is signed by
 * whoever typed it, and this one goes to a client under an advisor's name.
 */
export async function handleReplyTripMessage(request, env, bookingId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  if (borrowedSeat(user)) {
    return badRequest('Stop working as an advisor before replying. A reply is signed by whoever typed it.');
  }

  const owner = await db.writerForBooking(env, user, bookingId);
  if (!owner) return notFound('Reservation not found.');

  const body = await readJson(request);
  const text = cleanText(body.body, 2000);
  if (!text) return badRequest('Write something first.');

  const booking = await db.getBooking(env, bookingId, owner.id);
  if (!booking) return notFound('Reservation not found.');

  await env.DB.prepare(
    `INSERT INTO trip_messages (id, booking_id, user_id, body, ip_hash, created_at, from_advisor)
     VALUES (?, ?, ?, ?, NULL, ?, 1)`
  ).bind(uid(), bookingId, owner.id, text, now()).run();

  // Only where there is somewhere to send it and a page to point at. A client
  // with no address on file still gets the reply on their trip page.
  const client = booking.client_id
    ? await db.getClient(env, db.selfScope(owner), { id: booking.client_id })
    : null;
  const advisorName = [owner.first_name, owner.last_name].filter(Boolean).join(' ')
    || owner.email;
  if (client && client.email && booking.share_code) {
    try {
      await sendTripReplyEmail(env, {
        to: client.email,
        replyTo: owner.notify_email || owner.email,
        clientName: booking.client_name,
        advisorName,
        tripName: booking.itinerary || booking.product_name || 'your trip',
        body: text,
        href: `${appUrl(env)}/t/${booking.share_code}?s=reply`,
        agencyId: owner.agency_id || null,
        agencyName: owner.agency_name || '',
      });
    } catch (e) {
      console.error('trip reply mail', e);
    }
  }

  await db.logActivity(env, owner.id, 'trip.reply',
    `Replied to ${booking.client_name} on their trip page`, { id: bookingId });

  return json({ ok: true, emailed: Boolean(client && client.email && booking.share_code) });
}

export async function handleReadTripMessage(request, env, msgId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'trip_messages', msgId);
  if (!owner) return notFound('Message not found.');
  await env.DB.prepare(
    'UPDATE trip_messages SET read_at = ? WHERE id = ? AND user_id = ?'
  ).bind(now(), msgId, owner.id).run();
  return json({ ok: true });
}

export function appUrl(env) {
  return (env.APP_URL || 'https://cttagents.com').replace(/\/$/, '');
}

// ---------------------------------------------------------------------------
// The client's side
// ---------------------------------------------------------------------------

async function loadTrip(env, code) {
  // Named, never b.*. Everything a client may read about their own trip and
  // nothing else: no commission, no split, no agreed percentages, no lead
  // source, no advisor notes. The old SELECT b.* printed none of those, and
  // put every one of them one template line away from being printed.
  const booking = await env.DB.prepare(
    `SELECT b.id, b.user_id, b.client_name, b.supplier, b.product_name, b.destination,
            b.itinerary, b.itinerary_shared, b.confirmation_number, b.depart_date,
            b.return_date, b.gross_cents, b.status, b.cabin, b.cabin_category,
            b.options_open, b.share_code, b.shared_at, b.travellers, b.ghl_contact_id,
            b.client_id, b.deposit_cents, b.deposit_due, b.deposit_refundable, b.final_payment_due,
            b.group_number, b.accepted_at, b.declined_at, b.quote_sent_at, b.insurance_status,
            u.first_name, u.last_name, u.email AS advisor_email,
            u.notify_email, u.phone AS advisor_phone, u.agency_name,
            u.seller_of_travel, u.agency_id
       FROM bookings b JOIN users u ON u.id = b.user_id
      WHERE b.share_code = ?`
  ).bind(code).first();
  if (!booking) return null;

  // Every one names the owner as well as the booking. The share code already
  // decided which trip this is, so the owner is redundant in the sense that it
  // cannot change the answer, and that is exactly why it belongs here: a
  // query on a public page that says whose rows it wants can be read once and
  // believed, and one that does not has to be traced back to the lookup above.
  const owner = booking.user_id;
  const [travellers, components, options, payments, documents, itinerary, messages, waiver,
  ] = await Promise.all([
    // Names only. The row carries passport numbers and dates of birth, and a
    // page that selects * is a page one careless template change away from
    // publishing them.
    env.DB.prepare(`SELECT name, is_lead FROM travellers
                     WHERE booking_id = ? AND user_id = ? ORDER BY is_lead DESC, name ASC`)
      .bind(booking.id, owner).all(),
    env.DB.prepare(`SELECT kind, product_name, supplier, start_date, end_date, confirmation_number
                      FROM components WHERE booking_id = ? AND user_id = ? ORDER BY sort_order ASC`)
      .bind(booking.id, owner).all(),
    // The id is needed now that the client can choose one, and the picture and
    // inclusions are what make three lines of text into a choice anybody
    // enjoys making.
    env.DB.prepare(`SELECT id, label, detail, amount_cents, chosen, recommended,
                           image_url, inclusions, chosen_at, chosen_by, component_id
                      FROM quote_options
                     WHERE booking_id = ? AND user_id = ? ORDER BY sort_order ASC`)
      .bind(booking.id, owner).all(),
    env.DB.prepare(`SELECT kind, amount_cents, due_date, paid_date FROM booking_payments
                     WHERE booking_id = ? AND user_id = ? AND payment_class = 'hard'
                     ORDER BY COALESCE(due_date, paid_date) ASC`)
      .bind(booking.id, owner).all(),
    env.DB.prepare(`SELECT id, filename, category, size_bytes, from_client FROM documents
                     WHERE booking_id = ? AND user_id = ?
                       AND (shared = 1 OR from_client = 1) ORDER BY created_at ASC`)
      .bind(booking.id, owner).all(),
    // Only when the advisor has said it is ready. A half-written itinerary is
    // worse than none: four days filled in and three blank reads as a trip
    // with nothing planned after Wednesday.
    booking.itinerary_shared
      ? env.DB.prepare(`SELECT day_number, start_time, end_time, kind, title, location,
                               detail, confirmation, image_url
                          FROM itinerary_items WHERE booking_id = ? AND user_id = ?
                         ORDER BY day_number IS NULL ASC, day_number ASC,
                                  start_time IS NULL ASC, start_time ASC, sort_order ASC`)
        .bind(booking.id, owner).all()
      : Promise.resolve({ results: [] }),
    // The conversation, both sides of it. Body and direction only: ip_hash is
    // ours for rate limiting and read_at is the advisor's, and neither is
    // anything the client asked about.
    env.DB.prepare(`SELECT id, body, from_advisor, created_at FROM trip_messages
                     WHERE booking_id = ? AND user_id = ? ORDER BY created_at ASC LIMIT 100`)
      .bind(booking.id, owner).all(),
    // The travel insurance waiver, if there is one: its address and whether it has been signed.
    env.DB.prepare(`SELECT code, signed_at FROM insurance_waivers WHERE booking_id = ? AND user_id = ?`)
      .bind(booking.id, owner).first(),
  ]);

  return {
    booking,
    paymentFormUrl: await paymentFormFor(env, booking.agency_id),
    // The price as the client reads it, for a quote that has to say what it is made of.
    // Only what the client may read of it: a label, a kind and an amount. Never the commission columns.
    pricing: (await listPricing(env, booking.id, db.selfScope({ id: booking.user_id })))
      .map((l) => ({ kind: l.kind, label: l.label, amount_cents: l.amount_cents, traveller_id: l.traveller_id })),
    travellers: travellers.results || [],
    components: components.results || [],
    options: options.results || [],
    payments: payments.results || [],
    documents: documents.results || [],
    itinerary: itinerary.results || [],
    messages: messages.results || [],
    waiver: waiver || null,
  };
}

// What each kind of line looks like at a glance. The client is scanning for
// "when is the flight", not reading a list of nouns.
// The glyph against each line, in braces.
//
// \uXXXX takes exactly four hex digits, so '\u1F6CF' is '\u1F6C' followed by a
// literal F: the client's itinerary showed a Greek capital omicron and the
// letter F where a bed should be, and the same for transfer and meal. Three of
// eight, on the page a client reads before they travel. Braces are the form
// that holds a character above U+FFFF.
const KIND_MARK = {
  flight: '\u2708', cruise: '\u2693', hotel: '\u{1F6CF}', transfer: '\u{1F698}',
  activity: '\u2600', meal: '\u{1F374}', free: '\u263A', note: '\u2139',
};

// The word against each line, taken from the list the advisor picks from
// rather than written out again. They agreed, which is the problem rather than
// the reassurance: a kind added on the advisor side and not here shows the
// client the word "Item", and nothing fails.
const KIND_WORD = Object.fromEntries(ITEM_KINDS.map((k) => [k.kind, k.label]));

/** 09:30 as half past nine, because a client is reading, not filing. */
function sayTime(hhmm) {
  const m = String(hhmm || '').match(/^(\d{2}):(\d{2})$/);
  if (!m) return '';
  let h = Number(m[1]);
  const suffix = h < 12 ? 'am' : 'pm';
  if (h === 0) h = 12; else if (h > 12) h -= 12;
  return `${h}:${m[2]} ${suffix.toUpperCase()}`;
}

/**
 * The trip day by day.
 *
 * Every day between departure and return appears, including the ones with
 * nothing on them. A numbered list with a gap in it is a question the client
 * has to ask; a day that says "nothing planned" is an answer they can act on,
 * and on a cruise it is usually the best day of the week.
 */
function itineraryBlock(trip) {
  const items = trip.itinerary || [];
  if (!items.length) return '';

  const b = trip.booking;
  const total = tripDays(b.depart_date, b.return_date);
  const anytime = items.filter((i) => !i.day_number);
  const byDay = [];
  for (let n = 1; n <= total; n += 1) {
    byDay.push({ n, date: dayDate(b.depart_date, n), on: items.filter((i) => i.day_number === n) });
  }
  // A day number past the return date is still somebody's plan, and dropping
  // it because the maths says the trip ended would be losing the client's
  // itinerary to a typo in a return date.
  const strays = items.filter((i) => i.day_number && i.day_number > total);
  for (const i of strays) {
    if (!byDay.some((d) => d.n === i.day_number)) {
      byDay.push({ n: i.day_number, date: dayDate(b.depart_date, i.day_number), on: [] });
    }
  }
  for (const d of byDay) d.on = items.filter((i) => i.day_number === d.n);
  byDay.sort((x, y) => x.n - y.n);

  const line = (i) => `<li class="itin-item">
    <span class="itin-when">${i.start_time
      ? `<span>${esc(sayTime(i.start_time))}${i.end_time ? ' -' : ''}</span>` : ''}${
  i.end_time ? ` <span>${esc(sayTime(i.end_time))}</span>` : ''}</span>
    <span class="itin-what">
      <span class="itin-kind">${esc(KIND_WORD[i.kind] || 'Item')}</span>
      <strong>${esc(i.title)}</strong>
      ${i.location ? `<span class="itin-where">${esc(i.location)}
        <a class="itin-map" target="_blank" rel="noopener noreferrer"
           href="https://www.google.com/maps/search/?api=1&amp;query=${
  encodeURIComponent(i.location)}">map</a></span>` : ''}
      ${i.detail ? `<span class="itin-detail">${esc(i.detail)}</span>` : ''}
      ${i.confirmation ? `<span class="itin-conf">Reference ${esc(i.confirmation)}</span>` : ''}
    </span>
    ${i.image_url ? `<img class="itin-pic" src="${esc(i.image_url)}" alt="" loading="lazy">` : ''}
  </li>`;

  return `<section class="card pad itin">
    <h2>Your itinerary</h2>
    ${anytime.length ? `<ul class="itin-list anytime">${anytime.map(line).join('')}</ul>` : ''}
    ${byDay.map((d) => `<div class="itin-day">
      <p class="itin-daylabel"><strong>Day ${d.n}</strong>${
  d.date ? `<span>${esc(sayDate(d.date))}</span>` : ''}</p>
      ${d.on.length
    ? `<ul class="itin-list">${d.on.map(line).join('')}</ul>`
    : '<p class="itin-empty">Nothing planned. The day is yours.</p>'}
    </div>`).join('')}
  </section>`;
}

/** How many days the trip runs. Mirrors itinerary.js, which the client page
 *  cannot import without pulling the whole admin module onto a public page. */
function tripDays(a, b) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a || '')) return 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b || '')) return 1;
  const n = Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;
  return n > 0 && n < 400 ? n : 1;
}

function dayDate(depart, n) {
  if (!n || !/^\d{4}-\d{2}-\d{2}$/.test(depart || '')) return null;
  const d = new Date(`${depart}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + (n - 1));
  return d.toISOString().slice(0, 10);
}

/**
 * The options, and a way to answer them.
 *
 * These were read only for a long time, under "tell your advisor below", so
 * the client typed their pick into a message box and somebody transcribed it.
 * Now they can say it here. Choosing does not book anything and does not move
 * a price: it records the answer and tells the advisor, which is exactly what
 * the message box was doing, minus the transcription.
 */
/**
 * The answer block for a quote with one price and nothing to choose between.
 *
 * optionsBlock already carries the answer where options exist: the cards are
 * the yes and the decline sits under them. This is the other shape, and it is
 * the commoner one. A quote for a single cabin used to end at a total, and a
 * page that shows a client a price and offers them no way to respond is a page
 * that makes them go and find their email.
 */
function decideBlock(trip, advisor) {
  const b = trip.booking;
  if (!answerable(b) || trip.options.length) return '';

  const accepted = Boolean(b.accepted_at);
  const declined = Boolean(b.declined_at);

  if (accepted) {
    return `<section class="card pad" id="decide">
      <p class="ochose" style="margin:0;">You said yes to this. ${esc(advisor)} will confirm it
        with you, and nothing is booked or paid until they do.</p>
    </section>`;
  }
  if (declined) {
    return `<section class="card pad" id="decide">
      <p class="ochose" style="margin:0;">You have let ${esc(advisor)} know this one is not for
        you. If something changes there is nothing to undo: just say so.</p>
    </section>`;
  }

  return `<section class="card pad" id="decide">
    <h2>What would you like to do</h2>
    <p class="dim">Nothing is booked and nothing is paid by answering. ${esc(advisor)} confirms
      it with you either way.</p>
    <div class="decide">
      <button class="obtn yes" type="button" id="say-yes">Yes, let's book it</button>
      <button class="obtn ghost" type="button" id="say-no">No, not this one</button>
    </div>
    <form id="decide-form" hidden onsubmit="return false;">
      <label for="decide-why" id="decide-label">Anything you want to add? Optional.</label>
      <textarea id="decide-why" rows="3" maxlength="500"></textarea>
      <div class="hp" aria-hidden="true"><label>Company website<input name="company_website"
        tabindex="-1" autocomplete="off"></label></div>
      <button class="obtn" type="button" id="decide-send">Send it</button>
    </form>
    <div id="decide-said"></div>
  </section>`;
}

/**
 * The travel insurance step, once the client has said yes.
 *
 * Not on a quote still being looked at: asking somebody to decline insurance on a trip they have not agreed to
 * reads as pressure. It appears when they accept or choose an option, or when the trip is booked, and it
 * links to the page where they sign. Signed, it says so and links to their copy.
 */
function waiverBlock(trip) {
  const w = trip.waiver;
  const b = trip.booking;
  if (!w || b.status === 'cancelled') return '';
  const chosen = (trip.options || []).some((o) => o.chosen);
  if (b.status === 'quoted' && !b.accepted_at && !chosen) return '';
  // Bought, so there is nothing to ask for or to decline.
  const bought = ['purchased', 'purchased_outside'].includes(b.insurance_status)
    || (trip.pricing || []).some((l) => l.kind === 'insurance' && (l.amount_cents || 0) > 0);
  if (bought) {
    return `<section class="card pad" id="insurance">
      <h2>Travel insurance</h2>
      <p class="ochose" style="margin:0;">Travel insurance has been purchased for this trip.</p>
    </section>`;
  }
  const asked = b.insurance_status === 'quote_requested';
  if (w.signed_at && !asked) {
    return `<section class="card pad" id="insurance">
      <h2>Travel insurance</h2>
      <p class="ochose" style="margin:0 0 .6rem;">You declined travel insurance on ${esc(
    new Date(w.signed_at * 1000).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric', timeZone: 'America/New_York' }))}.</p>
      <p class="small" style="margin:0;"><a href="/w/${esc(w.code)}">View or print your copy</a>
        &nbsp;&middot;&nbsp; <a href="/w/${esc(w.code)}#quote">Changed your mind? Ask for a quote</a></p>
    </section>`;
  }
  if (asked) {
    return `<section class="card pad" id="insurance">
      <h2>Travel insurance</h2>
      <p class="ochose" style="margin:0 0 .6rem;">You asked for a travel insurance quote. Your advisor will send it to you.</p>
      <p class="small" style="margin:0;"><a href="/w/${esc(w.code)}#decline">Decided you do not want it after all? Decline it here</a></p>
    </section>`;
  }
  return `<section class="card pad" id="insurance">
    <h2>Travel insurance</h2>
    <p class="dim">Would you like travel protection for this trip? You can ask us for a quote, or, if you would rather not buy it,
      tell us so in writing. Either takes a minute.</p>
    <p style="margin:.2rem 0 0;display:flex;gap:.6rem;flex-wrap:wrap;">
      <a class="obtn" style="display:inline-block;width:auto;text-decoration:none;padding:.55rem 1.3rem;"
        href="/w/${esc(w.code)}#quote">Request an insurance quote</a>
      <a class="obtn" style="display:inline-block;width:auto;text-decoration:none;padding:.55rem 1.3rem;background:transparent;color:var(--navy);border:1.5px solid var(--navy);"
        href="/w/${esc(w.code)}#decline">Decline insurance</a></p>
  </section>`;
}

function optionsBlock(trip, advisor) {
  const list = trip.options || [];
  if (!list.length) return '';
  const open = Boolean(trip.booking.options_open);
  const taken = list.find((o) => o.chosen);

  // What is included, as a list when it was typed as one.
  //
  // Advisors type these a line at a time and they were rendered as one block
  // of pre-wrapped text, which reads as a paragraph that happens to have hard
  // breaks in it. A line each with a tick against it is the same information
  // and is what the client is scanning for. One line stays a sentence, because
  // a list of one is a list with a bullet nobody needed.
  const inclusions = (text) => {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return `<p class="oinc">${esc(text.trim())}</p>`;
    return `<ul class="oticks">${lines
      .map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
  };

  // Three prices in a column are three numbers. What the client is actually
  // working out is what the next one up costs them, so the page says it: the
  // cheapest is the baseline and every other carries the difference. Only when
  // there is something to compare against, and only on a live proposal, since
  // on a decided one the comparison is an argument nobody is having any more.
  const priced = list.filter((o) => o.amount_cents > 0);
  const floor = priced.length > 1 ? Math.min(...priced.map((o) => o.amount_cents)) : 0;

  // Per head, where there is more than one head. A cruise is quoted for the
  // cabin and thought about per person, and doing that sum is the client's
  // first question every time.
  const heads = Number(trip.booking.travellers) || 0;

  // The advisor's own pick, in their own name, and only while the question is
  // still open. Once the client has answered, the answer is the thing worth
  // saying and a suggestion beside it is either redundant or an argument.
  // First name only: "Brent suggests this" is a person, "Brent Beasley
  // suggests this" is a letterhead, and the badge has 13rem to live in.
  const firstName = String(advisor || '').trim().split(/\s+/)[0] || '';
  const suggests = firstName ? `${firstName} suggests this` : 'Suggested';

  const card = (o) => `<div class="option${o.chosen ? ' on' : ''}${
    o.recommended && open && !taken ? ' rec' : ''}${
    taken && !o.chosen ? ' past' : ''}">
    ${o.chosen ? '<span class="tick">Chosen</span>'
    : (o.recommended && open && !taken ? `<span class="tick rec">${esc(suggests)}</span>` : '')}
    ${o.image_url ? `<img class="opic" src="${esc(o.image_url)}" alt="" loading="lazy">` : ''}
    <p class="olabel">${esc(o.label)}</p>
    ${o.amount_cents ? `<p class="oamount">${esc(money(o.amount_cents))}</p>` : ''}
    ${o.amount_cents && (floor || heads > 1) ? `<p class="ocompare">${[
    heads > 1 ? `${esc(money(Math.round(o.amount_cents / heads)))} each for ${heads}` : '',
    // Nothing against the cheapest. It is the one every other is "more" than,
    // and the only card without a difference is legible as the baseline
    // without being labelled one.
    open && o.amount_cents > floor ? `${esc(money(o.amount_cents - floor))} more` : '',
  ].filter(Boolean).join(' &middot; ')}</p>` : ''}
    ${o.detail ? `<p class="dim">${esc(o.detail)}</p>` : ''}
    ${o.inclusions ? inclusions(o.inclusions) : ''}
    ${open && !o.chosen
    ? `<button class="obtn" type="button" data-choose="${esc(o.id)}">Choose this one</button>`
    : ''}
  </div>`;

  const declined = Boolean(trip.booking.declined_at);

  // Offered only while the question is open and unanswered. Not beside the
  // cards but under them, quieter than the buttons and after the reading: a
  // page that puts "no thank you" level with the thing being offered is
  // pushing for an answer it does not want.
  const decliner = open && !taken && !declined ? `<div class="declinebox">
    <button class="obtn ghost" type="button" id="decline-open">None of these work for me</button>
    <form id="decline-form" hidden onsubmit="return false;">
      <label for="decline-why">If you would like to say why, it helps. Entirely optional.</label>
      <textarea id="decline-why" rows="3" maxlength="500"
        placeholder="The dates moved, it is more than we wanted to spend, we have booked something else..."></textarea>
      <div class="hp" aria-hidden="true"><label>Company website<input name="company_website"
        tabindex="-1" autocomplete="off"></label></div>
      <button class="obtn" type="button" id="decline-send">Send it</button>
    </form>
  </div>` : '';

  return `<section class="card pad" id="options">
    <h2>${open ? 'Choose your trip' : 'What was offered'}</h2>
    <p class="dim">${open
    ? `Pick the one you want and ${esc(advisor)} will confirm it. Nothing is booked and nothing `
      + 'is paid by choosing.'
    : `If you would rather have one of the others, tell ${esc(advisor)} below.`}</p>
    ${taken && taken.chosen_by === 'client'
    ? `<p class="ochose">You chose <strong>${esc(taken.label)}</strong>. ${esc(advisor)} will
        confirm it with you.</p>` : ''}
    ${declined ? `<p class="ochose">You have let ${esc(advisor)} know that none of these
      work. They will be in touch, and if something changes there is nothing to undo:
      just say so.</p>` : ''}
    <div class="options">${list.map(card).join('')}</div>
    <div id="choose-said"></div>
    ${decliner}
  </section>`;
}

/**
 * What a phone needs to keep a trip on its home screen.
 *
 * Served per trip rather than once for the site, because the thing being kept
 * is one trip: the icon opens that trip, the name under the icon is that trip,
 * and `scope` keeps it there rather than turning the whole portal into an app
 * the client was never given a login for.
 *
 * Public, like the page it belongs to, and it says nothing the page does not.
 * A manifest is fetched by the browser without the session the page was opened
 * with, so it cannot be allowed to carry anything the share code does not
 * already entitle somebody to see: a trip name, and the agency's colour.
 *
 * 256 is the real size of the file, declared as 256. Claiming 192 and 512 for
 * one image is the ordinary thing to do here and it is a lie a phone can act
 * on, by upscaling a blurred icon onto a home screen somebody looks at.
 */
export async function renderTripManifest(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('No such trip.');

  const b = trip.booking;
  const brand = await brandForUser(env, b.user_id);
  const name = b.itinerary || b.product_name || 'Your trip';
  const accent = readableOnWhite(brand.color) ? brand.color : DEFAULT_BRAND.color;

  return new Response(JSON.stringify({
    name: `${name} | ${brand.name}`,
    short_name: name.slice(0, 24),
    start_url: `/t/${encodeURIComponent(code)}`,
    scope: `/t/${encodeURIComponent(code)}`,
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#f7fafb',
    theme_color: accent,
    icons: [{ src: '/logo-mark.png', sizes: '256x256', type: 'image/png', purpose: 'any' }],
  }, null, 2), {
    headers: {
      'content-type': 'application/manifest+json; charset=utf-8',
      // Short, because the trip name on the icon should follow a rename
      // without the client reinstalling anything.
      'cache-control': 'public, max-age=300',
    },
  });
}

/**
 * The conversation, both sides of it.
 *
 * Shown to the client on their own trip page, which is the whole point: a note
 * they sent used to vanish the moment they pressed the button, so "did that
 * send" had no answer anywhere on the page.
 *
 * Dated to the day rather than the minute. A timestamp invites somebody to
 * work out how long they waited for an answer, which is a different
 * conversation from the one this is for.
 */
function threadBlock(messages, advisorName, clientName) {
  if (!messages.length) return '';
  const rows = messages.map((m) => {
    const mine = Number(m.from_advisor) === 1;
    const who = mine ? advisorName : (clientName || 'You');
    return `<li class="msg ${mine ? 'msg-them' : 'msg-you'}">
      <p class="msg-who">${esc(who)}<span class="dim"> &middot; ${
        esc(shortDate(new Date(m.created_at * 1000).toISOString().slice(0, 10)))}</span></p>
      <p class="msg-body">${esc(m.body).replace(/\n/g, '<br>')}</p>
    </li>`;
  }).join('');
  return `<ul class="thread">${rows}</ul>`;
}

export async function renderTripPage(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) {
    return html(page('Not found', `
      <div class="card pad">
        <h1>This trip page is not available</h1>
        <p class="lede">The link may be out of date, or your advisor may have turned it off.
          Get in touch with them and they will send a new one.</p>
      </div>`), 404);
  }

  const b = trip.booking;

  // A booked trip always has its insurance step, even if nobody has opened the reservation since this existed.
  if (!trip.waiver && b.status === 'booked') {
    trip.waiver = await ensureWaiver(env, b).catch(() => null);
  }

  // Somebody opened it.
  //
  // The portal records that a quote was sent and then stopped, so "did you get
  // my email" was still a phone call. Counted here, at the point the page is
  // actually rendered.
  //
  // ?preview is the advisor's own link from the reservation screen and is not
  // counted. Without that the number would mostly be the advisor checking
  // their own work, which is the fastest way to make a metric worthless.
  //
  // Best effort on purpose: a client reading their trip must never see an
  // error because a counter would not increment.
  // Counted when the page is a person looking at it, and not otherwise. Left
  // out: the advisor's own preview link, any browser signed in to the portal,
  // anything that is not a plain GET, and the mail scanners and link previewers
  // that open every link in a message before the client does. Without that the
  // number said "opened" for a trip nobody had looked at.
  try {
    const here = new URL(request.url);
    const signedIn = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=`)
      .test(request.headers.get('Cookie') || '');
    if (!here.searchParams.has('preview') && request.method === 'GET' && !signedIn
        && !looksAutomatic(request)) {
      await recordTripView(env, b, tripSource(here.searchParams.get('s')));
    }
  } catch (e) {
    console.error('trip view count', e);
  }

  const advisor = [b.first_name, b.last_name].filter(Boolean).join(' ') || b.agency_name || 'your advisor';
  const nn = nights(b.depart_date, b.return_date);

  const paid = trip.payments.filter((p) => p.paid_date && p.kind !== 'refund')
    .reduce((n, p) => n + (p.amount_cents || 0), 0);
  const refunded = trip.payments.filter((p) => p.paid_date && p.kind === 'refund')
    .reduce((n, p) => n + (p.amount_cents || 0), 0);
  const total = b.gross_cents || 0;
  const owed = Math.max(0, total - paid + refunded);
  const quoteLines = clientLines(trip.pricing);

  // A quote and a booked trip are not the same page.
  //
  // The emailed statement has drawn this line since it was written: a client
  // who has not booked has paid nothing and owes nothing, and showing them
  // "Paid so far $0" with a balance and a payment schedule for a trip they have
  // not agreed to reads as a demand. This page, which they visit far more often
  // than they open the email, drew no line at all and showed the balance block
  // to everybody with a price on file.
  //
  // Worse with options on the table: the client is being asked to choose
  // between $9,480, $11,880 and $24,600, and underneath was a "Trip total" of
  // $9,480 with a schedule attached to it, asserting an answer to the question
  // being asked.
  const booked = b.status === 'booked' || b.status === 'travelled';
  // A cancelled trip asks the client for nothing: no price to accept, no deposit, no balance.
  const cancelled = b.status === 'cancelled';
  const posted = cancelled ? trip.payments.filter((p) => p.paid_date) : [];
  const choosing = !cancelled && Boolean(b.options_open) && trip.options.length > 0;
  const today = new Date().toISOString().slice(0, 10);

  // Once they are back, and not a day before. Asking somebody how their holiday
  // was while they are on it is the portal not paying attention, and asking
  // somebody who has not gone yet is worse.
  const home = tripIsOver(b, today);
  const review = home ? await reviewFor(env, b.id, b.user_id) : null;

  const facts = [
    ['Departs', sayDate(b.depart_date)],
    ['Returns', sayDate(b.return_date)],
    ['Nights', nn ? String(nn) : ''],
    ['Destination', b.destination],
    ['Cabin category', b.cabin_category],
    // A guaranteed cabin has no number until the cruise line assigns one: GTY.
    ['Cabin', b.cabin || (b.cabin_category ? 'GTY' : '')],
    ['Group number', b.group_number],
    ['Confirmation', b.confirmation_number],
  ].filter(([, v]) => v);

  // Back to the client's own page, for somebody who came from it.
  //
  // Only for somebody who already holds that code. Showing it to anybody with
  // the trip link would turn a link to one trip into a link to every trip
  // that client has, and those are two different things to have been given.
  const from = clean(new URL(request.url).searchParams.get('c'), 40);
  const held = from && b.client_id ? await env.DB.prepare(
    'SELECT hub_code FROM clients WHERE hub_code = ? AND id = ? AND user_id = ?'
  ).bind(from, b.client_id, b.user_id).first() : null;

  // Or they are signed in to the portal and this trip is theirs. Checked
  // against the session's own address and agency rather than against anything
  // in the URL, so holding the trip link is never what makes this appear.
  let mine = null;
  if (!held && b.client_id) {
    const who = await currentClient(request, env);
    if (who && who.agencyId) {
      mine = await env.DB.prepare(
        `SELECT 1 AS yes FROM clients c JOIN users u ON u.id = c.user_id
          WHERE c.id = ? AND LOWER(TRIM(c.email)) = ? AND u.agency_id = ?`
      ).bind(b.client_id, who.email, who.agencyId).first().catch(() => null);
    }
  }

  const back = held ? `/c/${esc(held.hub_code)}` : (mine ? '/portal' : null);

  const body = `
    ${back ? `<p class="backlink"><a href="${back}">&larr; All your trips</a></p>` : ''}
    <header class="hero">
      <p class="eyebrow">${esc(b.supplier || 'Your trip')}</p>
      <h1>${esc(b.itinerary || b.product_name || 'Your trip')}</h1>
      ${b.product_name && b.itinerary ? `<p class="lede">${esc(b.product_name)}</p>` : ''}
      ${b.depart_date ? `<p class="lede">${esc(sayDate(b.depart_date))}${
        b.return_date ? ` to ${esc(sayDate(b.return_date))}` : ''}</p>` : ''}
      ${heroChips(b, nn, trip.travellers.length, today)}
    </header>

    ${advisorStrip(b, advisor)}

    ${cancelled ? `<section class="card pad">
      <h2>This trip was cancelled</h2>
      <p>No payment is due. If you have a question about it, ${esc(advisor)} can help.</p>
      ${posted.length ? `<table class="sched">
        <thead><tr><th>Already recorded</th><th>Date</th><th class="r">Amount</th></tr></thead>
        <tbody>${posted.map((p) => `<tr>
          <td>${esc(PAYMENT_WORD[p.kind] || 'Payment')}</td>
          <td>${esc(shortDate(p.paid_date))}</td>
          <td class="r">${esc(money(p.amount_cents))}</td></tr>`).join('')}</tbody></table>` : ''}
    </section>` : ''}

    ${facts.length ? `<section class="card">
      <dl class="facts">${facts.map(([k, v]) => `<div>
        <dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    </section>` : ''}

    ${booked && !choosing ? comingUp(b, trip.payments, today) : ''}

    ${choosing ? optionsBlock(trip, advisor) : ''}

    ${trip.travellers.length ? `<section class="card pad">
      <h2>Who is travelling</h2>
      <ul class="plain">${trip.travellers.map((t) => `<li>${esc(t.name)}</li>`).join('')}</ul>
    </section>` : ''}

    ${itineraryBlock(trip)}

    ${trip.components.length ? `<section class="card pad">
      <h2>Also on this trip</h2>
      <ul class="plain">${trip.components.map((c) => `<li>
        <strong>${esc(c.product_name || c.kind)}</strong>
        ${c.supplier ? `<span class="dim"> · ${esc(c.supplier)}</span>` : ''}
        ${c.start_date ? `<div class="dim">${esc(shortDate(c.start_date))}${
          c.end_date ? ` to ${esc(shortDate(c.end_date))}` : ''}</div>` : ''}
      </li>`).join('')}</ul>
    </section>` : ''}

    ${choosing || cancelled ? '' : optionsBlock(trip, advisor)}

    ${booked && (total || trip.payments.length) ? `<section class="card pad">
      <h2>What it costs</h2>
      <div class="totals">
        <div><p class="tlabel">Trip total</p><p class="tvalue">${esc(money(total))}</p></div>
        <div><p class="tlabel">Paid so far</p><p class="tvalue">${esc(money(paid - refunded))}</p></div>
        <div><p class="tlabel">Still to pay</p>
          <p class="tvalue${owed > 0 ? ' owing' : ''}">${esc(money(owed))}</p></div>
      </div>
      ${trip.payments.length ? `<table class="sched">
        <thead><tr><th>Payment</th><th>Date</th><th class="r">Amount</th></tr></thead>
        <tbody>${trip.payments.map((p) => {
          const late = !p.paid_date && p.due_date && p.due_date < today;
          return `<tr>
            <td>${esc(PAYMENT_WORD[p.kind] || 'Payment')}
              ${p.paid_date ? '<span class="pill ok">paid</span>'
                : late ? '<span class="pill late">overdue</span>'
                : '<span class="pill">due</span>'}</td>
            <td>${esc(shortDate(p.paid_date || p.due_date))}</td>
            <td class="r">${esc(money(p.amount_cents))}</td>
          </tr>`;
        }).join('')}</tbody></table>` : ''}
      ${owed > 0 && trip.paymentFormUrl ? `<p class="small"><a class="paybtn" href="${esc(trip.paymentFormUrl)}"
          target="_blank" rel="noopener">Authorize a card payment</a></p>
        <p class="dim small">The form asks for the amount, the date to charge on or after, and your
        confirmation number${b.confirmation_number ? `, ${esc(b.confirmation_number)}` : ''}.
        Your card is not charged before the date you give.</p>` : ''}
      <p class="dim small">Payments go to ${esc(b.supplier || 'the supplier')}.
        ${esc(advisor)} takes care of each one with you as it falls due, and records it here,
        so this is where to look for what has been paid and what is still outstanding.</p>
    </section>` : ''}

    ${!booked && !cancelled && !choosing && total ? `<section class="card pad">
      <h2>What it costs</h2>
      ${quoteLines.length ? `<table class="sched"><tbody>${quoteLines.map((l) => `<tr>
          <td>${esc(l.label)}</td>
          <td class="r">${l.deduct ? '&minus;' : ''}${esc(money(l.amountCents))}</td></tr>`).join('')}</tbody></table>` : ''}
      <div class="totals">
        <div><p class="tlabel">Price</p><p class="tvalue">${esc(money(total))}</p></div>
        ${b.deposit_cents ? `<div><p class="tlabel">Deposit to hold it</p><p class="tvalue">${esc(money(b.deposit_cents))}</p></div>` : ''}
      </div>
      ${b.deposit_cents ? `<p class="small">${b.deposit_due ? `The deposit is due by ${esc(sayDate(b.deposit_due))}. ` : ''}${
        b.deposit_refundable === 'refundable' ? 'It is refundable. ' : b.deposit_refundable === 'nonrefundable' ? 'It is non refundable. ' : ''}${
        b.final_payment_due ? `The final balance is due by ${esc(sayDate(b.final_payment_due))}.` : ''}</p>` : (b.final_payment_due
        ? `<p class="small">The final balance is due by ${esc(sayDate(b.final_payment_due))}.</p>` : '')}
      ${b.deposit_cents && trip.paymentFormUrl ? `<p class="small"><a class="paybtn" href="${esc(trip.paymentFormUrl)}"
          target="_blank" rel="noopener">Authorize your deposit</a></p>
        <p class="dim small">The agency's secure card form asks for the amount, ${esc(money(b.deposit_cents))}${
        b.deposit_due ? `, and the date to charge it on or after, ${esc(sayDate(b.deposit_due))}` : ''}.
        Your card is not charged before that date.</p>` : ''}
      <p class="dim small">Nothing is booked and nothing is owed yet. Prices and space are not
        held until it is.${answerable(b) && !trip.options.length ? ''
    : ` Say the word to ${esc(advisor)} and they will take it from there.`}</p>
    </section>` : ''}

    <!-- After the price, never before it.
         The answer block sat above the costs on the first cut, so the page
         asked somebody to decide and then showed them what they were deciding
         about. Nobody answers a question they have not finished reading.
         Where there are options to choose between it stays high up, because
         there each card carries its own price and the options are the
         pricing. -->
    ${decideBlock(trip, advisor)}

    ${waiverBlock(trip)}

    <section class="card pad">
      <h2>Your documents</h2>
      ${trip.documents.length ? `<ul class="plain docs">${trip.documents.map((d) => `<li>
        <a href="/t/${esc(code)}/d/${esc(d.id)}">${esc(d.filename)}</a>
        ${d.category ? `<span class="dim"> · ${esc(d.category)}</span>` : ''}
        ${d.from_client ? '<span class="dim"> · you sent this</span>' : ''}
      </li>`).join('')}</ul>` : `<p class="dim">Nothing here yet.</p>`}

      <h3 style="margin:1.4rem 0 .4rem;font-size:1rem;">Send us something</h3>
      <p class="dim small" style="margin:0 0 .8rem;">A photo of a passport, a visa, an
        insurance policy. Images and PDFs, up to 10MB. It goes straight to
        ${esc(advisor)} and nobody else.</p>
      <form id="upload" enctype="multipart/form-data">
        <div class="field">
          <label for="up-file">The file</label>
          <input type="file" id="up-file" name="file" required
            accept="image/jpeg,image/png,image/heic,image/heif,image/webp,application/pdf">
        </div>
        <div class="field">
          <label for="up-cat">What is it</label>
          <select id="up-cat" name="category">
            <option value="passport">Passport</option>
            <option value="visa">Visa</option>
            <option value="insurance">Insurance</option>
            <option value="air">Flights</option>
            <option value="other">Something else</option>
          </select>
        </div>
        <button type="submit">Send it</button>
        <p class="dim small" id="up-said" hidden></p>
      </form>
    </section>

    ${home ? `<section class="card pad" id="home">
      <h2>Welcome home</h2>
      <p class="lede">Two questions, and the second one is the one that keeps
        ${esc(advisor)} in business.</p>
      ${review && review.submitted_at ? `<p class="dim small" id="review-said">You have
        already answered this, and it is still here if you want to change it.</p>` : ''}
      <form id="review" novalidate>
        <fieldset class="stars" aria-label="How was it">
          ${[1, 2, 3, 4, 5].map((n) => `<label class="star">
            <input type="radio" name="rating" value="${n}"${
              review && review.rating === n ? ' checked' : ''}>
            <span>${'\u2605'.repeat(n)}</span>
            <span class="dim small">${['Not good', 'Could be better', 'Fine',
              'Very good', 'As good as it gets'][n - 1]}</span>
          </label>`).join('')}
        </fieldset>
        <label for="rbody">How was it?</label>
        <textarea id="rbody" name="body" rows="4" maxlength="4000"
          placeholder="Anything you want to say. A sentence is plenty."
          >${esc((review && review.body) || '')}</textarea>
        <label class="tick"><input type="checkbox" name="consentPublic"${
          review && review.consent_public ? ' checked' : ''}>
          <span>You may quote me</span></label>
        <label for="rauthor" class="dim small">Credited as</label>
        <input id="rauthor" name="authorName" maxlength="120"
          placeholder="${esc(b.client_name)}" value="${esc((review && review.author_name) || '')}">

        <hr>
        <p class="lede" style="margin-bottom:.4rem;">Who else would love this?</p>
        <p class="dim small">A name is enough. ${esc(advisor)} will do the rest, and will
          say you sent them.</p>
        <div class="refrow">
          <input name="referName" maxlength="120" placeholder="Their name">
          <input name="referEmail" type="email" maxlength="254" placeholder="Email, if you have it">
          <input name="referPhone" maxlength="40" placeholder="Or a phone number">
        </div>

        <div class="hp" aria-hidden="true"><label>Company website<input name="company_website"
          tabindex="-1" autocomplete="off"></label></div>
        <button type="submit" class="obtn">Send it</button>
        <p id="review-said-back" class="dim small" hidden></p>
      </form>
    </section>` : ''}

    <section class="card pad">
      <h2>Questions</h2>
      <p class="lede">${esc(advisor)}${b.agency_name ? ` at ${esc(b.agency_name)}` : ''} is
        looking after this trip.</p>
      <p class="contact">
        ${b.notify_email || b.advisor_email
          ? `<a href="mailto:${esc(b.notify_email || b.advisor_email)}">${
              esc(b.notify_email || b.advisor_email)}</a>` : ''}
        ${b.advisor_phone ? `<span class="dim"> · </span><a href="tel:${esc(b.advisor_phone)}">${
          esc(b.advisor_phone)}</a>` : ''}
      </p>
      ${threadBlock(trip.messages, advisor, b.client_name)}
      <form id="say" novalidate>
        <label for="body">${trip.messages.length
          ? 'Write back' : 'Or leave a note and they will come back to you'}</label>
        <textarea id="body" name="body" rows="4" maxlength="2000"
          placeholder="Anything you want to ask or change."></textarea>
        <div class="hp" aria-hidden="true"><label>Company website<input name="company_website" tabindex="-1"
          autocomplete="off"></label></div>
        <button type="submit">Send it</button>
        <p class="err" id="err" hidden></p>
      </form>
      <p class="dim small" style="margin:.7rem 0 0;">Anyone with this link can read what is
        written here, so keep anything private for email or the phone.</p>
    </section>

    ${back ? '' : `<p class="portalnote dim small">Everything in one place:
      <a href="/portal">sign in with the email address they have for you</a> to see every trip
      you have with them, what is owed and when, and your documents. No password to remember,
      and no link to keep hold of.</p>`}

    <div class="printbar">
      <button type="button" id="print-it">Print or save as PDF</button>
      <span class="dim small">Takes the itinerary and the costs. Leaves out the note box.</span>
    </div>

    <footer class="foot" data-url="${esc(`${appUrl(env)}/t/${b.share_code}`)}">
      <!-- Who to ring, on paper as well as on screen, is the Questions card a
           few inches above: the advisor, the agency, the email and the phone,
           and it prints. This footer used to repeat all four in a printonly
           block, so a printed proposal named the advisor twice, the agency
           three times, and pushed the last inch of the itinerary onto a sheet
           of its own. What is left is the agency's name and, on paper, the
           address of the live page. -->
      ${b.agency_name ? `<p>${esc(b.agency_name)}</p>` : ''}
      ${b.seller_of_travel ? `<p class="dim">${esc(b.seller_of_travel)}</p>` : ''}
      <p class="dim small"><a href="/privacy">Privacy policy</a></p>
    </footer>
    ${home ? REVIEW_SCRIPT : ''}
    ${SAY_SCRIPT}
    ${DECLINE_SCRIPT}
    ${DECIDE_SCRIPT}
    ${UPLOAD_SCRIPT}
    ${CHOOSE_SCRIPT}
    ${PRINT_SCRIPT}`;

  return html(page(b.itinerary || b.product_name || 'Your trip', body,
    await brandForUser(env, b.user_id), b.share_code));
}

const PAYMENT_WORD = {
  deposit: 'Deposit', installment: 'Installment', final: 'Final payment', refund: 'Refund',
};

const dayGap = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/** The few facts a client wants at a glance, under the trip's name: how long, how many, and how long until. */
function heroChips(b, nn, guests, today) {
  const chips = [];
  if (b.status === 'cancelled') chips.push('<span class="chip go">Cancelled</span>');
  else if (b.depart_date) {
    const gap = dayGap(today, b.depart_date);
    if (gap > 0) chips.push(`<span class="chip go">${gap} ${gap === 1 ? 'day' : 'days'} to go</span>`);
    else if (b.return_date && today <= b.return_date) chips.push('<span class="chip go">You are on your trip</span>');
    else if (b.return_date && today > b.return_date) chips.push('<span class="chip go">Welcome home</span>');
    else chips.push('<span class="chip go">Today is the day</span>');
  }
  if (nn) chips.push(`<span class="chip">${nn} ${nn === 1 ? 'night' : 'nights'}</span>`);
  if (guests) chips.push(`<span class="chip">${guests} ${guests === 1 ? 'traveller' : 'travellers'}</span>`);
  return chips.length ? `<div class="chips">${chips.join('')}</div>` : '';
}

/** The person looking after this trip, with a way to reach them in one tap, right under the trip's banner. */
function advisorStrip(b, advisor) {
  const email = b.notify_email || b.advisor_email;
  if (!advisor || (!email && !b.advisor_phone)) return '';
  const initials = String(advisor).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  return `<section class="card adv">
      <span class="av" aria-hidden="true">${esc(initials || '?')}</span>
      <div class="who"><strong>${esc(advisor)}</strong><span class="dim small">${esc(b.agency_name ? `Your advisor at ${b.agency_name}` : 'Your advisor')}</span></div>
      <div class="acts">${b.advisor_phone ? `<a href="tel:${esc(b.advisor_phone)}">Call</a>` : ''}${email ? `<a href="mailto:${esc(email)}">Email</a>` : ''}</div>
    </section>`;
}

/**
 * What is coming up, in order: each payment with whether it is paid, the two things worth doing before
 * leaving, the day they go and the day they are back. A client reads the page to find out what happens next,
 * and until now the answer was spread over three cards.
 */
function comingUp(b, payments, today) {
  const rows = [];
  for (const p of payments || []) {
    if (p.kind === 'refund' || !(p.paid_date || p.due_date)) continue;
    rows.push({
      on: p.paid_date || p.due_date, done: Boolean(p.paid_date),
      label: `${p.kind === 'final' ? (p.paid_date ? 'Balance paid' : 'Balance due') : (PAYMENT_WORD[p.kind] || 'Payment')}, ${money(p.amount_cents)}`,
      note: p.paid_date ? 'Paid' : (p.due_date < today ? 'Overdue, your advisor will be in touch' : 'Due'),
      late: !p.paid_date && p.due_date < today,
    });
  }
  const add = (on, label, note) => rows.push({ on, label, note, done: on < today });
  if (b.depart_date) {
    if (dayGap(today, b.depart_date) > 60) add(isoPlus(b.depart_date, -60), 'Check passports and travel documents', 'A good week for it');
    const ci = checkinFor(b.supplier);
    const openDays = checkinReminderDays(b.supplier);
    if (dayGap(today, b.depart_date) > openDays) {
      add(isoPlus(b.depart_date, -openDays), ci ? `Online check-in opens with ${ci.line}` : 'Online check-in', ci ? ci.good : 'Usually opens about now');
    }
    add(b.depart_date, 'Your trip begins', '');
  }
  if (b.return_date) add(b.return_date, 'Welcome home', '');
  rows.sort((x, y) => (x.on < y.on ? -1 : x.on > y.on ? 1 : 0));
  if (rows.length < 2) return '';
  const next = rows.findIndex((r) => !r.done);
  return `<section class="card pad">
      <h2>What is coming up</h2>
      <ol class="tl">${rows.map((r, i) => {
        const gap = dayGap(today, r.on);
        const when = `${shortDate(r.on)}${r.done ? '' : gap === 0 ? ', today' : gap > 0 ? `, in ${gap} ${gap === 1 ? 'day' : 'days'}` : ''}`;
        return `<li class="${r.late ? 'late' : r.done ? 'done' : i === next ? 'next' : ''}"><span class="dot"></span>
          <div><strong>${esc(r.label)}</strong><span class="when">${esc(when)}${r.note ? ` &middot; ${esc(r.note)}` : ''}</span></div></li>`;
      }).join('')}</ol>
    </section>`;
}

const isoPlus = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/**
 * The client answering "how was it" and "who else would love this".
 *
 * Public, like the page it is posted from, and behind the same share code. The
 * work is in reviews.js; this resolves the code and hands it the booking.
 */
export async function handleTripReview(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');

  const today = new Date().toISOString().slice(0, 10);
  if (!tripIsOver(trip.booking, today)) {
    return badRequest('This asks how a trip was, so it waits until the trip is over.');
  }

  const out = await submitReview(env, request, trip.booking, await readJson(request));
  if (out.error) return badRequest(out.error);

  // Told once, in the words that match what they actually did. "Thanks" for a
  // review and "thanks" for a name they have just handed over are not the same
  // sentence, and the second one deserves the better of the two.
  const message = out.referred && out.reviewed
    ? `Thank you, and thank you for ${out.referred.name}. They will hear from us.`
    : out.referred
      ? `Thank you. ${out.referred.name} will hear from us, and we will say you sent them.`
      : 'Thank you. That means a great deal.';
  return json({ ok: true, message });
}

export async function handleTripMessage(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');

  const body = await readJson(request);
  // A bot fills every field it finds. Thanked rather than told, so it learns
  // nothing about which of the two it was.
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const text = cleanText(body.body, 2000);
  if (!text) return badRequest('Write something first.');

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`trip:${code}:${ip}`)).slice(0, 32) : null;
  if (ipHash) {
    const seen = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM trip_messages
        WHERE booking_id = ? AND user_id = ? AND ip_hash = ? AND created_at > ?`
    ).bind(trip.booking.id, trip.booking.user_id, ipHash, now() - 3600).first();
    if ((seen?.n || 0) >= 10) {
      return json({ error: 'That is a lot of notes. Give them a ring instead.' }, 429);
    }
  }

  await env.DB.prepare(
    `INSERT INTO trip_messages (id, booking_id, user_id, body, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(uid(), trip.booking.id, trip.booking.user_id, text, ipHash, now()).run();

  // Best effort, and after the row: a note that is saved but not announced is
  // a note the advisor finds; one that is announced but not saved is gone.
  try {
    await sendTripMessageEmail(env, {
      to: trip.booking.notify_email || trip.booking.advisor_email,
      firstName: trip.booking.first_name,
      clientName: trip.booking.client_name,
      tripName: trip.booking.itinerary || trip.booking.product_name || 'their trip',
      body: text,
      href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(trip.booking.id)}`,
    });
  } catch (e) {
    console.error('trip message mail', e);
  }

  return json({ ok: true, message: 'Sent. They will come back to you.' });
}

/**
 * The client picks one of the options.
 *
 * The page has shown these for a long time and asked the client to describe
 * their pick in a message, which the advisor then transcribed. That is a
 * proposal stopping one step short of the only thing a proposal is for.
 *
 * Deliberately does not set the price on the reservation, and does not book
 * anything. A client tapping a button is a decision to confirm, not money
 * moving, and this portal never moves money on its own: the advisor applies
 * the price, exactly as they do when they take the answer over the phone.
 */
/**
 * A document, sent in by the client.
 *
 * The other direction has existed since documents were built. This one is the
 * passport photo that used to arrive as an email attachment, which is the
 * thing this page exists to replace.
 *
 * Open to whoever holds the trip link, so it is guarded three ways. The type
 * list is the one that matters: without it an R2 bucket with a public write
 * path is somewhere to host anything at all. The size limit is the advisor's
 * storage bill. The hourly cap is so a script cannot fill either.
 *
 * Filed as the advisor's own document against their own trip, marked as having
 * come from the client, and shared back so the sender can see it arrived.
 */
export async function handleTripUpload(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');
  if (!docsReady(env)) return badRequest('File storage is not set up yet.');

  const b = trip.booking;
  let form;
  try { form = await request.formData(); } catch { form = null; }
  const file = form && form.get('file');
  if (!file || typeof file === 'string' || !file.arrayBuffer) {
    return badRequest('Choose a file to send.');
  }

  // What a traveller actually sends. Everything else is refused by name, so
  // somebody who picked the wrong thing is told which kinds work rather than
  // left guessing.
  const ALLOWED = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic',
    'image/heif': 'heif', 'image/webp': 'webp', 'application/pdf': 'pdf',
  };
  const type = String(file.type || '').toLowerCase();
  if (!ALLOWED[type]) {
    return badRequest('Send a photo or a PDF. Other kinds of file are not accepted here.');
  }
  if (!file.size) return badRequest('That file is empty.');
  if (file.size > MAX_BYTES) {
    return badRequest(`That file is ${Math.round(file.size / 1024 / 1024)}MB. The limit is 10MB.`);
  }

  // Per trip rather than per address, because the link is the only identity
  // this page has and an address changes faster than a link does.
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM documents
      WHERE booking_id = ? AND user_id = ? AND from_client = 1 AND created_at > ?`
  ).bind(b.id, b.user_id, now() - 3600).first().catch(() => ({ n: 0 }));
  if ((recent?.n || 0) >= 12) {
    return json({ error: 'That is a lot of files at once. Try again a little later.' }, 429);
  }

  const CLIENT_CATEGORIES = ['other', 'passport', 'visa', 'insurance', 'air'];
  const category = oneOf(form.get('category'), CLIENT_CATEGORIES);
  const filename = safeName(file.name);
  const id = uid();
  const key = `${b.user_id}/${b.id}/${id}-${filename}`;

  await env.DOCS.put(key, file.stream(), { httpMetadata: { contentType: type } });

  const ts = now();
  await env.DB.prepare(
    `INSERT INTO documents
       (id, user_id, booking_id, object_key, filename, content_type, size_bytes,
        category, shared, from_client, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
  ).bind(id, b.user_id, b.id, key, filename, type, file.size, category, ts, ts).run();

  // Told, or it sits there. The filename is left out for the same reason the
  // advisor's own upload leaves it out: a passport scan named after its owner
  // does not belong in a notification.
  await db.logActivity(env, b.user_id, 'document.add',
    `${b.client_name || 'A client'} sent a ${category}`, { bookingId: b.id, fromClient: true });

  // Same shape the note email uses. It takes an address and a first name, not
  // a user id: passing an id leaves `to` undefined, the helper returns
  // { skipped: true }, and the advisor is never told at all.
  await sendTripMessageEmail(env, {
    to: b.notify_email || b.advisor_email,
    firstName: b.first_name,
    clientName: b.client_name || 'Your client',
    tripName: b.itinerary || b.product_name || 'their trip',
    body: `They sent a ${category} through their trip page. It is on the reservation, `
      + 'under Documents.',
    href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(b.id)}`,
  }).catch((e) => { console.error('upload notice', e); });

  return json({ ok: true, id, filename, category }, 201);
}

/**
 * Whether a client may answer this quote at all.
 *
 * Sent, or shared as a link, and still a quote. Those two are the same act
 * from the client's side: the advisor decided they may see the price. A quote
 * nobody has sent is still being written, and answering one would be replying
 * to a question that has not been asked.
 *
 * Separate from options_open, which governs only whether the options on a
 * quote can be picked between. The two were one thing while declining was the
 * only answer, and that left every single-price quote unanswerable: most
 * quotes carry one price and no options, so most quotes could not be replied
 * to at all except by email.
 */
function answerable(booking) {
  return booking.status === 'quoted' && Boolean(booking.quote_sent_at || booking.shared_at);
}

/**
 * Yes.
 *
 * Only where there is nothing to choose between. Where an advisor has offered
 * options, picking one is the yes and says which one; a bare accept beside
 * three cabins would be an answer nobody could act on, and the advisor would
 * have to ring and ask what had just been agreed.
 *
 * Records the answer and nothing else. Booking is the advisor's act: the
 * vendor has to be rung, the space has to still be there, and a reservation
 * that moved itself to booked because somebody pressed a button on a web page
 * would put money into production that nobody has taken.
 */
export async function handleClientAccept(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');

  if (!answerable(trip.booking)) {
    return badRequest('This quote is not taking answers. Get in touch and they will sort it.');
  }
  if (trip.options.length) {
    return badRequest('Choose one of the options and that is your yes.');
  }

  const body = await readJson(request);
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const note = cleanText(body.note, 500);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`accept:${code}:${ip}`)).slice(0, 32) : null;

  const owner = trip.booking.user_id;
  const ts = now();

  await env.DB.prepare(
    `UPDATE bookings SET accepted_at = ?, declined_at = NULL, declined_reason = NULL,
            updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(ts, ts, trip.booking.id, owner).run();

  await env.DB.prepare(
    `INSERT INTO trip_messages (id, booking_id, user_id, body, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(uid(), trip.booking.id, owner,
         note ? `Said yes to the quote: ${note}` : 'Said yes to the quote.', ipHash, ts).run();

  // The next step is already there for the page to show when it reloads.
  await ensureWaiver(env, trip.booking).catch((e) => console.error('waiver on accept', e));

  await fireTrigger(env, tenantFor(env, trip.booking), 'quote.accepted', {
    bookingId: trip.booking.id,
    contactId: trip.booking.ghl_contact_id || null,
    name: trip.booking.client_name,
    amount: trip.booking.gross_cents || 0,
  }, { key: `quote.accepted:${trip.booking.id}` });

  try {
    await sendQuoteAcceptedEmail(env, {
      to: trip.booking.notify_email || trip.booking.advisor_email,
      firstName: trip.booking.first_name,
      clientName: trip.booking.client_name,
      tripName: trip.booking.itinerary || trip.booking.product_name || 'their trip',
      amountCents: trip.booking.gross_cents || 0,
      note,
      href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(trip.booking.id)}`,
    });
  } catch (e) {
    console.error('quote accepted mail', e);
  }

  return json({
    ok: true,
    message: 'Thank you. Your advisor will confirm it with you and nothing is booked yet.',
  });
}

/**
 * None of these.
 *
 * The other half of a quote, and the half that was missing. A client could say
 * yes to one option and nothing at all to the set of them, so the only way to
 * say no was to reply to an email, and most people do not reply: they stop
 * opening it. The proposal then sat in "Opened, no answer" for ever, which is
 * the advisor's follow-up list, so the follow-up list slowly filled with
 * people who had already decided.
 *
 * Behind the same switch as choosing. A quote the advisor has not opened for
 * answers cannot be declined either, because a client saying no to something
 * still being written is answering a question nobody asked yet.
 *
 * The reason is optional and free text. A dropdown would have to guess the
 * choices, and "too much", "the dates moved" and "we booked with my sister's
 * friend" are three completely different next moves for the advisor, only one
 * of which is a lost client.
 */
export async function handleClientDecline(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');

  // Not options_open: a quote with no options to open still deserves a no.
  // See answerable() above for why those two were ever the same question.
  if (!answerable(trip.booking)) {
    return badRequest('This quote is not taking answers. Get in touch and they will sort it.');
  }

  const body = await readJson(request);
  // The same honeypot the note box and the choose button use.
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const reason = cleanText(body.reason, 500);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`decline:${code}:${ip}`)).slice(0, 32) : null;

  const owner = trip.booking.user_id;
  const ts = now();

  // A no clears the yes, across the whole reservation rather than one group.
  // Choosing is per part of the trip because a cabin and an insurance policy
  // are separate questions; declining is not, because "none of these work"
  // is about the proposal and there is nothing left standing under it.
  await env.DB.prepare(
    `UPDATE quote_options SET chosen = 0, chosen_at = NULL, chosen_by = NULL, updated_at = ?
      WHERE booking_id = ? AND user_id = ?`
  ).bind(ts, trip.booking.id, owner).run();

  await env.DB.prepare(
    `UPDATE bookings SET declined_at = ?, declined_reason = ?, accepted_at = NULL,
            updated_at = ?
      WHERE id = ? AND user_id = ?`
  ).bind(ts, reason || null, ts, trip.booking.id, owner).run();

  // Into the conversation as well, so the no and everything else they have
  // said sit in one place rather than two.
  await env.DB.prepare(
    `INSERT INTO trip_messages (id, booking_id, user_id, body, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(uid(), trip.booking.id, owner,
         reason ? `Said none of the options work: ${reason}`
           : 'Said none of the options work.', ipHash, ts).run();

  // Keyed on the reservation, so somebody pressing it twice is one no.
  await fireTrigger(env, tenantFor(env, trip.booking), 'quote.declined', {
    bookingId: trip.booking.id,
    contactId: trip.booking.ghl_contact_id || null,
    name: trip.booking.client_name,
    reason: reason || '',
  }, { key: `quote.declined:${trip.booking.id}` });

  try {
    await sendQuoteDeclinedEmail(env, {
      to: trip.booking.notify_email || trip.booking.advisor_email,
      firstName: trip.booking.first_name,
      clientName: trip.booking.client_name,
      tripName: trip.booking.itinerary || trip.booking.product_name || 'their trip',
      reason,
      href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(trip.booking.id)}`,
    });
  } catch (e) {
    console.error('quote declined mail', e);
  }

  return json({
    ok: true,
    message: 'Thank you for telling us. Your advisor will be in touch.',
  });
}

export async function handleClientChoose(request, env, code) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('This trip page is not available.');

  // Shut unless the advisor opened it. A quote still being written should not
  // be answerable, and one already settled on the phone should not be
  // contradicted by the page.
  if (!trip.booking.options_open) {
    return badRequest('This quote is not taking answers. Get in touch and they will sort it.');
  }

  const body = await readJson(request);
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const optionId = clean(body.optionId, 64);
  const option = trip.options.find((o) => o.id === optionId);
  if (!option) return badRequest('That is not one of the options.');

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`choose:${code}:${ip}`)).slice(0, 32) : null;

  const owner = trip.booking.user_id;
  const ts = now();

  // One at a time within a group, not across the whole reservation. The group
  // is the part of the trip the option belongs to, or the trip itself. Without
  // this, a client choosing their cabin would clear the insurance they picked
  // a moment earlier and watch their own answer vanish.
  // Plain strings rather than a { sql, binds } pair: check-scope refuses a
  // write that names user_id and also interpolates ${something.sql}, because
  // that shape is how a write would borrow a viewing scope.
  const sameGroup = option.component_id ? 'component_id = ?' : 'component_id IS NULL';
  const groupBinds = option.component_id ? [option.component_id] : [];

  await env.DB.prepare(
    `UPDATE quote_options SET chosen = 0, chosen_at = NULL, chosen_by = NULL, updated_at = ?
      WHERE booking_id = ? AND user_id = ? AND ${sameGroup}`
  ).bind(ts, trip.booking.id, owner, ...groupBinds).run();

  await env.DB.prepare(
    `UPDATE quote_options SET chosen = 1, chosen_at = ?, chosen_by = 'client', updated_at = ?
      WHERE id = ? AND booking_id = ? AND user_id = ?`
  ).bind(ts, ts, option.id, trip.booking.id, owner).run();

  // Picking one undoes a no. People change their minds, and a proposal filed
  // under "they said no" while the client is looking at the option they have
  // just chosen is the portal arguing with its own page.
  await env.DB.prepare(
    `UPDATE bookings SET declined_at = NULL, declined_reason = NULL, updated_at = ?
      WHERE id = ? AND user_id = ? AND declined_at IS NOT NULL`
  ).bind(ts, trip.booking.id, owner).run();

  // Written into the conversation as well, so the choice and everything else
  // they have said sit in one place rather than two.
  await env.DB.prepare(
    `INSERT INTO trip_messages (id, booking_id, user_id, body, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(uid(), trip.booking.id, owner,
         `Chose "${option.label}" from the options.`, ipHash, ts).run();

  await ensureWaiver(env, trip.booking).catch((e) => console.error('waiver on choose', e));

  // The client has just said yes and is still paying attention, which is the
  // moment to send the form, start the deposit reminder, say thank you. Fired
  // after the choice is recorded, so an automation that reads the booking sees
  // the answer rather than the question. Keyed on the option, because changing
  // their mind and changing it back is a correction and not a second yes.
  await fireTrigger(env, tenantFor(env, trip.booking), 'option.chosen', {
    bookingId: trip.booking.id,
    contactId: trip.booking.ghl_contact_id || null,
    name: trip.booking.client_name,
    option: option.label,
    amount: option.amount_cents || 0,
    part: option.component_id ? 'part of the trip' : 'the whole trip',
    chosen_by: 'client',
  }, { key: `option.chosen:${option.id}` });

  try {
    await sendOptionChosenEmail(env, {
      to: trip.booking.notify_email || trip.booking.advisor_email,
      firstName: trip.booking.first_name,
      clientName: trip.booking.client_name,
      tripName: trip.booking.itinerary || trip.booking.product_name || 'their trip',
      optionLabel: option.label,
      amountCents: option.amount_cents,
      href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(trip.booking.id)}`,
    });
  } catch (e) {
    console.error('option chosen mail', e);
  }

  return json({
    ok: true,
    chosen: option.id,
    message: 'Thank you. They will confirm it with you shortly.',
  });
}

/** One shared document, fetched through the trip page rather than by key. */
export async function serveTripDocument(request, env, code, docId) {
  const trip = await loadTrip(env, clean(code, 40));
  if (!trip) return notFound('Not available.');
  const doc = trip.documents.find((d) => d.id === docId);
  if (!doc) return notFound('Not available.');

  const row = await env.DB.prepare(
    `SELECT object_key, filename, content_type FROM documents
      WHERE id = ? AND booking_id = ? AND user_id = ? AND shared = 1`
  ).bind(docId, trip.booking.id, trip.booking.user_id).first();
  if (!row) return notFound('Not available.');

  const object = await env.DOCS.get(row.object_key);
  if (!object) return notFound('That file is no longer stored.');

  return new Response(object.body, {
    headers: {
      'Content-Type': row.content_type || 'application/octet-stream',
      'Content-Disposition': `inline; filename="${row.filename.replace(/["\\]/g, '')}"`,
      'Cache-Control': 'private, no-store',
    },
  });
}

function html(markup, status = 200) {
  return new Response(markup, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' },
  });
}

// Split so it cannot close the page early if this file is ever templated into
// something else. The same trick the group page uses.
const PRINT_SCRIPT = `<scr${''}ipt>
document.getElementById('print-it').addEventListener('click', function () {
  window.print();
});
</scr${''}ipt>`;

const DECLINE_SCRIPT = `<scr${''}ipt>
(function () {
  var open = document.getElementById('decline-open');
  var form = document.getElementById('decline-form');
  var send = document.getElementById('decline-send');
  if (!open || !form || !send) return;
  open.addEventListener('click', function () {
    form.hidden = false;
    open.hidden = true;
    var why = document.getElementById('decline-why');
    if (why) why.focus();
  });
  send.addEventListener('click', async function () {
    var said = document.getElementById('choose-said');
    var why = document.getElementById('decline-why');
    send.disabled = true;
    send.textContent = 'One moment...';
    try {
      var res = await fetch(location.pathname + '/decline', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: why ? why.value : '', company_website: '' }),
      });
      var data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'That did not go through.');
      said.innerHTML = '<p class="ochose">' + data.message + '</p>';
      setTimeout(function () { location.reload(); }, 1400);
    } catch (ex) {
      said.innerHTML = '<p class="oerr">' + ex.message + '</p>';
      send.disabled = false;
      send.textContent = 'Send it';
    }
  });
})();
</scr${''}ipt>`;

const DECIDE_SCRIPT = `<scr${''}ipt>
(function () {
  var yes = document.getElementById('say-yes');
  var no = document.getElementById('say-no');
  var form = document.getElementById('decide-form');
  var send = document.getElementById('decide-send');
  var label = document.getElementById('decide-label');
  var said = document.getElementById('decide-said');
  if (!yes || !no || !form || !send) return;
  var answer = null;

  function open(which) {
    answer = which;
    form.hidden = false;
    yes.classList.toggle('on', which === 'yes');
    no.classList.toggle('on', which === 'no');
    label.textContent = which === 'yes'
      ? 'Anything you want to add? Optional.'
      : 'If you would like to say why, it helps. Entirely optional.';
    var why = document.getElementById('decide-why');
    if (why) why.focus();
  }
  yes.addEventListener('click', function () { open('yes'); });
  no.addEventListener('click', function () { open('no'); });

  send.addEventListener('click', async function () {
    if (!answer) return;
    var why = document.getElementById('decide-why');
    send.disabled = true;
    send.textContent = 'One moment...';
    try {
      var res = await fetch(location.pathname + (answer === 'yes' ? '/accept' : '/decline'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(answer === 'yes'
          ? { note: why ? why.value : '', company_website: '' }
          : { reason: why ? why.value : '', company_website: '' }),
      });
      var data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'That did not go through.');
      said.innerHTML = '<p class="ochose">' + data.message + '</p>';
      setTimeout(function () { location.reload(); }, 1400);
    } catch (ex) {
      said.innerHTML = '<p class="oerr">' + ex.message + '</p>';
      send.disabled = false;
      send.textContent = 'Send it';
    }
  });
})();
</scr${''}ipt>`;

const CHOOSE_SCRIPT = `<scr${''}ipt>
document.querySelectorAll('[data-choose]').forEach(function (b) {
  b.addEventListener('click', async function () {
    var said = document.getElementById('choose-said');
    // Every button, not just this one: two requests in flight would race to
    // decide which option is the chosen one.
    var all = document.querySelectorAll('[data-choose]');
    all.forEach(function (x) { x.disabled = true; });
    b.textContent = 'One moment...';
    try {
      var res = await fetch(location.pathname + '/choose', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optionId: b.dataset.choose, company_website: '' }),
      });
      var data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'That did not go through.');
      said.innerHTML = '<p class="ochose">' + data.message + '</p>';
      // Reloaded rather than patched, so the page they are looking at is the
      // page the advisor is looking at.
      setTimeout(function () { location.reload(); }, 1200);
    } catch (ex) {
      said.innerHTML = '<p class="oerr">' + ex.message + '</p>';
      all.forEach(function (x) { x.disabled = false; });
      b.textContent = 'Choose this one';
    }
  });
});
</scr${''}ipt>`;

const UPLOAD_SCRIPT = `<scr${''}ipt>
(function () {
  const form = document.getElementById('upload');
  if (!form) return;
  const said = document.getElementById('up-said');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    said.hidden = false;
    said.textContent = 'Sending...';
    try {
      const res = await fetch(location.pathname + '/upload', {
        method: 'POST',
        body: new FormData(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'That did not send.');
      said.textContent = 'Sent. Your advisor has it.';
      // Straight back, so the file shows in the list above rather than the
      // page claiming something the list does not show.
      setTimeout(() => location.reload(), 900);
    } catch (err) {
      said.textContent = err.message;
      button.disabled = false;
    }
  });
}());
</scr${''}ipt>`;

const SAY_SCRIPT = `<scr${''}ipt>
document.getElementById('say').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const button = form.querySelector('button');
  const err = document.getElementById('err');
  err.hidden = true;
  button.disabled = true;
  try {
    const res = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: form.body.value,
        company_website: form.company_website.value,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'That did not send.');
    form.innerHTML = '<p class="sent">' + data.message + '</p>';
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    button.disabled = false;
  }
});
</scr${''}ipt>`;

const REVIEW_SCRIPT = `<scr${''}ipt>
(function () {
  var form = document.getElementById('review');
  if (!form) return;
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var button = form.querySelector('button');
    var said = document.getElementById('review-said-back');
    var rating = form.querySelector('input[name=rating]:checked');
    said.hidden = true;
    button.disabled = true;
    try {
      var res = await fetch(location.pathname.replace(/\\/$/, '') + '/review', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rating: rating ? rating.value : null,
          body: form.body.value,
          consentPublic: form.consentPublic.checked,
          authorName: form.authorName.value,
          referName: form.referName.value,
          referEmail: form.referEmail.value,
          referPhone: form.referPhone.value,
          company_website: form.company_website.value,
        }),
      });
      var data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'That did not send.');
      form.innerHTML = '<p class="sent">' + (data.message || 'Thank you.') + '</p>';
    } catch (ex) {
      said.textContent = ex.message;
      said.hidden = false;
      button.disabled = false;
    }
  });
}());
</scr${''}ipt>`;

/**
 * The shell every client-facing page is drawn in.
 *
 * `code` is the trip's share code where there is one. With it the page offers
 * itself to the phone as something to keep: an icon on the home screen that
 * opens straight to this trip, without an app store and without anything to
 * install. Travefy sells that as a product; on a page the client already has a
 * link to, it is a manifest and four meta tags.
 *
 * Deliberately not a service worker, yet. This page says what somebody owes
 * and when, and a cached copy of that is worse than no copy: the one time
 * offline matters is at an airport, which is exactly when a stale balance or a
 * superseded document would be believed. Offline can come once there is
 * somewhere honest to put "shown as of Tuesday".
 */
export function page(title, body, brand, code) {
  const b = brand || DEFAULT_BRAND;
  const accent = readableOnWhite(b.color) ? b.color : DEFAULT_BRAND.color;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} | ${esc(b.name)}</title>
<link rel="icon" href="/logo-mark.png" type="image/png">
<meta name="theme-color" content="${esc(accent)}">
${code ? `<link rel="manifest" href="/t/${esc(code)}/app.webmanifest">` : ''}
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="${esc(title).slice(0, 24)}">
<link rel="apple-touch-icon" href="/logo-mark.png">
<style>
  :root {
    --navy:${accent}; --navy-d:#0d2347; --teal:#14788a; --ink:#2f4459;
    --dim:#5c7286; --line:#e2ebf4; --shell:#f7fafb; --ok:#1f7a5a; --late:#b3382a;
  }
  *{box-sizing:border-box}
  body{margin:0;background:linear-gradient(180deg,#e6eff7 0,var(--shell) 380px) no-repeat,var(--shell);color:var(--ink);
    font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    -webkit-font-smoothing:antialiased;padding:2rem 1rem 4rem}
  .wrap{max-width:720px;margin:0 auto}
  .backlink{margin:0 0 .9rem}
  .paybtn{display:inline-block;background:var(--navy);color:#fff;text-decoration:none;
    padding:.55rem 1.1rem;border-radius:8px;font-weight:600;font-size:.95rem}
  .backlink a{color:var(--dim);text-decoration:none;font-size:.9rem}
  .backlink a:hover{color:var(--navy)}
  .brand{display:flex;align-items:center;gap:.7rem;margin-bottom:1.5rem;padding-bottom:1rem;
    border-bottom:1px solid var(--line)}
  .brand img{width:44px;height:44px;border-radius:12px;object-fit:contain;background:#fff;
    box-shadow:0 1px 3px rgba(15,28,43,.12)}
  .brand b{font-size:1rem;letter-spacing:.26em;text-transform:uppercase;color:var(--navy);font-weight:650}
  .brand small{display:block;font-size:.62rem;letter-spacing:.06em;color:var(--teal)}
  /* The itinerary. A time rail down the left so the eye can run the day
     without reading it, and the day heading sticky enough to stay useful on a
     fourteen night sailing. */
  .itin-day{margin:0 0 1.4rem}
  .itin-daylabel{display:flex;align-items:baseline;gap:.6rem;margin:0 0 .5rem;
    padding-bottom:.35rem;border-bottom:1px solid var(--line);font-size:.95rem}
  .itin-daylabel strong{color:var(--navy)}
  .itin-daylabel span{font-size:.8rem;color:var(--dim)}
  .itin-list{list-style:none;margin:0;padding:0}
  .itin-list.anytime{margin:0 0 1.4rem;padding-bottom:1rem;border-bottom:1px solid var(--line)}
  /* Wide enough for a full range on one line: "10:00am - 11:00am" measures
     123px at this size, so 8rem holds it with room to spare. Fixed rather than
     max-content because each item is its own grid, and sizing to content makes
     every row's title start somewhere different down a list people scan. */
  .itin-item{display:grid;grid-template-columns:8rem 1fr auto;gap:.7rem;
    padding:.6rem 0;align-items:start}
  /* Each time unbreakable, the range between them breakable.
     It used to be one nowrap span in a fixed 4.2rem column, so
     "10:00am - 11:00am" needed 123px, got 67px, and the 45px it could not fit
     ran straight underneath the kind label: every itinerary item with a start
     and an end time printed "ACTIVITY" on top of its own end time, on every
     phone and on every printed copy. Wrapping instead of overflowing makes the
     overlap impossible rather than dependent on how wide the column happens to
     be. The dash rides with the start time so a wrapped line never opens on
     one. */
  .itin-when{font-size:.82rem;color:var(--dim);font-variant-numeric:tabular-nums;
    padding-top:.1rem}
  .itin-when > span{white-space:nowrap}
  .itin-what{display:flex;flex-direction:column;gap:.15rem;min-width:0}
  .itin-kind{font-size:.66rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;
    color:var(--teal)}
  .itin-what strong{color:var(--navy);font-weight:600}
  .itin-where{font-size:.85rem;color:var(--dim)}
  .itin-detail{font-size:.9rem;white-space:pre-wrap;margin-top:.15rem}
  .itin-conf{font-size:.78rem;color:var(--dim);margin-top:.2rem}
  .itin-pic{width:84px;height:62px;object-fit:cover;border-radius:8px;flex:none}
  .itin-empty{margin:.2rem 0 0;font-size:.9rem;color:var(--dim)}
  @media (max-width:560px){
    /* Fixed again on a phone, where a full range in one column would leave
       too little for the title. 5rem fits "10:00am -" on one line, so a range
       breaks once and cleanly. */
    .itin-item{grid-template-columns:5rem 1fr}
    .itin-pic{display:none}
  }

  .printbar{display:flex;align-items:center;gap:.7rem;flex-wrap:wrap;margin:0 0 1.6rem}
  .printbar button{border:1px solid var(--navy);background:#fff;color:var(--navy);font:inherit;
    font-size:.85rem;font-weight:650;padding:.5rem 1.1rem;border-radius:999px;cursor:pointer}
  .printbar button:hover{background:var(--navy);color:#fff}
  .small{font-size:.8rem}
  /* Where an itinerary line says a place, offer to open it in whatever maps
     app the reader already uses. A link rather than an embedded map: an embed
     needs a key and puts somebody else's script on a page a client opens. */
  .itin-map{font-size:.78rem;text-decoration:none;color:var(--navy);border-bottom:1px dotted}
  .itin-map:hover{color:var(--teal)}

  /* The first thing a client sees: the trip, in the agency's own colour, with how long until they go. */
  .hero{margin:0 0 1.4rem;padding:2rem 1.8rem 1.7rem;border-radius:20px;color:#fff;position:relative;
    overflow:hidden;background:linear-gradient(135deg,var(--navy) 0%,var(--navy-d) 100%);
    box-shadow:0 12px 32px rgba(13,35,71,.22)}
  .hero::after{content:"";position:absolute;right:-60px;top:-60px;width:240px;height:240px;border-radius:50%;
    background:radial-gradient(circle,rgba(255,255,255,.16),rgba(255,255,255,0) 70%);pointer-events:none}
  .hero .eyebrow{color:#a8dbe4}
  .hero h1{color:#fff;font-size:2.1rem}
  .hero .lede{color:rgba(255,255,255,.86)}
  .chips{display:flex;flex-wrap:wrap;gap:.5rem;margin:1.1rem 0 0}
  .chip{display:inline-flex;align-items:center;gap:.4rem;padding:.38rem .85rem;border-radius:999px;
    background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);font-size:.84rem;font-weight:600;
    letter-spacing:.01em}
  .chip.go{background:#fff;color:var(--navy);border-color:#fff}
  /* What is coming up, as a path down the page. */
  ol.tl{list-style:none;margin:0;padding:0 0 0 .3rem}
  .tl li{position:relative;display:flex;gap:.9rem;padding:0 0 1.15rem 1.4rem}
  .tl li:last-child{padding-bottom:0}
  .tl li::before{content:"";position:absolute;left:.42rem;top:1.15rem;bottom:-.1rem;width:2px;background:var(--line)}
  .tl li:last-child::before{display:none}
  .tl .dot{position:absolute;left:0;top:.28rem;width:.95rem;height:.95rem;border-radius:50%;
    background:#fff;border:2px solid var(--navy-300,#95b5d4)}
  .tl .done .dot{background:var(--ok);border-color:var(--ok)}
  .tl .late .dot{background:var(--late);border-color:var(--late)}
  .tl .next .dot{background:var(--teal);border-color:var(--teal);box-shadow:0 0 0 5px rgba(20,120,138,.18)}
  .tl strong{display:block;color:var(--navy);font-weight:650}
  .tl .done strong{color:var(--dim);font-weight:600}
  .tl .when{display:block;font-size:.84rem;color:var(--dim)}
  /* Whoever is looking after the trip, with a way to reach them in one tap. */
  .adv{display:flex;align-items:center;gap:.9rem;padding:.85rem 1.1rem;flex-wrap:wrap}
  .adv .av{flex:none;width:44px;height:44px;border-radius:50%;background:var(--navy);color:#fff;display:grid;
    place-items:center;font-weight:650;font-size:.95rem;letter-spacing:.02em}
  .adv .who{flex:1 1 10rem;min-width:0;display:flex;flex-direction:column}
  .adv .who strong{color:var(--navy);font-weight:650}
  .adv .acts{display:flex;gap:.5rem}
  .adv .acts a{display:inline-block;padding:.5rem 1.1rem;border-radius:999px;border:1px solid var(--navy);
    color:var(--navy);text-decoration:none;font-weight:650;font-size:.88rem}
  .adv .acts a:first-child{background:var(--navy);color:#fff}
  .adv .acts a:hover{opacity:.88}

  @media print {
    /* The page a client keeps. Anything that only works by being clicked is
       noise once it is on paper, and a page break in the middle of Tuesday is
       the one thing a printed itinerary must not do. */
    @page { margin: 14mm; }
    body{background:#fff;padding:0;font-size:11pt}
    .wrap{max-width:none}
    .printbar,.hp,form#say,#say,.obtn,#choose-said,.itin-map,
    .portalnote,.declinebox,#decide{display:none !important}
    .card{border:0;box-shadow:none;padding:0;margin:0 0 12pt;break-inside:avoid}
    .card.pad{padding:0}
    h1{font-size:20pt;margin:0 0 4pt}
    h2{font-size:13pt;margin:0 0 6pt;border-bottom:1px solid #ccc;padding-bottom:3pt}
    a{color:#000;text-decoration:none}
    /* A week of days is taller than a sheet of paper, so the card itself has
       to be allowed to break. Left with the blanket rule on .card, Chrome kept
       the whole itinerary together by pushing it to the next page, and printed
       a sheet with two names on it and nothing else. The days below are what
       must not split, and they say so themselves. */
    .card.itin{break-inside:auto;page-break-inside:auto}
    .itin-day{break-inside:avoid;page-break-inside:avoid}
    .itin-item{break-inside:avoid;page-break-inside:avoid}
    .itin-pic,.opic{display:none}
    .option{break-inside:avoid;border:1px solid #ccc}
    .brand img{width:28px;height:28px;box-shadow:none}
    .hero{background:none;color:#000;padding:0;box-shadow:none;border-radius:0}
    .hero::after,.chips{display:none}
    .hero h1,.hero .lede,.hero .eyebrow{color:#000}
    h2::before{display:none}
    /* Two lines, and they belong together: left free to break, the address
       went over on its own and the proposal ended on a sheet of paper
       carrying one sentence. */
    .foot{break-inside:avoid;page-break-inside:avoid}
    /* The address of the live page, so a printed copy can find its way back
       to the one that is up to date. */
    .foot::after{content:"Your live trip page: " attr(data-url);display:block;
      margin-top:6pt;font-size:9pt;color:#555}
  }
  .eyebrow{margin:0 0 .3rem;font-size:.72rem;font-weight:700;letter-spacing:.16em;
    text-transform:uppercase;color:var(--teal)}
  h1{margin:0 0 .4rem;font-size:2rem;line-height:1.15;color:var(--navy);font-weight:650;
    text-wrap:balance}
  h2{margin:0 0 1rem;font-size:1.08rem;color:var(--navy);font-weight:650;display:flex;align-items:center;gap:.6rem}
  h2::before{content:"";width:4px;height:1.1em;border-radius:2px;background:var(--teal);flex:none}
  .lede{margin:0 0 .2rem;color:var(--dim)}
  .card{background:#fff;border:1px solid var(--line);border-radius:16px;margin-bottom:1.1rem;
    box-shadow:0 1px 2px rgba(15,28,43,.04),0 8px 24px rgba(15,28,43,.05)}
  .pad{padding:1.5rem}
  .dim{color:var(--dim)}
  .small{font-size:.82rem}
  .facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;margin:0;padding:.5rem 0}
  .facts>div{padding:.9rem 1.5rem}
  dt{font-size:.68rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
  dd{margin:.25rem 0 0;font-size:1.05rem;color:var(--navy);font-weight:650}
  ul.plain{list-style:none;margin:0;padding:0}
  ul.plain li{padding:.5rem 0;border-bottom:1px solid var(--line)}
  ul.plain li:last-child{border-bottom:0}
  /* 240, not 180. This is the page a client decides on, and at 180 a cabin
     photo, a price and four inclusions arrive as a thumbnail with a caption. */
  /* Three options is the ordinary shape of a proposal, and at 240px only two
     fitted the 670px this grid gets: the third dropped to a row of its own,
     360px below the pair it was meant to be compared with. A client scrolling
     to find the third option is a client comparing two.
     Wide enough to breathe, narrow enough that three sit together. */
  .options{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr));gap:.8rem}
  /* The comparison under the price, quieter than the price itself. */
  .ocompare{margin:.15rem 0 0;font-size:.78rem;color:var(--dim)}
  /* A column, so the button sits on the floor of every card whatever the text
     above it does. Three cards with different amounts to say were three
     buttons at three heights. */
  .option{border:1px solid var(--line);border-radius:11px;padding:1rem;position:relative;
    display:flex;flex-direction:column}
  .option.on{border-color:var(--navy);box-shadow:0 0 0 1px var(--navy)}
  /* The suggested card is lifted, not shouted at: the same ring the chosen one
     gets, in the accent rather than the heading colour, so it reads as a
     pointer and not as a decision already taken. */
  .option.rec{border-color:var(--teal);box-shadow:0 0 0 1px var(--teal)}
  .tick.rec{background:var(--teal)}
  /* Once one is chosen the others are still worth reading and are no longer
     the answer. Dimmed rather than hidden: a client who changes their mind
     needs to see what they turned down. */
  .option.past{opacity:.62}
  .option.past:hover,.option.past:focus-within{opacity:1}
  .tick{position:absolute;top:-.6rem;left:1rem;background:var(--navy);color:#fff;
    font-size:.64rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;
    padding:.15rem .45rem;border-radius:4px}
  .opic{width:100%;height:150px;object-fit:cover;border-radius:8px;margin:0 0 .7rem;display:block}
  .oinc{margin:.4rem 0 0;font-size:.85rem;white-space:pre-wrap;color:var(--ink)}
  .oticks{list-style:none;margin:.55rem 0 0;padding:0;font-size:.85rem;color:var(--ink)}
  .oticks li{position:relative;padding:.1rem 0 .1rem 1.15rem;line-height:1.45}
  .oticks li::before{content:"";position:absolute;left:.1rem;top:.55rem;width:.36rem;
    height:.62rem;border:solid var(--navy);border-width:0 1.6px 1.6px 0;
    transform:rotate(45deg)}
  /* auto, so the button falls to the bottom of the card whatever the text
     above it does. Three cards with different amounts to say put three
     buttons at three heights. */
  .obtn{margin-top:auto;width:100%;border:1px solid var(--navy);background:#fff;
    color:var(--navy);font:inherit;font-size:.85rem;font-weight:650;padding:.5rem .8rem;
    border-radius:999px;cursor:pointer}
  /* The gap above the button comes from whatever sits above it, so the button
     itself can keep margin-top:auto and still not touch the text on the
     tallest card in a row. Margins do not collapse in a flex column. */
  .option>.dim,.option>.oinc,.option>.oticks,.option>.oamount,
  .option>.ocompare{margin-bottom:.9rem}
  /* Except the price, which is the label for the line under it. */
  .option>.oamount:has(+.ocompare){margin-bottom:0}
  .option>.dim:last-child,.option>.oinc:last-child,.option>.ocompare:last-child,
  .option>.oticks:last-child,.option>.oamount:last-child{margin-bottom:0}
  .obtn:hover{background:var(--navy);color:#fff}
  .obtn:disabled{opacity:.55;cursor:not-allowed}
  /* Quieter than the buttons on the cards, and below them. A page that puts
     "no thank you" level with the thing it is offering is pressing for an
     answer it does not want. */
  .declinebox{margin-top:1.4rem;padding-top:1.1rem;border-top:1px solid var(--line,#e4edf5);
    text-align:center}
  /* Two answers, side by side and the same weight. A yes drawn as the loud
     one and a no drawn as an afterthought is a page arguing with the person
     reading it. */
  .decide{display:flex;gap:.7rem;flex-wrap:wrap;margin:.2rem 0 0}
  .decide .obtn{width:auto;flex:1 1 12rem;margin-top:0}
  .decide .obtn.on{background:var(--navy);color:#fff}
  #decide form{margin-top:1rem;max-width:32rem}
  #decide label{display:block;font-size:.86rem;color:var(--dim);margin-bottom:.35rem}
  #decide textarea{width:100%;padding:.6rem .7rem;font:inherit;border:1px solid #c7d9e9;
    border-radius:8px}
  #decide .obtn{width:auto;margin-top:.7rem;padding:.5rem 1.3rem}
  .declinebox .obtn.ghost{width:auto;border-color:var(--line,#c7d9e9);color:var(--dim);
    font-weight:400;padding:.5rem 1.1rem}
  .declinebox .obtn.ghost:hover{background:#fff;border-color:var(--navy);color:var(--navy)}
  .declinebox form{max-width:32rem;margin:0 auto;text-align:left}
  .declinebox label{display:block;font-size:.86rem;color:var(--dim);margin-bottom:.35rem}
  .declinebox textarea{width:100%;padding:.6rem .7rem;font:inherit;border:1px solid #c7d9e9;
    border-radius:8px}
  .declinebox .obtn{width:auto;margin-top:.7rem;padding:.5rem 1.3rem}
  .oerr{margin:.7rem 0 0;padding:.6rem .8rem;background:#fdeeec;border-radius:8px;
    font-size:.9rem;color:var(--late)}
  .ochose{margin:0 0 .8rem;padding:.6rem .8rem;background:#eef6f1;border-radius:8px;
    font-size:.9rem;color:var(--ok)}
  .olabel{margin:0;font-weight:650;color:var(--navy)}
  .oamount{margin:.2rem 0;font-size:1.25rem;font-weight:650;color:var(--navy);
    font-variant-numeric:tabular-nums}
  .totals{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:1rem;
    margin-bottom:1.2rem}
  .tlabel{margin:0;font-size:.68rem;font-weight:700;letter-spacing:.12em;
    text-transform:uppercase;color:var(--dim)}
  .tvalue{margin:.2rem 0 0;font-size:1.55rem;font-weight:650;color:var(--navy);
    font-variant-numeric:tabular-nums}
  .tvalue.owing{color:var(--teal)}
  table.sched{width:100%;border-collapse:collapse;font-size:.92rem}
  .sched th{text-align:left;font-size:.68rem;font-weight:700;letter-spacing:.12em;
    text-transform:uppercase;color:var(--dim);padding:.4rem 0;border-bottom:1px solid var(--line)}
  .sched td{padding:.55rem 0;border-bottom:1px solid var(--line)}
  .sched .r{text-align:right;font-variant-numeric:tabular-nums}
  .pill{display:inline-block;margin-left:.4rem;font-size:.66rem;font-weight:700;
    letter-spacing:.06em;text-transform:uppercase;background:var(--line);color:var(--navy);
    border-radius:999px;padding:.1rem .45rem}
  .pill.ok{background:#e8f5f0;color:var(--ok)}
  .pill.late{background:#fdeeec;color:var(--late)}
  .daychip{margin-left:.2rem;font-size:.7rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;
    background:rgba(20,120,138,.12);color:var(--teal);border-radius:999px;padding:.2rem .6rem;white-space:nowrap}
  .pbar{height:8px;border-radius:999px;background:var(--line);overflow:hidden;margin:.2rem 0 .3rem}
  .pbar span{display:block;height:100%;border-radius:999px;background:var(--ok)}
  .docs a{color:var(--navy);font-weight:600;overflow-wrap:anywhere}
  .wrap{overflow-wrap:break-word}
  .contact{margin:.2rem 0 1.2rem}
  /* The conversation. Theirs to the left and plain, yours to the right and
     tinted, which is the shape every messaging app has taught people to read
     without being told. */
  .thread{list-style:none;margin:0 0 1.1rem;padding:0}
  .msg{margin:0 0 .7rem;padding:.6rem .8rem;border-radius:10px;max-width:88%}
  .msg-you{background:#f2f6fa;border:1px solid #e2eaf2}
  .msg-them{background:var(--tint,#eef4fa);border:1px solid #d9e4ee;margin-left:auto}
  .msg-who{margin:0 0 .25rem;font-size:.78rem;font-weight:600}
  .msg-body{margin:0;font-size:.92rem;line-height:1.5;white-space:pre-wrap}
  .contact a{color:var(--teal);font-weight:600;text-decoration:none}
  label{display:block;font-size:.85rem;font-weight:600;color:var(--navy);margin-bottom:.35rem}
  textarea{width:100%;padding:.6rem .7rem;border:1px solid #c2d6e8;border-radius:8px;
    font:inherit;color:inherit;resize:vertical}
  textarea:focus{outline:2px solid var(--teal);outline-offset:1px}
  button{margin-top:.7rem;background:var(--teal);color:#fff;border:0;border-radius:999px;
    padding:.65rem 1.5rem;font:inherit;font-weight:650;cursor:pointer;
    box-shadow:0 2px 8px rgba(20,120,138,.28);transition:transform .12s ease,box-shadow .12s ease}
  button:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 4px 12px rgba(20,120,138,.34)}
  button:disabled{opacity:.6;cursor:default}
  .err{color:var(--late);font-size:.88rem;margin:.6rem 0 0}
  .sent{margin:0;color:var(--ok);font-weight:600}
  .hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
  /* Welcome home. Stars as radio buttons rather than a script: the keyboard
     works, the back button works, and a client with no JavaScript still has a
     form that posts. */
  #review{margin:0}
  #review label,#review .tick{display:block;margin:.9rem 0 .3rem;font-weight:650;
    color:var(--navy);font-size:.9rem}
  #review textarea,#review input[type=text],#review input[type=email],#review input:not([type]){
    width:100%;font:inherit;padding:.6rem .7rem;border:1px solid var(--line);
    border-radius:10px;background:#fff;color:var(--ink)}
  #review textarea{resize:vertical}
  .stars{border:0;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:.4rem}
  .star{display:flex;align-items:center;gap:.5rem;margin:0;font-weight:400;
    border:1px solid var(--line);border-radius:999px;padding:.35rem .8rem;cursor:pointer}
  .star span:first-of-type{color:#e0a500;letter-spacing:.06em}
  .star:has(input:checked){border-color:var(--navy);background:var(--navy-050,#f2f7fb)}
  .star input{margin:0}
  .tick{display:flex !important;align-items:center;gap:.5rem;font-weight:400 !important}
  .tick input{margin:0}
  .refrow{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:.6rem}
  #review hr{border:0;border-top:1px solid var(--line);margin:1.4rem 0 1rem}
  #review .obtn{width:auto;margin-top:1.1rem;padding:.55rem 1.4rem}
  .sent{margin:0;font-weight:650;color:var(--navy)}
  .portalnote{margin:1.6rem 0 .4rem;text-align:center}
  .foot{margin-top:2rem;text-align:center;font-size:.82rem;color:var(--dim)}
  .foot p{margin:.15rem 0}
  @media (max-width:520px){ h1,.hero h1{font-size:1.6rem} .pad{padding:1.2rem} .hero{padding:1.5rem 1.2rem 1.3rem;border-radius:16px} }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <img src="${esc(b.logoUrl || '/logo-mark.png')}" alt="">
    <span><b>${esc(b.name)}</b><small>${esc(b.tagline || '')}</small></span>
  </div>
  ${body}
</div>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Who looked at the page
// ---------------------------------------------------------------------------

/** Which link the client followed. Only the markers this portal puts on its own. */
function tripSource(raw) {
  return ['invoice', 'quote', 'reply'].includes(raw) ? raw : 'link';
}

/**
 * Whether a request is a machine rather than a person.
 *
 * Mail security gateways, phone link previews and chat apps fetch a link the
 * moment a message arrives. Nothing here is perfect, and nothing needs to be:
 * the cost of a missed scanner is one false "opened", and the cost of a wrong
 * guess the other way is a client who did look and is not shown as having.
 * So the list is the unmistakable ones, plus an empty agent and the prefetch
 * headers browsers send when they load a page nobody has asked to see yet.
 */
export function looksAutomatic(request) {
  const agent = request.headers.get('User-Agent') || '';
  if (!agent) return true;
  const purpose = `${request.headers.get('Sec-Purpose') || ''} ${request.headers.get('Purpose') || ''}`;
  if (/prefetch|preview/i.test(purpose)) return true;
  return /bot\b|crawl|spider|slurp|preview|scan|fetch|monitor|headless|lighthouse|python|curl\/|wget|java\/|go-http|okhttp|libwww|httpclient|axios|facebookexternalhit|facebot|whatsapp|telegram|googleimageproxy|google-read|bingpreview|microsoft office|ms-office|safelinks|proofpoint|mimecast|barracuda|symantec|trend ?micro|sophos|forcepoint|zscaler|urldefense|mailscanner|ironport|cisco|fireeye|checkpoint|sandbox/i
    .test(agent);
}

// A visit closer than this to the last one is the same sitting: a refresh, a
// switch back to the tab, a phone waking up.
const SAME_SITTING_SECONDS = 30 * 60;

/**
 * One person looked at the trip page.
 *
 * Writes the visit, moves the counters the reservation already shows, and tells
 * the advisor the first time: the first time anybody looks, and the first time
 * somebody follows the link in a given invoice or quote after it was sent. Not
 * on every visit. An alert for each of nine is how an advisor learns to ignore
 * the tenth.
 *
 * Best effort throughout. A client reading their trip never sees a failure
 * because a counter would not increment.
 */
export async function recordTripView(env, booking, source) {
  const row = await env.DB.prepare(
    `SELECT viewed_first_at, viewed_last_at, quote_sent_at, statement_sent_at
       FROM bookings WHERE id = ? AND user_id = ?`
  ).bind(booking.id, booking.user_id).first();
  if (!row) return;

  const ts = now();
  const sentAt = source === 'invoice' ? row.statement_sent_at
    : source === 'quote' ? row.quote_sent_at : null;
  let firstFromSend = false;
  if (sentAt) {
    const earlier = await env.DB.prepare(
      `SELECT id FROM trip_views
        WHERE booking_id = ? AND user_id = ? AND source = ? AND viewed_at >= ? LIMIT 1`
    ).bind(booking.id, booking.user_id, source, sentAt).first();
    firstFromSend = !earlier;
  }
  const firstEver = !row.viewed_first_at;

  if (!firstFromSend && row.viewed_last_at && ts - row.viewed_last_at < SAME_SITTING_SECONDS) {
    return;
  }

  await env.DB.prepare(
    `INSERT INTO trip_views (id, booking_id, user_id, source, viewed_at) VALUES (?, ?, ?, ?, ?)`
  ).bind(uid(), booking.id, booking.user_id, source, ts).run();
  await env.DB.prepare(
    `UPDATE bookings
        SET viewed_first_at = COALESCE(viewed_first_at, ?),
            viewed_last_at = ?,
            view_count = COALESCE(view_count, 0) + 1
      WHERE id = ? AND user_id = ?`
  ).bind(ts, ts, booking.id, booking.user_id).run();

  if (!firstEver && !firstFromSend) return;

  const what = source === 'invoice' ? 'the invoice' : source === 'quote' ? 'the quote'
    : 'their trip page';
  const tripName = booking.itinerary || booking.product_name || 'their trip';
  await db.logActivity(env, booking.user_id, 'trip.viewed',
    `${booking.client_name} opened ${what}`, { id: booking.id, source });
  try {
    await sendTripViewedEmail(env, {
      to: booking.notify_email || booking.advisor_email,
      firstName: booking.first_name,
      clientName: booking.client_name,
      tripName,
      what,
      href: `${appUrl(env)}/app/reservation?id=${encodeURIComponent(booking.id)}`,
    });
  } catch (e) {
    console.error('trip viewed mail', e);
  }
}
