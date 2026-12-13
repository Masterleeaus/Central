/** Company administration behind the Central admin page (issue #34, owner decision 2026-12-13).
 *
 * Reads: one company's people, their roles and states, and which apps each can use. Every read is audited first
 * (organisation.access.read), the same recorder as GET /v1/admin/organisations/{id}/access.
 * Changes: role, suspend and remove are membership_update commands on the existing tenant provisioning path
 * (TrustedProvisioningService + CentralProvisioner with createTenantAdministrationAuthorizer). So the delegation rule,
 * the organisation scope, the expected revision, the audit row, the activity event and the session revocation all apply
 * exactly as on POST /v1/admin/tenant/provision. There is no second mutation path.
 * Invites: Logto creates the person (if new), adds them to the company's Logto organisation and sends the invitation
 * email. Only then does Central record the identity (if new) and a membership with state 'invited', through the same
 * provisioning service. A Logto failure undoes what this invite added in Logto and records nothing in Central.
 * Acceptance: at the person's first Central sign-in, each invited membership becomes active through the same service,
 * with a policy that allows only that one change on the signed-in person's own invited row.
 *
 * Email addresses are validated strictly and never logged. Logs carry error classes and codes only.
 */
import {createHash} from 'node:crypto';
import {
  CentralProvisioner, TrustedProvisioningService, ProvisioningForbiddenError, LogtoAuthorityError,
  createTenantAdministratorCheck, createTenantAdministrationAuthorizer, createPostgresTenantAdministrationStore,
  createPostgresCanonicalResolver, canDelegateRole, ROLE_RANK, readOrganisationAccess, withCentralReadSnapshot,
} from '../../../packages/control-plane/dist/index.js';

export const ADMIN_ROLES = Object.freeze(['owner', 'admin', 'manager', 'member', 'learner']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT = /^[A-Za-z0-9_-]{1,256}$/;
const APP_NAMES = Object.freeze({ field: 'Sorted', desk: 'Supercharged', academy: 'LMS', scheduled: 'Scheduled' });
const MAX_PEOPLE = 200;
const NAME_CONCURRENCY = 8;
const INVITE_REFERENCE = 'central-admin-page:invite';
const CHANGE_REFERENCE = 'central-admin-page:membership';
const ACCEPT_REFERENCE = 'central-sign-in:invite-accept';

/** A refusal or failure the page explains to the person. code is a fixed word; it never carries input. */
export class AdminActionError extends Error {
  constructor(code) { super(code); this.name = 'AdminActionError'; this.code = code; }
}

/** Strict email check for invites: plain ASCII addr-spec, no quotes, comments, IP literals or spaces.
 * Returns the address in lower case, or null. */
export function normaliseEmail(value) {
  if (typeof value !== 'string' || value.length < 6 || value.length > 254) return null;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return null;
  const local = value.slice(0, at), domain = value.slice(at + 1);
  if (local.length > 64 || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return null;
  const labels = domain.split('.');
  if (domain.length > 253 || labels.length < 2) return null;
  if (!labels.every(l => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l))) return null;
  if (!/^[A-Za-z]{2,63}$/.test(labels.at(-1)) && !/^xn--[A-Za-z0-9-]{1,59}$/.test(labels.at(-1))) return null;
  return value.toLowerCase();
}

/** A stable UUID (version 4 layout) from its parts, so a resubmitted form maps to the same provisioning request. */
export function derivedUuid(...parts) {
  const h = createHash('sha256').update(parts.map(String).join('\n')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const live = expiry => !expiry || (Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) > Date.now());
const isRevisionConflict = e => typeof e?.message === 'string' && e.message.startsWith('revision conflict');

/** Default PostgreSQL reads. Tenant reads run through withTenantReadScope (titan_trusted_reader, one organisation). */
function postgresReads(pool) {
  return Object.freeze({
    organisation: organisationId => readOrganisationAccess(pool, organisationId),
    identityAndMemberships: (organisationId, logtoSubject) => withCentralReadSnapshot(pool, organisationId, async repo => {
      const identity = await repo.identityBySubject(logtoSubject);
      if (!identity) return { identity: undefined, memberships: [] };
      return { identity: { id: identity.id, status: identity.status }, memberships: await repo.memberships(identity.id, organisationId) };
    }),
    /** Every company, for the platform owner's picker. Organisations are global rows (no tenant data). */
    async listOrganisations() {
      const conn = await pool.connect(); let begun = false;
      try {
        await conn.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); begun = true;
        await conn.query('SET LOCAL ROLE titan_trusted_reader');
        await conn.query("SET LOCAL statement_timeout = '5000ms'");
        const r = await conn.query('SELECT id, logto_organisation_id, state FROM titan.organisations ORDER BY id LIMIT 501');
        await conn.query('COMMIT'); begun = false;
        return r.rows.map(row => ({ id: String(row.id), logtoOrganisationId: String(row.logto_organisation_id), state: String(row.state) }));
      } catch (e) { if (begun) { try { await conn.query('ROLLBACK'); } catch { /* keep original */ } } throw e; }
      finally { conn.release?.(); }
    },
    /** The signed-in person's own invited memberships (migration 0043), through the narrow discovery role. */
    async invitedMemberships(logtoSubject) {
      const conn = await pool.connect(); let begun = false;
      try {
        await conn.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'); begun = true;
        await conn.query('SET LOCAL ROLE titan_central_discovery');
        await conn.query("SET LOCAL statement_timeout = '5000ms'");
        const r = await conn.query('SELECT membership_id, organisation_id, revision FROM titan.central_invited_memberships($1)', [logtoSubject]);
        await conn.query('COMMIT'); begun = false;
        return r.rows.map(row => ({ membershipId: String(row.membership_id), organisationId: String(row.organisation_id), revision: Number(row.revision) }));
      } catch (e) { if (begun) { try { await conn.query('ROLLBACK'); } catch { /* keep original */ } } throw e; }
      finally { conn.release?.(); }
    },
  });
}

async function mapLimited(items, limit, task) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await task(items[i]); }
  }));
  return out;
}

