// Product integration consistency (go-live, 2026-12-13). For every product in the registry, checks that Central
// knows it everywhere it must: hostname, Logto sign-in application (redirect and sign-out on its own host), Logto
// setup tool, audience, M2M client, env template, staging example, catalogue plans, entitlement map, launcher,
// product reader, session revocation receiver and account-link map. Also checks Front Desk pairing is configured and
// that Front Desk is not a Logto application. Reads files and built modules only; no network, no database.
// Run with: node --test tests/product-integration-consistency.test.mjs (part of npm test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PRODUCT_DEFINITIONS, PLAN_CATALOGUE, LINK_APPLICATION_TO_PRODUCT, SESSION_REVOKED_APPLICATION_IDS, allGrantApplications,
} from '../packages/control-plane/dist/index.js';
import { PRODUCTS as PROVISION_PRODUCTS, buildPlan, userAudience, serviceAudience, callbackPath, logoutPath } from '../tools/logto-provision/plan.mjs';
import { LAUNCHER_PRODUCTS } from '../apps/control-api/src/central-launcher.mjs';
import { PRODUCT_READER_APPLICATIONS } from '../apps/control-api/src/central-product-reader.mjs';
import { SESSION_REVOKED_CONSUMERS } from '../apps/control-api/src/session-revocation-receiver.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = rel => readFileSync(`${ROOT}${rel}`, 'utf8');
const json = rel => JSON.parse(read(rel));

/** Catalogue product name for a registry product (the catalogue says skilled where the registry says lms). */
const CATALOGUE_NAME = Object.freeze({ lms: 'skilled' });

/** Files that make up Front Desk pairing in Central. */
const FRONT_DESK_FILES = Object.freeze([
  'apps/control-api/src/front-desk-pairing.mjs',
  'apps/control-api/src/front-desk-pairing-mount.mjs',
  'apps/control-api/src/front-desk-pairing-pg.mjs',
  'docs/integration/FRONT_DESK_PAIRING.md',
  'migrations/0037_front_desk_pairing_grants.sql',
]);

/** Everything the check reads, gathered once so the negative tests can change a copy. */
export function loadSources() {
  const envTemplates = {};
  for (const p of PRODUCT_DEFINITIONS) {
    const rel = `deploy/${p.id}.env.example`;
    envTemplates[p.id] = existsSync(`${ROOT}${rel}`) ? read(rel) : null;
  }
  return {
    registry: PRODUCT_DEFINITIONS.map(p => ({ id: p.id, legacyId: p.legacyId })),
    hostnames: json('deploy/hostnames.json'),
    logtoApplications: json('deploy/logto-applications.json'),
    provisionProducts: Object.keys(PROVISION_PRODUCTS),
    provisionPlan: buildPlan(json('deploy/logto-provision.example.json')),
    m2m: json('deploy/logto-m2m-clients.json'),
    deploymentContract: json('deploy/DEPLOYMENT_CONTRACT.json'),
    staging: json('deploy/staging.example.json'),
    envTemplates,
    centralEnv: read('deploy/env.example'),
    catalogue: PLAN_CATALOGUE,
    entitlementMap: json('packages/control-plane/product-entitlement-map.json'),
    grantApplications: allGrantApplications().map(a => a.id),
    launcher: [...LAUNCHER_PRODUCTS],
    reader: { ...PRODUCT_READER_APPLICATIONS },
    revocationConsumers: { ...SESSION_REVOKED_CONSUMERS },
    revocationApplicationIds: [...SESSION_REVOKED_APPLICATION_IDS],
    linkMap: { ...LINK_APPLICATION_TO_PRODUCT },
    frontDeskFiles: Object.fromEntries(FRONT_DESK_FILES.map(rel => [rel, existsSync(`${ROOT}${rel}`)])),
    server: read('apps/control-api/src/server.mjs'),
  };
}

const hostOf = url => { try { return new URL(url).host; } catch { return null; } };

