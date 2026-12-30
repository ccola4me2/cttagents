// The merge box: what each record holds, which details to keep where they differ, and everything booked coming along.
// Used by the clients list, the "Possibly the same person" card and a client's own record.

import { api, esc, showError } from '/js/app.js';

const counted = (n, word) => (n ? `${n} ${word}${n === 1 ? '' : 's'}` : '');

function historyLine(p) {
  return [
    counted(p.reservations, 'reservation'),
    p.asGuest ? `a guest on ${counted(p.asGuest, 'more reservation')}` : '',
    counted(p.credits, 'credit'),
    counted(p.tasks, 'task'),
    counted(p.trips, 'trip plan'),
  ].filter(Boolean).join(', ') || 'nothing booked';
}

const LINE = 'display:flex;gap:.55rem;align-items:flex-start;margin:.3rem 0;cursor:pointer;font-weight:400;'
  + 'text-transform:none;letter-spacing:0;';

function choiceOf(field) {
  const option = (value, text, from) => `<label style="${LINE}">
    <input type="radio" name="${esc(field.key)}" value="${esc(value)}"${value === field.pick ? ' checked' : ''}
      style="width:auto;margin-top:.25rem;">
    <span style="white-space:pre-line;overflow-wrap:anywhere;">${esc(text)}${
  from ? ` <span class="muted" style="font-size:.8rem;">from ${esc(from)}</span>` : ''}</span></label>`;
  return `<fieldset style="border:0;padding:0;margin:0 0 .9rem;min-width:0;">
    <legend style="font-weight:700;padding:0;">${esc(field.label)}</legend>
    ${field.both ? option('both', 'Keep both', '') : ''}
    ${field.options.map((o) => option(o.id, o.text, field.key === 'name' ? '' : o.from)).join('')}
  </fieldset>`;
}

/** Resolves with what was merged, or null if the box was closed. Rejects if the records cannot be read. */
export async function openMerge(ids) {
  const plan = await api('/api/clients/merge/preview', { method: 'POST', body: { ids } });
  const choices = plan.fields.filter((f) => f.options.length > 1);
  const settled = plan.fields.filter((f) => f.options.length === 1);

  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <form method="dialog">
        <div class="card-head"><h2>Merge into one client</h2>
          <button class="btn btn-ghost btn-sm" type="button" data-close>Close</button></div>
        <div class="card-pad">
          <div class="notice notice-error" hidden></div>
          <h3 style="margin:0 0 .3rem;">Every reservation is kept</h3>
          <p class="muted" style="margin:0 0 .4rem;">Reservations, guest listings, credits, tasks and messages from all of them
            go on the one client.</p>
          <ul style="margin:0 0 1.1rem;padding-left:1.1rem;">${plan.people.map((p) => `
            <li><strong>${esc(p.name)}</strong>: ${esc(historyLine(p))}</li>`).join('')}</ul>
          ${choices.length ? `<h3 style="margin:0 0 .6rem;">Choose what to keep</h3>${choices.map(choiceOf).join('')}`
    : '<p>Nothing on these records disagrees.</p>'}
          ${settled.length ? `<h3 style="margin:.4rem 0 .3rem;">Also kept</h3>
            <dl style="margin:0;">${settled.map((f) => `<div style="margin:.2rem 0;overflow-wrap:anywhere;">
              <dt class="muted" style="display:inline;">${esc(f.label)}: </dt>
              <dd style="display:inline;margin:0;white-space:pre-line;">${esc(f.options[0].text)}</dd></div>`).join('')}</dl>` : ''}
          <p class="field-hint" style="margin:1rem 0 0;">The extra records are removed, and this cannot be undone.</p>
        </div>
        <div class="card-foot">
          <button class="btn btn-primary" type="submit" data-go>Merge</button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    let busy = false;
    const done = (value) => { dlg.close(); dlg.remove(); resolve(value); };
    dlg.querySelector('[data-close]').addEventListener('click', () => { if (!busy) done(null); });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (!busy) done(null); });
    dlg.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const go = dlg.querySelector('[data-go]');
      const form = new FormData(e.target);
      busy = true;
      go.disabled = true;
      try {
        const out = await api('/api/clients/merge', { method: 'POST', body: {
          keep: plan.keep,
          drops: plan.people.map((p) => p.id).filter((id) => id !== plan.keep),
          choose: Object.fromEntries(choices.map((f) => [f.key, form.get(f.key)])),
        } });
        done(out);
      } catch (error) {
        busy = false;
        go.disabled = false;
        showError(dlg.querySelector('.notice-error'), error);
      }
    });
    dlg.showModal();
  });
}
