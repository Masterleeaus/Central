#!/usr/bin/env node
/** Merges a generated settings file into an existing env file.
 *
 *   node tools/logto-provision/merge-env.mjs /etc/titan-central/central.env /etc/titan-central/logto/central.env
 *
 * Each NAME=value line from the second file replaces the line with the same NAME in the first file
 * (including commented-out "# NAME=" template lines), or is appended at the end. Comments in the second
 * file are not copied. Empty values never replace an existing value. A copy of the original is kept as
 * <target>.bak-<timestamp> with the same root-only mode. Values are never printed.
 */
import { readFile, writeFile, chmod, stat, rename } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ASSIGN = /^\s*(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/;

export function mergeEnvText(targetText, additionsText) {
  const additions = new Map();
  for (const raw of additionsText.split('\n')) {
    const m = ASSIGN.exec(raw);
    if (!m || m[1] || m[3] === '') continue;
    additions.set(m[2], raw.trim());
  }
  const used = new Set();
  const out = [];
  for (const raw of targetText.replace(/\n$/, '').split('\n')) {
    const m = ASSIGN.exec(raw);
    if (m && additions.has(m[2])) {
      if (used.has(m[2])) continue; // drop later duplicates of a replaced name
      out.push(additions.get(m[2]));
      used.add(m[2]);
      continue;
    }
    out.push(raw);
  }
  const appended = [...additions.keys()].filter(k => !used.has(k));
  if (appended.length) {
    out.push('', '# Added by tools/logto-provision/merge-env.mjs');
    for (const k of appended) out.push(additions.get(k));
  }
  return { text: `${out.join('\n')}\n`, replaced: [...used], appended };
}

export async function mergeEnvFiles(targetPath, additionsPath, { now = Date.now } = {}) {
  const [target, additions, info] = await Promise.all([readFile(targetPath, 'utf8'), readFile(additionsPath, 'utf8'), stat(targetPath)]);
  const mode = info.mode & 0o777;
  const backup = `${targetPath}.bak-${now()}`;
  await writeFile(backup, target, { mode });
  await chmod(backup, mode);
  const result = mergeEnvText(target, additions);
  const tmp = `${targetPath}.tmp-${process.pid}`;
  await writeFile(tmp, result.text, { mode });
  await chmod(tmp, mode);
  await rename(tmp, targetPath);
  return { ...result, backup };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [target, additions] = process.argv.slice(2);
  if (!target || !additions) { console.error('usage: merge-env.mjs <target env file> <generated env file>'); process.exitCode = 1; }
  else mergeEnvFiles(target, additions).then(r => {
    console.log(`Updated ${r.replaced.length} setting(s), added ${r.appended.length}. Backup: ${r.backup}`);
    console.log(`Names: ${[...r.replaced, ...r.appended].join(', ')}`);
  }, e => { console.error(`merge-env: ${e.code ?? e.message}`); process.exitCode = 1; });
}
