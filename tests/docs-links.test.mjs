// Checks that every relative Markdown link in README.md, docs/**/*.md and deploy/**/*.md
// points at a file or directory that exists. http(s), mailto and other URL schemes are skipped,
// as are pure #anchor links. Links inside fenced or inline code are not treated as links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walkMarkdown(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) walkMarkdown(full, out);
    else if (info.isFile() && entry.toLowerCase().endsWith('.md')) out.push(full);
  }
  return out;
}

function collectDocs() {
  const files = [];
  const readme = join(ROOT, 'README.md');
  if (existsSync(readme)) files.push(readme);
  for (const dir of ['docs', 'deploy']) {
    const full = join(ROOT, dir);
    if (existsSync(full)) walkMarkdown(full, files);
  }
  return files.sort();
}

// Remove fenced code blocks and inline code spans so example syntax is not checked as a link.
function stripCode(text) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      kept.push('');
      continue;
    }
    if (m) {
      fence = m[1];
      kept.push('');
      continue;
    }
    kept.push(line.replace(/`[^`]*`/g, ''));
  }
  return kept.join('\n');
}

// Extracts inline link and image targets: [text](target "title") and ![alt](<target>).
function extractTargets(text) {
  const targets = [];
  const re = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let t = m[1];
    if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1);
    targets.push(t);
  }
  return targets;
}

function isExternalOrAnchor(target) {
  if (target.startsWith('#')) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return true; // http:, https:, mailto:, etc.
  if (target.startsWith('//')) return true;
  return false;
}

function findBrokenLinks() {
  const broken = [];
  let checked = 0;
  for (const file of collectDocs()) {
    const text = stripCode(readFileSync(file, 'utf8'));
    for (const raw of extractTargets(text)) {
      if (isExternalOrAnchor(raw)) continue;
      const pathPart = raw.split('#')[0].split('?')[0];
      if (pathPart === '') continue;
      let decoded;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        decoded = pathPart;
      }
      const target = decoded.startsWith('/')
        ? join(ROOT, decoded)
        : resolve(dirname(file), decoded);
      checked += 1;
      if (!existsSync(target)) {
        broken.push({ file: relative(ROOT, file).split(sep).join('/'), link: raw });
      }
    }
  }
  return { broken, checked };
}

test('collects at least one doc to check', () => {
  assert.ok(collectDocs().length > 0, 'expected README.md, docs/ or deploy/ Markdown files');
});

test('every relative Markdown link resolves to an existing file or directory', () => {
  const { broken, checked } = findBrokenLinks();
  assert.ok(checked > 0, 'expected at least one relative link to check');
  const detail = broken.map((b) => `${b.file}: ${b.link}`).join('\n');
  assert.equal(broken.length, 0, `broken relative links (${broken.length} of ${checked}):\n${detail}`);
});
