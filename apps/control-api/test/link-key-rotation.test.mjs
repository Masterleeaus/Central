import test from 'node:test';
import assert from 'node:assert/strict';
import { publishLinkKey, retireLinkKey, LINK_ROTATION_MIN_RETIRE_SECONDS } from '../src/link-key-rotation.mjs';
import { LinkAssertionVerifier, LinkAssertionRejected } from '../../../packages/control-plane/dist/index.js';
import { makeProductKey, claimsFor, signClaims, memoryNonces, EXPECT_FIELD } from '../../../packages/control-plane/test/support/link-signing.mjs';

const T0 = Date.parse('2026-11-09T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const HOUR = 3_600_000;

/** The operator configuration form of a test key: the public part plus alg, as the loader requires. */
const cfg = pk => ({ alg: 'EdDSA', ...pk.keyConfig });
/** A product that has one key in effect since last year, which is the starting point for every rotation. */
const oldKey = makeProductKey('sorted-2026-01', { notBefore: iso(T0 - 300 * 24 * HOUR) });
const startSets = () => [{ productId: 'sorted', keys: [cfg(oldKey)] }];

function verifierAt(sets, nowMs) {
  return new LinkAssertionVerifier(sets, memoryNonces(), () => iso(nowMs));
}
async function rejectsWith(promise, code) {
  await assert.rejects(promise, (e) => e instanceof LinkAssertionRejected && e.code === code, `expected ${code}`);
}

test('publishing a new kid adds it next to the old one and keeps the result valid', () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 - HOUR) });
  const sets = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  assert.deepEqual(sets[0].keys.map(k => k.kid), ['sorted-2026-01', 'sorted-2026-11']);
  assert.equal(sets[0].keys[0].notAfter, undefined, 'publishing never retires anything');
});

test('publishing a kid that already exists for the product is refused', () => {
  assert.throws(() => publishLinkKey(startSets(), 'sorted', cfg(oldKey)), /kid "sorted-2026-01" already exists for sorted/);
});

test('publishing a key for a product with no set creates that set', () => {
  const lms = makeProductKey('lms-2026-11', { notBefore: iso(T0) });
  const sets = publishLinkKey(startSets(), 'lms', cfg(lms));
  assert.deepEqual(sets.map(s => s.productId), ['sorted', 'lms']);
});

test('a malformed published key is refused by the same rules as the loader', () => {
  const bad = { ...cfg(makeProductKey('sorted-bad', { notBefore: iso(T0) })), alg: 'RS256' };
  assert.throws(() => publishLinkKey(startSets(), 'sorted', bad), /alg must be EdDSA/);
});

test('retiring a kid before its successor is in effect is refused', () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 + HOUR) });
  const sets = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  assert.throws(() => retireLinkKey(sets, 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(T0 + HOUR) }),
    /needs a successor key already in effect/);
});

test('retiring the only key of a product is refused, so the product is never left without a key', () => {
  assert.throws(() => retireLinkKey(startSets(), 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(T0 + HOUR) }),
    /needs a successor key already in effect/);
});

test('a normal retirement needs notAfter at least the assertion lifetime away', () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 - HOUR) });
  const sets = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  const tooSoon = iso(T0 + (LINK_ROTATION_MIN_RETIRE_SECONDS - 1) * 1000);
  assert.throws(() => retireLinkKey(sets, 'sorted', 'sorted-2026-01', { now: T0, notAfter: tooSoon }),
    /must be at least 300 seconds from now/);
  assert.throws(() => retireLinkKey(sets, 'sorted', 'sorted-2026-01', { now: T0, notAfter: 'next week' }),
    /notAfter must be an RFC 3339 time/);
});

test('an unknown kid, an unknown product and an already retired kid are refused', () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 - HOUR) });
  const sets = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  assert.throws(() => retireLinkKey(sets, 'sorted', 'sorted-nope', { now: T0, notAfter: iso(T0 + 600_000) }), /unknown kid "sorted-nope"/);
  assert.throws(() => retireLinkKey(sets, 'lms', 'sorted-2026-01', { now: T0, notAfter: iso(T0 + 600_000) }), /no key set for lms/);
  const retired = retireLinkKey(sets, 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(T0 + 600_000) });
  assert.throws(() => retireLinkKey(retired, 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(T0 + 900_000) }), /already retired/);
});

test('full rotation: old kid verifies until notAfter, new kid verifies, and the retired kid is then rejected', async () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 - 60_000) });
  const published = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  const retireAt = T0 + 10 * 60_000;
  const rotated = retireLinkKey(published, 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(retireAt) });

  // Overlap: both kids are accepted before notAfter, so a product switching kids causes no failed link.
  await verifierAt(rotated, T0).verify(signClaims(oldKey, claimsFor()), EXPECT_FIELD);
  await verifierAt(rotated, T0).verify(signClaims(newKey, claimsFor()), EXPECT_FIELD);

  // After notAfter the retired kid is refused, and the new kid still works. Claims are signed at the moment checked.
  const at = Math.floor(retireAt / 1000);
  const fresh = { iat: at, exp: at + 120 };
  await rejectsWith(verifierAt(rotated, retireAt).verify(signClaims(oldKey, claimsFor(fresh)), EXPECT_FIELD), 'key_inactive');
  await verifierAt(rotated, retireAt).verify(signClaims(newKey, claimsFor(fresh)), EXPECT_FIELD);
});

test('an assertion signed just before retirement still verifies until its own expiry', async () => {
  const newKey = makeProductKey('sorted-2026-11', { notBefore: iso(T0 - 60_000) });
  const published = publishLinkKey(startSets(), 'sorted', cfg(newKey));
  const retireAt = T0 + LINK_ROTATION_MIN_RETIRE_SECONDS * 1000;
  const rotated = retireLinkKey(published, 'sorted', 'sorted-2026-01', { now: T0, notAfter: iso(retireAt) });
  const late = signClaims(oldKey, claimsFor({ iat: Math.floor(T0 / 1000) - 5, exp: Math.floor(T0 / 1000) + 115 }));
  await verifierAt(rotated, T0 + 60_000).verify(late, EXPECT_FIELD);
});

test('compromise: the key stops at once with no successor, and its assertions are refused', async () => {
  const compromised = retireLinkKey(startSets(), 'sorted', 'sorted-2026-01', { now: T0, compromise: true });
  assert.equal(compromised[0].keys[0].notAfter, iso(T0));
  await rejectsWith(verifierAt(compromised, T0).verify(signClaims(oldKey, claimsFor()), EXPECT_FIELD), 'key_inactive');
});
