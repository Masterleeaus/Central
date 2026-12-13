// Launcher access matrix for issue #44: signed-out view, every entitlement combination for a signed-in user,
// and a check that no link on the page carries the session token or organisation id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOW, DENY, SESSION, CENTRAL, fakeCentral, startLauncher, testConfig } from './helpers.mjs';

const SWITCH_URL = `${CENTRAL}/organisations/select`;
const PRODUCTS = [
  { legacy: 'field', name: 'Sorted', url: 'https://sorted.example.test/' },
  { legacy: 'desk', name: 'Supercharged', url: 'https://supercharged.example.test/' },
  { legacy: 'academy', name: 'LMS', url: 'https://lms.example.test/' },
];

async function fetchPage(origin, { cookie } = {}) {
  const res = await fetch(`${origin}/`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  return { status: res.status, text: await res.text() };
}

/** Every href="..." value on the page, decoded for comparison. */
const allHrefs = (html) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replaceAll('&amp;', '&'));
const productLinkNames = (html) => [...html.matchAll(/<a class="button" href="[^"]+">Open ([^<]+)<\/a>/g)].map((m) => m[1]);

test('signed out: the page offers only the sign-in action, with no product names, status or company switch', async () => {
  const config = testConfig({ organisationSwitch: { url: SWITCH_URL } });
  const central = fakeCentral({});
  const launcher = await startLauncher({ config, resolveSession: async () => null, fetchImpl: central.fetchImpl });
  try {
    const { status, text } = await fetchPage(launcher.origin);
    assert.equal(status, 200);
    assert.ok(text.includes(`href="${CENTRAL}/auth/titan/desk/start"`), 'sign-in link present');
    for (const product of PRODUCTS) {
      assert.equal(text.includes(product.name), false, `${product.name} is not named when signed out`);
      assert.equal(text.includes(product.url), false, `${product.name} destination is not linked when signed out`);
    }
    assert.equal(text.includes('Switch company'), false, 'no company switch when signed out');
    assert.equal(text.includes('Active company'), false, 'no company section when signed out');
    assert.equal(central.calls.length, 0, 'Central is not asked about products when signed out');
  } finally {
    await launcher.close();
  }
});

test('signed in: for every entitlement combination, exactly the allowed products are linked', async () => {
  const combos = [[false, false, false], [true, false, false], [false, true, false], [false, false, true],
    [true, true, false], [true, false, true], [false, true, true], [true, true, true]];
  for (const allowed of combos) {
    const decisions = Object.fromEntries(PRODUCTS.map((p, i) => [p.legacy, allowed[i] ? ALLOW : DENY]));
    const central = fakeCentral(decisions);
    const launcher = await startLauncher({ config: testConfig(), resolveSession: async () => SESSION, fetchImpl: central.fetchImpl });
    try {
      const { text } = await fetchPage(launcher.origin);
      const expected = PRODUCTS.filter((_, i) => allowed[i]).map((p) => p.name);
      assert.deepEqual(productLinkNames(text), expected, `links for allowed=${JSON.stringify(allowed)}`);
      const linkedHrefs = allHrefs(text).filter((h) => h.startsWith('https://') && h.includes('example.test'));
      assert.deepEqual(linkedHrefs, PRODUCTS.filter((_, i) => allowed[i]).map((p) => p.url), 'no other product destination is linked');
      assert.equal(central.calls.length, PRODUCTS.length, 'each product is checked on the server');
    } finally {
      await launcher.close();
    }
  }
});

test('signed in: every link on the page is a known destination, and none carries the token or organisation id', async () => {
  const central = fakeCentral({ field: ALLOW, desk: ALLOW, academy: ALLOW });
  const config = testConfig({ organisationSwitch: { url: SWITCH_URL } });
  const launcher = await startLauncher({ config, resolveSession: async () => SESSION, fetchImpl: central.fetchImpl });
  try {
    const { text } = await fetchPage(launcher.origin);
    const allowedHrefs = new Set([...PRODUCTS.map((p) => p.url), SWITCH_URL, '/assets/launcher.css', '#main']);
    const hrefs = allHrefs(text);
    assert.ok(hrefs.length > 0);
    for (const href of hrefs) {
      assert.ok(allowedHrefs.has(href), `unexpected link target ${href}`);
      assert.equal(href.includes(SESSION.accessToken), false, 'no token in a link');
      assert.equal(href.includes(SESSION.organisationId), false, 'no organisation id in a link');
    }
    assert.equal(text.includes(SESSION.accessToken), false, 'no token anywhere on the page');
    assert.equal(text.includes(SESSION.organisationId), false, 'no organisation id anywhere on the page');
  } finally {
    await launcher.close();
  }
});
