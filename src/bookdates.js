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

/** An email's Date header as a plain day, or null when it is missing, unreadable, in the future or older than a couple of years. */
export function isoFromMailDate(value, today) {
  const t = Date.parse(String(value || ''));
  if (!Number.isFinite(t)) return null;
  const day = new Date(t).toISOString().slice(0, 10);
  if (day > today || daysBetween(day, today) > 800) return null;
  return day;
}

const WORDS_FOR_TOTAL = /\b(grand total|order total|total amount|amount paid|amount charged|total paid|you paid|amount due|total due|total charged|total)\b/i;

/**
 * What a receipt's text says it came to and who it was from, as a suggestion to be checked and never as a fact: the last line that
 * names a total and carries a figure (not a subtotal or a saving), and the sender of a forwarded message. Either may be null.
 */
export function guessReceipt(text) {
  const lines = String(text || '').split(/\r?\n/);
  let amountCents = null;
  for (const line of lines) {
    if (/sub\s*-?\s*total|total (savings|discount|points)/i.test(line)) continue;
    const m = line.match(WORDS_FOR_TOTAL);
    if (!m) continue;
    const after = line.slice(m.index + m[0].length);
    const n = after.match(/^[^0-9$\n]{0,40}\$?\s*(?:USD\s*)?([0-9]{1,3}(?:,[0-9]{3})+\.[0-9]{2}|[0-9]+\.[0-9]{2})\b/i);
    if (n) amountCents = Math.round(parseFloat(n[1].replace(/,/g, '')) * 100);
  }
  let vendor = null;
  for (const line of lines.slice(0, 200)) {
    const f = line.match(/^\s*From:\s*(.+)$/i);
    if (!f) continue;
    vendor = vendorFromAddress(f[1]);
    if (vendor) break;
  }
  return { amountCents, vendor };
}

/** "Shell <receipts@shell.com>" gives Shell, and a bare address gives the name of its domain. */
export function vendorFromAddress(value) {
  const v = String(value || '').trim();
  const named = v.match(/^"?([^"<]+?)"?\s*<[^>]*>\s*$/);
  if (named && named[1].trim() && !/@/.test(named[1])) return named[1].trim().slice(0, 80);
  const dom = v.match(/@([a-z0-9.-]+)/i);
  if (!dom) return null;
  const parts = dom[1].toLowerCase().split('.').filter(Boolean);
  const label = parts.length > 1 ? parts[parts.length - 2] : parts[0];
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : null;
}
