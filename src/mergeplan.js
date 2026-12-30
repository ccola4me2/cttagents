// What the one record left after a merge says.
//
// Each detail is decided on its own, and a detail made of several columns is decided whole: a street from one record and a town
// from another is an address nobody lives at, and one passport's number beside another's expiry date is worse.

export const GROUPS = [
  { key: 'name', label: 'Name', cols: ['name'], exact: true },
  { key: 'email', label: 'Email', cols: ['email'] },
  { key: 'phone', label: 'Phone', cols: ['phone'] },
  { key: 'address', label: 'Address', cols: ['address1', 'address2', 'city', 'state', 'postcode', 'country'] },
  { key: 'birthday', label: 'Birthday', cols: ['birthday'] },
  { key: 'anniversary', label: 'Anniversary', cols: ['anniversary'] },
  { key: 'nickname', label: 'Goes by', cols: ['nickname'] },
  { key: 'legal', label: 'Legal name', cols: ['legal_first', 'legal_middle', 'legal_last'] },
  { key: 'gender', label: 'Gender', cols: ['gender'] },
  { key: 'citizenship', label: 'Citizenship', cols: ['citizenship'] },
  { key: 'passport', label: 'Passport', cols: ['passport_number', 'passport_country', 'passport_issued', 'passport_expiry'] },
  { key: 'known_traveler', label: 'Known traveler number', cols: ['known_traveler'] },
  { key: 'redress', label: 'Redress number', cols: ['redress'] },
  { key: 'loyalty', label: 'Loyalty numbers', cols: ['loyalty_json'], both: true },
  { key: 'notes', label: 'Notes', cols: ['notes'], both: true, exact: true },
  { key: 'source', label: 'Where they came from', cols: ['source', 'source_kind', 'referred_by_client_id'] },
  { key: 'household', label: 'Household', cols: ['household_id'], exact: true },
];

// Kept from whichever record has them and never asked about: they are the portal's own bookkeeping.
export const QUIET = ['ghl_contact_id', 'hub_code', 'hub_at', 'pinned_at'];

export const filled = (v) => v !== null && v !== undefined && String(v).trim() !== '';
const has = (row, group) => group.cols.some((c) => filled(row[c]));
const size = (row, group) => group.cols.filter((c) => filled(row[c])).length;

function signature(row, group) {
  return group.cols.map((c) => {
    const text = String(row[c] ?? '').trim();
    if (c === 'phone') return text.replace(/\D/g, '').slice(-10) || text;
    return group.exact ? text : text.toLowerCase();
  }).join('\u0001');
}

/** The different answers there are for one detail. `rows` has the kept record first, so it is the one shown for a tie. */
export function answers(rows, group) {
  const seen = new Set();
  return rows.filter((row) => {
    if (!has(row, group)) return false;
    const sig = signature(row, group);
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  });
}

/** Ticked to begin with: the fullest answer, and the kept record's own when they are as full as each other. */
export function defaultPick(rows, group) {
  return answers(rows, group).reduce((best, row) => (!best || size(row, group) > size(best, group) ? row : best), null);
}

function loyaltyOf(row) {
  try {
    const list = JSON.parse(row.loyalty_json);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/** Everything from all of them, once each. Only notes and loyalty numbers can be added together. */
export function combined(rows, group) {
  if (group.key === 'notes') {
    return { notes: [...new Set(rows.map((r) => String(r.notes || '').trim()).filter(Boolean))].join('\n\n').slice(0, 4000) };
  }
  const all = new Map();
  for (const entry of rows.flatMap(loyaltyOf)) {
    const sig = `${String(entry.line || '').trim().toLowerCase()}\u0001${String(entry.number || '').trim().toLowerCase()}`;
    if (!all.has(sig)) all.set(sig, entry);
  }
  return { loyalty_json: all.size ? JSON.stringify([...all.values()].slice(0, 20)) : null };
}

/**
 * The columns the kept record should end up with. `rows` has the kept record first. `choose` is { detail: record id | 'both' };
 * a detail nobody chose takes the default, and a choice naming a record with nothing there is ignored.
 */
export function planMerge(rows, choose = {}) {
  const values = {};
  for (const group of GROUPS) {
    const options = answers(rows, group);
    if (!options.length) continue;
    const want = choose[group.key];
    const chosen = rows.find((r) => r.id === want && has(r, group));
    if (group.both && !chosen) { Object.assign(values, combined(rows, group)); continue; }
    const from = chosen || defaultPick(rows, group);
    for (const col of group.cols) values[col] = from[col] ?? null;
  }
  for (const col of QUIET) {
    const from = rows.find((r) => filled(r[col]));
    if (from) values[col] = from[col];
  }
  return values;
}
