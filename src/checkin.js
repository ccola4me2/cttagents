// When online check-in opens and closes for each cruise line, and the one thing worth knowing about it.
//
// From the agency's "Online Check-In Windows by Cruise Line" sheet, accurate as of December 2026. Cruise lines change these from
// time to time, so the sheet is the source and this is a copy of it: change the sheet's figures here when it is reissued.
//
// `dateDays` is how many days before sailing check-in opens, where the line has a fixed number, and it is what a date is worked out
// from. A line with no fixed window has none, and is reminded at two weeks. A supplier that is not on the sheet has no entry, and the
// plain two-week reminder stands.

const LINES = [
  { match: /royal\s*caribbean|\brccl\b/i, line: 'Royal Caribbean', dateDays: 45,
    opens: '45 days before sailing',
    closes: 'Check in by 3 days before sailing to be safe. The website cuts off about 48 hours before, and the app is often usable until the morning of sailing.',
    good: 'Check-in opens at midnight in the departure port\'s time zone for U.S. sailings.' },
  { match: /celebrity/i, line: 'Celebrity Cruises', dateDays: 45,
    opens: '45 days before sailing',
    closes: 'It closes 3 days before sailing.',
    good: 'Check-in in the app stays open until the morning of sailing.' },
  { match: /norwegian|\bncl\b/i, line: 'Norwegian Cruise Line', dateDays: 21,
    opens: '21 days before sailing',
    closes: 'It closes 3 days before sailing.',
    good: 'Online check-in is required to download your eDocs, which is your boarding pass.' },
  { match: /carnival/i, line: 'Carnival', dateDays: 14,
    opens: '14 days before sailing',
    closes: 'It closes at midnight Eastern the night before sailing.',
    good: 'This window is for choosing your Arrival Appointment.' },
  { match: /\bmsc\b/i, line: 'MSC Cruises', dateDays: null,
    opens: 'as soon as your booking is confirmed, with no fixed number of days',
    closes: 'It closes 2 days before sailing.',
    good: 'Check-in opens as soon as the booking is confirmed.' },
  { match: /princess/i, line: 'Princess Cruises', dateDays: 30,
    opens: 'from the time of booking, and Arrival Groups open 30 days before sailing',
    closes: 'Finish no later than 24 hours before sailing.',
    good: 'It is done in the Princess app, and it is what gets you the Green Lane at the terminal.' },
  { match: /disney/i, line: 'Disney Cruise Line', dateDays: 30,
    opens: '30 days before sailing for first-time cruisers. Castaway Club members get in earlier: Silver 33 days, Gold 35, Platinum 38, and Pearl and Concierge 40',
    closes: 'It closes 1 day before sailing.',
    good: 'Earlier access grows with your Castaway Club level.' },
  { match: /holland\s*america|\bhal\b/i, line: 'Holland America Line', dateDays: 30,
    opens: 'about 30 days before sailing, which is when we recommend doing it',
    closes: 'Your check-in time is typically assigned about 14 days before sailing.',
    good: 'Do it through Manage My Booking or the Navigator app.' },
  { match: /virgin/i, line: 'Virgin Voyages', dateDays: null,
    opens: 'with no fixed number of days, and we recommend about 2 weeks before sailing',
    closes: 'It closes 24 hours before sailing, and the health form is required.',
    good: 'It is done in the Virgin Voyages app, and it assigns your Terminal Arrival Time.' },
];

/** The check-in facts for a supplier, or null when it is not one the sheet covers. */
export function checkinFor(supplier) {
  const text = String(supplier || '');
  return LINES.find((l) => l.match.test(text)) || null;
}

/** How many days before sailing the reminder for this supplier should go. */
export function checkinReminderDays(supplier) {
  const c = checkinFor(supplier);
  return c && c.dateDays ? c.dateDays : 14;
}

/**
 * The three lines an email says about check-in, with the date filled in where the line has a fixed window.
 * `dateOf` turns the number of days into a date the reader can use, so this stays free of any one date format.
 */
export function checkinWords(supplier, dateOf) {
  const c = checkinFor(supplier);
  if (!c) return { opens: '', closes: '', good: '' };
  const when = c.dateDays && dateOf ? `, on ${dateOf(c.dateDays)}` : '';
  return {
    opens: `Online check-in with ${c.line} opens ${c.opens}${when}.`,
    closes: c.closes,
    good: `Good to know: ${c.good}`,
  };
}

/** The sentence about why it is worth being early, the same for every line. */
export const CHECKIN_WHY = 'Checking in as soon as the window opens gives you the best chance at an early arrival time at the terminal, '
  + 'which means less waiting in line and more time onboard. It is worth putting the date in your calendar.';
