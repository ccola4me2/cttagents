// Do an advisor's repeating expenses fall on the right days, and is the mileage worked out in whole cents?
//
// A repeating expense is added on its own dates, and the ways that goes wrong are all about the calendar: a monthly bill on the
// 31st that drifts to the 28th and stays there, a leap day that turns into the 1st of March, a quarter that rolls into the wrong
// year. The dates are always counted from the start rather than from the last one, so a short month cannot drag the rest down.
// Mileage is kept in tenths of a mile and tenths of a cent so the deduction is whole-number arithmetic.
//
//   node scripts/check-books.mjs

import { occurrence, addMonths, addDays, mileageCents } from '../src/bookdates.js';

let failures = 0;
let checks = 0;
const ok = (label) => { checks += 1; console.log(`  ok    ${label}`); };
const bad = (label, detail) => {
  checks += 1; failures += 1;
  console.log(`  FAIL  ${label}: ${detail}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::error::books: ${label}: ${detail}`);
};
const is = (label, got, want) =>
  (JSON.stringify(got) === JSON.stringify(want) ? ok(label) : bad(label, `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`));
const run = (start, frequency, n) => Array.from({ length: n }, (_, k) => occurrence(start, frequency, k));

is('a monthly bill on the 31st takes the last day of a short month and goes back to the 31st',
  run('2027-01-31', 'monthly', 5), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
is('in a leap year February has its 29th', run('2028-01-31', 'monthly', 2), ['2028-01-31', '2028-02-29']);
is('a monthly bill rolls over the year end', run('2026-11-15', 'monthly', 4), ['2026-11-15', '2026-12-15', '2027-01-15', '2027-02-15']);
is('every 3 months keeps its day and crosses into the next year', run('2026-11-30', 'quarterly', 3), ['2026-11-30', '2027-02-28', '2027-05-30']);
is('a yearly bill on the 29th of February is the 28th in other years and the 29th again in the next leap year',
  run('2028-02-29', 'yearly', 5), ['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
is('weekly is seven days and crosses the year end', run('2026-12-28', 'weekly', 3), ['2026-12-28', '2027-01-04', '2027-01-11']);
is('an unknown frequency is treated as monthly, never as nothing', occurrence('2027-03-10', 'sometimes', 1), '2027-04-10');
is('adding days across a month end', addDays('2027-02-27', 3), '2027-03-02');
is('adding twelve months from the end of February', addMonths('2027-02-28', 12), '2028-02-28');

is('12.5 miles at 72.5 cents is $9.06, the half cent rounded', mileageCents(125, 725), 906);
is('100 miles at 70 cents is $70.00', mileageCents(1000, 700), 7000);
is('a tenth of a mile is not free', mileageCents(1, 725), 7);
is('nothing driven is nothing', mileageCents(0, 725), 0);

console.log(`\n${checks - failures} of ${checks} checks passed`);
if (failures) process.exit(1);
