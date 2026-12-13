import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeEnvText, mergeEnvFiles } from '../merge-env.mjs';

test('mergeEnvText replaces existing and commented lines, appends new, skips empty values', () => {
  const target = 'A=1\n# B=template\nC=keep\nA=dup\n';
  const add = '# comment\nA=new\nB=set\nC=\nD=added\n';
  const r = mergeEnvText(target, add);
  assert.equal(r.text, 'A=new\nB=set\nC=keep\n\n# Added by tools/logto-provision/merge-env.mjs\nD=added\n');
  assert.deepEqual(r.replaced.sort(), ['A', 'B']);
  assert.deepEqual(r.appended, ['D']);
});

test('mergeEnvFiles keeps mode, writes a backup and never loses the original', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'merge-env-'));
  const target = join(dir, 'central.env');
  const add = join(dir, 'gen.env');
  await writeFile(target, 'X=old\nSECRET=keep\n', { mode: 0o600 });
  await writeFile(add, 'X=new\n', { mode: 0o600 });
  const r = await mergeEnvFiles(target, add, { now: () => 42 });
  assert.equal(await readFile(target, 'utf8'), 'X=new\nSECRET=keep\n');
  assert.equal(await readFile(r.backup, 'utf8'), 'X=old\nSECRET=keep\n');
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal((await stat(r.backup)).mode & 0o777, 0o600);
  assert.ok(!(await readdir(dir)).some(n => n.includes('.tmp-')));
});
