/** Logto Management API calls for the Central admin page (issue #34): find or create a person by email, add them to
 * the company's Logto organisation, ask Logto to send the invitation email, and read display names.
 *
 * Routes follow Logto v1.x (pinned upstream v1.45.0, deploy/logto-upstream.pin.json):
 *   GET    /api/users?search.primaryEmail=..&mode.primaryEmail=exact&isCaseSensitive=false
 *   POST   /api/users                                   { primaryEmail }
 *   DELETE /api/users/:id                               (only to undo a user created by the same failed invite)
 *   GET    /api/users/:id                               display name and email for the people list
 *   GET    /api/users/:id/organizations
 *   POST   /api/organizations/:id/users                 { userIds }
 *   DELETE /api/organizations/:id/users/:userId         (only to undo a membership added by the same failed invite)
 *   POST   /api/organization-invitations                { invitee, organizationId, inviterId, expiresAt, messagePayload }
 * Logto sends the invitation email itself, through its email connector with the OrganizationInvitation template.
 * Without an email connector Logto answers an error and the invite stops (see deploy/GO_LIVE.md).
 *
 * The access token comes from the server's machine-to-machine supplier, never from a browser. Errors carry the
 * method, the route shape and the HTTP status only: an email address or a response body is never put in a message.
 */
export class LogtoPeopleError extends Error {
  constructor(message, status) { super(message); this.name = 'LogtoPeopleError'; this.status = status; }
}

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const id = value => { if (typeof value !== 'string' || !ID.test(value)) throw new LogtoPeopleError('Logto returned an invalid id'); return value; };
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_USER_ORGANISATIONS = 1000;
const text = (value, max) => (typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined);

export function createLogtoPeopleClient({ origin, accessToken, fetcher = fetch, timeoutMs = 5000 } = {}) {
  let base;
  try { base = new URL(origin); } catch { throw new TypeError('Logto management origin required'); }
  if (base.protocol !== 'https:' || base.pathname !== '/' || base.search || base.hash || base.username || base.password) throw new TypeError('Logto management origin must be an HTTPS origin');
  if (typeof accessToken !== 'function' || typeof fetcher !== 'function') throw new TypeError('Logto access token supplier required');
  const root = base.origin;

  async function request(method, path, shape, body) {
    const token = await accessToken();
    if (typeof token !== 'string' || token.length < 12 || token.length > 16384 || /[\r\n]/.test(token)) throw new LogtoPeopleError('invalid management credential');
    let response;
    try {
      response = await fetcher(`${root}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch { throw new LogtoPeopleError(`${method} ${shape}: Logto could not be reached`); }
    if (!response.ok) throw new LogtoPeopleError(`${method} ${shape}: Logto answered ${response.status}`, response.status);
    if (response.status === 204) return null;
    const raw = await response.text();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { throw new LogtoPeopleError(`${method} ${shape}: invalid JSON from Logto`); }
  }

  return Object.freeze({
    /** The one Logto user whose primary email is this address (compared case-insensitively), or null. More than one fails closed. */
    async findUserByEmail(email) {
      const query = new URLSearchParams({ 'search.primaryEmail': email, 'mode.primaryEmail': 'exact', isCaseSensitive: 'false', page: '1', page_size: '5' });
      const list = await request('GET', `/users?${query}`, '/users?search');
      if (!Array.isArray(list) || list.length > 5) throw new LogtoPeopleError('GET /users?search: expected a short list');
      const matches = list.filter(u => obj(u) && typeof u.primaryEmail === 'string' && u.primaryEmail.toLowerCase() === email);
      if (matches.length > 1) throw new LogtoPeopleError('GET /users?search: more than one user has this email');
      return matches.length === 1 ? { id: id(matches[0].id) } : null;
    },
    /** Creates a user with only a primary email: no password is set here. The person signs in with Logto. */
    async createUser(email) {
      const user = await request('POST', '/users', '/users', { primaryEmail: email });
      return id(user?.id);
    },
    async deleteUser(userId) { await request('DELETE', `/users/${encodeURIComponent(id(userId))}`, '/users/:id'); },
    async isOrganisationMember(userId, organisationId) {
      const list = await request('GET', `/users/${encodeURIComponent(id(userId))}/organizations`, '/users/:id/organizations');
      if (!Array.isArray(list) || list.length > MAX_USER_ORGANISATIONS || !list.every(o => obj(o) && typeof o.id === 'string')) throw new LogtoPeopleError('GET /users/:id/organizations: invalid response');
      return list.some(o => o.id === organisationId);
    },
    async addOrganisationMember(organisationId, userId) {
      await request('POST', `/organizations/${encodeURIComponent(id(organisationId))}/users`, '/organizations/:id/users', { userIds: [id(userId)] });
    },
    async removeOrganisationMember(organisationId, userId) {
      await request('DELETE', `/organizations/${encodeURIComponent(id(organisationId))}/users/${encodeURIComponent(id(userId))}`, '/organizations/:id/users/:userId');
    },
    /** Logto records the invitation and sends the email through its email connector. Returns the invitation id. */
    async createInvitation({ organisationId, email, inviterId, link, expiresAt }) {
      const invitation = await request('POST', '/organization-invitations', '/organization-invitations', {
        invitee: email, organizationId: id(organisationId), inviterId: id(inviterId), expiresAt, messagePayload: { link },
      });
      return id(invitation?.id);
    },
    /** Display name and primary email for the people list. Either may be missing. */
    async describeUser(userId) {
      const user = await request('GET', `/users/${encodeURIComponent(id(userId))}`, '/users/:id');
      if (!obj(user) || user.id !== userId) throw new LogtoPeopleError('GET /users/:id: invalid response');
      return { name: text(user.name, 160) ?? text(user.username, 160), email: text(user.primaryEmail, 254) };
    },
  });
}
