// Two-step sign-in: the codes, the storage, and nothing that touches a request.
//
// Three ways past the second step, all of them single use:
//   an authenticator app (the standard 6 digit code, RFC 6238),
//   a code emailed to the account (10 minutes, five tries),
//   one of ten backup codes handed over at setup.
//
// A fourth thing is not a way past it but a way to skip it: a browser the person
// asked to remember. That is a cookie whose hash is a row here, for a set number
// of days, wiped whenever the password or the second step itself changes.
//
// The authenticator secret is sealed with the same AES-GCM scheme as passport
// numbers (pii.js). With no key set the portal does not offer setup at all: a
// secret that cannot be encrypted is not stored in the clear instead.
//
// This module imports nothing from auth.js, which imports it.

import { randomToken, sha256Hex, now } from './util.js';
import { seal, open as unseal, piiReady } from './pii.js';

// What the authenticator app shows above the code.
export const MFA_ISSUER = 'CTT Agent Portal';
export const TRUST_COOKIE = 'tv_trust';

const STEP_SECONDS = 30;
const CODE_DIGITS = 6;
const CHALLENGE_TTL = 10 * 60;
const EMAIL_CODE_TTL = 10 * 60;
const MAX_ATTEMPTS = 5;
const MAX_EMAILS = 3;
const BACKUP_COUNT = 10;

// ---------------------------------------------------------------------------
// Settings read from the environment
// ---------------------------------------------------------------------------
/** The key that seals the secrets: MFA_KEY if there is one, else the passport key. */
function keyEnv(env) {
  return { PII_KEY: env.MFA_KEY || env.PII_KEY };
}

/** Can a secret be sealed here? Setup is not offered without it. */
export function mfaReady(env) {
  return piiReady(keyEnv(env));
}

export function trustDays(env) {
  const n = Number(env.MFA_TRUST_DAYS || 30);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}

/** The first day (YYYY-MM-DD) it is required. Before it, optional. */
export function requiredFrom(env) {
  const v = String(env.MFA_REQUIRED_FROM || '2027-01-01').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '2027-01-01';
}

/** Has the day come? Compared as text on the portal's UTC date; the day itself is generous. */
export function mfaRequired(env, atMs = Date.now()) {
  return new Date(atMs).toISOString().slice(0, 10) >= requiredFrom(env);
}

