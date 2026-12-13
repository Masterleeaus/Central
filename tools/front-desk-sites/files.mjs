/** Edits Central's two Front Desk JSON files in place, as the operator command needs:
 *  - the site secrets file (TITAN_FRONT_DESK_SITE_SECRETS_FILE): {"<site id>": "<64 hex secret>"}, chmod 600;
 *  - the site addresses file (TITAN_FRONT_DESK_SITE_URLS_FILE): {"<site id>": "https://<WordPress address>"}.
 * Each change is checked with the same parser the service uses, written to a new file next to the old one (mode 600,
 * the old file's owner and group kept), flushed, then renamed over it, so the service never reads a half-written file.
 * Error messages never contain a file's contents. */
import { open, readFile as fsReadFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseSiteSecrets, parseSiteUrls } from '../../apps/control-api/src/front-desk-pairing-mount.mjs';

export class FileUpdateError extends Error {
  constructor(message) { super(message); this.name = 'FileUpdateError'; }
}

/** Reads a JSON map file, or {} when it does not exist yet. `check` is the service's parser (throws on bad content). */
async function readMap(path, check) {
  let text;
  try { text = await fsReadFile(path, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { map: {}, info: null };
    throw new FileUpdateError(`${path} cannot be read`);
  }
  try { check(text); } catch (error) { throw new FileUpdateError(`${path} ${error.message}`); }
  return { map: JSON.parse(text), info: await stat(path) };
}

/** Applies `change(map)` (which edits the plain object) and writes the result atomically. Returns 'updated', 'created'
 * (the file did not exist: it now belongs to the user running the command) or false (no change was needed). */
async function updateMap(path, check, change) {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new FileUpdateError('file path must be absolute');
  const { map, info } = await readMap(path, check);
  if (change(map) === false) return false;
  const text = `${JSON.stringify(map, null, 2)}\n`;
  check(text);
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    if (info) await handle.chown(info.uid, info.gid);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, path);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw new FileUpdateError(`${path} could not be written (${error?.code ?? 'error'}); run the command as root or as the file's owner`);
  }
  return info ? 'updated' : 'created';
}

/** Sets one site's secret in the secrets file. */
export const setSiteSecret = (path, siteId, secret) =>
  updateMap(path, parseSiteSecrets, (map) => { map[siteId] = secret; });

/** Sets one site's WordPress address in the addresses file. */
export const setSiteUrl = (path, siteId, url) =>
  updateMap(path, parseSiteUrls, (map) => { map[siteId] = url; });

/** Removes one site from a file. Returns false when the site was not in it (nothing written). */
export const removeSite = (path, siteId, kind) =>
  updateMap(path, kind === 'urls' ? parseSiteUrls : parseSiteSecrets, (map) => {
    if (!Object.hasOwn(map, siteId)) return false;
    delete map[siteId];
    return true;
  });
