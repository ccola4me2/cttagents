// "That name is not on your books. Add them?"
//
// Taking a reservation for somebody new used to file the trip under a bare name and
// stop there: a client record was made as a side effect, with no email, no phone and
// nothing to reach them on, and nobody was told it had happened. This asks, at the
// moment the name is known to be new, and offers the two boxes that matter.
//
// Never a gate. "Just use the name" carries on exactly as before, because a form that
// will not let you book somebody until you have their email is a form people lie to.

import { api, esc } from '/js/app.js';

// What was answered for a name, so it is asked once.
const asked = new Map();

async function mine() {
  try { return (await api('/api/auth/me')).user?.id || null; } catch { return null; }
}

/**
 * Resolves false if the person cancelled, or else { name, separate }: the name to file the reservation under, which is the
 * one already on the books when they said it is the same person, and whether they said it is somebody else.
 *
 * `known(name)` is for names the caller already recognises, such as a contact picked
 * from the old CRM, which are not asked about.
 */
export async function confirmNewClient(rawName, { known } = {}) {
  const name = String(rawName || '').trim();
  if (!name) return { name };
  const key = name.toLowerCase();
  if (asked.has(key)) return asked.get(key);
  if (known && known(name)) return { name };

  // Their own book, which is where the reservation will be filed.
  const me = await mine();
  let found = [];
  try {
    const res = await api(`/api/clients?q=${encodeURIComponent(name)}&limit=20${me ? `&advisor=${encodeURIComponent(me)}` : ''}`);
    found = res.clients || [];
  } catch {
    // Could not look. Not a reason to stop somebody taking a booking, and not a reason
    // to claim they are new either.
    return { name };
  }
  if (found.some((c) => String(c.name || '').trim().toLowerCase() === key)) return { name };

  // The same person spelled differently, such as with a middle initial.
  let near = null;
  try { near = (await api(`/api/clients/same?name=${encodeURIComponent(name)}`)).client; } catch { near = null; }
  let separate = false;
  if (near) {
    const answer = await askSame(name, near);
    if (answer === 'cancel') return false;
    if (answer === 'same') { asked.set(key, { name: near.name }); return { name: near.name }; }
    separate = true;
  }

  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <form method="dialog" id="nc-form">
        <div class="card-head"><h2>Add ${esc(name)} as a client?</h2></div>
        <div class="card-pad">
          <p class="field-hint" style="margin-top:0;">${esc(name)} is not on your books yet.
            Add their details now and they are saved as a client with this reservation filed
            under them. Everything else can be filled in from their client page.</p>
          <div class="notice notice-error" id="nc-error" hidden></div>
          <div class="field"><label for="nc-name">Name</label>
            <input id="nc-name" maxlength="120" value="${esc(name)}" readonly></div>
          <div class="field-row">
            <div class="field"><label for="nc-email">Email</label>
              <input id="nc-email" type="email" maxlength="160" autocomplete="off"></div>
            <div class="field"><label for="nc-phone">Mobile</label>
              <input id="nc-phone" type="tel" maxlength="40" autocomplete="off"></div>
          </div>
        </div>
        <div class="card-foot" style="gap:.5rem;flex-wrap:wrap;">
          <button class="btn btn-ghost" type="button" id="nc-cancel">Cancel</button>
          <span style="flex:1;"></span>
          <button class="btn btn-ghost" type="button" id="nc-skip">Just use the name</button>
          <button class="btn btn-primary" type="submit" id="nc-add">Add client and continue</button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    const done = (value) => {
      dlg.close();
      dlg.remove();
      const answer = value ? { name, separate } : false;
      if (answer) asked.set(key, answer);
      resolve(answer);
    };
    const $ = (id) => dlg.querySelector(id);

    $('#nc-cancel').addEventListener('click', () => done(false));
    $('#nc-skip').addEventListener('click', () => done(true));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    $('#nc-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#nc-error');
      err.hidden = true;
      const btn = $('#nc-add');
      btn.disabled = true;
      try {
        await api('/api/clients', { method: 'POST', body: {
          name,
          email: $('#nc-email').value.trim(),
          phone: $('#nc-phone').value.trim(),
        } });
        done(true);
      } catch (ex) {
        err.textContent = ex.message || 'That did not save. Try again, or use the name only.';
        err.hidden = false;
        btn.disabled = false;
      }
    });
    dlg.showModal();
    $('#nc-email').focus();
  });
}

