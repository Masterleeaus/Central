import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PLAN_CATALOGUE, validateCatalogue, CatalogueError, coveredApplications, resolveGrants, smartTaskAllowance, frontDeskPlanLevel, knownFeatures,
  STANDARD_AI_SMART_TASKS_PER_DAY, UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH, UNLIMITED_AI_FAIR_USE_SCOPE,
} from '../dist/plan-catalogue.js';
import { frontDeskPlanLevelForSnapshot, SubscriptionMappingError } from '../dist/subscription-model.js';

// Plans and prices: owner decision 2026-12-13 (issue #35, docs/SUBSCRIPTIONS.md). A$ per month, GST included,
// except Skilled, which is per course. This table is the decision; the catalogue must match it exactly.
const OWNER_PRICES = {
  frontdesk_assistant_light: 19, frontdesk_assistant_standard: 29, frontdesk_assistant_heavy: 39,
  frontdesk_agent_team_light: 79, frontdesk_agent_team_standard: 99, frontdesk_agent_team_heavy: 129,
  scheduled_byo_keys: 49, scheduled_standard_ai: 59, scheduled_unlimited_ai: 89,
  supercharged_byo_keys: 99, supercharged_standard_ai: 129, supercharged_unlimited_ai: 179,
  sorted_byo_keys: 49, sorted_standard_ai: 59, sorted_unlimited_ai: 99,
  synced_byo_keys: 49, synced_standard_ai: 59, synced_unlimited_ai: 99,
  solo_byo_keys: 49, solo_standard_ai: 79, solo_unlimited_ai: 149,
  skilled_course: 59,
};
const plans = PLAN_CATALOGUE.plans;

test('the catalogue holds exactly the owner plans, at the owner prices, in AUD with GST included', () => {
  assert.deepEqual(Object.keys(plans).sort(), Object.keys(OWNER_PRICES).sort());
  for (const [id, dollars] of Object.entries(OWNER_PRICES)) {
    const offer = plans[id].offer;
    assert.equal(offer.amountCents, dollars * 100, id);
    assert.equal(offer.currency, 'AUD', id);
    assert.equal(offer.gstIncluded, true, id);
    assert.equal(offer.interval, id === 'skilled_course' ? 'course' : 'month', id);
    assert.ok(offer.included.length > 0 && offer.description.length > 0 && offer.displayName.length > 0, id);
  }
  assert.deepEqual(Object.keys(PLAN_CATALOGUE.addOns), [], 'no add-ons were decided');
  assert.ok(!Object.keys(plans).some(id => id.startsWith('example_')), 'no placeholder plan is left');
});

test('every grant is a feature the application registry declares', () => {
  for (const [id, plan] of Object.entries(plans)) {
    for (const [app, features] of Object.entries(plan.products)) {
      for (const f of features) assert.ok(knownFeatures(app).has(f), `${id} ${app} ${f}`);
    }
  }
});

test('only Front Desk plans grant nothing and say why; every app plan grants its own application', () => {
  const app = { sorted: 'field', supercharged: 'desk', skilled: 'academy', scheduled: 'scheduled', synced: 'synced', solo: 'solo' };
  for (const [id, plan] of Object.entries(plans)) {
    const pending = /^frontdesk_/.test(id);
    assert.equal(Object.keys(plan.products).length === 0, pending, id);
    assert.equal(typeof plan.offer.pendingGrants === 'string', pending, id);
    assert.deepEqual([...coveredApplications(PLAN_CATALOGUE, id, [])], pending ? [] : [app[plan.offer.product]], id);
  }
});

