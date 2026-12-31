// Two records, one person.
//
// clients is unique on (user_id, name), which stops the same spelling twice
// and nothing else. Robert Smith and Bob Smith are two people as far as the
// database is concerned, and so are "Jane Doe" and "jane doe " until the
// index folds them. Every route into the book makes more of them: a form
// filled in twice, a traveller block naming somebody already on the list, an
// import, a reservation typed before anybody checked.
//
// The traveller block shipped this week makes this worse rather than better,
// because it files whole families at once. So: find the pairs, and give the
// advisor one button that makes them one record.
//
// Merging rather than deleting. The loser's reservations, credits, tasks,
// forms and review requests all move across, and the advisor says which of the
// details that differ to keep (mergeplan.js). Nothing about a person is thrown
// away because their name was typed twice.

import { json, badRequest, notFound, clean, now, readJson } from './util.js';
import { requireUser } from './auth.js';
import * as db from './db.js';
import { moveCompanions } from './companions.js';
import { likelyPairs } from './samename.js';
import { GROUPS, QUIET, filled, answers, defaultPick, planMerge } from './mergeplan.js';

const MOST_AT_ONCE = 10;
const COLUMNS = [...new Set(['id', 'name', 'household_id', 'created_at', ...GROUPS.flatMap((g) => g.cols), ...QUIET])];

/**
 * Pairs that are probably one person.
 *
 * One signal only: the name, the same or nearly so, as likelyPairs judges it. That takes in capitals, punctuation and a middle name
 * or initial on one side only, so "Lori L Turner" is offered with "Lori Turner". A shared email address or phone number is not a
 * signal, because a family or a group travelling together shares both on purpose, and offering every member as a possible duplicate
 * of every other buried the list in people who are all correct.
 *
 * Still not fuzzy. Robert and Bob are the same person and no rule here will say so; offering a guess that wrong would teach an
 * advisor to stop reading the list.
 */
export async function duplicateCandidates(env, scope, { limit = 40 } = {}) {
  const scoped = db.scopeWhere(scope, 'c.user_id');
  const { results: everyone } = await env.DB.prepare(
    `SELECT c.id, c.user_id, c.name, c.email, c.phone, c.household_id FROM clients c WHERE ${scoped.sql}`
  ).bind(...scoped.binds).all().catch(() => ({ results: [] }));
  // Already looked at, and decided to be two people.
  const marked = db.scopeWhere(scope, 'n.user_id');
  const { results: apart } = await env.DB.prepare(
    `SELECT n.a_id, n.b_id FROM client_not_duplicates n WHERE ${marked.sql}`
  ).bind(...marked.binds).all().catch(() => ({ results: [] }));
  const found = likelyPairs(everyone || [], new Set((apart || []).map((n) => `${n.a_id}|${n.b_id}`)))
    .slice(0, Math.min(Math.max(limit, 1), 200));

  // Reservations are counted for the people on the list and nobody else. In batches, because D1 caps the values in one statement.
  const ids = [...new Set(found.flatMap((p) => [p.a.id, p.b.id]))];
  const trips = new Map();
  for (let i = 0; i < ids.length; i += 80) {
    const some = ids.slice(i, i + 80);
    const marks = some.map(() => '?').join(', ');
    const { results } = await env.DB.prepare(
      `SELECT c.id, (SELECT COUNT(*) FROM bookings k WHERE k.user_id = c.user_id AND (k.client_id = c.id
          OR EXISTS (SELECT 1 FROM travellers tv WHERE tv.booking_id = k.id AND tv.user_id = k.user_id AND LOWER(TRIM(tv.name)) = LOWER(TRIM(c.name))))) AS trips
         FROM clients c WHERE ${scoped.sql} AND c.id IN (${marks})`
    ).bind(...scoped.binds, ...some).all().catch(() => ({ results: [] }));
    for (const row of results || []) trips.set(row.id, row.trips);
  }

  const side = (letter, r) => ({
    [`${letter}_id`]: r.id, [`${letter}_name`]: r.name, [`${letter}_email`]: r.email, [`${letter}_phone`]: r.phone,
    [`${letter}_household`]: r.household_id, [`${letter}_trips`]: trips.get(r.id) || 0,
  });
  return found.map((p) => ({ ...side('a', p.a), ...side('b', p.b), user_id: p.a.user_id, why: p.why }));
}