// ---------------------------------------------------------------------------
// Base32 and the one time code
// ---------------------------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function hotp(secretBytes, counter) {
  const key = await crypto.subtle.importKey(
    'raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
  );
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 255;
    c = Math.floor(c / 256);
  }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const off = mac[mac.length - 1] & 15;
  const bin = ((mac[off] & 127) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % (10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0');
}

/** The code for one 30 second step. Exposed for the checker. */
export function totpAt(secretBytes, atMs) {
  return hotp(secretBytes, Math.floor(atMs / 1000 / STEP_SECONDS));
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The step this code is good for, or 0 when it is not.
 *
 * One step either side is accepted, because a phone's clock is rarely exact. A
 * step at or before `lastStep` is refused, so a code read over a shoulder or out
 * of a log cannot be used a second time.
 */
export async function verifyTotp(secretBytes, code, lastStep, atMs = Date.now()) {
  const text = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(text)) return 0;
  const nowStep = Math.floor(atMs / 1000 / STEP_SECONDS);
  let found = 0;
  for (const s of [nowStep - 1, nowStep, nowStep + 1]) {
    const want = await hotp(secretBytes, s);
    if (sameText(want, text) && s > lastStep) found = s;
  }
  return found;
}

// ---------------------------------------------------------------------------
// The factor row
// ---------------------------------------------------------------------------
export async function getFactor(env, userId) {
  return env.DB.prepare('SELECT * FROM mfa_factors WHERE user_id = ?').bind(userId).first();
}

export async function mfaOn(env, userId) {
  const f = await getFactor(env, userId);
  return Boolean(f && f.enabled);
}

function otpauthUri(email, secretText) {
  const label = encodeURIComponent(`${MFA_ISSUER}:${email}`);
  return `otpauth://totp/${label}?secret=${secretText}&issuer=${encodeURIComponent(MFA_ISSUER)}`
    + `&algorithm=SHA1&digits=${CODE_DIGITS}&period=${STEP_SECONDS}`;
}

/**
 * Make a secret and keep it, not yet switched on. Starting again replaces an
 * unconfirmed one; it never touches one that is already in use.
 */
export async function beginSetup(env, user) {
  if (!mfaReady(env)) throw new Error('Two-step sign-in is not switched on for this portal yet.');
  const existing = await getFactor(env, user.id);
  if (existing && existing.enabled) throw new Error('Two-step sign-in is already on.');
  const secretBytes = crypto.getRandomValues(new Uint8Array(20));
  const secretText = base32Encode(secretBytes);
  const sealed = await seal(keyEnv(env), secretText);
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO mfa_factors (user_id, secret_sealed, enabled, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET secret_sealed = excluded.secret_sealed,
       enabled = 0, last_step = 0, updated_at = excluded.updated_at`
  ).bind(user.id, sealed, ts, ts).run();
  return { secret: secretText, uri: otpauthUri(user.email, secretText) };
}

async function secretBytesOf(env, factor) {
  if (!factor || !factor.secret_sealed) return null;
  return base32Decode(await unseal(keyEnv(env), factor.secret_sealed));
}

function backupCode() {
  const raw = base32Encode(crypto.getRandomValues(new Uint8Array(7))).slice(0, 10).toLowerCase();
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

function normaliseBackup(text) {
  return String(text || '').toLowerCase().replace(/[^a-z2-7]/g, '');
}

async function hashBackup(code) {
  return sha256Hex(`backup:${normaliseBackup(code)}`);
}

/** Ten new codes, replacing any left. The plain codes are returned once and never kept. */
export async function makeBackupCodes(env, userId) {
  const codes = Array.from({ length: BACKUP_COUNT }, backupCode);
  const hashes = await Promise.all(codes.map(hashBackup));
  await env.DB.prepare('UPDATE mfa_factors SET backup_hashes = ?, updated_at = ? WHERE user_id = ?')
    .bind(JSON.stringify(hashes), now(), userId).run();
  return codes;
}

export function backupsLeft(factor) {
  try { return factor && factor.backup_hashes ? JSON.parse(factor.backup_hashes).length : 0; }
  catch { return 0; }
}

/**
 * Check the first code and switch it on. Returns the backup codes, once, or null
 * when the code was wrong.
 */
export async function confirmSetup(env, userId, code) {
  const factor = await getFactor(env, userId);
  if (!factor || factor.enabled || !factor.secret_sealed) return null;
  const step = await verifyTotp(await secretBytesOf(env, factor), code, 0);
  if (!step) return null;
  const ts = now();
  await env.DB.prepare(
    'UPDATE mfa_factors SET enabled = 1, enrolled_at = ?, last_step = ?, skipped_until = NULL, updated_at = ? WHERE user_id = ?'
  ).bind(ts, step, ts, userId).run();
  return makeBackupCodes(env, userId);
}

/**
 * The second step. Tries the app code, then a backup code. Returns
 * 'app' | 'backup' | null. A backup code is spent the moment it is used.
 */
export async function checkSecondStep(env, userId, code) {
  const factor = await getFactor(env, userId);
  if (!factor || !factor.enabled) return null;
  const text = String(code || '').trim();
  const step = await verifyTotp(await secretBytesOf(env, factor), text, factor.last_step);
  if (step) {
    await env.DB.prepare('UPDATE mfa_factors SET last_step = ?, updated_at = ? WHERE user_id = ?')
      .bind(step, now(), userId).run();
    return 'app';
  }
  const norm = normaliseBackup(text);
  if (norm.length === 10) {
    const hash = await hashBackup(text);
    let list = [];
    try { list = JSON.parse(factor.backup_hashes || '[]'); } catch { list = []; }
    if (list.includes(hash)) {
      const rest = list.filter((h) => h !== hash);
      await env.DB.prepare('UPDATE mfa_factors SET backup_hashes = ?, updated_at = ? WHERE user_id = ?')
        .bind(JSON.stringify(rest), now(), userId).run();
      return 'backup';
    }
  }
  return null;
}

/** Turn it off for good: the secret, the backup codes, every remembered browser. */
export async function removeFactor(env, userId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mfa_factors WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM mfa_devices WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').bind(userId),
  ]);
}

export async function skipPrompt(env, userId, days) {
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO mfa_factors (user_id, enabled, skipped_until, created_at, updated_at)
     VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET skipped_until = excluded.skipped_until, updated_at = excluded.updated_at`
  ).bind(userId, ts + days * 86400, ts, ts).run();
}

// ---------------------------------------------------------------------------
// Challenges: a right password waiting on its second step
// ---------------------------------------------------------------------------
export async function createChallenge(env, userId, kind) {
  const token = randomToken(32);
  const ts = now();
  await env.DB.prepare(
    'INSERT INTO mfa_challenges (id, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(await sha256Hex(token), userId, kind, ts, ts + CHALLENGE_TTL).run();
  return token;
}

export async function getChallenge(env, token) {
  if (!token) return null;
  return env.DB.prepare('SELECT * FROM mfa_challenges WHERE id = ? AND expires_at > ?')
    .bind(await sha256Hex(String(token)), now()).first();
}

export async function dropChallenge(env, challengeId) {
  await env.DB.prepare('DELETE FROM mfa_challenges WHERE id = ?').bind(challengeId).run();
}

/** Count a wrong guess. Returns true while the challenge is still alive. */
export async function failAttempt(env, challenge) {
  const n = (challenge.attempts || 0) + 1;
  if (n >= MAX_ATTEMPTS) { await dropChallenge(env, challenge.id); return false; }
  await env.DB.prepare('UPDATE mfa_challenges SET attempts = ? WHERE id = ?').bind(n, challenge.id).run();
  return true;
}

/** A six digit code for the email route. Null when too many have been sent. */
export async function newEmailCode(env, challenge) {
  if ((challenge.email_sends || 0) >= MAX_EMAILS) return null;
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  await env.DB.prepare(
    'UPDATE mfa_challenges SET email_hash = ?, email_expires_at = ?, email_sends = email_sends + 1 WHERE id = ?'
  ).bind(await sha256Hex(`email:${challenge.id}:${code}`), now() + EMAIL_CODE_TTL, challenge.id).run();
  return code;
}

export async function checkEmailCode(env, challenge, code) {
  const text = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(text) || !challenge.email_hash) return false;
  if (!challenge.email_expires_at || challenge.email_expires_at < now()) return false;
  return sameText(await sha256Hex(`email:${challenge.id}:${text}`), challenge.email_hash);
}

// ---------------------------------------------------------------------------
// Remembered browsers
// ---------------------------------------------------------------------------
export async function rememberDevice(env, userId, label) {
  const token = randomToken(32);
  const ts = now();
  const days = trustDays(env);
  await env.DB.prepare(
    'INSERT INTO mfa_devices (id, user_id, label, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(await sha256Hex(token), userId, String(label || '').slice(0, 120), ts, ts + days * 86400, ts).run();
  return { token, maxAge: days * 86400 };
}

export async function deviceTrusted(env, userId, token) {
  if (!token) return false;
  const id = await sha256Hex(String(token));
  const row = await env.DB.prepare('SELECT id FROM mfa_devices WHERE id = ? AND user_id = ? AND expires_at > ?')
    .bind(id, userId, now()).first();
  if (!row) return false;
  await env.DB.prepare('UPDATE mfa_devices SET last_used_at = ? WHERE id = ?').bind(now(), id).run();
  return true;
}

export async function listDevices(env, userId) {
  const { results } = await env.DB.prepare(
    'SELECT id, label, created_at, expires_at, last_used_at FROM mfa_devices WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC'
  ).bind(userId, now()).all();
  return results || [];
}

export async function forgetDevice(env, userId, deviceId) {
  await env.DB.prepare('DELETE FROM mfa_devices WHERE id = ? AND user_id = ?').bind(deviceId, userId).run();
}

/** Every remembered browser for this person. Called whenever a credential changes. */
export async function forgetAllDevices(env, userId) {
  await env.DB.prepare('DELETE FROM mfa_devices WHERE user_id = ?').bind(userId).run();
}

export async function purgeExpired(env) {
  const ts = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mfa_challenges WHERE expires_at <= ?').bind(ts),
    env.DB.prepare('DELETE FROM mfa_devices WHERE expires_at <= ?').bind(ts),
  ]);
}

/** Where the dashboard stands: what to show a person about their own two-step sign-in. */
export async function statusFor(env, userId) {
  const f = await getFactor(env, userId);
  return {
    ready: mfaReady(env),
    enabled: Boolean(f && f.enabled),
    enrolledAt: f ? f.enrolled_at || null : null,
    backupLeft: backupsLeft(f),
    skippedUntil: f ? f.skipped_until || 0 : 0,
    required: mfaRequired(env),
    requiredFrom: requiredFrom(env),
    trustDays: trustDays(env),
  };
}

