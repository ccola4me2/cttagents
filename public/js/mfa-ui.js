// The small pieces both the sign-in page and the Security card draw: a QR code
// for the authenticator app, and the list of backup codes.
//
// Drawn here from the vendored generator rather than by a service on the
// internet: the secret in that code is the whole of the second step, and it
// must never leave the page it is shown on.

import qrcode from '/js/vendor/qrcode.js';

/** An otpauth:// address as an inline SVG, large enough to scan from a screen. */
export function drawQr(el, uri) {
  const q = qrcode(0, 'M');
  q.addData(uri);
  q.make();
  const n = q.getModuleCount();
  const margin = 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (q.isDark(r, c)) path += `M${c + margin},${r + margin}h1v1h-1z`;
    }
  }
  const size = n + margin * 2;
  el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"
    width="220" height="220" role="img" aria-label="Code to scan with your authenticator app"
    shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/>
    <path d="${path}" fill="#000"/></svg>`;
}

/** Ten backup codes in two columns, with a copy button. Returns the element. */
export function codesBlock(codes) {
  const box = document.createElement('div');
  box.className = 'mfa-codes';
  const list = document.createElement('div');
  list.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:.35rem .75rem;'
    + 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1rem;margin:.5rem 0;';
  for (const c of codes) {
    const s = document.createElement('span');
    s.textContent = c;
    list.appendChild(s);
  }
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn btn-secondary';
  copy.textContent = 'Copy codes';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(codes.join('\n')); copy.textContent = 'Copied'; }
    catch { copy.textContent = 'Select and copy them by hand'; }
  });
  box.append(list, copy);
  return box;
}
