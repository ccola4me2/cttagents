// Do an advisor's repeating expenses fall on the right days, and is the mileage worked out in whole cents?
//
// A repeating expense is added on its own dates, and the ways that goes wrong are all about the calendar: a monthly bill on the
// 31st that drifts to the 28th and stays there, a leap day that turns into the 1st of March, a quarter that rolls into the wrong
// year. The dates are always counted from the start rather than from the last one, so a short month cannot drag the rest down.
// Mileage is kept in tenths of a mile and tenths of a cent so the deduction is whole-number arithmetic.
//
//   node scripts/check-books.mjs

import { readFileSync } from 'node:fs';
import {
  occurrence, addMonths, addDays, mileageCents, estimatedTaxDates, nextTaxDate, daysBetween,
  guessReceipt, vendorFromAddress, isoFromMailDate, dateOnReceipt, vendorOnReceipt, kindOfReceipt, readReceipt,
} from '../src/bookdates.js';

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

// The estimated tax dates: the 15th of April, June, September and January, moved off a weekend, January belonging to the year before.
is('2027 has four payment dates in date order, January first and for the year before',
  estimatedTaxDates(2027).map((d) => [d.dueOn, d.quarter, d.forYear]),
  [['2027-01-15', 4, 2026], ['2027-04-15', 1, 2027], ['2027-06-15', 2, 2027], ['2027-09-15', 3, 2027]]);
is('a 15th on a Saturday moves to the Monday after', estimatedTaxDates(2028)[0].dueOn, '2028-01-17');
is('a 15th on a Sunday moves to the Monday after', estimatedTaxDates(2029).find((d) => d.quarter === 1).dueOn, '2029-04-16');
is('after the September date the next one is in January of the next year', nextTaxDate('2026-09-16'), { quarter: 4, forYear: 2026, dueOn: '2027-01-15' });
is('on the day itself it is still the next one', nextTaxDate('2027-04-15').dueOn, '2027-04-15');
is('the day after, it moves on to June', nextTaxDate('2027-04-16').dueOn, '2027-06-15');
is('days between two dates across a year end', daysBetween('2026-12-14', '2027-01-15'), 32);

// A forwarded receipt: what it came to and who from, as a suggestion.
const RECEIPT = [
  '---------- Forwarded message ---------', 'From: Shell Oil <receipts@shell.com>', 'Subject: Your receipt',
  'Regular unleaded 12.4 gal', 'Subtotal\t$41.20', 'Tax\t$0.00', 'Total\t$41.20', 'Total savings $2.00', 'Amount paid: $1,041.20',
].join('\n');
is('the last total on a receipt is taken, a subtotal and a saving are not', guessReceipt(RECEIPT).amountCents, 104120);
is('a total with no figure is nothing', guessReceipt('Total: to be confirmed').amountCents, null);
is('the sender of a forwarded message is the vendor', guessReceipt(RECEIPT).vendor, 'Shell Oil');
is('a bare address gives its domain name', vendorFromAddress('billing@canva.com'), 'Canva');
is('a name before the address wins', vendorFromAddress('"Delta Air Lines" <no-reply@delta.com>'), 'Delta Air Lines');
is('nothing to read gives nothing', vendorFromAddress('undisclosed'), null);
is('a mail date becomes a day', isoFromMailDate('Tue, 08 Dec 2026 10:15:00 +0000', '2026-12-15'), '2026-12-08');
is('a date in the future is not believed', isoFromMailDate('Tue, 08 Dec 2026 10:15:00 +0000', '2026-12-01'), null);
is('a date years ago is not believed', isoFromMailDate('Tue, 08 Dec 2020 10:15:00 +0000', '2026-12-15'), null);
is('rubbish is not a date', isoFromMailDate('soon', '2026-12-15'), null);

// A photo or PDF of a receipt: the date, who it was from and what it was for, as suggestions.
const SLIP = ['SHELL OIL', '1234 Main Street', 'Tampa, FL 33602', 'Date: 12/08/2026  10:15 AM', 'Regular unleaded 12.4 gal', 'Total  $41.20'].join('\n');
is('a slip is read for its total, name, day and kind', readReceipt(SLIP, '2026-12-15'), { amountCents: 4120, vendor: 'Shell Oil', spentOn: '2026-12-08', category: 'fuel' });
is('a month written out is a date', dateOnReceipt('Paid on December 8, 2026', '2026-12-15'), '2026-12-08');
is('a day before the month is a date', dateOnReceipt('Paid 8 Dec 2026', '2026-12-15'), '2026-12-08');
is('a year with two digits is a date', dateOnReceipt('12/08/26', '2026-12-15'), '2026-12-08');
is('a dashed date is a date', dateOnReceipt('2026-12-08', '2026-12-15'), '2026-12-08');
is('a date in the future is not believed', dateOnReceipt('12/08/2027', '2026-12-15'), null);
is('a date years ago is not believed', dateOnReceipt('12/08/2021', '2026-12-15'), null);
is('a month that does not exist is not a date', dateOnReceipt('13/45/2026', '2026-12-15'), null);
is('the first date on the page is the one taken', dateOnReceipt('Order 12/01/2026, shipped 12/05/2026', '2026-12-15'), '2026-12-01');
is('a street address is not the name', vendorOnReceipt('1234 Main Street\nCanva Pty'), 'Canva Pty');
is('the word receipt is not the name', vendorOnReceipt('Receipt\nHampton Inn\nTotal $10.00'), 'Hampton Inn');
is('a receipt that says nothing gives nothing', readReceipt('thanks', '2026-12-15'), { amountCents: null, vendor: null, spentOn: null, category: null });
is('a restaurant is meals', kindOfReceipt('Joes Grill\nTip $5.00'), 'meals');
is('nothing to go on is no kind', kindOfReceipt('Order 55'), null);