/**
 * Pairs folded into groups of people whose names match.
 *
 * Three records of one person are three pairs, and a screen of near identical rows is not something anybody reads, so pairs that
 * share a person make one card. Only when everybody on it matches everybody else, though: a card's Merge button makes them all one
 * client, and a plain Mary Smith fits both Mary A Smith and Mary B Smith, who are two people. Those stay a card to a pair.
 */
export function groupDuplicates(pairs) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const people = new Map();
  for (const p of pairs) {
    for (const side of ['a', 'b']) {
      const id = p[`${side}_id`];
      if (!people.has(id)) {
        parent.set(id, id);
        people.set(id, { id, name: p[`${side}_name`], email: p[`${side}_email`], phone: p[`${side}_phone`],
          trips: p[`${side}_trips`], household: p[`${side}_household`] || null });
      }
    }
    parent.set(find(p.a_id), find(p.b_id));
  }
  const groups = new Map();
  for (const p of pairs) {
    const root = find(p.a_id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(p);
  }
  const idsOf = (list) => [...new Set(list.flatMap((p) => [p.a_id, p.b_id]))];
  return [...groups.values()].flatMap((list) => {
    const size = idsOf(list).length;
    return list.length === (size * (size - 1)) / 2 ? [list] : list.map((p) => [p]);
  }).map((list) => ({
    why: list.some((p) => p.why === 'near name') ? 'near name' : 'same name',
    members: idsOf(list).map((id) => people.get(id)).sort((x, y) => String(x.name).localeCompare(String(y.name))),
    pairs: list.map((p) => ({ a: p.a_id, b: p.b_id })),
  })).sort((x, y) => y.members.length - x.members.length);
}

export async function handleDuplicates(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const scope = db.scopeFor(env, user, request);
  // More pairs than the old list of forty: a few people on one email already make fifteen.
  const pairs = await duplicateCandidates(env, scope, { limit: 200 });
  return json({
    pairs,
    groups: groupDuplicates(pairs),
    scope: db.scopeLabel(scope, user),
  });
}

/**
 * The records named, all one advisor's. Both checks matter: an owner may merge an advisor's two records, and nobody may merge
 * one of theirs into somebody else's.
 */
async function recordsFor(env, user, ids) {
  if (ids.length < 2) return { response: badRequest('Say which record to keep and which to absorb.') };
  if (new Set(ids).size !== ids.length) return { response: badRequest('Those are the same record.') };
  if (ids.length > MOST_AT_ONCE) return { response: badRequest(`Merge ${MOST_AT_ONCE} or fewer at a time.`) };
  let owner = null;
  for (const id of ids) {
    const writer = await db.writerFor(env, user, 'clients', id);
    if (!writer) return { response: notFound('Client not found.') };
    if (owner && owner !== writer.id) {
      return { response: badRequest('Those belong to different advisors. Move them across first.') };
    }
    owner = writer.id;
  }
  const rows = [];
  for (const id of ids) {
    const row = await env.DB.prepare(`SELECT ${COLUMNS.join(', ')} FROM clients WHERE id = ? AND user_id = ?`)
      .bind(id, owner).first();
    if (!row) return { response: notFound('Client not found.') };
    rows.push(row);
  }
  return { owner, rows };
}

/** How much history each record has, so the merge box can show that all of it is coming along. */
async function historyOf(env, owner, row) {
  const count = async (sql, ...binds) => {
    const got = await env.DB.prepare(sql).bind(...binds).first().catch(() => null);
    return got ? got.n || 0 : 0;
  };
  return {
    reservations: await count('SELECT COUNT(*) AS n FROM bookings WHERE client_id = ? AND user_id = ?', row.id, owner),
    asGuest: await count(
      `SELECT COUNT(DISTINCT tv.booking_id) AS n FROM travellers tv JOIN bookings b ON b.id = tv.booking_id AND b.user_id = tv.user_id
        WHERE tv.user_id = ? AND LOWER(TRIM(tv.name)) = LOWER(TRIM(?)) AND (b.client_id IS NULL OR b.client_id != ?)`,
      owner, row.name, row.id),
    credits: await count('SELECT COUNT(*) AS n FROM client_credits WHERE client_id = ? AND user_id = ?', row.id, owner),
    tasks: await count('SELECT COUNT(*) AS n FROM tasks WHERE client_id = ? AND user_id = ?', row.id, owner),
    trips: await count('SELECT COUNT(*) AS n FROM trips WHERE client_id = ? AND user_id = ?', row.id, owner),
  };
}

