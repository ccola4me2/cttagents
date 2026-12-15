// Do two full-record saves of the same table agree about its columns?
//
// A table usually has one statement that writes the whole record. When it has
// two, they should set the same fields, and when they do not, one of them is
// almost always missing something rather than deliberately leaving it out.
//
// That is not a guess. handleUpdateClient wrote every field on a client except
// nickname and source, which upsertClient a hundred lines above it did write.
// Nothing failed: the write succeeded, the columns were simply not in the
// statement, and the value came back unchanged. You could record what somebody
// went by when you first added them and never correct it, and "where they came
// from" was the same field, which is the only one that answers which of your
// marketing is working.
//
// check-columns exists for this failure and reads SELECT lists, so it had
// nothing to say about an UPDATE. This is the other half.
//
// Only statements setting eight columns or more, because that is what makes
// one a full-record save rather than a stamp on one field. updated_at is
// ignored for the same reason a comma is.
//
//   node scripts/check-writes.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { annotate } from './lib/annotate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Six, not eight. Eight was chosen to keep a targeted stamp out of the
// comparison and it also hid the worst instance of the bug this exists for:
// Trip Vara's client edit saved six fields out of twenty-six, so the statement
// that lost the most was the one under the threshold. Six costs nothing -- the
// findings are identical on both repositories at four, six and eight -- and it
// sees that one.
const FULL_RECORD = 6;

// Statements that leave a column out on purpose, and why. Matched on
// "table:column" plus a fragment of the statement, so an entry excuses one
// omission in one place rather than the column everywhere.
//
// Every entry is a claim somebody checked. That is the point of writing them
// down instead of raising the threshold until nothing fails.
const ALLOWED = [
  // An advisor editing an appointment, and an invite for the same appointment
  // arriving again, are not two versions of one save. Each has to leave the
  // other's columns where they are.
  ['appointments:organizer', 'UPDATE appointments\n        SET title = ?, client_id = ?',
    'the edit form has no organiser field, because who called a meeting is a fact from '
    + 'the invite rather than something an advisor types. Writing it from this form '
    + 'would clear it every time somebody fixed a typo in the title'],
  ['appointments:ics_sequence', 'UPDATE appointments\n        SET title = ?, client_id = ?',
    'which version of the invite this is. An advisor editing the appointment does not '
    + 'make it a different version, and clearing it would make the next delivery look '
    + 'newer than it is'],
  ['appointments:cancelled_at', 'UPDATE appointments\n        SET title = ?, client_id = ?',
    'cancelling has its own endpoint and its own button. Editing the time of a meeting '
    + 'is not a statement about whether it is still on'],
  ['appointments:client_id', 'SET title = ?, on_date = ?, start_time = ?, end_time = ?, location = ?,',
    'an invite names an organiser, not a client. Where an advisor has attached the '
    + 'meeting to somebody on their book, a redelivery from the organiser must not '
    + 'undo that: the organiser does not know about it'],
  ['appointments:booking_id', 'SET title = ?, on_date = ?, start_time = ?, end_time = ?, location = ?,',
    'the same. An invite knows nothing about which trip the meeting is about'],
  ['appointments:kind', 'SET title = ?, on_date = ?, start_time = ?, end_time = ?, location = ?,',
    'call, video or in person, which an invite does not say in any form worth trusting '
    + 'and an advisor may well have set by hand'],
  ['appointments:outcome', 'SET title = ?, on_date = ?, start_time = ?, end_time = ?, location = ?,',
    'what came of a meeting is written by whoever held it. A redelivery of the invite from '
    + 'the organiser knows nothing about it and must not clear it'],
  ['clients:name', 'UPDATE clients SET email = ?',
    'the create path, which fills in blanks on somebody already on the books. It is '
    + 'reached by name, so renaming from it would rename the person it just matched'],
  ['clients:ghl_contact_id', 'UPDATE clients SET name = ?',
    'the edit form has no CRM field. The link is made when a contact is turned into a '
    + 'client and is not the sort of thing to clear by saving a phone number'],
  ['vendors:favourite', 'UPDATE vendors SET name = ?',
    'the star has its own endpoint. Writing it from a form with no star field cleared '
    + 'the star every time a supplier was edited, which is how it got one'],
  ['clients:referred_by_client_id', "SET email = COALESCE(NULLIF(email, ''), ?)",
    'a public form knows it is a form and nothing else. Who sent somebody is a thing '
    + 'an advisor is told, and the form path fills in blanks rather than clearing them'],
];

