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