/** What each record says about one detail, in words. */
async function describer(env, owner, rows) {
  const houses = new Map();
  const referrers = new Map();
  for (const row of rows) {
    if (row.household_id && !houses.has(row.household_id)) {
      const house = await env.DB.prepare('SELECT name FROM households WHERE id = ? AND user_id = ?')
        .bind(row.household_id, owner).first().catch(() => null);
      // Who else is in it, since two households are often called the same thing.
      const { results } = await env.DB.prepare('SELECT id, name FROM clients WHERE household_id = ? AND user_id = ? ORDER BY name LIMIT 20')
        .bind(row.household_id, owner).all().catch(() => ({ results: [] }));
      const others = (results || []).filter((m) => !rows.some((r) => r.id === m.id)).map((m) => m.name);
      houses.set(row.household_id,
        `${house?.name || 'A household'} (${others.length ? `with ${others.join(', ')}` : 'nobody else in it'})`);
    }
    if (row.referred_by_client_id && !referrers.has(row.referred_by_client_id)) {
      const who = await env.DB.prepare('SELECT name FROM clients WHERE id = ? AND user_id = ?')
        .bind(row.referred_by_client_id, owner).first().catch(() => null);
      referrers.set(row.referred_by_client_id, who?.name || '');
    }
  }
  const day = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
    return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : String(v || '');
  };
  const join = (parts, by = ', ') => parts.filter(filled).join(by);
  return (row, group) => {
    if (group.key === 'address') return join(group.cols.map((c) => row[c]));
    if (group.key === 'legal') return join(group.cols.map((c) => row[c]), ' ');
    if (group.key === 'birthday' || group.key === 'anniversary') return day(row[group.cols[0]]);
    if (group.key === 'passport') {
      return join([row.passport_number, row.passport_country,
        row.passport_issued && `issued ${day(row.passport_issued)}`, row.passport_expiry && `expires ${day(row.passport_expiry)}`]);
    }
    if (group.key === 'loyalty') {
      try { return join(JSON.parse(row.loyalty_json).map((l) => join([l.line, l.number], ' ')), '; '); }
      catch { return String(row.loyalty_json || ''); }
    }
    if (group.key === 'source') {
      const who = referrers.get(row.referred_by_client_id);
      return join([row.source_kind && String(row.source_kind).replace(/_/g, ' '), row.source, who && `referred by ${who}`]);
    }
    if (group.key === 'household') return houses.get(row.household_id) || '';
    return String(row[group.cols[0]] ?? '');
  };
}

/**
 * Before merging: what each record holds, and each detail they can be chosen from.
 *
 * Which record survives is worked out here rather than asked. Everything moves onto it and each detail is chosen on its own, so
 * the only thing left in the choice is the link the client was sent, and failing that the record with the most history.
 */
export async function handleMergePreview(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const body = await readJson(request);
  const ids = (Array.isArray(body.ids) ? body.ids : []).map((x) => clean(x, 64)).filter(Boolean);
  const got = await recordsFor(env, user, ids);
  if (got.response) return got.response;
  const { owner } = got;

  const people = [];
  for (const row of got.rows) people.push({ row, history: await historyOf(env, owner, row) });
  const weight = ({ row, history }) => [filled(row.hub_code) ? 1 : 0, history.reservations, history.asGuest, -(row.created_at || 0)];
  people.sort((x, y) => {
    const a = weight(x);
    const b = weight(y);
    const i = a.findIndex((n, at) => n !== b[at]);
    return i < 0 ? 0 : b[i] - a[i];
  });

  const rows = people.map((p) => p.row);
  const say = await describer(env, owner, rows);
  const fields = [];
  for (const group of GROUPS) {
    const options = answers(rows, group).map((row) => ({ id: row.id, from: row.name, text: say(row, group) }));
    if (!options.length) continue;
    const both = Boolean(group.both) && options.length > 1;
    fields.push({ key: group.key, label: group.label, options, both, pick: both ? 'both' : defaultPick(rows, group).id });
  }

  return json({
    keep: rows[0].id,
    people: people.map(({ row, history }) => ({ id: row.id, name: row.name, ...history })),
    fields,
  });
}

/**
 * Make several records one.
 *
 * `keep` survives and the others, `drops` or the single `drop`, are absorbed. `choose` says whose answer to keep for each detail
 * that differs; anything it does not mention takes the default in mergeplan.js.
 *
 * All of them must belong to the same advisor. Merging across advisors would move one person's book into another's, which is a
 * different operation with a different meaning and is not this one.
 *
 * Not a transaction across every statement, because D1 batches are limited and a half-merge is recoverable: the links move first
 * and the records go after, so a failure part way leaves a client with nothing pointing at it rather than rows pointing at a
 * client that is gone.
 */
