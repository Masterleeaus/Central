/** Front Desk plan levels from billing (owner decisions 2026-12-13, docs/SUBSCRIPTIONS.md).
 *
 * A paid Front Desk subscription (frontdesk_* plans) sets titan.front_desk_sites.plan_level for the sites of the
 * subscribing organisation; cancelling, a refund or expiry returns them to 'free'. The level reaches the plugin through
 * GET /api/tzfd/entitlements (contract tzfd-entitlements/1, unchanged).
 *
 * Binding (default chosen for the build on 2026-12-13, reversible, see docs): one Front Desk subscription covers every
 * site paired to the organisation in the subscription's custom_id. Owner question still open: one site per subscription.
 * With several Front Desk subscriptions in one organisation, the sites get the highest level any of them still gives
 * (agent_team above assistant), until the latest end among those at that level.
 *
 * Each subscription keeps one grant (level and end, with the billing position it came from), so a replayed or older
 * event changes nothing and a later lapse of one subscription falls back to another. Every change of a site's level is
 * audited. GET /api/tzfd/entitlements recomputes the level from the grants (read check), so a subscription that lapses
 * with no billing event still returns the site to 'free'; without that step the route still reports 'free' once the
 * stored plan_level_until has passed.
 *
 * Off unless TITAN_FRONT_DESK_BILLING_ENABLED=1 (and TITAN_BILLING_PROVIDER=paypal). Store: the in-memory store below
 * (tests) or createFrontDeskPlanLevelPgStore (front-desk-plan-levels-pg.mjs, migration 0044).
 */
import { createHash } from 'node:crypto';

