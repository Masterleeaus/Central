import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

const APPS = ['Central', 'Scheduled', 'Sorted', 'Skilled', 'Supercharged', 'Synced', 'Solo'];
const STATES = new Set(['yes', 'partial', 'no']);

// Returns the data rows of the first markdown table under the given heading.
function tableRows(markdown, heading) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const rows = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|') || /^\|[-| ]+\|$/.test(line)) continue;
    rows.push(line.slice(1, -1).split('|').map((cell) => cell.trim()));
  }
  // First row is the header.
  return rows.slice(1);
}

const matrix = read('docs/release/PRODUCTION_READINESS_MATRIX.md');

test('readiness matrix lists every backend app once, in order', () => {
  const rows = tableRows(matrix, '## Matrix table');
  assert.deepEqual(rows.map((row) => row[0]), APPS);
});

test('readiness matrix state cells use only the allowed values', () => {
  for (const row of tableRows(matrix, '## Matrix table')) {
    for (const cell of row.slice(1, 4)) {
      assert.ok(STATES.has(cell), `${row[0]} has state "${cell}"`);
    }
  }
});

test('the Front Desk plugin row uses the allowed values and is not claimed as tested', () => {
  const rows = tableRows(matrix, '## Front Desk (WordPress plugin)');
  assert.deepEqual(rows.map((row) => row[0]), ['Front Desk']);
  for (const cell of rows[0].slice(1, 4)) assert.ok(STATES.has(cell), `Front Desk has state "${cell}"`);
  assert.notEqual(rows[0][3], 'yes');
  assert.equal(rows[0][2], 'no');
});