/** Returns a sorted list of problems; empty means every product is integrated everywhere. */
export function findIntegrationProblems(s) {
  const problems = [];
  const add = (product, where, what) => problems.push(`${product}: ${where}: ${what}`);
  const hostById = Object.fromEntries((s.hostnames.products ?? []).map(h => [h.product, h]));
  const logtoById = Object.fromEntries((s.logtoApplications.applications ?? []).map(a => [a.product, a]));
  const planById = Object.fromEntries(s.provisionPlan.products.map(p => [p.product, p]));

  if (!hostById.central || hostById.central.status !== 'decided') add('central', 'deploy/hostnames.json', 'no decided Central host');
  if (s.provisionPlan.centralOrigin !== `https://${hostById.central?.host}`) add('central', 'deploy/logto-provision.example.json', 'centralOrigin is not the Central host');

  for (const { id, legacyId } of s.registry) {
    const appId = legacyId ?? id;
    const h = hostById[id];
    if (!h) { add(id, 'deploy/hostnames.json', 'no hostname entry'); continue; }
    if (h.status !== 'decided') add(id, 'deploy/hostnames.json', `status is ${h.status}, not decided`);
    const origin = `https://${h.host}`;

    const app = logtoById[id];
    if (!app) add(id, 'deploy/logto-applications.json', 'no sign-in application');
    else {
      if (app.host !== h.host) add(id, 'deploy/logto-applications.json', 'host differs from deploy/hostnames.json');
      if (app.legacy_application_id !== legacyId) add(id, 'deploy/logto-applications.json', 'legacy application id differs from the registry');
      if (app.redirect_uri !== `${origin}${callbackPath(appId)}`) add(id, 'deploy/logto-applications.json', 'redirect URI is not the callback on its host');
      if (app.post_logout_redirect_uri !== `${origin}${logoutPath(appId)}`) add(id, 'deploy/logto-applications.json', 'sign-out URI is not the logout path on its host');
    }

    if (!s.provisionProducts.includes(id)) add(id, 'tools/logto-provision/plan.mjs', 'not a provisioned product');
    const planned = planById[id];
    if (!planned) add(id, 'deploy/logto-provision.example.json', 'not in the example setup config');
    else {
      if (planned.origin !== origin) add(id, 'deploy/logto-provision.example.json', 'origin differs from deploy/hostnames.json');
      if (!planned.redirectUris.includes(`${origin}${callbackPath(appId)}`)) add(id, 'Logto setup plan', 'callback not registered');
      if (!planned.postLogoutRedirectUris.includes(`${origin}${logoutPath(appId)}`)) add(id, 'Logto setup plan', 'logout URI not registered');
      for (const audience of [userAudience(id), serviceAudience(id)]) {
        if (!s.provisionPlan.resources.some(r => r.indicator === audience)) add(id, 'Logto setup plan', `audience ${audience} not created`);
      }
      if (!s.provisionPlan.applications.some(a => a.key === `service:${id}` && a.type === 'MachineToMachine')) add(id, 'Logto setup plan', 'no M2M client');
    }

    const m2m = s.m2m.products?.[id];
    if (!m2m) add(id, 'deploy/logto-m2m-clients.json', 'no M2M client entry');
    else {
      if (m2m.audience !== serviceAudience(id)) add(id, 'deploy/logto-m2m-clients.json', 'audience is not the product service audience');
      const resource = s.provisionPlan.resources.find(r => r.indicator === serviceAudience(id));
      for (const scope of m2m.scopes ?? []) if (resource && !resource.scopes.includes(scope)) add(id, 'Logto setup plan', `scope ${scope} not created`);
    }

    if (!Object.hasOwn(s.deploymentContract.products ?? {}, id)) add(id, 'deploy/DEPLOYMENT_CONTRACT.json', 'no contract entry');
    const env = s.envTemplates[id];
    if (env === null || env === undefined) add(id, `deploy/${id}.env.example`, 'no env template');
    else if (!new RegExp(`^TITAN_PRODUCT_ID=${id}$`, 'm').test(env)) add(id, `deploy/${id}.env.example`, 'TITAN_PRODUCT_ID is not the product id');

    if (s.staging.app_origins?.[appId] !== origin) add(id, 'deploy/staging.example.json', 'app origin differs from deploy/hostnames.json');
    if (s.staging.callback_paths?.[appId] !== callbackPath(appId)) add(id, 'deploy/staging.example.json', 'callback path missing');
    if (s.staging.logout_paths?.[appId] !== logoutPath(appId)) add(id, 'deploy/staging.example.json', 'logout path missing');

    const originVar = PROVISION_PRODUCTS[id]?.originVar;
    const launcherVar = PROVISION_PRODUCTS[id]?.launcherVar;
    for (const name of [originVar, launcherVar]) {
      if (!name || !new RegExp(`^# \\| ${name} \\|`, 'm').test(s.centralEnv)) add(id, 'deploy/env.example', `no ${name ?? 'origin or launcher'} variable`);
    }

    if (!s.grantApplications.includes(appId)) add(id, 'control-plane applications', `application ${appId} cannot be granted`);
    const catalogueName = CATALOGUE_NAME[id] ?? id;
    const plans = Object.entries(s.catalogue.plans).filter(([, e]) => e.offer?.product === catalogueName);
    if (!plans.length) add(id, 'plan catalogue', 'no plan');
    for (const [planId, entry] of plans) {
      if (!(entry.products?.[appId] ?? []).includes('session:open')) add(id, 'plan catalogue', `${planId} does not grant session:open`);
    }
    const mapped = s.entitlementMap.products?.[id];
    if (!mapped) add(id, 'product-entitlement-map.json', 'no entry');
    else {
      if (mapped.applicationId !== appId) add(id, 'product-entitlement-map.json', 'application id differs');
      const open = mapped.keys?.['session:open'];
      if (open?.status !== 'mapped' || open.centralEntitlement?.applicationId !== appId) add(id, 'product-entitlement-map.json', 'session:open is not mapped');
      else for (const [planId] of plans) if (!open.plans?.includes(planId)) add(id, 'product-entitlement-map.json', `session:open does not list ${planId}`);
    }

    if (!s.launcher.includes(id)) add(id, 'central launcher', 'no launcher entry');
    if (s.reader[id] !== appId) add(id, 'central product reader', 'no entitlement reader entry');
    if (s.revocationConsumers[id] !== appId) add(id, 'session revocation receiver', 'no receiver');
    if (!s.revocationApplicationIds.includes(appId)) add(id, 'session_revoked event', 'application id not allowed');
    if (s.linkMap[appId] !== id) add(id, 'account link map', 'no link application');
  }

  const registered = new Set(s.registry.map(p => p.id));
  for (const id of Object.keys(logtoById)) if (!registered.has(id)) add(id, 'deploy/logto-applications.json', 'not a registry product');
  for (const id of s.provisionProducts) if (!registered.has(id)) add(id, 'tools/logto-provision/plan.mjs', 'not a registry product');
  for (const id of s.launcher) if (!registered.has(id)) add(id, 'central launcher', 'not a registry product');

  // Front Desk connects by site pairing, not as a Logto application.
  for (const [rel, present] of Object.entries(s.frontDeskFiles)) if (!present) add('frontdesk', rel, 'missing');
  if (!/^# \| TITAN_FRONT_DESK_PAIRING_ENABLED \|/m.test(s.centralEnv)) add('frontdesk', 'deploy/env.example', 'no TITAN_FRONT_DESK_PAIRING_ENABLED');
  if (!/^# TITAN_FRONT_DESK_SITE_SECRETS_FILE=/m.test(s.centralEnv)) add('frontdesk', 'deploy/env.example', 'no site secrets file placeholder');
  if (!/createFrontDeskPairingMount/.test(s.server)) add('frontdesk', 'apps/control-api/src/server.mjs', 'pairing is not mounted');
  if (!Object.values(s.catalogue.plans).some(e => e.offer?.product === 'frontdesk' && e.offer.frontDesk)) add('frontdesk', 'plan catalogue', 'no Front Desk plan');
  for (const key of ['frontdesk', 'front_desk']) {
    if (logtoById[key]) add('frontdesk', 'deploy/logto-applications.json', 'must not be a Logto application');
    if (s.provisionProducts.includes(key)) add('frontdesk', 'tools/logto-provision/plan.mjs', 'must not be a Logto application');
  }
  return problems.sort();
}

test('every registry product is integrated everywhere, and Front Desk pairing is configured', () => {
  assert.deepEqual(findIntegrationProblems(loadSources()), []);
});

test('the registry has the six products the owner named', () => {
  assert.deepEqual(PRODUCT_DEFINITIONS.map(p => p.id).sort(), ['lms', 'scheduled', 'solo', 'sorted', 'supercharged', 'synced']);
});

// Negative cases: removing a product from any one place is reported.
const removals = {
  hostname: s => { s.hostnames.products = s.hostnames.products.filter(h => h.product !== 'synced'); },
  'Logto application': s => { s.logtoApplications.applications = s.logtoApplications.applications.filter(a => a.product !== 'synced'); },
  'setup tool product': s => { s.provisionProducts = s.provisionProducts.filter(p => p !== 'synced'); },
  'setup config': s => { s.provisionPlan = { ...s.provisionPlan, products: s.provisionPlan.products.filter(p => p.product !== 'synced') }; },
  'M2M client': s => { delete s.m2m.products.synced; },
  'deployment contract': s => { delete s.deploymentContract.products.synced; },
  'env template': s => { s.envTemplates.synced = null; },
  'staging origin': s => { delete s.staging.app_origins.synced; },
  'Central env variable': s => { s.centralEnv = s.centralEnv.replace(/^# \| TITAN_SYNCED_ORIGIN \|.*$/m, ''); },
  'grant application': s => { s.grantApplications = s.grantApplications.filter(a => a !== 'synced'); },
  'catalogue plans': s => { s.catalogue = { plans: Object.fromEntries(Object.entries(s.catalogue.plans).filter(([id]) => !id.startsWith('synced_'))) }; },
  'entitlement map': s => { delete s.entitlementMap.products.synced; },
  launcher: s => { s.launcher = s.launcher.filter(p => p !== 'synced'); },
  'product reader': s => { delete s.reader.synced; },
  'revocation receiver': s => { delete s.revocationConsumers.synced; },
  'revocation event id': s => { s.revocationApplicationIds = s.revocationApplicationIds.filter(a => a !== 'synced'); },
  'link map': s => { delete s.linkMap.synced; },
};
for (const [name, remove] of Object.entries(removals)) {
  test(`a product missing from the ${name} is reported`, () => {
    const s = structuredClone(loadSources());
    remove(s);
    const problems = findIntegrationProblems(s);
    assert.ok(problems.length > 0 && problems.every(p => p.startsWith('synced: ')), problems.join('\n'));
  });
}

test('a wrong redirect, sign-out URI or host is reported', () => {
  const cases = [
    s => { s.logtoApplications.applications.find(a => a.product === 'solo').redirect_uri = 'https://app.soloat.work/callback'; },
    s => { s.logtoApplications.applications.find(a => a.product === 'solo').post_logout_redirect_uri = 'https://evil.example/auth/titan/solo/logout'; },
    s => { s.hostnames.products.find(h => h.product === 'solo').host = 'solo.example.org'; },
    s => { s.hostnames.products.find(h => h.product === 'solo').status = 'OWNER'; },
  ];
  for (const change of cases) {
    const s = structuredClone(loadSources());
    change(s);
    assert.ok(findIntegrationProblems(s).some(p => p.startsWith('solo: ')));
  }
});

test('a plan that does not grant session:open is reported', () => {
  const s = structuredClone(loadSources());
  s.catalogue.plans.scheduled_byo_keys.products = {};
  assert.ok(findIntegrationProblems(s).includes('scheduled: plan catalogue: scheduled_byo_keys does not grant session:open'));
});

test('Front Desk as a Logto application, or missing pairing, is reported', () => {
  const a = structuredClone(loadSources());
  a.logtoApplications.applications.push({ product: 'frontdesk' });
  a.provisionProducts.push('frontdesk');
  const pa = findIntegrationProblems(a);
  assert.ok(pa.includes('frontdesk: deploy/logto-applications.json: must not be a Logto application'));
  assert.ok(pa.includes('frontdesk: tools/logto-provision/plan.mjs: must not be a Logto application'));
  const b = structuredClone(loadSources());
  b.frontDeskFiles['docs/integration/FRONT_DESK_PAIRING.md'] = false;
  b.centralEnv = b.centralEnv.replace(/^# \| TITAN_FRONT_DESK_PAIRING_ENABLED \|.*$/m, '');
  b.server = '';
  const pb = findIntegrationProblems(b);
  assert.ok(pb.includes('frontdesk: docs/integration/FRONT_DESK_PAIRING.md: missing'));
  assert.ok(pb.includes('frontdesk: deploy/env.example: no TITAN_FRONT_DESK_PAIRING_ENABLED'));
  assert.ok(pb.includes('frontdesk: apps/control-api/src/server.mjs: pairing is not mounted'));
});

test('an extra product that the registry does not know is reported', () => {
  const s = structuredClone(loadSources());
  s.launcher.push('trade');
  assert.ok(findIntegrationProblems(s).includes('trade: central launcher: not a registry product'));
});
