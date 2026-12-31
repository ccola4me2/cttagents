// The client box that suggests people already on the books.
//
// Typing a name the system already holds creates a second record with the
// same name, and then their history is split across two: half the trips on
// one, half on the other, and a lifetime value that is wrong on both.
// Suggesting what is already there is how that stops happening.
//
// Not a datalist, which looks like the right control and is not: Chrome
// ignores the label on an option, so the thing that tells two Smiths apart
// never shows, the browser decides what matches, and when nothing does it
// renders nothing, which is indistinguishable from a search that never ran.

import { api, esc } from '/js/app.js';

const CSS_ID = 'client-suggest-css';
const CSS = `
  .suggest {
    position: absolute; z-index: 20; left: 0; right: 0; top: 100%;
    background: #fff; border: 1px solid var(--navy-200, #c3ccd8);
    border-radius: 8px; box-shadow: 0 6px 18px rgba(16, 32, 48, .12);
    max-height: 16rem; overflow-y: auto; margin-top: 2px;
  }
  .suggest-row {
    display: block; width: 100%; text-align: left; background: none;
    border: 0; border-bottom: 1px solid var(--navy-50, #eef1f5);
    padding: .5rem .7rem; cursor: pointer; font: inherit;
  }
  .suggest-row:last-child { border-bottom: 0; }
  .suggest-row:hover, .suggest-row.on { background: var(--navy-50, #eef1f5); }
  .suggest-row .nm { display: block; font-size: .92rem; }
  .suggest-row .hint { display: block; font-size: .74rem; color: var(--navy-400, #7b8798); }
  .suggest-empty { margin: 0; padding: .55rem .7rem; font-size: .84rem; color: var(--navy-400, #7b8798); }
`;

/**
 * Whose book to search, when the caller has not said.
 *
 * Asked once and kept, because it cannot change without a page load: acting as
 * another advisor is a different session, and the shell reloads for it.
 * Answering null is safe, since the endpoint already fences a plain advisor to
 * themselves; the only reader it changes is an owner.
 */
let meId;
async function whoAmI() {
  if (meId === undefined) {
    try { meId = (await api('/api/auth/me')).user?.id || null; } catch { meId = null; }
  }
  return meId;
}

function ensureStyles() {
  if (document.getElementById(CSS_ID)) return;
  const el = document.createElement('style');
  el.id = CSS_ID;
  el.textContent = CSS;
  document.head.appendChild(el);
}

/**
 * Attach the suggestion list to a name input.
 *
 * `onChoose(row)` gets whichever person was picked, with their id, their CRM
 * contact id if they have one, and where they came from. Typing a name nobody
 * has is still allowed: a new client is a real thing that happens, and a box
 * that refuses one is a box people work around.
 */
export function mountClientSuggest(input, {
  onChoose, emptyText, mineOnly, agencyWide = false, others = false,
} = {}) {
  if (!input) return;
  ensureStyles();

  const box = document.createElement('div');
  box.className = 'suggest';
  box.hidden = true;
  input.setAttribute('autocomplete', 'off');
  input.parentElement.style.position = 'relative';
  input.after(box);

  let rows = [];
  let cursor = -1;
  let timer;

  const close = () => { box.hidden = true; cursor = -1; };

  function choose(row) {
    input.value = row.name;
    close();
    if (onChoose) onChoose(row);
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /**
   * We looked and found nobody, or we could not look.
   *
   * This file exists because those two must not render the same way: the
   * whole point of the box is to stop somebody typing a name the system
   * already holds, and a search that failed silently is read as a name nobody
   * has. So a failure says so, in the same place an empty result would.
   */
  function note(text) {
    box.innerHTML = `<p class="suggest-empty">${esc(text)}</p>`;
    box.hidden = false;
  }

  function draw() {
    if (!rows.length) {
      note(emptyText || 'Nobody by that name yet. Keep typing to add them.');
      return;
    }
    box.innerHTML = rows.map((c, i) => {
      // What is shown beside the name is what tells two Smiths apart.
      const hint = [
        c.advisor ? `${c.advisor}'s client` : '',
        c.email,
        c.trips ? `${c.trips} trip${c.trips === 1 ? '' : 's'}` : '',
        c.source === 'crm' ? 'from the old CRM, never booked' : '',
      ].filter(Boolean).join(' · ');
      return `<button type="button" class="suggest-row${i === cursor ? ' on' : ''}" data-i="${i}">
        <span class="nm">${esc(c.name)}</span>
        ${hint ? `<span class="hint">${esc(hint)}</span>` : ''}
      </button>`;
    }).join('');
    box.hidden = false;
    box.querySelectorAll('[data-i]').forEach((b) => {
      // mousedown, not click: blurring the input on click closes the list
      // before the click lands.
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        choose(rows[Number(b.dataset.i)]);
      });
    });
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    // Two letters, because one matches most of the book and suggesting all of
    // it is the same as suggesting nothing.
    clearTimeout(timer);
    if (q.length < 2) { close(); return; }
    timer = setTimeout(async () => {
      let found;
      let theirs = [];
      try {
        // An owner sees the agency's clients, which is right for reading and
        // wrong for a box whose whole job is to pick one to attach something
        // to: writes are always self-scoped, so offering another advisor's
        // client means offering one the save will then refuse. It also showed
        // four identical rows, one per advisor, with nothing to tell them apart.
        //
        // Defaulted here rather than asked of each caller. It was a named
        // option for a while and of the seven boxes that mount this, two
        // remembered to pass it: an owner starting a reservation was offered
        // the whole agency's book and could pick somebody the save would then
        // refuse. Narrow unless somebody says otherwise, in writing.
        const only = agencyWide ? null : (mineOnly || await whoAmI());
        found = await api(`/api/clients?q=${encodeURIComponent(q)}&limit=8`
          + (only ? `&advisor=${encodeURIComponent(only)}` : ''));
        // For a box that can file under an advisor: an owner is shown their clients too, each said to be whose.
        if (others && only) {
          const all = await api(`/api/clients?q=${encodeURIComponent(q)}&limit=8&advisor=all`).catch(() => ({}));
          const names = new Map((all.advisors || []).map((a) => [a.id, a.name]));
          const have = new Set((found.clients || []).map((c) => c.name.trim().toLowerCase()));
          theirs = (all.clients || []).filter((c) => c.user_id !== only && !have.has(c.name.trim().toLowerCase()))
            .map((c) => ({ ...c, advisor: names.get(c.user_id) || 'another advisor' }));
        }
      } catch {
        note('Could not check just now. Type the name if you are sure they are new.');
        return;
      }
      // People already booked here first, then people the CRM knows who have
      // never been booked. Without the second group the first booking for an
      // existing contact means typing a name the system already holds, and
      // creating a second version of them.
      rows = [...(found.clients || []).slice(0, 8), ...theirs, ...(found.fromCrm || [])].slice(0, 10);
      cursor = -1;
      draw();
    }, 200);
  });

  input.addEventListener('keydown', (e) => {
    if (box.hidden || !rows.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); cursor = (cursor + 1) % rows.length; draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cursor = (cursor - 1 + rows.length) % rows.length; draw(); }
    else if (e.key === 'Enter' && cursor >= 0) { e.preventDefault(); choose(rows[cursor]); }
    else if (e.key === 'Escape') close();
  });

  input.addEventListener('blur', () => setTimeout(close, 120));
}
