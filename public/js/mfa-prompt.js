// The notice on the dashboard about two-step sign-in. Shown to somebody who has
// not turned it on, until they do. "Skip for now" keeps it away for a few days;
// "Sign up now" goes straight to the Two-step sign-in card in Settings.
//
// Silent when anything is off: a prompt that cannot be acted on is worse than none.

import { api } from '/js/app.js';

export async function offerMfa() {
  let s;
  try { s = await api('/api/mfa'); } catch { return; }
  if (!s.ready || s.enabled || s.required) return;
  if (s.skippedUntil && s.skippedUntil * 1000 > Date.now()) return;

  const from = new Date(s.requiredFrom + 'T12:00:00').toLocaleDateString(undefined,
    { month: 'long', day: 'numeric', year: 'numeric' });

  const dlg = document.createElement('dialog');
  dlg.setAttribute('aria-labelledby', 'mfa-prompt-h');
  dlg.innerHTML = `
    <div class="card-head"><h2 id="mfa-prompt-h"></h2></div>
    <div class="dialog-body"><p id="mfa-prompt-p" style="margin:0;line-height:1.55;"></p></div>
    <div class="dialog-foot">
      <button class="btn btn-secondary" type="button" id="mfa-prompt-skip">Skip for now</button>
      <button class="btn btn-primary" type="button" id="mfa-prompt-go">Sign up now</button>
    </div>`;
  // From twelve days out (December 20 for a January 1 start) the heading counts down.
  const day = 86400000;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const left = Math.round((new Date(s.requiredFrom + 'T00:00:00') - today) / day);
  dlg.querySelector('#mfa-prompt-h').textContent = left >= 1 && left <= 12
    ? (left === 1 ? 'Two-step sign-in becomes required tomorrow.' : `Two-step sign-in becomes required in ${left} days.`)
    : `Two-step sign-in is required starting ${from}.`;
  dlg.querySelector('#mfa-prompt-p').textContent =
    'It is available now. Sign up today in Settings, under Two-step sign-in. It takes about two minutes '
    + 'and works with Microsoft Authenticator, Google Authenticator and other authenticator apps, with an '
    + `emailed code as a backup. You can tick "Remember this device" so it only asks once every ${s.trustDays} days. `
    + 'Save your backup codes when it shows them.';
  document.body.appendChild(dlg);

  const skip = async () => {
    dlg.close();
    try { await api('/api/mfa/skip', { method: 'POST', body: {} }); } catch { /* it will ask again, which is fine */ }
  };
  dlg.querySelector('#mfa-prompt-skip').addEventListener('click', skip);
  dlg.querySelector('#mfa-prompt-go').addEventListener('click', () => { location.href = '/app/settings#security'; });
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); skip(); });
  dlg.showModal();
}
