// More pictures for a group's page: the resort, the beach, the couple. Shown as a grid on the page, apart from the one
// picture across the top (grouppicture.js).
//
// The bucket is the whole record. Each picture is an object under group-photos/<group id>/, named by when it arrived, so
// listing the group's own folder gives them in the order they were added and there is no table to keep in step.
//
// Served through the Worker at /gp/<group id>/<name>: to anybody while the group's page is on, and otherwise only to
// somebody signed in who can see the group, so the pictures show on its own screen before the page is switched on.

import { json, badRequest, notFound, uid } from './util.js';
import { requireUser } from './auth.js';
import { appUrl } from './share.js';
import { docsReady } from './documents.js';
import { sniffPicture } from './grouppicture.js';
import * as db from './db.js';

export const MAX_PHOTOS = 12;
const MAX_BYTES = 5 * 1024 * 1024;
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const TYPE_OF_EXT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const NAME = /^[A-Za-z0-9_-]{4,80}\.(jpg|png|webp|gif)$/;

const folder = (groupId) => `group-photos/${groupId}/`;

/** A group's photos, oldest first, for its screen and its page. */
export async function listGroupPhotos(env, groupId) {
  if (!docsReady(env)) return [];
  const found = await env.DOCS.list({ prefix: folder(groupId), limit: 100 }).catch(() => null);
  return ((found && found.objects) || [])
    .map((o) => o.key.slice(folder(groupId).length))
    .filter((name) => NAME.test(name))
    .sort()
    .map((name) => ({ name, url: `${appUrl(env)}/gp/${encodeURIComponent(groupId)}/${name}` }));
}

/** A group's photos all go with it, since nothing else would ever remove them. */
export async function removeGroupPhotos(env, groupId) {
  for (const p of await listGroupPhotos(env, groupId)) await env.DOCS.delete(folder(groupId) + p.name).catch(() => {});
}

/** POST /api/groups/:id/photos : a multipart upload with one picture as "file". */
export async function handleUploadPhoto(request, env, id) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'travel_groups', id);
  if (!owner) return notFound('Group not found.');
  if (!docsReady(env)) return badRequest('File storage is not set up yet, so a photo cannot be uploaded.');

  let form;
  try { form = await request.formData(); } catch { form = null; }
  const file = form && form.get('file');
  if (!file || typeof file === 'string' || !file.arrayBuffer) return badRequest('Choose a photo to upload.');
  if (!file.size) return badRequest('That file is empty.');
  if (file.size > MAX_BYTES) return badRequest(`That photo is ${(file.size / 1048576).toFixed(1)} MB. The limit is 5 MB.`);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffPicture(bytes);
  if (!type) return badRequest('That is not a JPEG, PNG, WebP or GIF picture.');

  if ((await listGroupPhotos(env, id)).length >= MAX_PHOTOS) {
    return badRequest(`A group page holds ${MAX_PHOTOS} photos. Remove one to add another.`);
  }
  const name = `${Date.now()}-${uid()}.${EXT[type]}`;
  await env.DOCS.put(folder(id) + name, bytes, { httpMetadata: { contentType: type } });
  await db.logActivity(env, user.id, 'group.photo', 'Added a photo to a group page', { id });
  return json({ ok: true, photos: await listGroupPhotos(env, id) });
}

/** DELETE /api/groups/:id/photos/:name */
export async function handleRemovePhoto(request, env, id, name) {
  const { user, response } = await requireUser(request, env);
  if (response) return response;

  // Whose record this is: see db.writerFor.
  const owner = await db.writerFor(env, user, 'travel_groups', id);
  if (!owner) return notFound('Group not found.');
  if (!NAME.test(name) || !docsReady(env)) return notFound('That photo is not on this group.');

  await env.DOCS.delete(folder(id) + name).catch(() => {});
  return json({ ok: true, photos: await listGroupPhotos(env, id) });
}

/** GET /gp/<group id>/<name> */
export async function serveGroupPhoto(request, env, id, name) {
  const gone = new Response('Not found', { status: 404 });
  if (!docsReady(env) || !NAME.test(name)) return gone;
  // Found by the group's id, the address its page handed out; user_id is read and not tested.
  const group = await env.DB.prepare(
    "SELECT user_id, registration_open, status FROM travel_groups WHERE id = ?"
  ).bind(id).first();
  if (!group) return gone;
  const isPublic = Boolean(group.registration_open) && group.status !== 'cancelled';
  if (!isPublic) {
    const { user, response } = await requireUser(request, env);
    if (response) return gone;
    const scoped = db.scopeWhere(db.scopeFor(env, user, request), 'g.user_id');
    const mine = await env.DB.prepare(`SELECT g.id FROM travel_groups g WHERE g.id = ? AND ${scoped.sql}`)
      .bind(id, ...scoped.binds).first();
    if (!mine) return gone;
  }
  const object = await env.DOCS.get(folder(id) + name);
  if (!object) return gone;
  return new Response(object.body, {
    headers: {
      'Content-Type': TYPE_OF_EXT[name.split('.').pop()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      // A photo's name is never reused, so what is at this address does not change.
      'Cache-Control': isPublic ? 'public, max-age=3600' : 'private, max-age=60',
    },
  });
}
