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

/**
 * The same first and last name and suffix, with middle names that do not disagree. `wholeNames` says whether a whole middle name
 * on one side only still counts, or only an initial does.
 */
function agree(a, b, wholeNames) {
  const x = nameParts(a);
  const y = nameParts(b);
  if (!x.full || !y.full) return false;
  if (x.full === y.full) return true;
  if (!x.last || x.first !== y.first || x.last !== y.last || x.suffix !== y.suffix) return false;
  // "Robert and Kristy Kielar" is a couple, not Robert with a middle name.
  if ([...x.middle, ...y.middle].some((m) => m === 'and' || m === '&')) return false;
  if (!x.middle.length || !y.middle.length) return wholeNames || [...x.middle, ...y.middle].every((m) => m.length === 1);
  return x.middle.length === y.middle.length
    && x.middle.every((m, i) => m === y.middle[i] || initialOf(m, y.middle[i]) || initialOf(y.middle[i], m));
}

/** Sure enough to file a reservation under without asking: the difference is at most a middle initial. */
export const samePerson = (a, b) => agree(a, b, false);

/** Worth asking about: also a whole middle name that only one of them has. "Mary Ann Smith" may or may not be Mary Smith. */
export const couldBeSame = (a, b) => agree(a, b, true);

/**
 * Every two records on one advisor's book whose names are near enough to ask about, the letter for letter ones first. Records in
 * one household are left out, as are pairs in `apart` ("a|b", lower id first): somebody has already said what those are.
 */
export function likelyPairs(records, apart = new Set()) {
  const buckets = new Map();
  for (const record of records) {
    const p = nameParts(record.name);
    if (!p.full) continue;
    const key = [record.user_id, p.first, p.last, p.suffix].join('|');
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(record);
  }
  const plain = (record) => String(record.name).trim().toLowerCase();
  const found = [];
  for (const bucket of buckets.values()) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const [a, b] = bucket[i].id < bucket[j].id ? [bucket[i], bucket[j]] : [bucket[j], bucket[i]];
        if (a.household_id && a.household_id === b.household_id) continue;
        if (apart.has(`${a.id}|${b.id}`) || !couldBeSame(a.name, b.name)) continue;
        found.push({ a, b, why: plain(a) === plain(b) ? 'same name' : 'near name' });
      }
    }
  }
  return found.sort((x, y) => Number(x.why !== 'same name') - Number(y.why !== 'same name') || plain(x.a).localeCompare(plain(y.a)));
}
