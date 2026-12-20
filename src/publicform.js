// Publicly hosted forms at /f/<slug>.
//
// Rendered by the Worker rather than served as a static file, because the
// markup depends on the field definitions in D1. Deliberately self-contained:
// no external fonts, no scripts from anywhere else, so it loads fast and
// cannot be broken by a third party going down.
//
// These pages are unauthenticated by design. Everything below assumes hostile
// input.

import { json, badRequest, notFound, uid, now, clean, cleanText, isValidEmail, normalizeEmail, sha256Hex, readJson, escapeHtml as esc, usDate } from './util.js';
import * as db from './db.js';
import { hydrateForm } from './formbuilder.js';
import { upsertClient } from './clients.js';
import { createHousehold } from './households.js';
import { fileFormPeople } from './formpeople.js';
import { fireTrigger } from './automations.js';
import { sendSignupNoticeEmail } from './email.js';
import { brandForUser, brandOf, DEFAULT_BRAND, HEX_COLOR, readableOnWhite } from './brand.js';
import { renderGroupTripPage, loadGroup, refOf } from './grouppage.js';
import { verifyTurnstile, turnstileWidget, TURNSTILE_FAILED } from './turnstile.js';
import { dayInZone, zoneOfUser } from './eventzone.js';

/**
 * The agency behind a hosted form.
 *
 * A form belongs to an agency rather than to an advisor, so this is the one
 * public page reached through the agency instead. A read by primary key since
 * 0073_agency_partition.sql: it used to search on a sub-account id, where two
 * agencies sharing one were ambiguous and the oldest won. The default brand
 * rather than a wrong one when the agency has been deleted.
 */
async function brandForAgency(env, agencyId) {
  if (!agencyId) return { ...DEFAULT_BRAND };
  try {
    const row = await env.DB.prepare(
      'SELECT * FROM agencies WHERE id = ? LIMIT 1'
    ).bind(agencyId).first();
    return brandOf(row);
  } catch {
    return { ...DEFAULT_BRAND };
  }
}

async function loadForm(env, slug) {
  const row = await env.DB.prepare('SELECT * FROM forms WHERE slug = ?').bind(slug).first();
  return row ? { row, form: hydrateForm(row) } : null;
}

/**
 * The invite behind a link, if this link came from one.
 *
 * A form is public and stays public: the open link works for anybody and is
 * unchanged. This only says "and we know who this particular link went to",
 * which is what lets the answers land on the right record instead of being
 * matched to the book by name.
 *
 * Wrong or expired tokens are ignored rather than refused. The form still
 * works; it simply behaves like the open link, which is the failure everybody
 * would prefer.
 */
async function loadInvite(env, formId, token) {
  const id = String(token || '').trim();
  if (!id || id.length > 64) return null;
  const row = await env.DB.prepare(
    'SELECT * FROM form_invites WHERE id = ? AND form_id = ?'
  ).bind(id, formId).first().catch(() => null);
  return row || null;
}

function fieldMarkup(f, invite) {
  const id = `f_${esc(f.key)}`;
  const req = f.required ? ' required' : '';
  const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';

  // What the advisor already knows, filled in. Asking somebody their own name
  // on a form you sent to them by name reads as though nobody is paying
  // attention. Still editable: the address it went to is not always the one
  // they want used, and a nickname is not always what is on the passport.
  const known = invite ? {
    full_name: invite.name || '', first_name: '', last_name: '',
    email: invite.email || '',
  } : {};
  const value = known[f.key] ? ` value="${esc(known[f.key])}"` : '';

  // Not a question. A long form that arrives as one unbroken column of boxes
  // is a form people close, and this is the line that makes it three parts
  // instead. It carries no input, so nothing is submitted for it.
  if (f.type === 'heading') {
    return `<h2 class="form-section">${esc(f.label)}</h2>${
      f.hint ? `<p class="form-section-note">${esc(f.hint)}</p>` : ''}`;
  }

  // The small line under the question. "Where are you from originally?" is a
  // different question with "hometown, school, college" underneath it, and on
  // an interview form that line is doing most of the work.
  const hint = f.hint ? `<p class="hint" id="${id}_hint">${esc(f.hint)}</p>` : '';
  const described = f.hint ? ` aria-describedby="${id}_hint"` : '';

  // How many are going, and then everything about each of them. Every block is
  // rendered and the ones past the number given are hidden, so the answers are
  // already in the page rather than built when somebody picks a number.
  if (f.type === 'travellers') {
    const max = f.max || 8;
    const details = f.details || [];
    const DETAIL = {
      dob: ['Date of birth', 'date'],
      gender: ['Gender', 'text'],
      email: ['Email', 'email'],
      phone: ['Phone', 'tel'],
      passport_number: ['Passport number', 'text'],
      passport_expiry: ['Passport expires', 'date'],
      passport_country: ['Passport country', 'text'],
      state_id: ['State ID number, if using a birth certificate', 'text'],
      known_traveler: ['Known traveller number', 'text'],
    };
    const block = (n) => `<fieldset class="guest" data-guest="${n}"${n > 1 ? ' hidden' : ''}>
      <legend>${n === 1 ? 'First traveller' : `Traveller ${n}`}</legend>
      <div class="field">
        <label for="${id}_${n}_name">Full name, as on the passport</label>
        <input type="text" id="${id}_${n}_name" name="${esc(f.key)}__${n}__name"
          data-guest-field="${n}"${n === 1 && known.full_name
            ? ` value="${esc(known.full_name)}"` : ''}>
      </div>
      ${details.map((d) => {
        const [label, kind] = DETAIL[d] || [];
        if (!label) return '';
        return `<div class="field">
          <label for="${id}_${n}_${d}">${esc(label)}</label>
          <input type="${kind}" id="${id}_${n}_${d}" name="${esc(f.key)}__${n}__${d}"
            data-guest-field="${n}">
        </div>`;
      }).join('')}
    </fieldset>`;

    // The count is the answer people get wrong: they list themselves and leave out the partner, the children, the friends
    // sharing the cabin. So it is a box of its own that stands out, says in words who to count, and starts on a question
    // rather than on "1 traveller", so a number has to be chosen on purpose. Only when the field is required: an optional
    // one keeps its first choice, since a blank would read as nobody.
    return `<div class="field count-box"><label for="${id}">${esc(f.label)}${
      f.required ? ' <span class="req">*</span>' : ''}</label>
      <p class="count-lede">How many people are going, <strong>including you</strong>? Count every adult and every child.</p>${hint}
      <select id="${id}" name="${esc(f.key)}__count" data-guest-count${req}${described}>
        ${f.required ? '<option value="">Choose how many are travelling</option>' : ''}${Array.from({ length: max }, (_, i) => `<option value="${i + 1}">${
          i + 1} ${i === 0 ? 'traveller' : 'travellers'}</option>`).join('')}
      </select></div>
      <div class="guests" data-guests-for="${esc(f.key)}">${
        Array.from({ length: max }, (_, i) => block(i + 1)).join('')}</div>`;
  }

  let input;
  if (f.type === 'textarea') {
    input = `<textarea id="${id}" name="${esc(f.key)}"${req}${ph}${described}></textarea>`;
  } else if (f.type === 'select') {
    input = `<select id="${id}" name="${esc(f.key)}"${req}${described}>
      <option value="">Choose one</option>
      ${f.options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}
    </select>`;
  } else if (f.type === 'checkbox') {
    return `<label class="check"><input type="checkbox" id="${id}" name="${esc(f.key)}" value="yes"${req}>
      <span>${esc(f.label)}</span></label>${hint}`;
  } else {
    input = `<input type="${esc(f.type)}" id="${id}" name="${esc(f.key)}"${req}${ph}${described}${value}>`;
  }
  return `<div class="field"><label for="${id}">${esc(f.label)}${
    f.required ? ' <span class="req">*</span>' : ''}</label>${hint}${input}</div>`;
}

