/** In-memory stand-in for the Logto Management API routes the provisioning tool uses. */
let counter = 0;
const newId = prefix => `${prefix}${String(++counter).padStart(10, '0')}`;

export function createFakeLogto({ origin = 'https://auth.example.test', omitSecretOnCreate = false } = {}) {
  const state = { applications: [], resources: [], scopes: [], roles: [], roleScopes: new Map(), appRoles: new Map(), calls: [], tokenRequests: 0 };
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const page = (items, url) => {
    const p = Number(url.searchParams.get('page') ?? 1); const size = Number(url.searchParams.get('page_size') ?? 20);
    return items.slice((p - 1) * size, p * size);
  };
  async function fetcher(input, init = {}) {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    if (url.origin !== origin) throw new Error('unexpected origin');
    if (url.pathname === '/oidc/token') {
      state.tokenRequests++;
      const form = new URLSearchParams(init.body);
      if (form.get('grant_type') !== 'client_credentials' || !form.get('resource')) return json(400, { error: 'invalid_request' });
      return json(200, { access_token: 'management-token-value', token_type: 'Bearer', expires_in: 3600 });
    }
    if (init.headers?.authorization !== 'Bearer management-token-value') return json(401, { message: 'unauthorized' });
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push(`${method} ${url.pathname}`);
    const parts = url.pathname.split('/').filter(Boolean); // api, collection, id?, sub?
    const [, col, id, sub] = parts;
    if (col === 'applications' && !id) {
      if (method === 'GET') return json(200, page(state.applications, url));
      const app = { id: newId('app'), ...body, oidcClientMetadata: body.oidcClientMetadata ?? { redirectUris: [], postLogoutRedirectUris: [] } };
      state.applications.push(app);
      return json(200, { ...app, ...(omitSecretOnCreate ? {} : { secret: `secret-for-${app.id}` }) });
    }
    if (col === 'applications' && id && !sub && method === 'PATCH') {
      const app = state.applications.find(a => a.id === id);
      if (!app) return json(404);
      Object.assign(app, body);
      return json(200, app);
    }
    if (col === 'applications' && sub === 'secrets') return json(201, { name: body.name, value: `extra-secret-for-${id}` });
    if (col === 'applications' && sub === 'roles') {
      const set = state.appRoles.get(id) ?? new Set(); state.appRoles.set(id, set);
      if (method === 'GET') return json(200, page(state.roles.filter(r => set.has(r.id)), url));
      body.roleIds.forEach(r => set.add(r)); return json(201);
    }
    if (col === 'resources' && !id) {
      if (method === 'GET') return json(200, page(state.resources, url));
      if (state.resources.some(r => r.indicator === body.indicator)) return json(422, { code: 'resource.indicator_exists' });
      const r = { id: newId('res'), ...body }; state.resources.push(r); return json(201, r);
    }
    if (col === 'resources' && sub === 'scopes') {
      if (method === 'GET') return json(200, page(state.scopes.filter(s => s.resourceId === id), url));
      const s = { id: newId('scp'), resourceId: id, ...body }; state.scopes.push(s); return json(201, s);
    }
    if (col === 'roles' && !id) {
      if (method === 'GET') return json(200, page(state.roles, url));
      const r = { id: newId('rol'), ...body }; state.roles.push(r); return json(201, r);
    }
    if (col === 'roles' && sub === 'scopes') {
      const set = state.roleScopes.get(id) ?? new Set(); state.roleScopes.set(id, set);
      if (method === 'GET') return json(200, page(state.scopes.filter(s => set.has(s.id)), url));
      body.scopeIds.forEach(s => set.add(s)); return json(201);
    }
    return json(404);
  }
  return { state, fetcher, origin };
}
