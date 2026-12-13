// Checks deploy/hostnames.json (GitHub issue #106): valid DNS names, unique hosts,
// no two products sharing a host, and retired hosts kept out of live use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, '..', 'hostnames.json'), 'utf8'));

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidDnsName(host) {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => LABEL.test(l))) return false;
  // An all-digit last label means an IP address, not a DNS name.
  return /[a-z]/.test(labels[labels.length - 1]);
}

const products = manifest.products;
const retired = manifest.retired;
const pending = manifest.pending ?? [];

test('manifest has products with the required fields', () => {
  assert.ok(Array.isArray(products) && products.length > 0);
  for (const p of products) {
    assert.equal(typeof p.product, 'string', JSON.stringify(p));
    assert.equal(typeof p.host, 'string', JSON.stringify(p));
    assert.equal(p.port, 443, `${p.product} port`);
    assert.ok(['decided', 'OWNER'].includes(p.status), `${p.product} status`);
  }
});

test('every product host is valid DNS syntax', () => {
  for (const p of products) {
    assert.ok(isValidDnsName(p.host), `invalid host for ${p.product}: ${p.host}`);
  }
});

test('every retired host is valid DNS syntax', () => {
  for (const r of retired) {
    assert.ok(isValidDnsName(r.host), `invalid retired host: ${r.host}`);
  }
});

test('pending products have status pending and no invented host', () => {
  for (const p of pending) {
    assert.equal(typeof p.product, 'string', JSON.stringify(p));
    assert.equal(p.status, 'pending', `${p.product} status`);
    assert.equal(Object.hasOwn(p, 'host'), false, `${p.product} must not carry a host until the owner decides one`);
  }
  assert.deepEqual(pending.map((p) => p.product).sort(), []);
});

test('Synced and Solo hosts are reversible worker defaults, and only they are', () => {
  const byId = Object.fromEntries(products.map((p) => [p.product, p]));
  assert.equal(byId.synced.host, 'app.syncedat.work');
  assert.equal(byId.solo.host, 'app.soloat.work');
  for (const p of products) {
    if (p.decided_by === undefined) continue;
    assert.equal(p.decided_by, 'worker', p.product);
    assert.equal(p.reversible, true, `${p.product} must be marked reversible`);
  }
  assert.deepEqual(products.filter((p) => p.decided_by === 'worker').map((p) => p.product).sort(), ['solo', 'synced']);
});

test('product ids are unique', () => {
  const ids = [...products, ...pending].map((p) => p.product);
  assert.equal(new Set(ids).size, ids.length, ids.join(', '));
});

test('no two products share a host', () => {
  const hosts = products.map((p) => p.host);
  assert.equal(new Set(hosts).size, hosts.length, hosts.join(', '));
});

test('retired hosts are not used by any live product and have no redirect', () => {
  const live = new Set(products.map((p) => p.host));
  for (const r of retired) {
    assert.equal(live.has(r.host), false, `retired host still live: ${r.host}`);
    assert.equal(r.redirect, false, `retired host has redirect: ${r.host}`);
  }
  const retiredHosts = retired.map((r) => r.host);
  assert.equal(new Set(retiredHosts).size, retiredHosts.length);
});

test('decided Titan Desk and AI FSM hosts match the owner decision', () => {
  const byId = Object.fromEntries(products.map((p) => [p.product, p]));
  assert.equal(byId.supercharged.host, 'app.superchargedat.work');
  assert.equal(byId.supercharged.status, 'decided');
  assert.equal(byId.sorted.host, 'app.sortedat.work');
  assert.equal(byId.sorted.status, 'decided');
});