// What the commission agreement said when the reservation was taken. Stamped
// by the insert and never written again by anything: an edit that carried it
// would move the figure every time somebody corrected a cabin number, which is
// the whole thing 0074_agreed_split.sql exists to stop.
for (const column of ['agreed_split_pct', 'agreed_lead_split_pct']) {
  ALLOWED.push([`bookings:${column}`, 'UPDATE bookings SET',
    'the agreement a trip was taken under is set when it is taken and is not '
    + 'something an edit may move']);
}

// The five lead columns belong to the lead board and to nothing else. The
// client form has no controls for them, so writing them from it would clear
// somebody's stage and their next call every time a passport number was saved:
// the same bug the vendor star entry above exists for.
for (const column of ['lead_stage', 'lead_at', 'lead_asked_about',
  'lead_next_step', 'lead_next_step_on', 'lead_value_cents']) {
  ALLOWED.push([`clients:${column}`, 'SET name = ?, email = ?, phone = ?, notes = ?',
    'the client edit form has no lead fields; the lead board owns them']);
  ALLOWED.push([`clients:${column}`, 'INSERT INTO clients',
    'a client made by taking a booking was never a lead, so it has no stage']);
  ALLOWED.push([`clients:${column}`, 'UPDATE clients SET email = ?, phone = ?, notes = ?',
    'the create path, which fills in blanks on somebody already on the books. Somebody '
    + 'being worked as a lead must not be reset by a reservation naming them']);
}

// And the other way. A lead is a name and a way to reach them; the dialog that
// takes one has no passport, address or loyalty fields. Writing them from it
// would empty the travel record of a returning client the moment they rang
// about a second trip.
for (const column of ['address1', 'address2', 'anniversary', 'birthday', 'citizenship',
  'city', 'country', 'gender', 'ghl_contact_id', 'known_traveler', 'legal_first',
  'legal_last', 'legal_middle', 'loyalty_json', 'nickname', 'notes', 'passport_country',
  'passport_expiry', 'passport_issued', 'passport_number', 'postcode', 'redress', 'state']) {
  ALLOWED.push([`clients:${column}`, "SET email = COALESCE(NULLIF(email, ''), ?)",
    'the lead dialog holds a name and a way to reach somebody, and nothing about travel']);
  ALLOWED.push([`clients:${column}`, 'SET name = ?, email = ?, phone = ?, source = ?,',
    'the lead dialog holds a name and a way to reach somebody, and nothing about travel']);
}

// What a free guide signup said about where they are with the cruise. Written by the form handler on its own, one column at a
// time, and by nothing else: the lead dialog has no control for it, so saving a phone number must not clear it.
ALLOWED.push(['clients:lead_guide_status', 'SET name = ?, email = ?, phone = ?, source = ?,',
  'the lead dialog has no control for it; the guide builder form sets it']);
for (const fragment of ['SET name = ?, email = ?, phone = ?, notes = ?', 'INSERT INTO clients',
  'UPDATE clients SET email = ?, phone = ?, notes = ?', "SET email = COALESCE(NULLIF(email, ''), ?)"]) {
  ALLOWED.push(['clients:lead_guide_status', fragment,
    'only the guide builder form writes it, in a statement of its own']);
}

// Two more on the lead writes, for the reasons the client create path already
// gives: it is reached by name, and when somebody first got in touch is not
// something a later edit should move.
ALLOWED.push(['clients:name', "SET email = COALESCE(NULLIF(email, ''), ?)",
  'reached by name, so renaming from it would rename the person it just matched']);
ALLOWED.push(['clients:lead_at', 'SET name = ?, email = ?, phone = ?, source = ?,',
  'when somebody first got in touch is a fact, and editing their phone number is not it']);

// A form knows what somebody asked about. It does not know when to ring them,
// and inventing a follow-up date nobody chose is worse than leaving it for the
// advisor to set on the board.
for (const column of ['lead_next_step', 'lead_next_step_on', 'lead_value_cents']) {
  ALLOWED.push([`clients:${column}`, "SET email = COALESCE(NULLIF(email, ''), ?)",
    'a form submission has no follow-up date or dollar figure; the advisor sets them on the board']);
}

// The partner list is what a supplier's own record says about them, and the
// edit form does not show any of it. Listed as a group because the reason is
// one reason rather than six.
for (const column of ['partner_status', 'travel_types', 'budget_category', 'bdm_info',
  'vendor_login', 'categories_json']) {
  ALLOWED.push([`vendors:${column}`, 'UPDATE vendors SET name = ?',
    'comes from the partner list import, which is the record for it, and is shown on '
    + 'the supplier page rather than edited there']);
}