// Where a free guide signup says they are with the cruise, from the answer the guide builder sends.
const GUIDE_STATUSES = ['planning', 'soon', 'booked'];
const GUIDE_CALL_STEP = 'Call: said ready to book soon';
const guideStatusOf = (v) => (GUIDE_STATUSES.includes(String(v || '')) ? String(v) : '');
// Where a new card goes and what is owed on it. A signup with no answer is left exactly as it was before the question.
function guidePlan(status, zone) {
  if (status === 'soon') return { stage: 'new', step: GUIDE_CALL_STEP, on: dayInZone(zone, 0) };
  if (status === 'booked') return { stage: 'booked', step: 'Say congratulations and offer help', on: dayInZone(zone, 2) };
  if (status === 'planning') return { stage: 'nurture', step: null, on: null };
  return { stage: 'new', step: null, on: null };
}

export async function renderPublicForm(request, env, slug) {
  const found = await loadForm(env, slug);
  if (!found || !found.form.active) {
    return new Response(page('Form unavailable',
      '<h1>This form is not available</h1><p>The link may be out of date. Please get in touch and we will send you a new one.</p>'),
      { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  const f = found.form;

  // A private form opens only through the link it was sent with. The bare address says nothing about it, the
  // same words as a form that is switched off, so nobody learns that one exists by trying addresses. Once the
  // person it was sent to has answered, the link says so rather than taking a second set of answers.
  const invite = await loadInvite(env, f.id, new URL(request.url).searchParams.get('i'));
  if (f.inviteOnly && !invite) {
    return new Response(page('Form unavailable',
      '<h1>This form is not available</h1><p>The link may be out of date. Please get in touch and we will send you a new one.</p>'),
    { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (f.inviteOnly && invite.submitted_at) {
    return new Response(page('Already received',
      '<h1>Thank you, we already have this</h1><p>Your answers came through. If something needs changing, get in touch and we will sort it out.</p>'),
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  // How much of this is actually compulsory, said before anybody starts.
  //
  // Nothing on a form here is required beyond a name and an address, and a
  // reader cannot know that until they have scrolled to the end. A dozen boxes
  // reads as a dozen obligations, so people either answer everything or close
  // the tab, and the form wanted neither.
  //
  // Only where it is news. A form of four questions does not need telling, and
  // one where everything is required would be lying if it said this.
  const asked = f.fields.filter((x) => x.type !== 'heading');
  const must = asked.filter((x) => x.required);
  const optional = asked.length - must.length;
  const sayOptional = asked.length >= 8 && optional >= 4
    ? `<p class="optional-note">${must.length
        ? `Only ${must.map((x) => x.label.toLowerCase()).join(' and ')} ${
            must.length === 1 ? 'is' : 'are'} needed.`
        : 'Nothing here is compulsory.'} Answer what you like and skip the rest; we will
        ask about the others when we speak.</p>`
    : '';

  // Followed from an invite rather than off an open link. Their name and
  // address are already known, so the form says hello and fills those two in
  // rather than asking somebody for their own name.
  if (invite && !invite.opened_at) {
    await env.DB.prepare('UPDATE form_invites SET opened_at = ?, updated_at = ? WHERE id = ?')
      .bind(now(), now(), invite.id).run().catch(() => null);
  }

  const body = `
    <h1>${esc(f.headline || f.name)}</h1>
    ${f.description ? `<p class="lede">${esc(f.description)}</p>` : ''}
    ${sayOptional}
    <div class="note error" id="err" hidden></div>
    <div class="note ok" id="ok" hidden></div>
    <form id="form" novalidate>
      ${invite ? `<input type="hidden" name="invite" value="${esc(invite.id)}">` : ''}
      ${f.fields.map((x) => fieldMarkup(x, invite)).join('')}
      <!-- Honeypot: a real person never fills this in, a naive bot fills everything. -->
      <div class="hp" aria-hidden="true">
        <label for="company_website">Company website</label>
        <input type="text" id="company_website" name="company_website" tabindex="-1" autocomplete="off">
      </div>
      ${turnstileWidget(env)}
      <button type="submit">${esc(f.submitLabel)}</button>
    </form>
    <script>
      const form = document.getElementById('form');
      const err = document.getElementById('err');
      const ok = document.getElementById('ok');

      // How many traveller blocks are on show. Every block is already in the
      // page, so this hides rather than builds: with scripts blocked they are
      // all visible and somebody fills in the ones they need, and the server
      // keeps the number given rather than the number of boxes.
      form.querySelectorAll('[data-guest-count]').forEach((sel) => {
        const box = sel.closest('.field').nextElementSibling;
        if (!box || !box.matches('[data-guests-for]')) return;
        const draw = () => {
          const n = Number(sel.value) || 1;
          box.querySelectorAll('[data-guest]').forEach((g) => {
            g.hidden = Number(g.dataset.guest) > n;
          });
        };
        sel.addEventListener('change', draw);
        draw();
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = form.querySelector('button');
        btn.disabled = true;
        err.hidden = true;
        try {
          const data = Object.fromEntries(new FormData(form).entries());
          const res = await fetch(${JSON.stringify(`/api/public/forms/${f.slug}`)}, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          });
          const out = await res.json();
          if (!res.ok) throw new Error(out.error || 'Something went wrong.');
          if (out.redirect) { window.location.href = out.redirect; return; }
          form.hidden = true;
          ok.textContent = out.message;
          ok.hidden = false;
        } catch (e2) {
          err.textContent = e2.message;
          err.hidden = false;
          btn.disabled = false;
        }
      });
    </script>`;

  return new Response(page(f.name, body, await brandForAgency(env, found.row.agency_id)), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/**
 * A group's own page, where people put their name down for the trip.
 *
 * A group cruise is sold by telling people about it and collecting names, and
 * that was happening in an inbox: the advisor posts about a sailing, replies
 * arrive as email, and who is interested lives in their head. This is a link
 * they can put anywhere, and every name lands attached to the group.
 *
 * Public by design, so it asks for as little as it can: who you are, how to
 * reach you, how many of you. Nothing about payment, nothing about passports.
 */
// Kept as its own constant so the closing script tag is never written inside
// another template literal, which is how a page silently ends early.
/**
 * A date the way somebody says it out loud.
 *
 * The advisor's own pages format dates in script; this one is server-rendered
 * for people with no account, and 2026-12-29 on a page inviting them on a
 * cruise reads like a database. Built in UTC so the day never shifts.
 */
function sayDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return iso || '';
  return usDate(iso);
}

/**
 * The advisor's own words, kept in the shape they typed them.
 *
 * They write the blurb in a textarea with a blank line between thoughts, and
 * running that into one block loses the only formatting the page offers.
 * Escaped first, so this splits text that can no longer carry markup.
 */
function paragraphs(text) {
  if (!text) return '';
  return String(text).split(/\n{2,}/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => `<p>${esc(para).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/**
 * A group's own page.
 *
 * The body lives in grouppage.js: it grew from a five field enquiry into a
 * page with rate bands, key dates and an FAQ, which is a different kind of
 * page from the hosted forms this file is about. The export stays here because
 * the router and the trip-vara copy both know this name.
 */
export async function renderGroupPage(request, env, ref) {
  return renderGroupTripPage(request, env, ref);
}

function appUrl(env) {
  return (env.APP_URL || 'https://cttagents.com').replace(/\/$/, '');
}

/**
 * Let the advisor know somebody got in touch.
 *
 * A public page that quietly files names into a screen nobody has open is the
 * inbox problem again with an extra step. Everything here is best effort and
 * nothing it does can fail the submission: the name is already saved, and a
 * lead lost because Resend was rate limiting would be a far worse trade than
 * a notice that did not arrive.
 */
async function notifyOwner(env, userId, { to, ...details }) {
  try {
    const owner = userId ? await env.DB.prepare(
      'SELECT email, first_name, notify_email FROM users WHERE id = ?'
    ).bind(userId).first() : null;
    // The address they asked to be told on, then the one they sign in with.
    // A form that names its own address still wins over both.
    const address = to || owner?.notify_email || owner?.email;
    if (!address) return;
    await sendSignupNoticeEmail(env, {
      to: address, advisorFirstName: owner?.first_name, ...details,
    });
  } catch (e) {
    console.error('signup notice', e);
  }
}

export async function handleGroupRegistration(request, env, rawRef) {
  const ref = refOf(rawRef);
  const g = await loadGroup(env, ref);
  if (!g || g.status === 'cancelled') return notFound('This trip is not taking names.');

  const body = await readJson(request);

  // The same honeypot and rate limit as a hosted form, for the same reason:
  // this page is open to the internet.
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`group:${ref.groupId || ref.code}:${ip}`)).slice(0, 32) : null;
  if (ipHash) {
    const seen = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM group_registrations
        WHERE group_id = ? AND ip_hash = ? AND created_at > ?`
    ).bind(g.id, ipHash, now() - 3600).first();
    if ((seen?.n || 0) >= 5) {
      return json({ error: 'Too many from here. Please try again later.' }, 429);
    }
  }

  // Third of three, and the only one that costs a request. The honeypot and
  // the hourly limit catch the cheap end; this is for a real browser being
  // driven. It passes when Turnstile is not configured, so nothing here stops
  // working before the keys exist.
  if (!await verifyTurnstile(env, body['cf-turnstile-response'], ip)) {
    return badRequest(TURNSTILE_FAILED);
  }

  const name = clean(body.name, 120);
  const email = normalizeEmail(clean(body.email, 254));
  if (!name) return badRequest('Your name is required.');
  if (!email || !isValidEmail(email)) return badRequest('A working email address is required.');

  const phone = clean(body.phone, 40) || null;
  const partySize = Math.max(0, Math.min(Number(body.party_size) || 0, 99)) || null;
  const notes = cleanText(body.notes, 1000) || null;

  await env.DB.prepare(
    `INSERT INTO group_registrations
       (id, group_id, user_id, name, email, phone, party_size, notes, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid(), g.id, g.user_id, name, email, phone, partySize, notes, ipHash, now()).run();

  // Tell the advisor. The row is already written, so a mail failure loses the
  // notice and not the lead: this is a best-effort nudge towards a page that
  // has the name on it either way.
  await notifyOwner(env, g.user_id, {
    what: g.name,
    href: `${appUrl(env)}/app/group?id=${encodeURIComponent(g.id)}`,
    name, email, phone, partySize, notes,
  });

  return json({ ok: true, message: 'We will be in touch with the details shortly.' });
}


/**
 * A deal's own page.
 *
 * Server rendered like the group page and for the same reason: it gets posted
 * to Facebook and pasted into an email, so it has to be a real page to
 * somebody with no account and no JavaScript worth waiting for.
 *
 * An expired deal is not a 404. Somebody has clicked a link the advisor put
 * out, and telling them the page does not exist reads like a broken business;
 * telling them the offer has gone and asking what they were after keeps the
 * enquiry, which is the entire point of the page.
 */
async function loadSpecial(env, code) {
  const row = await env.DB.prepare(
    `SELECT id, user_id, code, headline, vendor, ship, destination, depart_date,
            return_date, nights, price_cents, price_basis, inclusions, terms,
            blurb, starts_on, ends_on, published
       FROM specials WHERE code = ? AND published = 1`
  ).bind(code).first();
  return row || null;
}

const SPECIAL_MONEY = (cents) => `$${((cents || 0) / 100).toLocaleString('en-US', {
  minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

export async function renderSpecialPage(request, env, code) {
  const s = await loadSpecial(env, code);
  if (!s) {
    return new Response(page('Not available',
      '<h1>This deal is not showing</h1><p>The link may be out of date. Get in touch and we '
      + 'will tell you what is going out next.</p>'),
      { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  const today = new Date().toISOString().slice(0, 10);
  const gone = Boolean(s.ends_on && s.ends_on < today);

  const facts = [
    s.vendor, s.ship, s.destination,
    s.nights ? `${s.nights} nights` : null,
  ].filter(Boolean);

  const when = s.depart_date
    ? `<p>Sailing ${esc(sayDate(s.depart_date))}${
      s.return_date ? ` to ${esc(sayDate(s.return_date))}` : ''}</p>` : '';

  const price = s.price_cents
    ? `<p style="font-size:1.9rem;font-weight:650;color:var(--navy);margin:.4rem 0 0;">
         ${esc(SPECIAL_MONEY(s.price_cents))}
         <span style="font-size:.85rem;font-weight:400;color:#5c7286;">${
  esc(s.price_basis || 'per person')}</span></p>` : '';

  const list = (title, text) => (text
    ? `<h2 style="font-size:1rem;color:var(--navy);margin:1.6rem 0 .4rem;">${esc(title)}</h2>`
      + paragraphs(text)
    : '');

  const deadline = gone
    ? '<div class="note error">This offer has closed. Tell us what you were after and we will '
      + 'find you the nearest thing going now.</div>'
    : (s.ends_on
      ? `<div class="note ok">Book by ${esc(sayDate(s.ends_on))}.</div>` : '');

  const body = [
    deadline,
    `<h1>${esc(s.headline)}</h1>`,
    facts.length ? `<p class="lede">${esc(facts.join(' · '))}</p>` : '',
    price,
    when,
    paragraphs(s.blurb),
    list("What's included", s.inclusions),
    list('The small print', s.terms),
    '<h2 style="font-size:1rem;color:var(--navy);margin:1.8rem 0 .6rem;">'
      + (gone ? 'Tell us what you are after' : 'Ask about this one') + '</h2>',
    '<form id="f" novalidate>',
    '<label for="name">Your name</label><input id="name" name="name" required maxlength="120">',
    '<label for="email">Email</label><input id="email" name="email" type="email" required maxlength="254">',
    '<label for="phone">Mobile</label><input id="phone" name="phone" type="tel" maxlength="40">',
    '<label for="party_size">How many travelling</label><input id="party_size" name="party_size" type="number" min="1" max="99">',
    '<label for="notes">Anything you want us to know</label><textarea id="notes" name="notes" maxlength="1000"></textarea>',
    '<div class="hp" aria-hidden="true"><label>Company website'
      + '<input name="company_website" tabindex="-1" autocomplete="off"></label></div>',
    turnstileWidget(env),
    `<button type="submit">${gone ? 'Send it over' : 'Ask about this deal'}</button>`,
    '<p class="err" id="err" hidden></p>',
    '</form>',
    SPECIAL_SCRIPT,
  ].filter(Boolean).join('\n');

  return new Response(page(s.headline, body, await brandForUser(env, s.user_id)),
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

const SPECIAL_SCRIPT = '<scr' + 'ipt>\n' + [
  "const f=document.getElementById('f');",
  "f.addEventListener('submit', async (e) => {",
  '  e.preventDefault();',
  "  const err = document.getElementById('err');",
  '  err.hidden = true;',
  '  const body = Object.fromEntries(new FormData(f).entries());',
  "  const res = await fetch(location.pathname, { method: 'POST',",
  "    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });",
  '  const data = await res.json().catch(() => ({}));',
  '  if (!res.ok) {',
  "    err.textContent = data.error || 'Something went wrong.';",
  '    err.hidden = false;',
  '    return;',
  '  }',
  '  f.outerHTML = \'<h2>Thanks, we have got that</h2><p>\' +',
  "    (data.message || 'We will be in touch shortly.') + '</p>';",
  '});',
  ].join('\n') + '\n</scr' + 'ipt>';

export async function handleSpecialEnquiry(request, env, code) {
  const s = await loadSpecial(env, code);
  if (!s) return notFound('This deal is not showing.');

  const body = await readJson(request);

  // The same honeypot and rate limit as every other page open to the internet.
  if (clean(body.company_website, 200)) return json({ ok: true, message: 'Thanks.' });

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`special:${code}:${ip}`)).slice(0, 32) : null;
  if (ipHash) {
    const seen = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM special_leads
        WHERE special_id = ? AND ip_hash = ? AND created_at > ?`
    ).bind(s.id, ipHash, now() - 3600).first();
    if ((seen?.n || 0) >= 5) {
      return json({ error: 'Too many from here. Please try again later.' }, 429);
    }
  }

  // Third of three, and the only one that costs a request. The honeypot and
  // the hourly limit catch the cheap end; this is for a real browser being
  // driven. It passes when Turnstile is not configured, so nothing here stops
  // working before the keys exist.
  if (!await verifyTurnstile(env, body['cf-turnstile-response'], ip)) {
    return badRequest(TURNSTILE_FAILED);
  }

  const name = clean(body.name, 120);
  const email = normalizeEmail(clean(body.email, 254));
  if (!name) return badRequest('Your name is required.');
  if (!email || !isValidEmail(email)) return badRequest('A working email address is required.');

  await env.DB.prepare(
    `INSERT INTO special_leads
       (id, special_id, user_id, name, email, phone, party_size, notes, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(uid(), s.id, s.user_id, name, email, clean(body.phone, 40) || null,
         Math.max(0, Math.min(Number(body.party_size) || 0, 99)) || null,
         cleanText(body.notes, 1000) || null, ipHash, now()).run();

  await notifyOwner(env, s.user_id, {
    what: s.headline,
    href: `${appUrl(env)}/app/special?id=${encodeURIComponent(s.id)}`,
    name, email,
    phone: clean(body.phone, 40) || null,
    partySize: Math.max(0, Math.min(Number(body.party_size) || 0, 99)) || null,
    notes: cleanText(body.notes, 1000) || null,
  });

  const gone = Boolean(s.ends_on && s.ends_on < new Date().toISOString().slice(0, 10));
  return json({
    ok: true,
    message: gone
      ? 'We will come back to you with what is going now.'
      : 'We will be in touch with the details shortly.',
  });
}

export async function handlePublicSubmit(request, env, slug) {
  const found = await loadForm(env, slug);
  if (!found || !found.form.active) return notFound('This form is not available.');
  const { form, row } = found;

  let body = {};
  try { body = await request.json(); } catch { body = {}; }

  // A private form takes answers only from the link it was sent with, and only once.
  if (form.inviteOnly) {
    const sentTo = await loadInvite(env, form.id, body.invite);
    if (!sentTo || sentTo.submitted_at) return notFound('This form is not available.');
  }

  // Rate limit before doing any work. These pages are unauthenticated, so the
  // honeypot below is the only other thing standing between them and a script.
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256Hex(`${slug}:${ip}`)).slice(0, 32) : null;
  if (ipHash) {
    const since = now() - 3600;
    const seen = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM form_submissions WHERE form_id = ? AND ip_hash = ? AND created_at > ?'
    ).bind(form.id, ipHash, since).first();
    if ((seen?.n || 0) >= 10) {
      return json({ error: 'Too many submissions from here. Please try again later.' }, 429);
    }
  }

  // Honeypot. Answer as if it worked so a bot learns nothing.
  if (clean(body.company_website, 200)) {
    return json({ ok: true, message: form.successMessage || 'Thanks, we have got it.' });
  }

  // And the check that costs a request. Same fail-open: a form that stopped
  // taking enquiries because keys had not been made yet would be worse than
  // the honeypot on its own, which is what it had yesterday.
  if (!await verifyTurnstile(env, body['cf-turnstile-response'],
    request.headers.get('CF-Connecting-IP') || '')) {
    return badRequest(TURNSTILE_FAILED);
  }

  const data = {};
  for (const f of form.fields) {
    // A heading is not a question and has no answer to read. Skipped outright
    // rather than relying on nothing being posted for it, so a crafted request
    // cannot put a value against one.
    if (f.type === 'heading') continue;

    // A traveller block is a list, not an answer. Gathered here so the
    // submission reads as people rather than as forty keys with numbers in
    // them, and cut to the number actually given so hidden blocks somebody
    // typed into before changing their mind do not arrive.
    if (f.type === 'travellers') {
      const wanted = Math.min(Math.max(Number(body[`${f.key}__count`]) || 1, 1), f.max || 8);
      const people = [];
      for (let n = 1; n <= wanted; n += 1) {
        const person = { name: clean(body[`${f.key}__${n}__name`], 120) };
        if (!person.name) continue;
        for (const d of f.details || []) {
          const v = clean(body[`${f.key}__${n}__${d}`], 120);
          if (v) person[d] = v;
        }
        people.push(person);
      }
      if (f.required && !people.length) return badRequest(`${f.label} is required.`);
      if (people.length) data[f.key] = people;
      continue;
    }

    const raw = clean(body[f.key], f.type === 'textarea' ? 4000 : 300);
    if (f.required && !raw) return badRequest(`${f.label} is required.`);
    if (f.type === 'email' && raw && !isValidEmail(raw)) {
      return badRequest(`${f.label} needs a valid email address.`);
    }
    if (raw) data[f.key] = raw;
  }

  // Pull out whatever looks like identity, whatever the field keys are called.
  const pick = (types, names) => {
    for (const f of form.fields) {
      if (types.includes(f.type) && data[f.key]) return data[f.key];
    }
    for (const f of form.fields) {
      if (names.some((n) => f.key.includes(n) || f.label.toLowerCase().includes(n)) && data[f.key]) {
        return data[f.key];
      }
    }
    return '';
  };
  const email = normalizeEmail(pick(['email'], ['email']));
  const phone = pick(['tel'], ['phone', 'mobile', 'cell']);

  // Name is built from first and last when the form asks for them separately,
  // which is the common case. A single "name" or "full name" field wins only
  // when there is no split pair, otherwise matching on "name" grabs
  // "first_name" and silently drops the surname.
  const byKey = (...names) => {
    for (const f of form.fields) {
      const k = f.key.toLowerCase();
      const l = f.label.toLowerCase();
      if (names.some((n) => k === n || k.includes(n) || l.includes(n)) && data[f.key]) return data[f.key];
    }
    return '';
  };
  const first = byKey('first_name', 'firstname', 'first name');
  const last = byKey('last_name', 'lastname', 'last name');
  const name = (first || last)
    ? [first, last].filter(Boolean).join(' ')
    : byKey('full_name', 'full name', 'your name', 'name');

  const submissionId = uid();
  await env.DB.prepare(
    `INSERT INTO form_submissions
       (id, form_id, agency_id, contact_id, name, email, phone, data_json, source, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(submissionId, form.id, row.agency_id, null, name || null, email || null,
         phone || null, JSON.stringify(data), `form:${form.slug}`, ipHash, now()).run();

  // The lead becomes a client record, as a prospect.
  //
  // It used to be pushed to GoHighLevel as a contact, and the submission row
  // below was the only local trace. With the CRM gone the advisor's Clients
  // list is where people live, and a lead that lands in form_submissions and
  // nowhere else is a lead nobody sees: the page that mattered never showed it.
  //
  // Matched on name against that advisor's own book, the same way a reservation
  // resolves a client, so a form filled in by somebody already known adds to
  // the person rather than making a second copy of them. Email, phone and
  // source are filled in only where the record has nothing, because a form is
  // a worse source of truth than an advisor who typed it.
  //
  // Best effort, deliberately. Losing a lead because a write failed would be
  // far worse than a lead arriving without a client record attached, and the
  // submission itself is already saved above.
  // Sent to somebody, so we know who without guessing.
  //
  // The open link matches to the book by name, which is the best a public page
  // can do and turns Robert Smith into a second Bob Smith. An invite carries
  // the client it went to, so the answers go on that record. The invite also
  // decides whose book: a form is filled in against the advisor who sent it,
  // not whoever happened to create the form.
  const invite = await loadInvite(env, form.id, body.invite);
  let clientId = invite && invite.client_id ? invite.client_id : null;
  let clientIsNew = false;
  // What a guide signup said about where it is with the cruise, for an automation that is only for some of them.
  let guideAnswer = '';
  const owner = invite ? invite.user_id : row.created_by;

  if (invite) {
    await env.DB.prepare(
      `UPDATE form_invites SET submitted_at = ?, submission_id = ?, updated_at = ?
        WHERE id = ?`
    ).bind(now(), submissionId, now(), invite.id).run().catch(() => null);
    if (clientId) {
      await env.DB.prepare('UPDATE form_submissions SET contact_id = ? WHERE id = ?')
        .bind(clientId, submissionId).run().catch(() => null);
    }
  }

  if (!clientId && name) {
    try {
      // The address first, the name second, the same rule upsertClient uses.
      // An email already on a record is that person however they spelled
      // themselves this time, and a form is not a good enough reason to make
      // a second copy of somebody.
      const byEmail = email
        ? await env.DB.prepare(
          `SELECT id FROM clients
            WHERE user_id = ? AND LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1`
        ).bind(owner, email).first().catch(() => null)
        : null;
      const before = byEmail || await env.DB.prepare(
        'SELECT id FROM clients WHERE user_id = ? AND name = ?'
      ).bind(owner, name).first();
      clientIsNew = !before;
      clientId = before ? before.id : await db.resolveClient(env, owner, name);
      if (clientId) {
        // On the lead board as well as on the book. A lead that lands in a
        // table nobody opens is a lead nobody rings: the board is where the
        // advisor looks, so this is what makes the form worth having.
        // Only a new person gets a stage. Somebody already being worked is not
        // dragged back to New because they filled in a form again.
        // Tomorrow in the advisor's day, so an evening request is not pushed out to the day after.
        // A free guide or deal alerts signup is a reader, not a request: it is emailed by an automation, not rung, so it
        // gets no hello step to sit overdue on the board.
        const reader = /free guide|deal alerts/i.test(String(form.name || ''));
        // The guide builder asks where the guest is with the cruise. It places a new card and gives it a tag: somebody ready to
        // book soon is a call today, somebody still planning is kept warm, somebody who has booked is a friendly note.
        const gs = reader ? guideStatusOf(body.booking_status) : '';
        guideAnswer = gs;
        const zone = zoneOfUser(env, await db.getUserById(env, owner).catch(() => null));
        const plan = clientIsNew ? guidePlan(gs, zone) : { stage: 'new', step: null, on: null };
        const helloOn = clientIsNew && !reader ? dayInZone(zone, 1) : plan.on;
        await env.DB.prepare(
          `UPDATE clients
              SET email = COALESCE(NULLIF(email, ''), ?),
                  phone = COALESCE(NULLIF(phone, ''), ?),
                  source = COALESCE(NULLIF(source, ''), ?),
                  -- Which form is the detail; the website is the channel. Only
                  -- ever filled in when it is blank: somebody who came by
                  -- referral and later filled in a form came by referral.
                  source_kind = COALESCE(source_kind, 'website'),
                  lead_stage = COALESCE(lead_stage, ?),
                  lead_at = COALESCE(lead_at, ?),
                  lead_asked_about = COALESCE(NULLIF(lead_asked_about, ''), ?),
                  -- A new lead is owed a hello the next day, so it shows up on the To do list and the dashboard
                  -- instead of sitting in a column. Somebody already being worked keeps the plan they have.
                  lead_next_step = COALESCE(NULLIF(lead_next_step, ''), ?),
                  lead_next_step_on = COALESCE(lead_next_step_on, ?),
                  updated_at = ?
            WHERE id = ? AND user_id = ?`
        ).bind(email || null, phone || null, `Form: ${form.name}`.slice(0, 120),
               clientIsNew ? plan.stage : null, now(),
               `From the ${form.name} form`.slice(0, 500),
               clientIsNew && !reader ? 'Say hello and ask what trip they have in mind' : plan.step,
               helloOn,
               now(), clientId, owner).run();
        if (gs) {
          // The latest answer wins, so somebody who said planning in the autumn and soon in the spring is a call now.
          await env.DB.prepare('UPDATE clients SET lead_guide_status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
            .bind(gs, now(), clientId, owner).run().catch(() => null);
          if (gs === 'soon' && !clientIsNew) {
            // Already on the board and being worked: leave the column alone, but make sure there is a call due.
            await env.DB.prepare(
              `UPDATE clients
                  SET lead_next_step = COALESCE(NULLIF(lead_next_step, ''), ?),
                      lead_next_step_on = COALESCE(lead_next_step_on, ?),
                      updated_at = ?
                WHERE id = ? AND user_id = ? AND lead_stage IN ('new', 'contacted', 'talking', 'quoted', 'nurture')`
            ).bind(GUIDE_CALL_STEP, dayInZone(zone, 0), now(), clientId, owner).run().catch(() => null);
          }
        }
        await env.DB.prepare('UPDATE form_submissions SET contact_id = ? WHERE id = ?')
          .bind(clientId, submissionId).run();
      }
    } catch (e) {
      console.error('form client', e);
    }
  } else if (clientId) {
    await env.DB.prepare(
      `UPDATE clients
          SET email = COALESCE(NULLIF(email, ''), ?),
              phone = COALESCE(NULLIF(phone, ''), ?),
              updated_at = ?
        WHERE id = ? AND user_id = ?`
    ).bind(email || null, phone || null, now(), clientId, owner).run().catch(() => null);
  }

  // The people named on a traveller block become clients, and a household.
  //
  // This is the reason the block exists. Their passports have just been typed
  // once; typing them a second time off an email is the job this replaces.
  //
  // Under the same advisor the submission itself landed under, and grouped
  // with the person who filled the form in where that made a client record, so
  // a family arrives as a family rather than as four unrelated names.
  //
  // Best effort, like the lead record above. Losing a submission because a
  // household write failed would be far worse than one that arrives with the
  // people still to be filed by hand.
  const partyFields = form.fields.filter((f) => f.type === 'travellers');
  if (owner && partyFields.length) {
    try {
      const made = [];
      for (const f of partyFields) {
        for (const person of data[f.key] || []) {
          const out = await upsertClient(env, { id: owner }, {
            name: person.name,
            email: person.email,
            phone: person.phone,
            birthday: person.dob,
            gender: person.gender,
            passportNumber: person.passport_number,
            passportExpiry: person.passport_expiry,
            passportCountry: person.passport_country,
            knownTraveler: person.known_traveler,
            source: `Form: ${form.name}`.slice(0, 120),
          });
          if (out && out.id && !out.error) made.push({ id: out.id, name: person.name });
        }
      }

      // The person who filled it in belongs in the house too, and is usually
      // one of the travellers already. Matched on id so they are not added
      // twice under two spellings of their own name.
      if (clientId && !made.some((m) => m.id === clientId)) {
        const me = await env.DB.prepare('SELECT id, name FROM clients WHERE id = ? AND user_id = ?')
          .bind(clientId, owner).first();
        if (me) made.unshift(me);
      }

      // Only where somebody is not already in one. A form filled in again must
      // not make a second house and move everybody into it.
      if (made.length >= 2) {
        const marks = made.map(() => '?').join(',');
        const housed = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM clients
            WHERE user_id = ? AND household_id IS NOT NULL AND id IN (${marks})`
        ).bind(owner, ...made.map((m) => m.id)).first().catch(() => ({ n: 1 }));
        if (!(housed && housed.n)) {
          await createHousehold(env, owner, made, { notes: `From the ${form.name} form` });
        }
      }
    } catch (e) {
      console.error('form travellers', e);
    }
  }

  // Kick off any automations listening for this. Enqueue only, never execute
  // inline: a misconfigured automation must not slow down or fail a lead
  // submission.
  const context = {
    formId: form.id, formName: form.name, formSlug: form.slug,
    contactId: clientId || null, name, email, phone, guide_status: guideAnswer, ...data,
  };
  await fireTrigger(env, row.agency_id, 'form.submitted', context);

  // A form submission from somebody new is also a new contact, and anybody
  // building a "welcome new contact" automation reasonably expects it to cover
  // leads that arrive by form. Only when the client record was actually made,
  // so a form filled in twice by the same person does not welcome them twice.
  if (clientIsNew) {
    await fireTrigger(env, row.agency_id, 'contact.created', context);
  }

  // The form has carried a "notify" address since it got its settings, and
  // nothing has ever read it: a lead arrived, the row was written, and the
  // The people in the answers, filed as clients: their address, their birthdays and who is travelling with
  // them. Best effort, like the lead itself, since the submission is already saved.
  if (clientId) {
    try { await fileFormPeople(env, owner, clientId, form, data); } catch (e) { console.error('form people', e); }
  }

  // person who asked to be told was not. Where no address is set the form's
  // author is told instead, which is what somebody building a form expects
  // and is the same rule the group pages follow.
  // The advisor who sent it, where it was sent. Telling whoever built the form
  // that somebody else's client has answered is how a lead sits unread.
  // A readable summary, built from the form's own field labels rather than a
  // raw dump of its keys. Headings and the honeypot are skipped, the name and
  // contact fields already shown up top are not repeated, a traveller block
  // becomes a list of names rather than "[object Object]", and the free-text
  // note gets its own box.
  const isNameField = (f) =>
    ['full_name', 'first_name', 'last_name', 'name'].includes(f.key)
    || /your name|full name/i.test(f.label);
  const isNoteField = (f) =>
    f.type === 'textarea'
    && /note|message|comment|anything|tell us/i.test(`${f.key} ${f.label}`);
  const details = [];
  let leadNote = null;
  for (const f of form.fields) {
    if (f.type === 'heading' || f.key === 'company_website') continue;
    if (f.type === 'email' || f.type === 'tel' || isNameField(f)) continue;
    const v = data[f.key];
    if (v == null || v === '') continue;
    if (f.type === 'travellers') {
      const who = (Array.isArray(v) ? v : [])
        .map((p) => [p.name, p.dob ? usDate(p.dob) : ''].filter(Boolean).join(', '))
        .filter(Boolean);
      if (who.length) details.push({ label: f.label, value: who.join('; ') });
      continue;
    }
    if (isNoteField(f) && leadNote == null) {
      leadNote = String(v);
      continue;
    }
    details.push({ label: f.label, value: String(v) });
  }

  await notifyOwner(env, owner, {
    to: form.notifyEmail || null,
    what: form.name,
    // The person who got in touch, where there is a record for them: that is what "open it in the portal"
    // is for. The forms list is only the fallback, because it shows the form and not who filled it in. (It is /app/formbuilder: /app/forms is not a page.)
    href: clientId
      ? `${appUrl(env)}/app/client?id=${encodeURIComponent(clientId)}`
      : `${appUrl(env)}/app/formbuilder`,
    name: name || 'Someone',
    email, phone,
    details,
    notes: leadNote,
  });

  return json({
    ok: true,
    message: form.successMessage || 'Thanks, we have got it. We will be in touch shortly.',
    redirect: form.redirectUrl || null,
  }, 201);
}

/** Standalone page shell. No external requests at all. */
/**
 * The frame for every page somebody outside the business sees.
 *
 * `brand` is the agency whose page this is. It defaults to the portal's own,
 * so a page rendered before anybody knew whose it was still looks finished
 * rather than half painted.
 */
function page(title, body, brand) {
  const b = brand || DEFAULT_BRAND;
  const accent = readableOnWhite(b.color) ? b.color : DEFAULT_BRAND.color;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | ${esc(b.name)}</title>
<link rel="icon" href="/logo-mark.png" type="image/png">
<style>
  :root { --navy:${accent}; --navy-d:#0d2347; --teal:#1a8fa3; --ink:#2f4459;
          --line:#e2ebf4; --shell:#f7fafb; }
  *{box-sizing:border-box}
  body{margin:0;background:var(--shell);color:var(--ink);
       font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
       -webkit-font-smoothing:antialiased;padding:2rem 1rem}
  .wrap{max-width:560px;margin:0 auto}
  .brand{display:flex;align-items:center;gap:.6rem;margin-bottom:2rem}
  .brand img{width:36px;height:36px}
  .brand b{font-size:1rem;letter-spacing:.26em;text-transform:uppercase;color:var(--navy);font-weight:650}
  .brand small{display:block;font-size:.62rem;letter-spacing:.06em;color:var(--teal)}
  .card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:2rem;
        box-shadow:0 1px 2px rgba(15,28,43,.05)}
  h1{margin:0 0 .5rem;font-size:1.6rem;line-height:1.25;color:var(--navy);font-weight:650}
  .lede{margin:0 0 1.6rem;color:#5c7286}
  .field{margin-bottom:1.1rem}
  label{display:block;font-size:.85rem;font-weight:600;color:var(--navy);margin-bottom:.35rem}
  .req{color:var(--teal)}
  /* A traveller block. Boxed so four of them read as four people rather than
     as one very long form. */
  .guests{margin:0 0 1.2rem}
  .count-box{background:#eaf6f8;border:2px solid var(--teal);border-radius:12px;padding:1rem 1.1rem .6rem;margin:0 0 1.2rem}
  .count-box label{font-size:1.05rem;color:var(--navy)}
  .count-lede{margin:.1rem 0 .5rem;font-size:.95rem;color:#2f4459}
  .count-box .hint{margin:0 0 .6rem}
  .count-box select{font-size:1.05rem;font-weight:650;border-color:var(--teal);background:#fff}
  .guest{border:1px solid #d9e2ec;border-radius:10px;padding:.9rem 1rem .2rem;margin:0 0 .8rem}
  .guest[hidden]{display:none}
  .guest legend{font-size:.78rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;
    color:#5c7286;padding:0 .4rem}
  .form-section{font-size:1.05rem;margin:2.2rem 0 .2rem;padding-bottom:.5rem;
    border-bottom:2px solid #1f4d70;color:#1f4d70;}
  .form-section:first-child{margin-top:0;}
  .form-section-note{margin:.4rem 0 0;font-size:.85rem;color:#5b6b78;}
  .hint{margin:.1rem 0 .4rem;font-size:.84rem;color:#5b6b78;line-height:1.45;}
  .optional-note{margin:0 0 1.4rem;padding:.7rem .9rem;background:#f2f7fb;
    border-left:3px solid #1f4d70;border-radius:4px;font-size:.88rem;color:#3d4d5a;
    line-height:1.5;}
  input,select,textarea{width:100%;font:inherit;padding:.65rem .8rem;border:1px solid #c2d6e8;
        border-radius:9px;background:#fff;color:#0f1c2b}
  input:focus,select:focus,textarea:focus{outline:2px solid var(--teal);outline-offset:1px;border-color:transparent}
  textarea{min-height:110px;resize:vertical}
  .check{display:flex;gap:.6rem;align-items:flex-start;font-weight:400;margin-bottom:1.1rem}
  .check input{width:auto;margin-top:.25rem}
  button{width:100%;background:var(--teal);color:#fff;border:0;border-radius:999px;
         padding:.85rem 1.4rem;font:inherit;font-weight:650;cursor:pointer}
  button:hover{background:#14788a}
  button:disabled{opacity:.6;cursor:not-allowed}
  .note{border-radius:10px;padding:.85rem 1rem;font-size:.9rem;margin-bottom:1.2rem}
  .note.error{background:#fdeeec;color:#b3382a}
  .note.ok{background:#e8f5f0;color:#1f7a5a}
  .hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
  .foot{text-align:center;margin-top:1.5rem;font-size:.78rem;color:#8395a5}
  [hidden]{display:none!important}
</style></head>
<body><div class="wrap">
  <div class="brand"><img src="${esc(b.logoUrl || '/logo-mark.png')}" alt="">
    <span><b>${esc(b.name)}</b><small>${esc(b.tagline || '')}</small></span></div>
  <div class="card">${body}</div>
  <p class="foot">&copy; ${new Date().getFullYear()} ${esc(b.name)} &middot; <a href="/privacy">Privacy policy</a></p>
</div></body></html>`;
}
