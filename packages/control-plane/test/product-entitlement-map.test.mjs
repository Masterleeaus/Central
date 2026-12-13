import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allGrantApplications } from '../dist/applications.js';
import { PLAN_CATALOGUE } from '../dist/plan-catalogue.js';

// Issue #104: the product entitlement map must agree with the code. Every key a product checks is in the map,
// and every map entry is either used in code (status "mapped") or marked "pending" for the owner.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const map = JSON.parse(readFileSync(join(here, '..', 'product-entitlement-map.json'), 'utf8'));

// Keys the control-plane registry declares for each application (every role), Scheduled, Synced and Solo included.
const registryKeys = Object.fromEntries(allGrantApplications().map(a => [a.id, new Set(Object.values(a.defaultActions).flatMap(list => [...list]))]));

// Keys the apps send as access actions. The launcher sends ACCESS_ACTION for every product; control-api
// sends literal action names ("session:open") in its session and service-decision code.
const ACCESS_ACTION_LITERAL = /action\s*:\s*'([a-z]+:[a-z_]+)'/g;
function sourceFiles(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return ['.mjs', '.js', '.ts'].includes(extname(path)) ? [path] : [];
  });
}
const appKeysInCode = new Set();
for (const file of sourceFiles(join(root, 'apps', 'control-api', 'src'))) {
  for (const match of readFileSync(file, 'utf8').matchAll(ACCESS_ACTION_LITERAL)) appKeysInCode.add(match[1]);
}
const launcherAccess = readFileSync(join(root, 'apps', 'launcher', 'src', 'access.mjs'), 'utf8');
const launcherAction = /ACCESS_ACTION\s*=\s*'([^']+)'/.exec(launcherAccess)?.[1];
assert.ok(launcherAction, 'launcher ACCESS_ACTION found');
appKeysInCode.add(launcherAction);

// Keys used in code per application: registry keys plus the access actions the apps send for every product.
const usedInCode = Object.fromEntries(Object.keys(registryKeys).map(app => [app, new Set([...registryKeys[app], ...appKeysInCode])]));

const productsByApp = new Map(Object.entries(map.products).filter(([, p]) => p.applicationId).map(([id, p]) => [p.applicationId, { id, ...p }]));
const catalogueEntries = { ...PLAN_CATALOGUE.plans, ...PLAN_CATALOGUE.addOns };
const plansGranting = (app, key) => Object.keys(catalogueEntries).filter(id => (catalogueEntries[id].products[app] ?? []).includes(key)).sort();

test('every registered application has a product entry in the map', () => {
  for (const app of Object.keys(registryKeys)) assert.ok(productsByApp.has(app), `${app} has a map entry`);
});

test('every key used in code exists in the map for its product', () => {
  for (const [app, keys] of Object.entries(usedInCode)) {
    const product = productsByApp.get(app);
    for (const key of keys) assert.ok(product.keys[key], `${product.id} ${key} (${app}) is in the map`);
  }
});

test('every mapped entry is used in code for its application', () => {
  for (const product of productsByApp.values()) {
    for (const [key, entry] of Object.entries(product.keys)) {
      if (entry.status !== 'mapped') continue;
      assert.ok(usedInCode[product.applicationId].has(key), `${product.id} ${key} is mapped but not used in code`);
    }
  }
});

test('every map entry is used or marked pending', () => {
  for (const [id, product] of Object.entries(map.products)) {
    if (product.applicationId === null) {
      assert.equal(product.status, 'pending', `${id} has no application and must be pending`);
      assert.ok(product.ownerDecision, `${id} pending decision is written down`);
      continue;
    }
    for (const [key, entry] of Object.entries(product.keys)) {
      assert.ok(['mapped', 'pending'].includes(entry.status), `${id} ${key} has a status`);
      if (entry.status === 'pending') assert.ok(entry.ownerDecision, `${id} ${key} pending entry says what the owner must decide`);
    }
  }
});

test('each mapped key points at its own application feature', () => {
  for (const product of productsByApp.values()) {
    for (const [key, entry] of Object.entries(product.keys)) {
      if (entry.status !== 'mapped') continue;
      assert.deepEqual(entry.centralEntitlement, { applicationId: product.applicationId, feature: key }, `${product.id} ${key}`);
    }
  }
});

test('plans listed in the map match the plan catalogue', () => {
  for (const product of productsByApp.values()) {
    for (const [key, entry] of Object.entries(product.keys)) {
      if (entry.status !== 'mapped') continue;
      assert.deepEqual([...entry.plans].sort(), plansGranting(product.applicationId, key), `${product.id} ${key}`);
      assert.ok(plansGranting(product.applicationId, key).length > 0, `${product.id} ${key} is granted by a plan`);
    }
  }
});

test('the map has no entries for unknown applications', () => {
  for (const [id, product] of Object.entries(map.products)) {
    if (product.applicationId !== null) assert.ok(registryKeys[product.applicationId], `${id} names a known application`);
  }
});
