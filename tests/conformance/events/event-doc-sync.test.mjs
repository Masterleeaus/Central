// Keeps docs/EVENTS.md (Signing, Freshness, Transport) in step with the code that signs and verifies events.
// The test reads the documented names and values from the doc, then checks that the code contains them.
// It fails if a documented algorithm, header, field or limit is no longer present in the source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const doc = read('docs/EVENTS.md');
const publisher = read('packages/control-plane/src/outbox-publisher.ts');
const keys = read('packages/control-plane/src/outbox-keys.ts');
const consumer = read('packages/control-plane/src/outbox-consumer.ts');
const transport = read('packages/control-plane/src/outbox-http-transport.ts');
const outbox = read('packages/control-plane/src/outbox.ts');

/** Text of one "## " section of the doc, from its heading to the next "## " heading. */
function section(heading) {
  const start = doc.indexOf(`\n## ${heading}\n`);
  assert.notEqual(start, -1, `doc section "${heading}" is missing`);
  const rest = doc.slice(start + 1);
  const next = rest.indexOf('\n## ', 1);
  return next === -1 ? rest : rest.slice(0, next);
}

// Documented algorithm name -> the Node digest name the code passes to createHmac.
const ALGORITHMS = { 'HMAC-SHA256': 'sha256' };

test('documented signing algorithm is used by the signer and both verifiers', () => {
  const signing = section('Signing');
  for (const [name, digest] of Object.entries(ALGORITHMS)) {
    assert.ok(signing.includes(name), `docs/EVENTS.md Signing no longer names ${name}`);
    const call = `createHmac('${digest}'`;
    assert.ok(publisher.includes(call), `outbox-publisher.ts has no ${call} (signer and verifier for ${name})`);
    assert.ok(keys.includes(call), `outbox-keys.ts has no ${call} (rotation verifier for ${name})`);
  }
});

test('documented signature field is on the envelope and holds 64 lower-case hex characters', () => {
  const envelope = section('Envelope');
  assert.ok(envelope.includes('| `signature` |'), 'docs/EVENTS.md envelope table has no signature row');
  assert.match(publisher, /\bsignature:\s*string;/, 'OutboxEnvelope in outbox-publisher.ts has no string signature field');
  assert.ok(publisher.includes('/^[0-9a-f]{64}$/'), 'verifyEnvelopeSignature no longer checks 64 lower-case hex');
  assert.ok(keys.includes('/^[0-9a-f]{64}$/'), 'verifySignatureWithKeys no longer checks 64 lower-case hex');
});

test('documented transport header is the only header the transport sends', () => {
  const transportSection = section('Transport (HTTP)');
  // Header names are written as `name: value` inside backticks in the doc.
  const documented = [...transportSection.matchAll(/`([a-z][a-z-]*):\s/g)].map((m) => m[1]);
  assert.ok(documented.includes('content-type'), 'docs/EVENTS.md Transport no longer names content-type');
  const headers = /headers:\s*\{([^}]*)\}/.exec(transport);
  assert.ok(headers, 'outbox-http-transport.ts has no headers literal');
  const sent = [...headers[1].matchAll(/'([a-z][a-z-]*)'\s*:/g)].map((m) => m[1]);
  assert.deepEqual(sent, ['content-type'], 'transport sends a header other than the documented content-type');
  assert.ok(transportSection.includes('No other header is sent'), 'docs/EVENTS.md no longer states that no other header is sent');
});

test('documented freshness limits equal the consumer constants', () => {
  const freshness = section('Freshness');
  assert.ok(freshness.includes('86400'), 'docs/EVENTS.md Freshness no longer states 86400 seconds');
  assert.ok(freshness.includes('300 seconds'), 'docs/EVENTS.md Freshness no longer states 300 seconds');
  assert.match(consumer, /SCHEDULED_MAX_EVENT_AGE_SECONDS = 86_400;/);
  assert.match(consumer, /SCHEDULED_MAX_FUTURE_SKEW_SECONDS = 300;/);
  assert.match(consumer, /sourceProduct === 'scheduled'\)\s*assertScheduledFreshness/, 'freshness is no longer scoped to scheduled as the doc states');
});

test('documented canonical JSON nesting limit equals the code limit', () => {
  assert.ok(section('Signing').includes('16 levels'), 'docs/EVENTS.md Signing no longer states the 16 level nesting limit');
  assert.match(outbox, /const MAX_DEPTH = 16;/);
});
