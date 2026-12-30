// Is a name on a confirmation somebody already on the books?
//
// A confirmation prints "LORI L TURNER" for the client filed as Lori Turner, and matching letter for letter made a second record
// of her every time. This allows for capitals, punctuation, a title, "Turner, Lori" and a middle name on one side only. It
// deliberately does not guess further: a Jr is not a Sr, two different middle initials are two people, and Bob is not Robert
// here (the legal name on the record is what covers that).

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr']);

export function nameParts(raw) {
  let s = String(raw || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.'\u2019]/g, '').trim();
  const halves = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (halves.length === 2) s = SUFFIXES.has(halves[1]) ? `${halves[0]} ${halves[1]}` : `${halves[1]} ${halves[0]}`;
  const words = s.replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length > 2 && TITLES.has(words[0])) words.shift();
  const suffix = words.length > 2 && SUFFIXES.has(words[words.length - 1]) ? words.pop() : '';
  return {
    first: words[0] || '',
    last: words.length > 1 ? words[words.length - 1] : '',
    middle: words.slice(1, -1),
    suffix,
    full: [...words, suffix].filter(Boolean).join(' '),
  };
}

const initialOf = (short, long) => short.length === 1 && long.startsWith(short);

export function samePerson(a, b) {
  const x = nameParts(a);
  const y = nameParts(b);
  if (!x.full || !y.full) return false;
  if (x.full === y.full) return true;
  if (!x.last || x.first !== y.first || x.last !== y.last || x.suffix !== y.suffix) return false;
  if (!x.middle.length || !y.middle.length) return true;
  return x.middle.length === y.middle.length
    && x.middle.every((m, i) => m === y.middle[i] || initialOf(m, y.middle[i]) || initialOf(y.middle[i], m));
}
