// Unified activity history (issue #36). Pure function: company filter, personal-field removal, newest-first order.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildActivityHistory} from '../src/activity-history.mjs';
import {createPrivacyLedger} from '../src/privacy-ledger.mjs';

const SECRET = 'h'.repeat(40);
const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = '11111111-2222-4333-8444-666666666666';
const providers = {'example-ai': {purposes: ['third_party_ai'], regions: ['eu-west-1'], disclosureVersion: '2026-01'}};
const admin = {subject: 'usr_admin', role: 'admin', scopes: ['consent:manage', 'data:export']};

let now = '2026-03-01T00:00:00.000Z';
const tick = (iso) => { now = iso; };

function ledgerWithEntries() {
  const l = createPrivacyLedger({secret: SECRET, providers, clock: () => now});
  tick('2026-03-01T10:00:00.000Z');
  l.recordConsent({organisationId: ORG, siteId: 'site-1', product: 'supercharged', purpose: 'third_party_ai',
    provider: 'example-ai', action: 'grant', region: 'eu-west-1', disclosureVersion: '2026-01', actor: admin});
  tick('2026-03-03T10:00:00.000Z');
  l.requestDataAction({organisationId: ORG, requestId: 'req-1', kind: 'export', scope: 'site', siteId: 'site-1', actor: admin});
  tick('2026-03-02T10:00:00.000Z');
  l.recordConsent({organisationId: OTHER, siteId: 'site-9', product: 'supercharged', purpose: 'third_party_ai',
    provider: 'example-ai', action: 'grant', region: 'eu-west-1', disclosureVersion: '2026-01', actor: admin});
  return l;
}

const audit = (over = {}) => ({
  eventId: UUID_A, occurredAt: '2026-03-04T08:00:00.000Z', organisationId: ORG, actorKind: 'subject',
  actorId: 'usr_secret_123', action: 'membership.update', targetType: 'membership', targetId: 'm-1',
  sourceProduct: 'central', outcome: 'success', correlationId: 'corr-abc-12345678', recordedBy: 'titan_trusted_writer',
  detail: {role: 'manager', email: 'jo@example.com', phone: '0400', firstName: 'Jo'}, strippedDetailKeys: ['email'],
  ...over,
});

test('only the requested company appears, from both the ledger and the audit events', () => {
  const l = ledgerWithEntries();
  const events = [audit(), audit({organisationId: OTHER, eventId: UUID_B, occurredAt: '2026-03-05T08:00:00.000Z', targetId: 'other-co'})];
  const out = buildActivityHistory({organisationId: ORG, ledgerEntries: l.store.list(ORG).concat(l.store.list(OTHER)), auditEvents: events});
  assert.equal(out.length, 3);
  assert.ok(out.every((item) => item.siteId !== 'site-9'));
  assert.ok(!out.some((item) => item.targetId === 'other-co'));
});

test('a different company id on the same input returns nothing for a company with no events', () => {
  const l = ledgerWithEntries();
  const out = buildActivityHistory({organisationId: '00000000-0000-4000-8000-0000000000ff', ledgerEntries: l.store.list(ORG), auditEvents: [audit()]});
  assert.deepEqual(out, []);
});

test('personal and internal fields are removed from ledger and audit items', () => {
  const l = ledgerWithEntries();
  const out = buildActivityHistory({organisationId: ORG, ledgerEntries: l.store.list(ORG), auditEvents: [audit()]});
  const serialised = JSON.stringify(out);
  for (const banned of ['usr_admin', 'usr_secret_123', 'receipt', 'actorSubject', 'actorId', 'recordedBy', 'strippedDetailKeys',
    'organisationId', 'jo@example.com', 'firstName', 'phone', 'email', ORG]) {
    assert.ok(!serialised.includes(banned), `leaked: ${banned}`);
  }
  const audited = out.find((item) => item.source === 'audit');
  assert.deepEqual(audited.detail, {role: 'manager'});
  assert.equal(audited.action, 'membership.update');
  assert.equal(audited.outcome, 'success');
});

test('the output keeps only the allowlisted fields', () => {
  const l = ledgerWithEntries();
  const out = buildActivityHistory({organisationId: ORG, ledgerEntries: l.store.list(ORG), auditEvents: [audit()]});
  for (const item of out) {
    for (const key of Object.keys(item)) assert.ok(['source', 'occurredAt', 'eventId', 'kind', 'action', 'product', 'purpose', 'scope',
      'siteId', 'requestId', 'provider', 'sourceProduct', 'targetType', 'targetId', 'outcome', 'correlationId', 'detail'].includes(key), key);
  }
});

test('items are ordered newest first, across both sources', () => {
  const l = ledgerWithEntries();
  const out = buildActivityHistory({organisationId: ORG, ledgerEntries: l.store.list(ORG), auditEvents: [audit()]});
  const times = out.map((item) => item.occurredAt);
  assert.deepEqual(times, [...times].sort().reverse());
  assert.equal(out[0].occurredAt, '2026-03-04T08:00:00.000Z');
  assert.equal(out.at(-1).occurredAt, '2026-03-01T10:00:00.000Z');
});

test('equal timestamps keep a deterministic order, later-appended first', () => {
  const same = '2026-03-05T00:00:00.000Z';
  const out = buildActivityHistory({organisationId: ORG, auditEvents: [
    audit({eventId: UUID_A, occurredAt: same, targetId: 'first'}),
    audit({eventId: UUID_B, occurredAt: same, targetId: 'second'}),
  ]});
  assert.deepEqual(out.map((i) => i.targetId), ['second', 'first']);
});

test('the limit caps the list and is bounded', () => {
  const events = Array.from({length: 5}, (_, i) => audit({eventId: UUID_A, occurredAt: `2026-03-0${i + 1}T00:00:00.000Z`, targetId: `t${i}`}));
  assert.equal(buildActivityHistory({organisationId: ORG, auditEvents: events, limit: 2}).length, 2);
  assert.equal(buildActivityHistory({organisationId: ORG, auditEvents: events, limit: 2}).at(0).targetId, 't4');
  assert.equal(buildActivityHistory({organisationId: ORG, auditEvents: events}).length, 5);
});

test('it is read-only and pure: inputs are not changed and the same input gives the same output', () => {
  const l = ledgerWithEntries();
  const ledgerEntries = l.store.list(ORG);
  const auditEvents = [audit()];
  const before = JSON.stringify({ledgerEntries, auditEvents});
  const first = buildActivityHistory({organisationId: ORG, ledgerEntries, auditEvents});
  const second = buildActivityHistory({organisationId: ORG, ledgerEntries, auditEvents});
  assert.equal(JSON.stringify({ledgerEntries, auditEvents}), before);
  assert.deepEqual(first, second);
});

test('a missing or empty company id is refused, so an unscoped read cannot happen', () => {
  assert.throws(() => buildActivityHistory({auditEvents: [audit()]}), /organisationId/);
  assert.throws(() => buildActivityHistory({organisationId: '', auditEvents: [audit()]}), /organisationId/);
});

test('records with no timestamp or a malformed shape are skipped, not thrown', () => {
  const out = buildActivityHistory({organisationId: ORG, auditEvents: [null, audit({occurredAt: undefined}), audit()]});
  assert.equal(out.length, 1);
});
