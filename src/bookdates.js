// The date and money arithmetic behind the advisor's books, kept apart from the handlers so it can be checked on its own
// (scripts/check-books.mjs) without a database.

const pad2 = (n) => String(n).padStart(2, '0');

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Whole months on from a day, keeping the start's day of the month, or the last day of a shorter month. */
export function addMonths(iso, n) {
  const [y, m, day] = iso.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = total % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${pad2(nm + 1)}-${pad2(Math.min(day, last))}`;
}

/** The kth date of a repeating expense, counting the start as the first (k = 0). Always counted from the start, so a 31st stays a 31st. */
export function occurrence(start, frequency, k) {
  if (frequency === 'weekly') return addDays(start, 7 * k);
  if (frequency === 'quarterly') return addMonths(start, 3 * k);
  if (frequency === 'yearly') return addMonths(start, 12 * k);
  return addMonths(start, k);
}

/** Miles are kept in tenths and the rate in tenths of a cent per mile, so the money is exact whole-number arithmetic. */
export const mileageCents = (milesTenths, rateTenths) => Math.round((milesTenths * rateTenths) / 100);

/** A date that falls on a weekend moves to the Monday after, as the tax deadlines do. Holidays are not allowed for. */
function nextBusinessDay(iso) {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  if (dow === 6) return addDays(iso, 2);
  if (dow === 0) return addDays(iso, 1);
  return iso;
}

/**
 * The four estimated tax payment dates that fall in a calendar year, in order: the 15th of April, June and September, and the 15th
 * of January, which belongs to the year before. Each says which quarter it is for.
 */
export function estimatedTaxDates(year) {
  return [
    { quarter: 1, forYear: year, dueOn: nextBusinessDay(`${year}-04-15`) },
    { quarter: 2, forYear: year, dueOn: nextBusinessDay(`${year}-06-15`) },
    { quarter: 3, forYear: year, dueOn: nextBusinessDay(`${year}-09-15`) },
    { quarter: 4, forYear: year - 1, dueOn: nextBusinessDay(`${year}-01-15`) },
  ].sort((a, b) => (a.dueOn < b.dueOn ? -1 : 1));
}

/** The next payment date on or after today, across the year end. */
export function nextTaxDate(today) {
  const year = Number(today.slice(0, 4));
  const all = [...estimatedTaxDates(year), ...estimatedTaxDates(year + 1)];
  return all.find((d) => d.dueOn >= today) || null;
}

/** Whole days from one ISO day to another. */
export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}
