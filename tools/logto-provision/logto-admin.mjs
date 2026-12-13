/** Minimal Logto Management API client for the provisioning tool.
 *
 * Routes follow Logto v1.x (pinned upstream v1.45.0, deploy/logto-upstream.pin.json):
 *   /api/applications, /api/applications/:id/roles, /api/applications/:id/secrets,
 *   /api/resources, /api/resources/:id/scopes, /api/roles, /api/roles/:id/scopes.
 *
 * Error messages carry the method, the route shape and the HTTP status only. Response bodies are never
 * echoed, because an application response can hold a client secret.
 */
export class LogtoAdminError extends Error {
  constructor(message, status) { super(message); this.name = 'LogtoAdminError'; this.status = status; }
}

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const ID = /^[A-Za-z0-9_-]{1,256}$/;

export class LogtoAdmin {
  constructor({ origin, accessToken, fetcher = fetch, timeoutMs = 10000 }) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) throw new LogtoAdminError('management origin must be HTTPS');
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new LogtoAdminError('management origin must be an origin with no path');
    if (typeof accessToken !== 'function') throw new LogtoAdminError('access token supplier required');
    this.origin = url.origin; this.accessToken = accessToken; this.fetcher = fetcher; this.timeoutMs = timeoutMs;
  }

  async request(method, path, body) {
    const shape = path.replace(/\?.*$/, '').split('/')
      .map((seg, i, all) => (i > 0 && ['applications', 'resources', 'roles'].includes(all[i - 1]) ? ':id' : seg)).join('/');
    const token = await this.accessToken();
    let response;
    try {
      response = await this.fetcher(`${this.origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new LogtoAdminError(`${method} ${shape}: Logto could not be reached`);
    }
    if (!response.ok) throw new LogtoAdminError(`${method} ${shape}: Logto answered ${response.status}`, response.status);
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new LogtoAdminError(`${method} ${shape}: invalid JSON from Logto`); }
  }

  async listAll(path) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await this.request('GET', `${path}${sep}page=${page}&page_size=${PAGE_SIZE}`);
      if (!Array.isArray(items)) throw new LogtoAdminError(`GET ${path}: expected a list`);
      out.push(...items);
      if (items.length < PAGE_SIZE) return out;
    }
    throw new LogtoAdminError(`GET ${path}: more than ${MAX_PAGES * PAGE_SIZE} items`);
  }

  static id(value) {
    if (typeof value !== 'string' || !ID.test(value)) throw new LogtoAdminError('Logto returned an invalid id');
    return value;
  }

  listApplications() { return this.listAll('/api/applications'); }
  createApplication(body) { return this.request('POST', '/api/applications', body); }
  updateApplication(id, body) { return this.request('PATCH', `/api/applications/${LogtoAdmin.id(id)}`, body); }
  async createApplicationSecret(id) {
    const result = await this.request('POST', `/api/applications/${LogtoAdmin.id(id)}/secrets`, { name: `titan-provision-${Date.now()}` });
    return typeof result?.value === 'string' ? result.value : undefined;
  }
  listApplicationRoles(id) { return this.listAll(`/api/applications/${LogtoAdmin.id(id)}/roles`); }
  assignApplicationRoles(id, roleIds) { return this.request('POST', `/api/applications/${LogtoAdmin.id(id)}/roles`, { roleIds }); }

  listResources() { return this.listAll('/api/resources'); }
  createResource(body) { return this.request('POST', '/api/resources', body); }
  listScopes(resourceId) { return this.listAll(`/api/resources/${LogtoAdmin.id(resourceId)}/scopes`); }
  createScope(resourceId, body) { return this.request('POST', `/api/resources/${LogtoAdmin.id(resourceId)}/scopes`, body); }

  listRoles() { return this.listAll('/api/roles'); }
  createRole(body) { return this.request('POST', '/api/roles', body); }
  listRoleScopes(roleId) { return this.listAll(`/api/roles/${LogtoAdmin.id(roleId)}/scopes`); }
  addRoleScopes(roleId, scopeIds) { return this.request('POST', `/api/roles/${LogtoAdmin.id(roleId)}/scopes`, { scopeIds }); }
}