/** "You already have Lori Turner. Is that who this is?" Resolves 'same', 'different' or 'cancel'. */
function askSame(typed, client) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <form method="dialog">
        <div class="card-head"><h2>Already on your books?</h2></div>
        <div class="card-pad">
          <p style="margin-top:0;">You have <strong>${esc(client.name)}</strong>${
  [client.phone, client.email].filter(Boolean).length ? ` (${esc([client.phone, client.email].filter(Boolean).join(', '))})` : ''}.
            Is that who <strong>${esc(typed)}</strong> is?</p>
        </div>
        <div class="card-foot" style="gap:.5rem;flex-wrap:wrap;">
          <button class="btn btn-ghost" type="button" data-answer="cancel">Cancel</button>
          <span style="flex:1;"></span>
          <button class="btn btn-ghost" type="button" data-answer="different">No, somebody else</button>
          <button class="btn btn-primary" type="button" data-answer="same">Yes, use ${esc(client.name)}</button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    const done = (value) => { dlg.close(); dlg.remove(); resolve(value); };
    dlg.querySelectorAll('[data-answer]').forEach((b) => b.addEventListener('click', () => done(b.dataset.answer)));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done('cancel'); });
    dlg.showModal();
  });
}

const FIELD_WORD = { birthday: 'Birthday', email: 'Email', phone: 'Phone' };

/**
 * Everyone named on a confirmation, before the reservation is made.
 *
 * Asks the server what filing the guests would do. New people are simply added. For somebody
 * already on the books, anything that would fill a blank or replace what is there is listed with
 * a box: blanks are ticked, replacements are not, so nothing is overwritten that was not agreed.
 * Resolves with what to send back, or null if the person cancelled. When nothing is already on
 * file that would change, there is nothing to ask and it carries on.
 */
export async function reviewGuests(guests, under = {}) {
  let plan;
  try {
    plan = await api('/api/import/guests', { method: 'POST', body: { guests, preview: true, ...under } });
  } catch {
    // Not a reason to stop somebody taking a booking. The reservation is made without it.
    return { accept: [], household: false, skipped: true };
  }
  const people = (plan.people || []).filter((p) => p.changes.length);
  const near = (plan.people || []).filter((p) => p.near);
  const action = plan.household && plan.household.action;
  const group = action === 'new' || action === 'join';
  // The name on the books for each guest who is already there, by the name the confirmation gave them.
  const namesBut = (separate) => Object.fromEntries((plan.people || [])
    .filter((p) => p.clientName && !separate.includes(p.index)).map((p) => [String(p.name).trim().toLowerCase(), p.clientName]));
  if (!people.length && !near.length) return { accept: [], household: group, separate: [], names: namesBut([]) };

  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <form method="dialog" id="rg-form">
        <div class="card-head"><h2>${near.length ? 'Already on your books?' : 'Update what is on file?'}</h2></div>
        <div class="card-pad">
          ${near.length ? `<p class="field-hint" style="margin-top:0;">The confirmation spells these a little differently. A tick
            means it is the same person, so no second record is made. Untick anyone who is somebody else.</p>
          ${near.map((p) => `<label style="display:block;margin:.4rem 0;font-weight:400;">
            <input type="checkbox" data-same="${p.index}" checked>
            <strong>${esc(p.name)}</strong> is <strong>${esc(p.clientName)}</strong>${p.contact ? ` (${esc(p.contact)})` : ''}</label>`).join('')}` : ''}
          ${people.length ? `<p class="field-hint" style="margin-top:${near.length ? '.9rem' : '0'};">The confirmation has details
            that are missing or different from what is on file. Tick the ones to save; what is not ticked stays as it is.</p>` : ''}
          ${people.map((p) => `<div style="margin:.8rem 0;">
            <strong>${esc(p.clientName || p.name)}</strong>
            ${p.changes.map((c) => `<label style="display:block;margin:.3rem 0;font-weight:400;">
              <input type="checkbox" data-accept="${p.index}:${esc(c.field)}"${c.kind === 'add' ? ' checked' : ''}>
              ${esc(FIELD_WORD[c.field] || c.field)}:
              ${c.kind === 'add'
                ? `add <strong>${esc(c.incoming)}</strong>`
                : `replace <strong>${esc(c.current)}</strong> with <strong>${esc(c.incoming)}</strong>`}
            </label>`).join('')}
          </div>`).join('')}
          ${group ? `<label style="display:block;margin:.8rem 0 0;font-weight:400;">
            <input type="checkbox" id="rg-house" checked>
            ${action === 'join' ? 'Add the others to the household they share' : 'Put everyone on this confirmation in one household'}
          </label>` : ''}
        </div>
        <div class="card-foot" style="gap:.5rem;flex-wrap:wrap;">
          <button class="btn btn-ghost" type="button" id="rg-cancel">Cancel</button>
          <span style="flex:1;"></span>
          <button class="btn btn-primary" type="submit" id="rg-go">Save and continue</button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    const done = (value) => { dlg.close(); dlg.remove(); resolve(value); };
    dlg.querySelector('#rg-cancel').addEventListener('click', () => done(null));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });
    dlg.querySelector('#rg-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const accept = [...dlg.querySelectorAll('[data-accept]')].filter((el) => el.checked)
        .map((el) => el.dataset.accept);
      const house = dlg.querySelector('#rg-house');
      const separate = [...dlg.querySelectorAll('[data-same]')].filter((el) => !el.checked).map((el) => Number(el.dataset.same));
      done({ accept, household: house ? house.checked : false, separate, names: namesBut(separate) });
    });
    dlg.showModal();
  });
}
