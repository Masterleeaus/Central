import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCentralHandler } from '../src/app.mjs';

// Issue #141: Central is the only sign-in that creates a session. These checks read the source and the mounted
// handler, so a new session-issuing path or a new local-login route fails CI until it is reviewed.
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sourceFiles(dir = SRC) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : name.endsWith('.mjs') ? [path] : [];
  });
}
const read = (path) => readFileSync(path, 'utf8');
const relSrc = (path) => relative(SRC, path).split('\\').join('/');

test('only the reviewed Central OIDC and selection modules create a session', () => {
  const issuing = sourceFiles()
    .filter((file) => /\bsessions\.issue\(|\bestablishSession\(\{/.test(read(file)))
    .map(relSrc)
    .sort();
  assert.deepEqual(issuing, [
    'central-oidc-browser.mjs',   // Central OIDC callback
    'central-selection-http.mjs', // Central company selection after the OIDC callback
    'oidc-http-adapter.mjs',      // product adapter: establishSession is injected, not built here
    'product-selection-http.mjs', // product adapter: establishSession is injected, not built here
  ]);
});

test('no product-native OIDC adapter is reachable from the mounted server', () => {
  const adapterImporters = sourceFiles()
    .filter((file) => /from\s+['"]\.\/(oidc-http-adapter|product-selection-http)\.mjs['"]/.test(read(file)))
    .map(relSrc)
    .sort();
  assert.deepEqual(adapterImporters, ['product-oidc-selection-service.mjs']);
  const serviceImporters = sourceFiles()
    .filter((file) => /product-oidc-selection-service\.mjs['"]/.test(read(file)))
    .map(relSrc);
  // Only the unmounted Supercharged session adapter (issue #25, central-12) may import the product OIDC service.
  // The mounted server must not reference it.
  assert.deepEqual(serviceImporters, ['supercharged-session-adapter.mjs']);
  assert.ok(!read(join(SRC, 'server.mjs')).includes('supercharged-session-adapter'), 'server.mjs must not mount the Supercharged adapter');
});

test('the mounted sign-in chain is Central OIDC only', () => {
  const server = read(join(SRC, 'server.mjs'));
  const router = read(join(SRC, 'central-browser-router.mjs'));
  const signIn = read(join(SRC, 'central-sign-in-service.mjs'));
  assert.match(server, /createCentralBrowserRouter/);
  assert.match(router, /createCentralSignInService/);
  assert.match(signIn, /createCentralOidcBrowserHandler/);
  assert.match(read(join(SRC, 'central-oidc-browser.mjs')), /pathname==='\/auth\/central\/(start|callback)'|pathname==='\/auth\/central\/select'/);
});

test('local password-login style paths are not served by Central', async () => {
  const pool = { query: async () => ({ rows: [] }) };
  const central = createCentralHandler({
    pool,
    verifyToken: async () => { throw new Error('unused'); },
    issuer: 'https://issuer.example.test',
    audiences: { field: 'aud-field', desk: 'aud-desk', academy: 'aud-academy' },
  });
  const legacyPaths = ['/login', '/auth/login', '/v1/auth/login', '/v1/login', '/register', '/auth/local', '/auth/password', '/auth/password/reset'];
  for (const method of ['GET', 'POST']) {
    for (const path of legacyPaths) {
      const res = { status: null, headers: null, body: '', headersSent: false };
      res.writeHead = (status, headers) => { res.status = status; res.headers = headers; res.headersSent = true; };
      res.end = (body = '') => { res.body = body; };
      await central({ url: path, method, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
      assert.equal(res.status, 404, `${method} ${path} must not be a Central sign-in route`);
    }
  }
});
