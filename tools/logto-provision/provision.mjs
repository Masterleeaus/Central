/** Reconciles a plan (plan.mjs) against a Logto tenant.
 *
 * check mode: reads only and reports what is missing or different.
 * apply mode: creates what is missing and corrects redirect URIs, then returns the new client secrets
 *             so the caller can write them to root-only files. Secrets never reach the report.
 *
 * Matching rules (no guessing by display name for applications):
 *  - applications by customData.titanCentralKey, written by this tool when it creates them;
 *  - API resources by indicator (unique and immutable in Logto);
 *  - roles by name (unique in Logto); scopes by name within their resource.
 * Two applications with the same marker, or a marker on the wrong application type, stop the run.
 */
import { MARKER } from './plan.mjs';

export class ProvisionError extends Error {
  constructor(message) { super(message); this.name = 'ProvisionError'; }
}

const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && b.every(x => a.includes(x));

export async function reconcile({ plan, admin, apply = false }) {
  const report = [];
  const note = (kind, name, status, detail) => report.push({ kind, name, status, ...(detail ? { detail } : {}) });
  const credentials = {};

  // 1. API resources and their scopes.
  const resourcesByIndicator = new Map((await admin.listResources()).map(r => [r.indicator, r]));
  const scopeIds = new Map(); // `${indicator} ${scope}` -> scope id
  for (const want of plan.resources) {
    let resource = resourcesByIndicator.get(want.indicator);
    if (!resource) {
      if (!apply) { note('resource', want.indicator, 'missing'); continue; }
      resource = await admin.createResource({ name: want.name, indicator: want.indicator });
      resourcesByIndicator.set(want.indicator, resource);
      note('resource', want.indicator, 'created');
    } else note('resource', want.indicator, 'ok');
    if (!want.scopes.length) continue;
    const existing = new Map((await admin.listScopes(resource.id)).map(s => [s.name, s]));
    for (const scope of want.scopes) {
      let found = existing.get(scope);
      if (!found) {
        if (!apply) { note('scope', `${want.indicator} ${scope}`, 'missing'); continue; }
        found = await admin.createScope(resource.id, { name: scope, description: `Titan Central ${scope}` });
        note('scope', `${want.indicator} ${scope}`, 'created');
      }
      scopeIds.set(`${want.indicator} ${scope}`, found.id);
    }
  }

  // 2. Machine-to-machine roles.
  const rolesByName = new Map((await admin.listRoles()).map(r => [r.name, r]));
  for (const want of plan.roles) {
    let role = rolesByName.get(want.name);
    if (role && role.type && role.type !== 'MachineToMachine') {
      throw new ProvisionError(`role ${want.name} exists but is not a machine-to-machine role; rename or remove it in Logto first`);
    }
    if (!role) {
      if (!apply) { note('role', want.name, 'missing'); continue; }
      role = await admin.createRole({ name: want.name, description: want.description, type: 'MachineToMachine' });
      rolesByName.set(want.name, role);
      note('role', want.name, 'created');
    } else note('role', want.name, 'ok');
    const have = new Set((await admin.listRoleScopes(role.id)).map(s => s.id));
    const missing = want.scopes.map(s => scopeIds.get(`${s.indicator} ${s.scope}`)).filter(id => id && !have.has(id));
    if (missing.length) {
      if (apply) { await admin.addRoleScopes(role.id, missing); note('role scopes', want.name, 'updated'); }
      else note('role scopes', want.name, 'missing');
    }
  }

  // 3. Applications.
  const byMarker = new Map();
  for (const app of await admin.listApplications()) {
    const key = app?.customData?.[MARKER];
    if (typeof key !== 'string') continue;
    if (byMarker.has(key)) throw new ProvisionError(`two Logto applications are marked ${key}; remove the duplicate in Logto first`);
    byMarker.set(key, app);
  }
  for (const want of plan.applications) {
    let app = byMarker.get(want.key);
    if (app && app.type !== want.type) throw new ProvisionError(`the Logto application marked ${want.key} is ${app.type}, expected ${want.type}`);
    if (!app) {
      if (!apply) { note('application', want.name, 'missing'); continue; }
      const body = { name: want.name, description: want.description, type: want.type, customData: { [MARKER]: want.key } };
      if (want.type === 'Traditional') body.oidcClientMetadata = { redirectUris: want.redirectUris, postLogoutRedirectUris: want.postLogoutRedirectUris };
      app = await admin.createApplication(body);
      if (!app || typeof app.id !== 'string') throw new ProvisionError(`Logto did not return an id for ${want.name}`);
      let secret = typeof app.secret === 'string' && app.secret ? app.secret : undefined;
      if (!secret) secret = await admin.createApplicationSecret(app.id);
      credentials[want.key] = { clientId: app.id, clientSecret: secret };
      note('application', want.name, 'created');
    } else {
      credentials[want.key] = { clientId: app.id };
      if (want.type === 'Traditional') {
        const meta = app.oidcClientMetadata ?? {};
        if (!sameSet(meta.redirectUris, want.redirectUris) || !sameSet(meta.postLogoutRedirectUris, want.postLogoutRedirectUris)) {
          if (apply) {
            await admin.updateApplication(app.id, { oidcClientMetadata: { ...meta, redirectUris: want.redirectUris, postLogoutRedirectUris: want.postLogoutRedirectUris } });
            note('application', want.name, 'updated', 'redirect URIs set to the plan');
          } else note('application', want.name, 'different', 'redirect URIs differ from the plan');
        } else note('application', want.name, 'ok');
      } else note('application', want.name, 'ok');
    }
    if (want.type === 'MachineToMachine' && want.roles?.length) {
      const have = new Set((await admin.listApplicationRoles(app.id)).map(r => r.id));
      const missing = want.roles.map(n => rolesByName.get(n)?.id).filter(id => id && !have.has(id));
      if (missing.length) {
        if (apply) { await admin.assignApplicationRoles(app.id, missing); note('application roles', want.name, 'updated'); }
        else note('application roles', want.name, 'missing');
      }
    }
  }
  return { report, credentials };
}

/** Report as plain lines. Contains names and states only. */
export function formatReport(report) {
  return report.map(r => `  ${r.status.padEnd(9)} ${r.kind}: ${r.name}${r.detail ? ` (${r.detail})` : ''}`).join('\n');
}
