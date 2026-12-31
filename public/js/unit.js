// A resort or hotel group holds rooms. A cruise, and everything else, holds cabins. Group screens write "cabin" and
// pass their own wording through here. Never pass anything a person typed: a client's name or a note stays as written.
let rooms = false;

const SWAPS = [
  [/stateroom/g, 'room'],
  [/Cabin/g, 'Room'],
  [/cabin/g, 'room'],
  [/Onboard credit/g, 'Resort credit'],
  [/onboard credit/g, 'resort credit'],
  [/anything onboard/g, 'anything at the resort'],
  [/Shore excursions/g, 'Excursions'],
  [/shore excursions/g, 'excursions'],
  [/the cruise line's page for this sailing/g, "the resort's page"],
  [/cruise line's group/g, "vendor's group"],
  [/next sailing/g, 'next stay'],
  [/sailing date/g, 'arrival date'],
  [/sail the same day/g, 'arrive the same day'],
  [/sails /g, 'arrives '],
  [/sailing on/g, 'arriving on'],
  [/ sail on /g, ' arrive on '],
];

// The two kinds of group that are a stay at a resort.
export const isResortKind = (type) => type === 'lodging' || type === 'allinclusive';

export function u(text) {
  return rooms ? SWAPS.reduce((s, [from, to]) => s.replace(from, to), String(text)) : String(text);
}

// The wording that sits in the page itself: the page hands over the parts it marked. The first wording is kept so a change
// of kind puts it back.
const written = new WeakMap();

export function unitsFor(type, marked) {
  rooms = isResortKind(type);
  marked.forEach((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!written.has(n)) written.set(n, n.nodeValue);
      n.nodeValue = u(written.get(n));
    }
    el.querySelectorAll('[placeholder]').forEach((field) => {
      if (!written.has(field)) written.set(field, field.placeholder);
      field.placeholder = u(written.get(field));
    });
  });
}

// Labels and examples that differ by kind of group. An element marked data-kind carries them: data-cruise and data-resort
// for its words, data-cruise-ph and data-resort-ph for its example. Packages, tours and the rest keep what the page says.
// Boxes marked data-resort-hide are for sailings only, and the page hides them under body.resort-kind.
export function kindWords(type, marked) {
  const key = isResortKind(type) ? 'resort' : type === 'cruise' ? 'cruise' : '';
  marked.forEach((el) => {
    const d = el.dataset;
    if (d.cruise !== undefined || d.resort !== undefined) {
      d.plain ??= el.textContent;
      el.textContent = d[key] ?? d.plain;
    }
    if (d.cruisePh !== undefined || d.resortPh !== undefined) {
      d.plainPh ??= el.placeholder;
      el.placeholder = d[`${key}Ph`] ?? d.plainPh;
    }
  });
  document.body.classList.toggle('resort-kind', key === 'resort');
}