test('a Tested value of yes needs a recorded command or run link', () => {
  for (const row of tableRows(matrix, '## Matrix table')) {
    const [app, , , tested, , evidence] = row;
    if (tested === 'yes') {
      assert.match(evidence, /`[^`]+`|https:\/\//, `${app} claims tested without evidence`);
    }
  }
});

test('readiness matrix does not claim the release is ready', () => {
  assert.match(matrix, /Release status:\s*\*\*NOT READY\.\*\*/);
  for (const row of tableRows(matrix, '## Matrix table')) {
    assert.notEqual(row[3], 'yes', `${row[0]} must not be tested yet`);
  }
});

test('readiness matrix points at the shared PostgreSQL gate script and its test', () => {
  assert.ok(existsSync(resolve(root, 'tools/shared_postgres_acceptance_gate.mjs')));
  assert.ok(existsSync(resolve(root, 'tests/test_shared_postgres_acceptance_gate.mjs')));
  assert.match(matrix, /tools\/shared_postgres_acceptance_gate\.mjs/);
});

// Every file path, test file and npm script the matrix cites must exist in the repo.
const SKIP_DIRS = new Set(['node_modules', '.git']);
const KNOWN_EXT = /\.(md|mjs|cjs|js|ts|json|py|sql|sh|service|example|pin|env|php|yml|yaml)$/i;
const TEST_NAME = /(\.test\.(mjs|cjs|js|py)|^test_\S+\.(mjs|cjs|js|py))$/;
const TOP_DIRS = 'apps|packages|tools|tests|docs|deploy|contracts|database|migrations|integration';

function repoFileNames() {
  const names = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else names.add(entry.name);
    }
  };
  walk(root);
  return names;
}

// Returns the list of problems with one code span or path token from the matrix.
function referenceProblems(token, testNames) {
  const problems = [];
  const npm = token.match(/^npm (test|run (\S+))$/);
  if (npm) {
    const script = npm[2] ?? 'test';
    const scripts = JSON.parse(read('package.json')).scripts ?? {};
    if (!(script in scripts)) problems.push(`npm script "${script}" not in package.json`);
    return problems;
  }
  let paths = [];
  if (token.startsWith('node ')) {
    paths = token.split(/\s+/).slice(1).filter((t) => !t.startsWith('-') && !t.startsWith('<'));
  } else if (!/\s/.test(token) && (token.includes('/') || KNOWN_EXT.test(token) || TEST_NAME.test(token))) {
    paths = [token];
  }
  for (const p of paths) {
    if (p.includes('/')) {
      if (!existsSync(resolve(root, p))) problems.push(`path ${p} does not exist`);
    } else if (TEST_NAME.test(p)) {
      if (!testNames.has(p)) problems.push(`test file ${p} not found in repo`);
    }
  }
  return problems;
}

test('every file path, test file and npm script the matrix cites exists', () => {
  const testNames = repoFileNames();
  const problems = [];
  for (const [, span] of matrix.matchAll(/`([^`\n]+)`/g)) {
    for (const problem of referenceProblems(span.trim(), testNames)) problems.push(`\`${span}\`: ${problem}`);
  }
  // Plain-text paths outside code spans must exist too.
  const plain = new RegExp(`(?:^|[\\s(])((?:${TOP_DIRS})/[\\w./-]+)`, 'g');
  for (const [, path] of matrix.matchAll(plain)) {
    const clean = path.replace(/[.,;:)]+$/, '');
    if (!existsSync(resolve(root, clean))) problems.push(`${clean}: path does not exist`);
  }
  assert.deepEqual(problems, []);
});

const checklist = read('docs/release/STAGING_GO_NO_GO_CHECKLIST.md');

test('staging checklist has 18 numbered pass items in order', () => {
  const items = [...checklist.matchAll(/^- \[( |x)\] \*\*(\d+)\. /gm)];
  assert.deepEqual(items.map((m) => Number(m[2])), Array.from({length: 18}, (_, i) => i + 1));
});

test('a ticked staging checklist item must link its evidence', () => {
  for (const line of checklist.split('\n')) {
    if (/^- \[x\] \*\*\d+\./.test(line)) {
      assert.match(line, /https:\/\/|`[^`]+`/, `ticked without evidence: ${line.slice(0, 60)}`);
    }
  }
});

test('staging checklist is open and states no go decision', () => {
  assert.match(checklist, /Status: \*\*OPEN\.\*\*/);
  assert.match(checklist, /No go decision/);
});

test('every staging checklist item states its automated evidence or owner-only', () => {
  const lines = checklist.split('\n').filter((line) => line.startsWith('  Automated evidence: '));
  assert.equal(lines.length, 18);
  for (const line of lines) {
    assert.match(line, /`[^`]+`|none yet|owner-only/, `no evidence statement: ${line.slice(0, 60)}`);
  }
});

test('every path cited as staging checklist evidence exists in the repository', () => {
  const lines = checklist.split('\n').filter((line) => line.startsWith('  Automated evidence: '));
  for (const line of lines) {
    for (const [, span] of line.matchAll(/`([^`]+)`/g)) {
      if (!/[/.]/.test(span)) continue;
      assert.ok(existsSync(resolve(root, span)), `cited path missing: ${span}`);
    }
  }
});

// Issue #160 task 1: the six public brands, mapped only to names and hosts the repository already holds.
const BRANDS = ['Supercharged', 'Sorted', 'Skilled', 'Synced', 'Scheduled', 'Solo'];
const hostnames = JSON.parse(read('deploy/hostnames.json'));
const siteLine = read('docs/INTERSERVER_RELEASE_ARCHITECTURE.md').split('\n').find((line) => line.includes('Actual SaaS domain routing'));
const knownSites = new Set([...siteLine.matchAll(/`([a-z.]+)`/g)].map((m) => m[1]));
const decidedHosts = new Set(hostnames.products.filter((p) => p.status === 'decided').map((p) => p.host));
const unconfirmedHosts = new Set(hostnames.products.filter((p) => p.status !== 'decided').map((p) => p.host));
const registryIds = [...read('packages/control-plane/src/product-registry.ts')
  .match(/export const PRODUCT_IDS = \[([^\]]+)\]/)[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
const brandRows = () => tableRows(matrix, '## Brand map (issue #160 task 1)');

// Returns why a brand row breaks the rules, or [] when it is sound.
function brandRowProblems([brand, site, appHost, product, authority, upgrade]) {
  const problems = [];
  if (site !== 'TO DECIDE' && !knownSites.has(site)) problems.push(`${brand}: site ${site} is not a known site`);
  if (!appHost.startsWith('TO DECIDE') && !decidedHosts.has(appHost)) problems.push(`${brand}: app host ${appHost} is not decided`);
  for (const host of unconfirmedHosts) {
    if (appHost.includes(host) && !appHost.startsWith('TO DECIDE')) problems.push(`${brand}: ${host} is unconfirmed`);
  }
  const id = product === 'none' ? null : product.split(' ')[0];
  if (id !== null && !registryIds.includes(id)) problems.push(`${brand}: product ${id} is not in the registry`);
  if (id === null && upgrade !== 'no') problems.push(`${brand}: a plugin app upgrade needs a backend product`);
  if (id !== null && !authority.startsWith('Backend authority')) problems.push(`${brand}: a backend product is an authority`);
  if (!['yes', 'no'].includes(upgrade)) problems.push(`${brand}: upgrade must be yes or no`);
  return problems;
}

test('brand map lists the six public brands once, in the issue order', () => {
  assert.deepEqual(brandRows().map((row) => row[0]), BRANDS);
});

test('brand map uses only known sites, decided hosts and registry product ids', () => {
  assert.deepEqual(brandRows().flatMap(brandRowProblems), []);
});

test('brand map has four plugin app upgrades and every registry product appears once', () => {
  const rows = brandRows();
  assert.deepEqual(rows.filter((row) => row[5] === 'yes').map((row) => row[0]), ['Supercharged', 'Sorted', 'Skilled', 'Scheduled']);
  const ids = rows.map((row) => row[3]).filter((cell) => cell !== 'none').map((cell) => cell.split(' ')[0]);
  assert.deepEqual([...ids].sort(), [...registryIds].sort());
});

test('brand map rules reject an invented host, an unconfirmed host and an unknown product', () => {
  assert.notDeepEqual(brandRowProblems(['Solo', 'soloat.work', 'TO DECIDE', 'none', 'TO DECIDE', 'no']), []);
  assert.notDeepEqual(brandRowProblems(['Skilled', 'skilledat.work', 'lms.titanzero.io', 'lms (academy)', 'Backend authority', 'yes']), []);
  assert.notDeepEqual(brandRowProblems(['Solo', 'TO DECIDE', 'app.solo.example', 'solo (none)', 'Backend authority', 'no']), []);
  assert.notDeepEqual(brandRowProblems(['Solo', 'TO DECIDE', 'app.soloat.work', 'solo (none)', 'Experience surface', 'no']), []);
  assert.notDeepEqual(brandRowProblems(['Solo', 'TO DECIDE', 'app.soloat.work', 'trade (none)', 'Backend authority', 'no']), []);
  assert.notDeepEqual(brandRowProblems(['Synced', 'TO DECIDE', 'TO DECIDE', 'none', 'Experience surface', 'yes']), []);
});
