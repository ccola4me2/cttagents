// Two-step sign-in, for somebody already signed in: see where it stands, turn it
// on, get new backup codes, turn it off, forget a remembered browser.
//
// The sign-in half (the challenge and the code) lives in auth.js. This module
// imports auth.js; auth.js does not import it.

import { json, badRequest, readJson } from './util.js';
import { requireUser } from './auth.js';
import * as db from './db.js';
import {
  statusFor, beginSetup, confirmSetup, checkSecondStep, makeBackupCodes, removeFactor,
  skipPrompt, listDevices, forgetDevice, mfaOn, mfaRequired,
} from './mfa.js';

// How long the dashboard prompt stays away after "Skip for now".
const SKIP_DAYS = 3;

export async function handleMfaStatus(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const status = await statusFor(env, user.id);
  const devices = status.enabled ? await listDevices(env, user.id) : [];
  return json({
    ...status,
    devices: devices.map((d) => ({
      id: d.id, label: d.label || 'A browser', createdAt: d.created_at,
      expiresAt: d.expires_at, lastUsedAt: d.last_used_at,
    })),
  });
}

export async function handleMfaSetupStart(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  try {
    return json({ ok: true, ...(await beginSetup(env, user)) });
  } catch (e) {
    return badRequest(e.message);
  }
}

export async function handleMfaSetupConfirm(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const body = await readJson(request);
  const codes = await confirmSetup(env, user.id, body.code);
  if (!codes) return json({ error: 'That code is not right. Check it and try again.' }, 400);
  await db.logActivity(env, user.id, 'account.mfa', 'Turned on two-step sign-in');
  return json({ ok: true, backupCodes: codes });
}

/** A new set of ten backup codes. Asks for a code first: a stolen session should not be able to ask. */
export async function handleMfaBackupCodes(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  const body = await readJson(request);
  if (!(await checkSecondStep(env, user.id, body.code))) {
    return json({ error: 'That code is not right. Check it and try again.' }, 400);
  }
  await db.logActivity(env, user.id, 'account.mfa', 'Made new backup codes');
  return json({ ok: true, backupCodes: await makeBackupCodes(env, user.id) });
}

/** Turn it off. Needs a current code, and is refused once it is required. */
export async function handleMfaDisable(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  if (mfaRequired(env)) return badRequest('Two-step sign-in is required and cannot be turned off.');
  const body = await readJson(request);
  if (!(await checkSecondStep(env, user.id, body.code))) {
    return json({ error: 'That code is not right. Check it and try again.' }, 400);
  }
  await removeFactor(env, user.id);
  await db.logActivity(env, user.id, 'account.mfa', 'Turned off two-step sign-in');
  return json({ ok: true });
}

export async function handleMfaSkip(request, env) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  if (mfaRequired(env)) return badRequest('Two-step sign-in is required now.');
  if (await mfaOn(env, user.id)) return json({ ok: true });
  await skipPrompt(env, user.id, SKIP_DAYS);
  return json({ ok: true });
}

export async function handleMfaForgetDevice(request, env, deviceId) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;
  await forgetDevice(env, user.id, deviceId);
  return json({ ok: true });
}
