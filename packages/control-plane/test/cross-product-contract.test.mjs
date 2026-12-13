// Checks the versioned cross-product data contracts (contracts/cross-product/v1, issue #103) against the code that
// owns the booking events and the tenant check. Fake identifiers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PRODUCTION_EVENT_REGISTRY, SCHEDULED_BOOKING_REQUIRED_FIELDS } from '../dist/outbox.js';
import { checkTenantReference } from '../dist/product-registry.js';
import { checkPayload, CONTRACT_DIR, loadSchema, unsupportedKeywords, validateValue } from '../../../tools/cross-product-contract/validate.mjs';

const version = readFileSync(new URL('VERSION', CONTRACT_DIR), 'utf8').trim();
const catalogue = JSON.parse(readFileSync(new URL('catalogue.json', CONTRACT_DIR), 'utf8'));
const schemaFiles = readdirSync(CONTRACT_DIR).filter((f) => f.endsWith('.schema.json')).sort();
const schemas = Object.fromEntries(schemaFiles.map((f) => [f, loadSchema(f)]));
const EVENT_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const NOW = '2026-11-15T12:00:00.000Z';
const REF = 'ref-0001_a';

const SAMPLES = {
  'customer.v1.schema.json': { customerRef: 'cust-0001', changeKind: 'created', occurredAt: NOW },
  'property.v1.schema.json': { propertyRef: 'prop-0001', customerRef: 'cust-0001', changeKind: 'updated', occurredAt: NOW },
  'job.v1.schema.json': { jobRef: 'job-0001', customerRef: 'cust-0001', propertyRef: 'prop-0001', changeKind: 'completed', occurredAt: NOW },
  'booking.v1.schema.json': {
    bookingId: 'bk-0001', companyId: 'sched-co-0001', occurredAt: NOW, serviceId: 'svc-0001', staffIds: ['staff-0001'],
    startAt: NOW, endAt: NOW, timezone: 'Australia/Melbourne', status: 'confirmed', customerRef: 'cust-0001',
  },
  'learner.v1.schema.json': { learnerRef: 'lrn-0001', changeKind: 'created', occurredAt: NOW },
  'certification.v1.schema.json': { certificationRef: 'cert-0001', learnerRef: 'lrn-0001', outcome: 'granted', occurredAt: NOW },
};

test('contract version is a semantic version and the catalogue pins it', () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(catalogue.contract, 'titan-central.cross-product');
  assert.equal(catalogue.contract_version, version);
});

test('every schema file uses only the keywords the checker supports', () => {
  for (const [file, schema] of Object.entries(schemas)) {
    assert.deepEqual(unsupportedKeywords(schema), [], file);
  }
});

test('every schema names its entity, owner, version and status, and its file name matches', () => {
  for (const [file, schema] of Object.entries(schemas)) {
    const x = schema['x-contract'];
    assert.ok(x, `${file}: x-contract`);
    assert.match(x.owner, /^[a-z]+$/, file);
    assert.ok(['published', 'draft'].includes(x.status), file);
    assert.equal(x.schemaVersion, 1, file);
    assert.equal(file, `${x.entity}.v${x.schemaVersion}.schema.json`, `${file}: file name`);
    assert.equal(schema.$id, `titan-central.cross-product/${x.entity}.v${x.schemaVersion}`, `${file}: $id`);
    for (const type of x.eventTypes) assert.match(type, EVENT_TYPE, `${file}: eventType ${type}`);
  }
});

test('event types are unique across all schemas', () => {
  const all = schemaFiles.flatMap((f) => schemas[f]['x-contract'].eventTypes);
  assert.equal(new Set(all).size, all.length);
});

test('catalogue covers every shared entity named in issue #103', () => {
  const names = catalogue.entities.map((e) => e.entity).sort();
  assert.deepEqual(names, ['booking', 'certification', 'company', 'customer', 'job', 'learner', 'property']);
});

test('catalogue entries agree with their schema files', () => {
  for (const entry of catalogue.entities) {
    if (entry.schema === null) {
      assert.equal(entry.entity, 'company', 'only company has no event schema');
      continue;
    }
    const schema = schemas[entry.schema];
    assert.ok(schema, `${entry.entity}: schema file ${entry.schema} exists`);
    const x = schema['x-contract'];
    assert.equal(x.entity, entry.entity);
    assert.equal(x.owner, entry.owner);
    assert.equal(x.ownerStatus, entry.ownerStatus);
    assert.equal(x.identifier, entry.identifier);
    assert.equal(x.scope, entry.scope);
    assert.equal(x.syncDirection, entry.syncDirection);
  }
});

