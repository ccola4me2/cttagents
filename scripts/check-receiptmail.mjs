// Is a receipt forwarded by email kept for the right advisor, with what it carried, and refused when it should be?
//
// The mail itself cannot be delivered to a test Worker, so the handler is run on a message that is a string, against a stand-in for
// the database that answers only what the handler asks and records what it writes. What is pinned is the part that goes wrong
// quietly: a wrong or closed token that gets an answer which tells the two apart, a message with nothing in it being kept as an
// empty receipt, an attachment that only calls itself a PDF being stored, and an advisor's own forwarding address being taken for
// the shop the receipt came from.
//
//   node scripts/check-receiptmail.mjs

import { handleInboundReceipt } from '../src/ledger.js';
import { addressKind, tokenOf } from '../src/inbound.js';

let failures = 0;
let checks = 0;
const ok = (label) => { checks += 1; console.log(`  ok    ${label}`); };
const bad = (label, detail) => {
  checks += 1; failures += 1;
  console.log(`  FAIL  ${label}: ${detail}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::error::receiptmail: ${label}: ${detail}`);
};
const is = (label, got, want) =>
  (JSON.stringify(got) === JSON.stringify(want) ? ok(label) : bad(label, `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`));

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ADDRESS = `rcpt-${TOKEN}@inbox.example`;

function stand({ waiting = 0 } = {}) {
  const writes = [];
  const puts = [];
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, a),
    first: async () => {
      if (/FROM advisor_books_settings s JOIN users u/.test(sql)) {
        return args[0] === TOKEN ? { user_id: 'u1', email: 'adv@agency.example', notify_email: null } : null;
      }
      if (/COUNT\(\*\) AS n FROM advisor_receipt_inbox/.test(sql)) return { n: waiting };
      return null;
    },
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 1 } }),
    sql,
    args,
  });
  return {
    writes,
    puts,
    env: {
      DB: { prepare: (sql) => statement(sql), batch: async (list) => { for (const s of list) writes.push({ sql: s.sql, args: s.args }); } },
      DOCS: { put: async (key, bytes, opts) => { puts.push({ key, size: bytes.length, type: opts.httpMetadata.contentType }); } },
    },
  };
}

const b64 = (s) => btoa(s).replace(/(.{76})/g, '$1\r\n');
const PDF = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n';
const mail = (parts, headers = {}) => {
  const head = {
    From: 'Brent Advisor <adv@agency.example>', To: ADDRESS, Subject: 'Fwd: Your Shell receipt', Date: 'Tue, 08 Dec 2026 10:15:00 +0000',
    'MIME-Version': '1.0', 'Content-Type': 'multipart/mixed; boundary="BB"', ...headers,
  };
  const lines = Object.entries(head).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  return `${lines}\r\n\r\n${parts.map((p) => `--BB\r\n${p}\r\n`).join('')}--BB--\r\n`;
};
const text = (t) => `Content-Type: text/plain; charset=utf-8\r\n\r\n${t}`;
const file = (type, name, content) => `Content-Type: ${type}; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(content)}`;
const encode = (s) => new TextEncoder().encode(s);

is('an rcpt address is its own kind of address', addressKind(ADDRESS), 'rcpt');
is('and the token is read out of it', tokenOf(ADDRESS), TOKEN);
is('a confirmation address is still a confirmation address', addressKind(`conf-${TOKEN}@inbox.example`), 'conf');
is('and a bare token is still an invite', addressKind(`${TOKEN}@inbox.example`), 'invite');

{
  const s = stand();
  const body = 'Forwarded message\nFrom: Shell Oil <receipts@shell.com>\nRegular 12.4 gal\nSubtotal $41.20\nTotal $41.20\n';
  const out = await handleInboundReceipt(s.env, { to: ADDRESS, raw: encode(mail([text(body), file('application/pdf', 'receipt.pdf', PDF)])) });
  is('a forwarded receipt is kept', Boolean(out.id) && !out.reject, true);
  const item = s.writes.find((w) => /INSERT INTO advisor_receipt_inbox \(/.test(w.sql));
  const guess = item ? JSON.parse(item.args[5]) : {};
  is('for the advisor whose token it was', item && item.args[1], 'u1');
  is('with what it came to, who from and the day, as suggestions', guess, { vendor: 'Shell Oil', amountCents: 4120, spentOn: '2026-12-08' });
  is('and its PDF is stored under the advisor\'s own folder', s.puts.map((p) => [p.key.startsWith('u1/books-inbox/'), p.key.endsWith('.pdf'), p.type]), [[true, true, 'application/pdf']]);
  is('with a row for the file', s.writes.filter((w) => /advisor_receipt_inbox_files/.test(w.sql)).length, 1);
  is('and nothing written to the activity log', s.writes.some((w) => /activity_log/.test(w.sql)), false);
}

{
  const s = stand();
  const out = await handleInboundReceipt(s.env, { to: ADDRESS, raw: encode(mail([text('hello'), file('application/pdf', 'bad.pdf', 'this is not a pdf at all')])) });
  is('an attachment that only calls itself a PDF is not stored', s.puts.length, 0);
  is('the words are still kept', Boolean(out.id), true);
}

{
  const s = stand();
  const out = await handleInboundReceipt(s.env, { to: `rcpt-${'0'.repeat(32)}@inbox.example`, raw: encode(mail([text('Total $5.00')])) });
  is('a token nobody has gets one flat answer', out.reject, 'That address does not take receipts.');
  is('and nothing is written', s.writes.length, 0);
}

{
  const s = stand();
  const out = await handleInboundReceipt(s.env, { to: ADDRESS, raw: encode(mail([text('   ')])) });
  is('a message with nothing in it is turned away', out.reject, 'There was nothing in that message to keep as a receipt.');
}

{
  const s = stand({ waiting: 60 });
  const out = await handleInboundReceipt(s.env, { to: ADDRESS, raw: encode(mail([text('Total $5.00')])) });
  is('a full inbox turns the next one away and says why', /inbox is full/.test(out.reject || ''), true);
}

{
  const s = stand();
  const direct = mail([text('Thanks for your order.\nTotal $12.99')], { From: 'Canva <billing@canva.com>' });
  await handleInboundReceipt(s.env, { to: ADDRESS, raw: encode(direct) });
  const item = s.writes.find((w) => /INSERT INTO advisor_receipt_inbox \(/.test(w.sql));
  is('a receipt sent straight from a shop names the shop', JSON.parse(item.args[5]).vendor, 'Canva');
  const own = stand();
  await handleInboundReceipt(own.env, { to: ADDRESS, raw: encode(mail([text('Total $9.00')])) });
  const mine = own.writes.find((w) => /INSERT INTO advisor_receipt_inbox \(/.test(w.sql));
  is('one forwarded from the advisor\'s own address does not name the advisor as the shop', JSON.parse(mine.args[5]).vendor, null);
}

console.log(`\n${checks - failures} of ${checks} checks passed`);
if (failures) process.exit(1);