test('Scheduled, Synced and Solo plans grant session:open and session:continue plus the keys their registry entry declares', () => {
  for (const suffix of ['byo_keys', 'standard_ai', 'unlimited_ai']) {
    assert.deepEqual([...resolveGrants(PLAN_CATALOGUE, `scheduled_${suffix}`, [])], [['scheduled', ['bookings:read', 'session:continue', 'session:open']]]);
    assert.deepEqual([...resolveGrants(PLAN_CATALOGUE, `synced_${suffix}`, [])], [['synced', ['session:continue', 'session:open']]]);
    assert.deepEqual([...resolveGrants(PLAN_CATALOGUE, `solo_${suffix}`, [])], [['solo', ['session:continue', 'session:open']]]);
  }
  // A key the registry does not declare for the application is still refused.
  assert.throws(() => validateCatalogue({ plans: { x: { products: { synced: ['bookings:read'] } } }, addOns: {} }), /not declared for product "synced"/);
  assert.throws(() => validateCatalogue({ plans: { x: { products: { scheduled: ['jobs:read'] } } }, addOns: {} }), /not declared for product "scheduled"/);
  assert.throws(() => validateCatalogue({ plans: { x: { products: { frontdesk: ['session:open'] } } }, addOns: {} }), /unknown product "frontdesk"/);
});

test('the three AI options carry the owner Smart Task allowances; the fair-use scope is one named setting', () => {
  assert.equal(STANDARD_AI_SMART_TASKS_PER_DAY, 200);
  assert.equal(UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH, 150000);
  assert.equal(UNLIMITED_AI_FAIR_USE_SCOPE, 'per_app', 'counted per app until the owner decides otherwise');
  for (const app of ['scheduled', 'supercharged', 'sorted', 'synced', 'solo']) {
    assert.deepEqual(smartTaskAllowance(PLAN_CATALOGUE, `${app}_byo_keys`), { kind: 'own_keys' });
    assert.deepEqual(smartTaskAllowance(PLAN_CATALOGUE, `${app}_standard_ai`), { kind: 'daily_limit', perDay: 200, scope: 'per_app' });
    assert.deepEqual(smartTaskAllowance(PLAN_CATALOGUE, `${app}_unlimited_ai`), { kind: 'monthly_fair_use', perMonth: 150000, scope: UNLIMITED_AI_FAIR_USE_SCOPE });
    assert.equal(plans[`${app}_byo_keys`].offer.aiOption, 'own_keys');
  }
  assert.equal(smartTaskAllowance(PLAN_CATALOGUE, 'frontdesk_assistant_light'), null);
  assert.equal(smartTaskAllowance(PLAN_CATALOGUE, 'skilled_course'), null);
  assert.throws(() => smartTaskAllowance(PLAN_CATALOGUE, 'nope'), CatalogueError);
});

test('Front Desk plans name the site plan level they stand for; other plans name none', () => {
  for (const usage of ['light', 'standard', 'heavy']) {
    assert.equal(frontDeskPlanLevel(PLAN_CATALOGUE, `frontdesk_assistant_${usage}`), 'assistant');
    assert.equal(frontDeskPlanLevel(PLAN_CATALOGUE, `frontdesk_agent_team_${usage}`), 'agent_team');
    assert.equal(plans[`frontdesk_agent_team_${usage}`].offer.frontDesk.usage, usage);
  }
  assert.ok(plans.frontdesk_assistant_light.offer.notIncluded.includes('Text messages'));
  assert.equal(frontDeskPlanLevel(PLAN_CATALOGUE, 'sorted_standard_ai'), null);
  assert.throws(() => frontDeskPlanLevel(PLAN_CATALOGUE, 'nope'), CatalogueError);
});

test('a Front Desk subscription maps to the site plan level, and back to free when access ends', () => {
  const plan = 'frontdesk_agent_team_standard';
  const at = '2027-01-01T00:00:00.000Z';
  const level = (snapshot) => frontDeskPlanLevelForSnapshot({ planId: plan, addOnIds: [], ...snapshot }, PLAN_CATALOGUE);
  assert.deepEqual(level({ state: 'trial', trialEndsAt: at }), { planLevel: 'agent_team', until: at });
  assert.deepEqual(level({ state: 'active', periodEndsAt: at }), { planLevel: 'agent_team', until: at });
  assert.deepEqual(level({ state: 'grace', graceEndsAt: at }), { planLevel: 'agent_team', until: at });
  assert.deepEqual(level({ state: 'cancelled', accessEndsAt: at }), { planLevel: 'agent_team', until: at });
  assert.deepEqual(level({ state: 'cancelled' }), { planLevel: 'free', until: null });
  assert.deepEqual(level({ state: 'refunded' }), { planLevel: 'free', until: null });
  assert.deepEqual(level({ state: 'expired' }), { planLevel: 'free', until: null });
  assert.throws(() => level({ state: 'active' }), SubscriptionMappingError, 'an active snapshot needs its period end');
  assert.throws(() => frontDeskPlanLevelForSnapshot({ state: 'active', planId: 'sorted_standard_ai', addOnIds: [], periodEndsAt: at }, PLAN_CATALOGUE), SubscriptionMappingError);
});