test('booking schema matches the live Scheduled registry (required fields and event types)', () => {
  const x = schemas['booking.v1.schema.json']['x-contract'];
  const live = PRODUCTION_EVENT_REGISTRY.filter((d) => d.sourceProducts.includes('scheduled'));
  assert.deepEqual(x.eventTypes, live.map((d) => d.eventType));
  for (const def of live) {
    assert.equal(def.schemaVersion, x.schemaVersion);
    assert.deepEqual([...def.requiredPayloadFields].sort(), [...SCHEDULED_BOOKING_REQUIRED_FIELDS].sort());
  }
  assert.deepEqual(
    [...schemas['booking.v1.schema.json'].required].sort(),
    [...SCHEDULED_BOOKING_REQUIRED_FIELDS].sort(),
  );
  assert.equal(x.status, 'published');
});

test('draft event types are not accepted by the live outbox registry', () => {
  const live = new Set(PRODUCTION_EVENT_REGISTRY.map((d) => d.eventType));
  for (const file of schemaFiles) {
    if (schemas[file]['x-contract'].status !== 'draft') continue;
    for (const type of schemas[file]['x-contract'].eventTypes) assert.equal(live.has(type), false, type);
  }
});

for (const file of schemaFiles) {
  test(`${file}: sample payload is accepted`, () => {
    assert.deepEqual(checkPayload(schemas[file], SAMPLES[file]), []);
  });

  test(`${file}: missing identifier, bad enum, bad time and bad reference are rejected`, () => {
    const schema = schemas[file];
    const { identifier } = schema['x-contract'];
    const without = { ...SAMPLES[file] };
    delete without[identifier];
    assert.notDeepEqual(validateValue(schema, without), [], 'missing identifier');
    if (schema.properties.changeKind) {
      assert.notDeepEqual(validateValue(schema, { ...SAMPLES[file], changeKind: 'deleted-everything' }), []);
    }
    if (schema.properties.outcome) {
      assert.notDeepEqual(validateValue(schema, { ...SAMPLES[file], outcome: 'maybe' }), []);
    }
    assert.notDeepEqual(validateValue(schema, { ...SAMPLES[file], occurredAt: 'yesterday' }), [], 'occurredAt');
    if (schema.properties[identifier].pattern) {
      assert.notDeepEqual(validateValue(schema, { ...SAMPLES[file], [identifier]: 'has space' }), [], 'identifier charset');
    }
  });

  test(`${file}: every forbidden key is refused`, () => {
    for (const key of schemas[file]['x-contract'].forbiddenKeys) {
      const errors = checkPayload(schemas[file], { ...SAMPLES[file], [key]: 'x' });
      assert.ok(errors.some((e) => e.includes(`forbidden key ${key}`)), key);
    }
  });

  test(`${file}: every product tenant key is forbidden in the payload`, () => {
    const forbidden = schemas[file]['x-contract'].forbiddenKeys;
    for (const key of ['organisationId', 'account_id', 'company_account_id', 'companyRef']) {
      assert.ok(forbidden.includes(key), key);
    }
  });
}

test('booking payload carries no customer personal data and uses only opaque references', () => {
  const schema = schemas['booking.v1.schema.json'];
  assert.ok(checkPayload(schema, { ...SAMPLES['booking.v1.schema.json'], customerName: 'Jane' }).length > 0);
  assert.notDeepEqual(validateValue(schema, { ...SAMPLES['booking.v1.schema.json'], customerRef: 'jane@example.com' }), []);
});

test('a reference to another tenant is refused for every event type', () => {
  // The envelope organisationId is the verified tenant of the event. A consumer checks it against its own tenant.
  const consumerTenant = ORG_B;
  for (const file of schemaFiles) {
    const envelopeTenant = ORG_A;
    assert.deepEqual(checkTenantReference(envelopeTenant, consumerTenant), { ok: false, code: 'cross_tenant' }, file);
  }
});

test('tenant check fails closed when either side has no tenant', () => {
  assert.deepEqual(checkTenantReference(undefined, ORG_A), { ok: false, code: 'missing_tenant' });
  assert.deepEqual(checkTenantReference(ORG_A, ''), { ok: false, code: 'missing_tenant' });
  assert.deepEqual(checkTenantReference(ORG_A, ORG_A), { ok: true });
});

test('a reference that is accepted for one tenant is a different record for another', () => {
  // Opaque references are scoped to a tenant: the same string under another tenant is not the same record.
  const refA = { organisationId: ORG_A, customerRef: REF };
  const refB = { organisationId: ORG_B, customerRef: REF };
  assert.notEqual(`${refA.organisationId}|${refA.customerRef}`, `${refB.organisationId}|${refB.customerRef}`);
  assert.equal(checkTenantReference(refA.organisationId, refB.organisationId).ok, false);
});