export const FRONT_DESK_BILLING_ENABLED_ENV = 'TITAN_FRONT_DESK_BILLING_ENABLED';
/** Levels in order of what they give: a higher index wins when two subscriptions overlap. */
export const FRONT_DESK_LEVEL_ORDER = Object.freeze(['free', 'assistant', 'agent_team']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_RE = /^frontdesk_[a-z0-9_]{1,54}$/;
const rank = (level) => FRONT_DESK_LEVEL_ORDER.indexOf(level);

/** Reads the gate. Unset, empty or '0' is off; '1' is on and needs TITAN_BILLING_PROVIDER=paypal. Anything else throws. */
export function readFrontDeskBillingGate(env = {}) {
  const value = env[FRONT_DESK_BILLING_ENABLED_ENV];
  if (value === undefined || value === '' || value === '0') return false;
  if (value !== '1') throw new TypeError(`invalid ${FRONT_DESK_BILLING_ENABLED_ENV}: use 1 or 0`);
  if (env.TITAN_BILLING_PROVIDER !== 'paypal') {
    throw new TypeError(`${FRONT_DESK_BILLING_ENABLED_ENV}=1 needs TITAN_BILLING_PROVIDER=paypal`);
  }
  return true;
}

/** The level a set of grants gives at nowMs: the highest paid level still running, until the latest end at that level.
 * grants: [{ planLevel, untilMs }]. Free grants and ended grants give nothing. Returns { planLevel, untilMs }. */
export function bestFrontDeskPlanLevel(grants, nowMs) {
  let best = { planLevel: 'free', untilMs: null };
  for (const g of grants) {
    if (rank(g.planLevel) <= 0 || !Number.isFinite(g.untilMs) || !(g.untilMs > nowMs)) continue;
    if (rank(g.planLevel) > rank(best.planLevel) || (g.planLevel === best.planLevel && g.untilMs > best.untilMs)) {
      best = { planLevel: g.planLevel, untilMs: g.untilMs };
    }
  }
  return best;
}

/** The level a stored site row stands for at nowMs: 'free' once plan_level_until has passed. */
export function effectiveSitePlanLevel(site, nowMs) {
  if (site.planLevel !== 'free' && Number.isFinite(site.planLevelUntil) && site.planLevelUntil <= nowMs) return 'free';
  return site.planLevel;
}

/** Checks one change from the billing lifecycle (FrontDeskPlanLevelChange) and returns it with epoch milliseconds. */
export function checkPlanLevelChange(change) {
  const c = change ?? {};
  const ok = typeof c.provider === 'string' && c.provider.length >= 1 && c.provider.length <= 64
    && typeof c.subscriptionId === 'string' && c.subscriptionId.length >= 1 && c.subscriptionId.length <= 256
    && typeof c.providerEventId === 'string' && c.providerEventId.length >= 1 && c.providerEventId.length <= 256
    && typeof c.organisationId === 'string' && UUID_RE.test(c.organisationId)
    && typeof c.planId === 'string' && PLAN_RE.test(c.planId)
    && FRONT_DESK_LEVEL_ORDER.includes(c.planLevel);
  if (!ok) throw new TypeError('invalid Front Desk plan level change');
  const occurredMs = Date.parse(c.occurredAt);
  const untilMs = c.until === null ? null : Date.parse(c.until);
  if (!Number.isFinite(occurredMs) || (c.until !== null && !Number.isFinite(untilMs)) || ((c.planLevel === 'free') !== (c.until === null))) {
    throw new TypeError('invalid Front Desk plan level change');
  }
  return { ...c, organisationId: c.organisationId.toLowerCase(), occurredMs, untilMs };
}

/** Audit reference for a provider event id: its SHA-256, so the raw id is not copied into the audit table. */
export const eventRef = (providerEventId) => createHash('sha256').update(String(providerEventId), 'utf8').digest('hex');

const positionBefore = (a, b) => a.atMs < b.atMs || (a.atMs === b.atMs && a.eventId < b.eventId);

/** In-memory store with the same contract as createFrontDeskPlanLevelPgStore. `sites` is createMemoryFrontDeskStore(). */
export function createMemoryFrontDeskPlanLevelStore({ sites, clock = () => Date.now() } = {}) {
  if (typeof sites?.listOrganisationSites !== 'function' || typeof sites?.setPlanLevel !== 'function') {
    throw new TypeError('memory front desk store required');
  }
  const grants = new Map();
  const audit = [];

  function recompute(organisationId, nowMs, source, change) {
    const own = [...grants.values()].filter((g) => g.organisationId === organisationId);
    const best = bestFrontDeskPlanLevel(own, nowMs);
    for (const site of sites.listOrganisationSites(organisationId)) {
      if (site.status !== 'provisioned' && site.status !== 'active') continue;
      if (site.planLevel === best.planLevel && (site.planLevelUntil ?? null) === best.untilMs) continue;
      sites.setPlanLevel(site.siteId, best.planLevel, best.untilMs);
      audit.push({
        organisationId, siteId: site.siteId, fromLevel: site.planLevel, toLevel: best.planLevel, untilMs: best.untilMs, source,
        provider: change?.provider ?? null, subscriptionId: change?.subscriptionId ?? null,
        eventRef: change ? eventRef(change.providerEventId) : null,
      });
    }
    return best;
  }

  return {
    /** Records one subscription's level (ignoring an older position) and updates the organisation's sites. */
    async apply(change) {
      const c = checkPlanLevelChange(change);
      const key = `${c.provider}\u0000${c.subscriptionId}`;
      const current = grants.get(key);
      if (current && current.organisationId !== c.organisationId) throw new Error('front desk grant belongs to another organisation');
      const position = { atMs: c.occurredMs, eventId: c.providerEventId };
      if (!current || !positionBefore(position, current.position)) {
        grants.set(key, { organisationId: c.organisationId, planId: c.planId, planLevel: c.planLevel, untilMs: c.untilMs, position });
      }
      return recompute(c.organisationId, clock(), 'billing_event', c);
    },
    /** Read check: recomputes the organisation's level now and returns it. */
    async refresh({ organisationId, nowMs = clock() }) {
      if (typeof organisationId !== 'string' || !UUID_RE.test(organisationId)) throw new TypeError('invalid Central company id');
      return recompute(organisationId.toLowerCase(), nowMs, 'read_check', null).planLevel;
    },
    async verifyReady() {},
    /** Test helpers. */
    grants: () => [...grants.values()].map((g) => structuredClone(g)),
    audit: () => audit.map((a) => ({ ...a })),
  };
}