// And the other way: the import refreshes what the partner list knows and has
// no business touching what an advisor negotiated or typed.
for (const column of ['name', 'email', 'phone', 'website', 'portal_url', 'signup_url',
  'account_number', 'commission_pct', 'deposit_days', 'final_days']) {
  ALLOWED.push([`vendors:${column}`, 'UPDATE vendors SET\n           category = COALESCE(?, category)',
    'the supplier list import. It matched on the name and must not rewrite the terms '
    + 'an advisor negotiated or the addresses they corrected']);
}

// The weekly supplier specials have two writers. An upload matches a row that is
// already there and refreshes what the supplier said this week; an owner's edit
// corrects one row by hand. They are not two versions of one save.
ALLOWED.push(['supplier_specials:list_id', 'UPDATE supplier_specials SET category = ?, brand = ?',
  'which upload last carried the offer. A hand edit is not an upload, and writing it '
  + 'here would make a corrected typo look like it arrived with the latest list']);
for (const column of ['brand', 'match_key']) {
  ALLOWED.push([`supplier_specials:${column}`, 'UPDATE supplier_specials SET category = ?, program = ?',
    'the upload found this row by brand, programme and offer, or by brand and code, so '
    + 'the name it is matched on is already what it is: rewriting it would only let a '
    + 'differently spelled brand in next week\'s list rename this week\'s row']);
}

/** Constants that are whole SQL fragments, so a SET list built from one is seen. */
function constants(sources) {
  const found = new Map();
  for (const src of sources) {
    for (const m of src.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*`([^`]*)`/g)) {
      if (!m[2].includes('${')) found.set(m[1], m[2]);
    }
  }
  return found;
}

const files = readdirSync(join(ROOT, 'src'))
  .filter((f) => f.endsWith('.js') && f !== 'schema-expected.js').sort()
  .map((f) => [f, readFileSync(join(ROOT, 'src', f), 'utf8')]);

const CONSTANTS = constants(files.map(([, src]) => src));
const expand = (sql) => sql.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name) =>
  (CONSTANTS.has(name) ? CONSTANTS.get(name) : ''));

const byTable = new Map();
for (const [file, src] of files) {
  for (const m of src.matchAll(/`([^`]*)`/g)) {
    const sql = expand(m[1]);
    // Comments out first. A SET list is read up to its WHERE, and the comment
    // above one of these statements says "Filled where blank", which ended the
    // list four columns early and hid the very omission this check went on to
    // report. Found by running the check over the commit it was written for.
    const bare = sql.replace(/--[^\n]*/g, '');
    for (const u of bare.matchAll(/UPDATE\s+([A-Za-z_]\w*)\s+SET\s+([\s\S]*?)(?:\sWHERE\s|$)/gi)) {
      const columns = new Set([...u[2].matchAll(/([A-Za-z_]\w*)\s*=/g)].map((c) => c[1]));
      columns.delete('updated_at');
      if (columns.size < FULL_RECORD) continue;
      const line = src.slice(0, m.index).split('\n').length;
      if (!byTable.has(u[1])) byTable.set(u[1], []);
      byTable.get(u[1]).push({ where: `src/${file}:${line}`, columns, sql });
    }
  }
}

let problems = 0;
for (const [table, saves] of [...byTable].sort()) {
  if (saves.length < 2) continue;
  const everything = new Set(saves.flatMap((s) => [...s.columns]));
  for (const save of saves) {
    const gaps = [...everything].filter((c) => !save.columns.has(c)).sort()
      .filter((c) => !ALLOWED.some(([key, fragment]) =>
        key === `${table}:${c}` && save.sql.includes(fragment)));
    if (!gaps.length) continue;
    problems += 1;
    const message = `${save.where} saves ${table} without ${gaps.join(', ')}, `
      + 'which another full save of the same table sets';
    console.log(`FAIL  ${message}`);
    console.log('        either add them, or add the reason to ALLOWED in this file');
    annotate('Write list', message);
  }
}

console.log('');
if (problems) {
  console.log(`${problems} full-record save${problems === 1 ? '' : 's'} disagree with `
    + 'another save of the same table.');
  process.exit(1);
}
console.log(`check-writes: every full-record save agrees with the others on its table `
  + `(${[...byTable.values()].filter((v) => v.length > 1).length} tables with more than one)`);