export async function handleMergeClients(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const body = await readJson(request);
  const keepId = clean(body.keep, 64);
  const dropIds = (Array.isArray(body.drops) ? body.drops : [body.drop]).map((x) => clean(x, 64)).filter(Boolean);
  if (!keepId || !dropIds.length) return badRequest('Say which record to keep and which to absorb.');
  const got = await recordsFor(env, user, [keepId, ...dropIds]);
  if (got.response) return got.response;
  const { owner, rows } = got;
  const [keep, ...drops] = rows;
  const choose = body.choose && typeof body.choose === 'object' ? body.choose : {};
  const values = planMerge(rows, choose);
  if (rows.some((r) => r.id === values.referred_by_client_id)) values.referred_by_client_id = null;

  // Written out rather than looped over a list with the table name
  // interpolated. A built table name is a statement no checker can read, and
  // this is the operation where a missed table leaves live rows pointing at a
  // record that is about to be deleted. Eight statements somebody can audit
  // beats one clever one.
  //
  // contact_id on tasks and client_credits is NOT moved: it sits beside a
  // client_id and holds the old CRM's id, not ours, so pointing it at a client
  // would aim a live row at a contact in a system that no longer exists. Only
  // form_submissions uses contact_id for a real client, because that is what
  // publicform.js puts there.
  //
  // Every table but form_submissions is the advisor's own, so each names
  // user_id as well: the client id already implies the owner, and saying so
  // again is what makes that readable from the statement. form_submissions
  // belongs to the agency and has no user_id to name.
  const moved = [];
  const move = async (table, sql, binds) => {
    try {
      const res = await env.DB.prepare(sql).bind(...binds).run();
      const n = res && res.meta ? res.meta.changes : 0;
      if (n) moved.push({ table, rows: n });
    } catch (e) {
      // A table this deployment does not have is not a reason to abandon a
      // merge half way through.
      console.error('merge link', table, e);
    }
  };
  for (const drop of drops) {
    const dropId = drop.id;
    const mine = [keepId, dropId, owner];
    // The name goes with the link. A reservation left reading the dropped spelling is filed by name the next time it is saved,
    // which would make the duplicate all over again.
    const named = [keepId, keep.name, dropId, owner];
    const unlinked = [keepId, keep.name, drop.name, owner];
    await move('bookings',
      'UPDATE bookings SET client_id = ?, client_name = ? WHERE client_id = ? AND user_id = ?', named);
    await move('bookings',
      'UPDATE bookings SET client_id = ?, client_name = ? WHERE client_id IS NULL AND LOWER(TRIM(client_name)) = LOWER(TRIM(?)) AND user_id = ?', unlinked);
    await move('client_credits',
      'UPDATE client_credits SET client_id = ?, client_name = ? WHERE client_id = ? AND user_id = ?', named);
    await move('client_credits',
      'UPDATE client_credits SET client_id = ?, client_name = ? WHERE client_id IS NULL AND LOWER(TRIM(client_name)) = LOWER(TRIM(?)) AND user_id = ?', unlinked);
    await move('trips',
      'UPDATE trips SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    // The chat thread about them, unless the kept record already has one of its own.
    await move('channels',
      "UPDATE OR IGNORE channels SET subject_id = ? WHERE subject_kind = 'client' AND subject_id = ? AND agency_id = ?",
      [keepId, dropId, user.agency_id || null]);
    await move('tasks',
      'UPDATE tasks SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    await move('appointments',
      'UPDATE appointments SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    await move('reviews',
      'UPDATE reviews SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    await move('form_invites',
      'UPDATE form_invites SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    await move('broadcast_recipients',
      'UPDATE broadcast_recipients SET client_id = ? WHERE client_id = ? AND user_id = ?', mine);
    await move('clients',
      'UPDATE clients SET referred_by_client_id = ? WHERE referred_by_client_id = ? AND user_id = ?',
      mine);
    // The submission belongs to the agency, not to an advisor, so the client id
    // is the whole of the predicate it can have.
    await move('form_submissions',
      'UPDATE form_submissions SET contact_id = ? WHERE contact_id = ?', [keepId, dropId]);

    // The people they travelled with go with them to the record being kept.
    await moveCompanions(env, owner, keepId, dropId).catch(() => {});

    await env.DB.prepare('DELETE FROM clients WHERE id = ? AND user_id = ?')
      .bind(dropId, owner).run();
  }

  // Only now that the others are gone, since the name chosen may be one of theirs and no two records may share one.
  const changed = Object.keys(values).filter((col) => String(values[col] ?? '') !== String(keep[col] ?? ''));
  if (changed.length) {
    const sets = changed.map((col) => col + ' = ?').join(', ');
    await env.DB.prepare(
      `UPDATE clients SET ${sets}, updated_at = ? WHERE id = ? AND user_id = ?`
    ).bind(...changed.map((col) => values[col]), now(), keepId, owner).run();
  }
  const name = values.name || keep.name;
  if (name !== keep.name) {
    await env.DB.prepare('UPDATE bookings SET client_name = ? WHERE client_id = ? AND user_id = ?').bind(name, keepId, owner).run();
    await env.DB.prepare('UPDATE client_credits SET client_name = ? WHERE client_id = ? AND user_id = ?').bind(name, keepId, owner).run();
  }
  // Travelling on somebody else's reservation is recorded by name, so every spelling is carried to the one kept or those trips
  // stop counting as theirs.
  for (const row of rows) {
    await env.DB.prepare('UPDATE travellers SET name = ? WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND user_id = ?')
      .bind(name, row.name, owner).run();
  }

  await env.DB.prepare(
    `UPDATE clients SET referred_by_client_id = NULL
      WHERE id = ? AND referred_by_client_id = ? AND user_id = ?`
  ).bind(keepId, keepId, owner).run().catch(() => {});

  // One person is not a household, the same rule as removing a member or deleting a client. What was written on the household
  // is kept on the person first, wherever their own record says nothing.
  const houses = [...new Set(rows.map((r) => r.household_id).filter(Boolean))];
  for (const houseId of houses) {
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM clients WHERE household_id = ? AND user_id = ?')
      .bind(houseId, owner).first();
    if ((left?.n || 0) >= 2) continue;
    await env.DB.prepare(
      `UPDATE clients SET
         address1 = COALESCE(NULLIF(TRIM(address1), ''), (SELECT h.address FROM households h WHERE h.id = ? AND h.user_id = ?)),
         phone = COALESCE(NULLIF(TRIM(phone), ''), (SELECT h.phone FROM households h WHERE h.id = ? AND h.user_id = ?)),
         notes = COALESCE(NULLIF(TRIM(notes), ''), (SELECT h.notes FROM households h WHERE h.id = ? AND h.user_id = ?))
       WHERE household_id = ? AND user_id = ?`
    ).bind(houseId, owner, houseId, owner, houseId, owner, houseId, owner).run();
    await env.DB.prepare('UPDATE clients SET household_id = NULL WHERE household_id = ? AND user_id = ?')
      .bind(houseId, owner).run();
    await env.DB.prepare('DELETE FROM households WHERE id = ? AND user_id = ?').bind(houseId, owner).run();
  }

  const absorbed = drops.map((d) => d.name).join(', ');
  // What the kept record had nothing for and now does.
  const gained = changed.filter((col) => !filled(keep[col]) && filled(values[col]));
  await db.logActivity(env, owner, 'client.merge',
    `Merged ${absorbed} into ${name}`,
    { keep: keepId, drop: dropIds, moved, filled: gained });

  return json({
    ok: true,
    keep: { id: keepId, name },
    absorbed,
    moved,
    filled: gained,
  });
}

/**
 * "These two are different people": remember it, so they are not offered again.
 *
 * POST says it, DELETE takes it back. Both records must be the caller's (or an
 * agency owner's for an advisor's), the same rule as merging, because what this
 * writes is a decision about somebody's book.
 */
export async function handleNotDuplicate(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  const body = await readJson(request);
  const one = clean(body.a, 64);
  const two = clean(body.b, 64);
  if (!one || !two || one === two) return badRequest('Say which two records.');

  const first = await db.writerFor(env, user, 'clients', one);
  const second = await db.writerFor(env, user, 'clients', two);
  if (!first || !second) return notFound('Client not found.');
  if (first.id !== second.id) return badRequest('Those two belong to different advisors.');

  // The order the list uses, so one row answers for the pair whichever way round
  // it was reached.
  const [a, b] = one < two ? [one, two] : [two, one];

  if (request.method === 'DELETE') {
    await env.DB.prepare(
      'DELETE FROM client_not_duplicates WHERE user_id = ? AND a_id = ? AND b_id = ?'
    ).bind(first.id, a, b).run();
    return json({ ok: true, again: true });
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO client_not_duplicates (user_id, a_id, b_id, created_at)
     VALUES (?, ?, ?, ?)`
  ).bind(first.id, a, b, now()).run();
  return json({ ok: true });
}

