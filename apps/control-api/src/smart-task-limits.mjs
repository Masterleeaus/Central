/** Smart Task limits per app (owner decision 2026-12-13; docs/SMART_TASKS.md, "Limits").
 *
 *   Standard AI   up to 200 Smart Tasks a day per app (STANDARD_AI_SMART_TASKS_PER_DAY)
 *   Unlimited AI  fair use of 150,000 Smart Tasks a calendar month, per app (UNLIMITED_AI_FAIR_USE_SCOPE 'per_app');
 *                 with the scope set to 'per_account', every app of the organisation counts towards one total
 *   Own AI keys   Central sets no limit
 *
 * A task is counted when it is admitted (created) for a product, in the same transaction as the task row, so two tasks
 * created at the same time cannot both take the last place. Retries of one task do not count again; a failed task still
 * counts. Days and months follow the Australia/Melbourne calendar (Central's prices and customers are Australian).
 * The allowance comes from the organisation's current plan for that product: the plan of a subscription whose access has
 * not ended (titan.billing_subscriptions plan_id and access_until, migration 0044). No current plan: no limit (as before
 * this change), but the task is still counted. Several current plans for one product: the most generous one applies.
 */
import { CATALOGUE_PRODUCTS, PLAN_CATALOGUE, smartTaskAllowance } from '../../../packages/control-plane/dist/index.js';

/** Products a task may name (the plan catalogue products, migration 0044 CHECK). */
export const SMART_TASK_PRODUCTS = Object.freeze([...CATALOGUE_PRODUCTS]);
export const SMART_TASK_LIMIT_TIME_ZONE = 'Australia/Melbourne';
/** Usage key that counts every product of an organisation (per-account fair use). */
export const ACCOUNT_USAGE_KEY = '_account';
/** Stable refusal codes. */
export const SMART_TASK_LIMIT_CODES = Object.freeze({ day: 'daily_limit_reached', month: 'monthly_limit_reached' });

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: SMART_TASK_LIMIT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The Australia/Melbourne day and month a moment falls in, as dates: { day: 'YYYY-MM-DD', month: 'YYYY-MM-01' }. */
export function smartTaskPeriods(atMs) {
  if (!Number.isFinite(atMs)) throw new TypeError('time required');
  const parts = Object.fromEntries(dayFormat.formatToParts(new Date(atMs)).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, month: `${parts.year}-${parts.month}-01` };
}

const generosity = (a) => (a.kind === 'own_keys' ? Infinity : a.kind === 'monthly_fair_use' ? a.perMonth : a.perDay * 31);

/** The most generous of several allowances (own keys first), or null for none. */
export function mostGenerousAllowance(allowances) {
  let best = null;
  for (const a of allowances) if (a && (!best || generosity(a) > generosity(best))) best = a;
  return best;
}

/** The counters one new task for `productId` adds to, with the limit each one is checked against (null: none).
 * Always three: the product's day, the product's month, and the organisation's month across products. */
export function usageCounters({ productId, allowance, atMs }) {
  const { day, month } = smartTaskPeriods(atMs);
  const perDay = allowance?.kind === 'daily_limit' ? allowance.perDay : null;
  const fairUse = allowance?.kind === 'monthly_fair_use' ? allowance : null;
  return [
    { productId, period: 'day', periodStart: day, limit: perDay },
    { productId, period: 'month', periodStart: month, limit: fairUse && fairUse.scope === 'per_app' ? fairUse.perMonth : null },
    { productId: ACCOUNT_USAGE_KEY, period: 'month', periodStart: month, limit: fairUse && fairUse.scope === 'per_account' ? fairUse.perMonth : null },
  ];
}

/** Limits source from a lookup of the organisation's current plan ids. Plans of another product are ignored, and so is
 * a plan id the catalogue does not know (a retired plan). */
export function createCatalogueSmartTaskLimits({ currentPlanIds, catalogue = PLAN_CATALOGUE } = {}) {
  if (typeof currentPlanIds !== 'function') throw new TypeError('currentPlanIds required');
  return Object.freeze({
    async allowanceFor({ organisationId, productId }) {
      const planIds = await currentPlanIds(organisationId);
      const allowances = [];
      for (const planId of planIds) {
        const plan = Object.prototype.hasOwnProperty.call(catalogue.plans, planId) ? catalogue.plans[planId] : undefined;
        if (!plan || plan.offer?.product !== productId) continue;
        allowances.push(smartTaskAllowance(catalogue, planId));
      }
      return mostGenerousAllowance(allowances);
    },
  });
}