test('the entitlement map lists, for each mapped key, exactly the plans that grant it, and names every pending plan', () => {
  const map = JSON.parse(readFileSync(new URL('../product-entitlement-map.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(JSON.stringify(map), /example_|placeholderPlans/);
  for (const product of ['scheduled', 'synced', 'solo']) {
    assert.equal(map.products[product].status, undefined, product);
    assert.equal(map.products[product].applicationId, product);
    for (const [key, entry] of Object.entries(map.products[product].keys)) {
      if (entry.status !== 'mapped') continue;
      const granting = Object.keys(plans).filter(id => (plans[id].products[product] ?? []).includes(key)).sort();
      assert.deepEqual([...entry.plans].sort(), granting, `${product} ${key}`);
      assert.ok(granting.length >= 3, `${product} ${key}`);
    }
  }
  for (const product of ['frontdesk']) {
    assert.equal(map.products[product].status, 'pending', product);
    const ids = Object.keys(plans).filter(id => id.startsWith(`${product}_`));
    assert.ok(ids.length >= 3, product);
    for (const id of ids) assert.ok(map.products[product].ownerDecision.includes(id.replace(/_(light|standard|heavy)$/, '_')), `${product} names ${id}`);
  }
});

test('the docs and the env template name every plan: GO_LIVE step 10 and SUBSCRIPTIONS with its price', () => {
  const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
  const goLive = read('deploy/GO_LIVE.md');
  const step10 = goLive.slice(goLive.indexOf('## Step 10'));
  const subscriptions = read('docs/SUBSCRIPTIONS.md');
  for (const [id, dollars] of Object.entries(OWNER_PRICES)) {
    assert.match(step10, new RegExp(`\\| \`${id}\` \\| ${dollars}( per course)? \\|`), `GO_LIVE step 10 lists ${id} at A$${dollars}`);
    assert.match(subscriptions, new RegExp(`\`${id}\`(?: \\| [^|]+ \\||,? A\\$)? ?${dollars}\\b`), `SUBSCRIPTIONS lists ${id} at A$${dollars}`);
  }
  assert.match(subscriptions, /owner decision 2026-12-13/i);
  const line = read('deploy/env.example').match(/^# TITAN_PAYPAL_PLAN_MAP=(.*)$/m)[1];
  const map = JSON.parse(line);
  assert.deepEqual(Object.values(map).sort(), Object.keys(OWNER_PRICES).sort(), 'one placeholder per plan');
  assert.ok(Object.keys(map).every(k => /^P-REPLACE_[A-Z_]+$/.test(k)), 'every PayPal id is a REPLACE placeholder');
});

// Validation of offers: every problem is refused, and listed.

const sortedOffer = () => structuredClone(plans.sorted_standard_ai.offer);
const one = (entry, options) => validateCatalogue({ plans: { p: entry }, addOns: {} }, options);
const refused = (entry, pattern, options) => assert.throws(() => one(entry, options), (e) => e instanceof CatalogueError && pattern.test(e.message));

test('a well-formed offer validates and is frozen', () => {
  const c = one({ products: { field: ['session:open'] }, offer: sortedOffer() });
  assert.ok(Object.isFrozen(c.plans.p.offer) && Object.isFrozen(c.plans.p.offer.included) && Object.isFrozen(c.plans.p.offer.smartTasks));
});

test('offer problems are refused', () => {
  const grant = { field: ['session:open'] };
  refused({ products: grant, offer: { ...sortedOffer(), amountCents: 0 } }, /amountCents/);
  refused({ products: grant, offer: { ...sortedOffer(), amountCents: 59.5 } }, /amountCents/);
  refused({ products: grant, offer: { ...sortedOffer(), currency: 'USD' } }, /currency must be AUD/);
  refused({ products: grant, offer: { ...sortedOffer(), gstIncluded: false } }, /gstIncluded/);
  refused({ products: grant, offer: { ...sortedOffer(), interval: 'year' } }, /interval/);
  refused({ products: grant, offer: { ...sortedOffer(), product: 'desk' } }, /offer product/);
  refused({ products: grant, offer: { ...sortedOffer(), included: [] } }, /included must list/);
  refused({ products: grant, offer: { ...sortedOffer(), priceId: 'P-1' } }, /"priceId" is not known/);
  refused({ products: grant, offer: { ...sortedOffer(), aiOption: 'unlimited_ai' } }, /does not match AI option/);
  refused({ products: grant, offer: { ...sortedOffer(), smartTasks: { kind: 'daily_limit', perDay: 500, scope: 'per_app' } } }, /200 Smart Tasks a day/);
  refused({ products: grant, offer: { ...sortedOffer(), aiOption: 'unlimited_ai', smartTasks: { kind: 'monthly_fair_use', perMonth: 1, scope: 'per_app' } } }, /fair use of 150000/);
  refused({ products: grant, offer: { ...sortedOffer(), smartTasks: null } }, /must declare its Smart Task allowance/);
  refused({ products: grant, offer: { ...sortedOffer(), smartTasks: { kind: 'daily_limit', perDay: 200, scope: 'per_app', burst: 50 } } }, /exactly kind, its number and scope/);
  refused({ products: grant, offer: { ...sortedOffer(), aiOption: 'own_keys', smartTasks: { kind: 'own_keys', perDay: 10 } } }, /own_keys allowance has no limit/);
  refused({ products: grant, offer: { ...sortedOffer(), frontDesk: { planLevel: 'assistant', usage: 'light' } } }, /only a Front Desk plan/);
  refused({ products: grant, offer: 'cheap' }, /offer must be an object/);
});

test('an empty grant needs pendingGrants, and pendingGrants is refused beside a grant', () => {
  refused({ products: {}, offer: sortedOffer() }, /must grant at least one product/);
  refused({ products: { field: ['session:open'] }, offer: { ...sortedOffer(), pendingGrants: 'later' } }, /pendingGrants is only for a plan that grants no product/);
  const c = one({ products: {}, offer: { ...sortedOffer(), pendingGrants: 'no application id yet' } });
  assert.deepEqual([...coveredApplications(c, 'p', [])], []);
});

test('a Front Desk plan must name its level and usage, and has no AI option', () => {
  const fd = () => structuredClone(plans.frontdesk_assistant_light.offer);
  refused({ products: {}, offer: { ...fd(), frontDesk: undefined } }, /must declare frontDesk/);
  refused({ products: {}, offer: { ...fd(), frontDesk: { planLevel: 'free', usage: 'light' } } }, /must declare frontDesk/);
  refused({ products: {}, offer: { ...fd(), frontDesk: { planLevel: 'assistant', usage: 'huge' } } }, /must declare frontDesk/);
  refused({ products: {}, offer: { ...fd(), aiOption: 'own_keys', smartTasks: { kind: 'own_keys' } } }, /has no AI option/);
});

test('the declared catalogue requires an offer on every plan; add-ons carry none', () => {
  refused({ products: { field: ['session:open'] } }, /offer is required/, { requireOffers: true });
  assert.doesNotThrow(() => one({ products: { field: ['session:open'] } }), 'test catalogues may omit offers');
  assert.throws(() => validateCatalogue({ plans: { p: { products: { field: ['session:open'] } } }, addOns: { a: { products: { desk: ['session:open'] }, offer: sortedOffer() } } }), /add-ons carry no offer/);
});