// The expense form keeps a receipt the moment the expense is saved, so nobody has to find the row and attach it afterwards.
const PAGE = readFileSync(new URL('../public/app/books.html', import.meta.url), 'utf8');
const formAt = PAGE.indexOf('function expenseForm()');
const formText = PAGE.slice(formAt, PAGE.indexOf('function categories()', formAt));
is('the expense form offers receipts', /id="receipt-files"[^>]*type="file"|type="file"[^>]*id="receipt-files"/.test(formText), true);
is('the receipts box takes more than one file', /id="receipt-files"[^>]*multiple/.test(formText), true);
is('the receipts box has no name, so the file never rides along in the JSON', /id="receipt-files"[^>]*\sname=/.test(formText), false);
const submitAt = PAGE.indexOf("const xf = $('expense-form')");
const submitText = PAGE.slice(submitAt, PAGE.indexOf("const mf = $('mileage-form')", submitAt));
is('the saved expense gets its receipts from the form', /uploadReceipt\(edit \? edit\.id : saved\.id/.test(submitText), true);
is('a receipt that fails does not lose the expense', /catch \(err\) \{ failed\.push/.test(submitText) && /The expense was saved/.test(submitText), true);
is('the form has a camera button that opens the rear camera', /id="receipt-camera"[^>]*capture="environment"/.test(formText), true);
is('photos from the camera are saved with the expense', /\.\.\.photos\]/.test(submitText), true);
is('a receipt on a new expense is read and fills the form', /suggestFromReceipt\(/.test(PAGE) && /\/api\/books\/read-receipt/.test(PAGE), true);
is('what somebody typed is not replaced', /!box\.value\.trim\(\)/.test(PAGE) && /!day\.dataset\.touched/.test(PAGE) && /!kind\.dataset\.touched/.test(PAGE), true);
is('the channel is never guessed from a receipt', /found\.channel/.test(PAGE), false);

// Sub-accounts: a second level under a category, such as the hotel or the meals on a FAM trip, or the web and the ads in marketing.
const LEDGER = readFileSync(new URL('../src/ledger.js', import.meta.url), 'utf8');
const listOf = (category) => { const at = LEDGER.indexOf(`  ${category}: [`); return at < 0 ? '' : LEDGER.slice(at, LEDGER.indexOf('],\n', at)); };
is('FAM trips can be sorted into hotel and meals', /\['hotel', 'Hotel'\]/.test(listOf('fam')) && /\['meals', 'Meals'\]/.test(listOf('fam')), true);
const groupList = LEDGER.slice(LEDGER.indexOf('  groups: ['), LEDGER.indexOf('  tradeshow: ['));
is('group cruises can be sorted into meals and events', /\['meals', 'Meals'\]/.test(groupList) && /\['events', /.test(groupList), true);
is('group cruises are a category and a kind of trip', /key: 'groups', label: 'Group cruises'/.test(LEDGER) && /key: 'group', label: 'Group cruise'/.test(LEDGER), true);
is('marketing can be sorted into the ads, and the website is software, not marketing', /\['ads', /.test(listOf('marketing')) && !/\['web', /.test(listOf('marketing')) && /\['website', /.test(listOf('software')), true);
is('a sub-account is kept only when it is on its own category\'s list', /subKeys\.includes\(String\(body\.subcategory\)\)/.test(LEDGER), true);
is('a save that does not mention it keeps it, unless the category changed', (LEDGER.match(/subcategory = CASE WHEN \? = 1 THEN \? WHEN category = \? THEN subcategory ELSE NULL END/g) || []).length, 2);
is('a repeating expense carries its sub-account into each entry it makes', /recurring_id, channel, subcategory\)/.test(LEDGER) && /r\.subcategory \|\| null/.test(LEDGER), true);
is('the spreadsheet has a Sub-account column next to the category', /'Category', 'Sub-account', 'Trip'/.test(LEDGER), true);
is('the expense form offers the sub-account and the repeating form does too', /subPicker\('subcategory'/.test(PAGE) && /subPicker\('rsubcategory'/.test(PAGE), true);
is('choosing another category offers its sub-accounts', /sub\.innerHTML = subOptions\(cat\.value, ''\)/.test(PAGE), true);
is('a receipt turned into an expense can be sorted too', /data-sub-field/.test(PAGE), true);
is('where it went shows the sub-accounts under each category', /function catRows/.test(PAGE) && /c\.subs/.test(PAGE), true);

console.log(`\n${checks - failures} of ${checks} checks passed`);
if (failures) process.exit(1);