/**
 * pool: Central database. verifier: LogtoManagementVerifier (reads). people: createLogtoPeopleClient (writes for invites).
 * administrativeRoleIds: TITAN_TENANT_ADMIN_ROLE_IDS. authoriseOperator: the operator check (platform owner).
 * auditRead(principal, organisationId) -> 'recorded' | 'not_found': required, every company read is audited first.
 * inviteLink: where the invitation email sends the person (Central's sign-in start).
 * provisionTenant: the existing tenant provisioning function; built here the same way when not given.
 * resolve, store, provisioner and reads are injectable for tests.
 */
export function createCentralAdminService({ pool, verifier, people, administrativeRoleIds, authoriseOperator, auditRead, inviteLink,
  provisionTenant, resolve, store, provisioner, reads, inviteDays = 7, clock = () => Date.now(), logger = () => {} } = {}) {
  if (typeof verifier?.assertMembership !== 'function' || typeof verifier?.assertAnyOrganisationRole !== 'function' || typeof verifier?.assertIdentity !== 'function')
    throw new TypeError('Logto management verifier required');
  if (typeof people?.createInvitation !== 'function' || typeof authoriseOperator !== 'function' || typeof auditRead !== 'function')
    throw new TypeError('Logto people client, operator check and read audit required');
  let link;
  try { link = new URL(inviteLink); } catch { throw new TypeError('invite link required'); }
  if (link.protocol !== 'https:' || link.username || link.password || link.hash) throw new TypeError('invite link must be HTTPS');
  if (!Number.isSafeInteger(inviteDays) || inviteDays < 1 || inviteDays > 30) throw new TypeError('invalid invite lifetime');
  if (!pool && !(resolve && store && provisioner && reads)) throw new TypeError('database pool required');
  const resolver = resolve ?? createPostgresCanonicalResolver(pool);
  const tenantStore = store ?? createPostgresTenantAdministrationStore(pool);
  const central = provisioner ?? new CentralProvisioner(pool);
  const data = reads ?? postgresReads(pool);
  const audit = (event, fields = {}) => { try { logger(event, fields); } catch { /* never alters the outcome */ } };
  const refuseLinks = async () => { throw new Error('link commands are not served on the admin page'); };
  const tenantAuthorize = createTenantAdministrationAuthorizer({ verifier, resolve: resolver, store: tenantStore, administrativeRoleIds });
  const isAdminOf = createTenantAdministratorCheck({ verifier, resolve: resolver, store: tenantStore, administrativeRoleIds });
  const tenantService = provisionTenant ?? ((actor, context, command) =>
    new TrustedProvisioningService(central, verifier, tenantAuthorize, resolver, refuseLinks).apply(actor, context, command));
  const trusted = subject => ({ logtoSubject: subject, operatorAuthorityVerified: true });

  async function describePeople(memberships) {
    if (typeof people.describeUser !== 'function') return memberships.map(() => ({}));
    return mapLimited(memberships, NAME_CONCURRENCY, async m => {
      try { return await people.describeUser(m.logtoSubject); }
      catch (e) { audit('central_admin_name_unavailable', { error_class: e?.name }); return {}; }
    });
  }

  /** One company, audited first. undefined when the company does not exist (nothing is read then). */
  async function readCompany(viewerSubject, organisationId) {
    if (!SUBJECT.test(viewerSubject ?? '') || !UUID.test(organisationId ?? '')) return undefined;
    if (await auditRead({ logtoSubject: viewerSubject }, organisationId) !== 'recorded') return undefined;
    const access = await data.organisation(organisationId);
    if (!access) return undefined;
    const apps = Object.keys(APP_NAMES).map(applicationId => {
      const grants = access.entitlements.filter(e => e.applicationId === applicationId && (e.state === 'active' || e.state === 'trialing'));
      return { applicationId, name: APP_NAMES[applicationId], available: grants.length === 1 && live(grants[0].expiresAt) };
    });
    const memberships = access.memberships.slice(0, MAX_PEOPLE);
    const names = await describePeople(memberships);
    const peopleView = memberships.map((m, i) => {
      const canUse = [], notLinked = [];
      for (const app of apps.filter(a => a.available)) {
        const linked = access.links.some(l => l.identityId === m.identityId && l.applicationId === app.applicationId && l.state === 'verified');
        if (m.state === 'active' && live(m.expiresAt) && linked) canUse.push(app.name); else notLinked.push(app.name);
      }
      return { membershipId: m.id, identityId: m.identityId, subject: m.logtoSubject, revision: m.revision, role: m.role, state: m.state,
        name: names[i]?.name, email: names[i]?.email, canUse, notLinked, self: m.logtoSubject === viewerSubject };
    });
    return { organisation: access.organisation, apps, people: peopleView, truncated: access.memberships.length > MAX_PEOPLE };
  }

  /** Role change, suspend or remove: one membership_update on the tenant provisioning path. */
  async function changeMember(actorSubject, { organisationId, membershipId, expectedRevision, role, state }, requestId) {
    if (!UUID.test(organisationId ?? '') || !UUID.test(membershipId ?? '') || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !UUID.test(requestId ?? ''))
      throw new AdminActionError('invalid_request');
    if (role !== undefined && !ADMIN_ROLES.includes(role)) throw new AdminActionError('invalid_role');
    if (state !== undefined && state !== 'suspended' && state !== 'revoked') throw new AdminActionError('invalid_request');
    const command = { kind: 'membership_update', id: membershipId, organisationId, expectedRevision, ...(role !== undefined ? { role } : {}), ...(state !== undefined ? { state } : {}) };
    try {
      const result = await tenantService(trusted(actorSubject), { actorSubject, requestId, authorityReference: CHANGE_REFERENCE }, command);
      if (result !== 'updated' && result !== 'replayed') throw new Error('invalid provisioning result');
      return result;
    } catch (e) {
      if (e instanceof ProvisioningForbiddenError) throw new AdminActionError('forbidden');
      if (isRevisionConflict(e)) throw new AdminActionError('revision_conflict');
      throw e;
    }
  }

  /** Invite by email. seed is the form's one secret value, so a resubmitted form never invites twice. */
  async function invite(actorSubject, { organisationId, email: rawEmail, role }, seed) {
    const email = normaliseEmail(rawEmail);
    if (!email) throw new AdminActionError('invalid_email');
    if (!ADMIN_ROLES.includes(role)) throw new AdminActionError('invalid_role');
    if (!SUBJECT.test(actorSubject ?? '') || !UUID.test(organisationId ?? '') || typeof seed !== 'string' || seed.length < 16) throw new AdminActionError('invalid_request');
    const membershipId = derivedUuid('invite-membership', seed, organisationId, email);
    const newIdentityId = derivedUuid('invite-identity', seed, organisationId, email);
    const membership = { kind: 'membership', id: membershipId, identityId: newIdentityId, organisationId, role, state: 'invited' };
    // Same tenant policy as every other change, checked before Logto is touched: owner or admin of this company,
    // live Logto administrator role, and a role they may delegate.
    if (await tenantAuthorize(trusted(actorSubject), membership) !== true) throw new AdminActionError('forbidden');
    const logtoOrganisationId = await resolver('organisation', organisationId);
    if (typeof logtoOrganisationId !== 'string' || !logtoOrganisationId) throw new AdminActionError('not_found');

    const undo = [];
    const rollbackLogto = async () => {
      for (const step of undo.reverse()) { try { await step(); } catch (e) { audit('central_admin_invite_undo_failed', { error_class: e?.name }); } }
    };
    let userId, existing = { identity: undefined, memberships: [] };
    try {
      const found = await people.findUserByEmail(email);
      if (found) {
        userId = found.id;
        existing = await data.identityAndMemberships(organisationId, userId);
        if (existing.identity && existing.memberships.length > 0) return { status: 'already_member' };
        if (existing.identity && existing.identity.status !== 'active') throw new AdminActionError('person_blocked');
      } else {
        userId = await people.createUser(email);
        const created = userId;
        undo.push(() => people.deleteUser(created));
      }
      if (!(await people.isOrganisationMember(userId, logtoOrganisationId))) {
        await people.addOrganisationMember(logtoOrganisationId, userId);
        const added = userId;
        undo.push(() => people.removeOrganisationMember(logtoOrganisationId, added));
      }
      await people.createInvitation({ organisationId: logtoOrganisationId, email, inviterId: actorSubject, link: link.href, expiresAt: clock() + inviteDays * 86400000 });
    } catch (e) {
      await rollbackLogto();
      if (e instanceof AdminActionError) throw e;
      audit('central_admin_invite_logto_failed', { error_class: e?.name, status: Number.isInteger(e?.status) ? e.status : undefined });
      throw new AdminActionError('logto_failed');
    }

    // Logto has sent the email. Record the identity (only when Central has none for this Logto user) and the invited
    // membership. The identity is allowed only for the user Logto returned in this request, never a browser value.
    const identityId = existing.identity?.id ?? newIdentityId;
    const inviteAuthorize = async (actor, command) => {
      if (command.kind === 'identity') return !existing.identity && command.id === newIdentityId && command.logtoSubject === userId && actor.logtoSubject === actorSubject;
      if (command.kind === 'membership') return command.state === 'invited' && command.identityId === identityId && tenantAuthorize(actor, command);
      return false;
    };
    const service = new TrustedProvisioningService(central, verifier, inviteAuthorize, resolver, refuseLinks);
    try {
      if (!existing.identity) {
        await service.apply(trusted(actorSubject), { actorSubject, requestId: derivedUuid('invite-identity-request', seed, organisationId, email), authorityReference: INVITE_REFERENCE },
          { kind: 'identity', id: newIdentityId, logtoSubject: userId });
      }
      await service.apply(trusted(actorSubject), { actorSubject, requestId: derivedUuid('invite-membership-request', seed, organisationId, email), authorityReference: INVITE_REFERENCE },
        { ...membership, identityId });
    } catch (e) {
      audit('central_admin_invite_record_failed', { error_class: e?.name });
      if (e instanceof ProvisioningForbiddenError) throw new AdminActionError('forbidden');
      throw new AdminActionError('record_failed');
    }
    audit('central_admin_invited', { outcome: 'invited' });
    return { status: 'invited' };
  }

  /** First sign-in: each of the signed-in person's own invited memberships becomes active. Never throws; returns
   * the number accepted. Allowed only for that person's own row, only from 'invited' to 'active', and only while
   * they are still a member of the company's Logto organisation. */
  async function acceptInvitations({ subject } = {}) {
    if (!SUBJECT.test(subject ?? '')) return 0;
    let rows;
    try { rows = await data.invitedMemberships(subject); }
    catch (e) { audit('central_invite_accept_unavailable', { error_class: e?.name }); return 0; }
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    const acceptAuthorize = async (actor, command) => {
      if (actor.logtoSubject !== subject || command.kind !== 'membership_update' || command.state !== 'active' || command.role !== undefined) return false;
      const target = await tenantStore.membership(command.id, command.organisationId);
      if (!target || target.logtoSubject !== subject || target.state !== 'invited' || target.revision !== command.expectedRevision) return false;
      const logtoOrganisationId = await resolver('organisation', command.organisationId);
      if (typeof logtoOrganisationId !== 'string' || !logtoOrganisationId) return false;
      try { await verifier.assertMembership(subject, logtoOrganisationId); return true; }
      catch (e) { if (e instanceof LogtoAuthorityError) return false; throw e; }
    };
    const service = new TrustedProvisioningService(central, verifier, acceptAuthorize, resolver, refuseLinks);
    let accepted = 0;
    for (const row of rows.slice(0, 128)) {
      if (!UUID.test(row?.membershipId ?? '') || !UUID.test(row?.organisationId ?? '') || !Number.isSafeInteger(row?.revision)) continue;
      try {
        const result = await service.apply(trusted(subject), { actorSubject: subject, requestId: derivedUuid('invite-accept', row.membershipId, row.revision), authorityReference: ACCEPT_REFERENCE },
          { kind: 'membership_update', id: row.membershipId, organisationId: row.organisationId, expectedRevision: row.revision, state: 'active' });
        if (result === 'updated') accepted++;
      } catch (e) { audit('central_invite_accept_failed', { error_class: e?.name }); }
    }
    if (accepted) audit('central_invite_accepted', { count: accepted });
    return accepted;
  }

  async function listCompanies() {
    const rows = await data.listOrganisations();
    return { companies: rows.slice(0, 500), truncated: rows.length > 500 };
  }

  return Object.freeze({
    /** The viewer's Titan membership when they administer this company right now, else undefined. */
    isCompanyAdmin: (subject, organisationId) => isAdminOf(subject, organisationId),
    /** True when the viewer holds the platform operator authority (live Logto check). */
    isOperator: async subject => SUBJECT.test(subject ?? '') && await authoriseOperator({ logtoSubject: subject }) === true,
    /** Roles this administrator may hand out (never owner, never their own rank or above). */
    delegableRoles: actorRole => ADMIN_ROLES.filter(r => canDelegateRole(actorRole, r)),
    /** True when this administrator outranks the target (they may change, suspend or remove them). */
    outranks: (actorRole, targetRole) => ROLE_RANK[targetRole] < ROLE_RANK[actorRole],
    readCompany, listCompanies, changeMember, invite, acceptInvitations,
  });
}
