/** Declared plan and add-on catalogue (issue #35). Data lives in code and is validated when this module loads.
 * A plan or add-on may grant features only in applications that exist in the application registry
 * (allGrantApplications: field, desk, academy, scheduled, synced, solo), and only the features that registry declares
 * for that application. Nothing else can reach an entitlement.
 *
 * Plans and prices: owner decision 2026-12-13 (docs/SUBSCRIPTIONS.md). Each plan carries an `offer`: price and
 * description data for display and reference only. Central never charges from it; the amount charged is the PayPal
 * plan's own price. PayPal plan ids map to these plan ids through TITAN_PAYPAL_PLAN_MAP, never the other way round.
 *
 * Grants: every app plan grants session:open and session:continue (issue #104: session-security.mjs checks
 * session:continue on every protected request). Sorted (field), Supercharged (desk) and Skilled (academy) also grant every key mapped in
 * product-entitlement-map.json. Scheduled, Synced and Solo grant session:open plus the keys their registry entry
 * declares (Scheduled: bookings:read), under their canonical ids (integration before go-live, 2026-12-13). The billing
 * lifecycle writes those three only when TITAN_BILLING_CANONICAL_GRANTS names them (off by default, migration 0045).
 * Front Desk is a WordPress plugin, not an application, so its plans grant no entitlement (`offer.pendingGrants`).
 */
import { allGrantApplications } from './applications.js';
import type { GrantApplicationId } from './contracts.js';

/** Products the owner prices (2026-12-13). Display grouping only; grants are keyed by application id. */
export const CATALOGUE_PRODUCTS = ['frontdesk', 'scheduled', 'supercharged', 'sorted', 'synced', 'solo', 'skilled'] as const;
export type CatalogueProduct = (typeof CATALOGUE_PRODUCTS)[number];
/** The three AI options of each app plan. Front Desk and Skilled plans have none (null). */
export const AI_OPTIONS = ['own_keys', 'standard_ai', 'unlimited_ai'] as const;
export type AiOption = (typeof AI_OPTIONS)[number];
export const BILLING_INTERVALS = ['month', 'course'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];
/** Front Desk usage levels (Light, Standard, Heavy). The owner gave no Smart Task numbers for them. */
export const FRONT_DESK_USAGE_LEVELS = ['light', 'standard', 'heavy'] as const;
export type FrontDeskUsageLevel = (typeof FRONT_DESK_USAGE_LEVELS)[number];
/** Values of titan.front_desk_sites.plan_level that a paid Front Desk plan stands for (migration 0031). */
export const FRONT_DESK_PAID_PLAN_LEVELS = ['assistant', 'agent_team'] as const;
export type FrontDeskPlanLevel = (typeof FRONT_DESK_PAID_PLAN_LEVELS)[number];

/** Standard AI: up to this many Smart Tasks a day, per app (owner decision 2026-12-13). */
export const STANDARD_AI_SMART_TASKS_PER_DAY = 200;
/** Unlimited AI: fair use of this many Smart Tasks a month (owner decision 2026-12-13). */
export const UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH = 150_000;
/** OPEN owner question: does the Unlimited AI fair use count per app or across the whole account? Counted per app
 * for now. This is the one setting to change; every Unlimited AI plan reads it. */
export const UNLIMITED_AI_FAIR_USE_SCOPE: 'per_app' | 'per_account' = 'per_app';

/** Smart Task allowance of a plan. Central does not enforce it yet (docs/SUBSCRIPTIONS.md, "Smart Task limits"). */
export type SmartTaskAllowance =
  /** Own AI keys: Central sets no Smart Task limit. */
  | { readonly kind: 'own_keys' }
  | { readonly kind: 'daily_limit'; readonly perDay: number; readonly scope: 'per_app' }
  | { readonly kind: 'monthly_fair_use'; readonly perMonth: number; readonly scope: 'per_app' | 'per_account' };

/** Price and description of a plan. Display and reference data only: it never grants and never charges. */
export interface PlanOffer {
  readonly product: CatalogueProduct;
  readonly displayName: string;
  /** Whole cents, Australian dollars, GST included. */
  readonly amountCents: number;
  readonly currency: 'AUD';
  readonly gstIncluded: true;
  readonly interval: BillingInterval;
  readonly description: string;
  readonly included: readonly string[];
  readonly notIncluded: readonly string[];
  readonly aiOption: AiOption | null;
  /** Smart Task allowance, or null where the owner set none (Front Desk, Skilled). */
  readonly smartTasks: SmartTaskAllowance | null;
  /** Front Desk only: the plan level a paired site should report, and the usage level. */
  readonly frontDesk?: { readonly planLevel: FrontDeskPlanLevel; readonly usage: FrontDeskUsageLevel };
  /** Why the plan grants no entitlement yet. Required exactly when `products` is empty. */
  readonly pendingGrants?: string;
}

export interface CatalogueEntry {
  /** Features granted per application. Every key must be a known application. Empty only with offer.pendingGrants. */
  readonly products: Readonly<Partial<Record<GrantApplicationId, readonly string[]>>>;
  /** Price and description (display only). Required on every declared plan; optional in test catalogues. */
  readonly offer?: PlanOffer;
}
export interface PlanCatalogueDefinition {
  readonly plans: Readonly<Record<string, CatalogueEntry>>;
  readonly addOns: Readonly<Record<string, CatalogueEntry>>;
}
export interface PlanCatalogue extends PlanCatalogueDefinition {
  readonly validated: true;
}

export class CatalogueError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`plan catalogue invalid: ${problems.join('; ')}`);
    this.name = 'CatalogueError';
  }
}

const ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Features an application may grant: exactly the actions its registry declares (any role). */
export function knownFeatures(applicationId: GrantApplicationId): ReadonlySet<string> {
  const app = allGrantApplications().find(a => a.id === applicationId);
  if (!app) return new Set();
  return new Set(Object.values(app.defaultActions).flatMap(actions => [...actions]));
}

const KNOWN_APPLICATIONS: ReadonlySet<string> = new Set(allGrantApplications().map(a => a.id));

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isText = (v: unknown, max = 200): v is string => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= max;

/** Checks one offer. Returns a frozen copy, or undefined after recording problems. */
function checkOffer(label: string, raw: unknown, problems: string[]): PlanOffer | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { problems.push(`${label}: offer must be an object`); return undefined; }
  const o = raw as Record<string, unknown>;
  const before = problems.length;
  const allowed = new Set(['product', 'displayName', 'amountCents', 'currency', 'gstIncluded', 'interval', 'description', 'included', 'notIncluded', 'aiOption', 'smartTasks', 'frontDesk', 'pendingGrants']);
  for (const key of Object.keys(o)) if (!allowed.has(key)) problems.push(`${label}: offer field "${key}" is not known`);
  if (!(CATALOGUE_PRODUCTS as readonly unknown[]).includes(o.product)) problems.push(`${label}: offer product must be one of ${CATALOGUE_PRODUCTS.join(', ')}`);
  if (!isText(o.displayName, 80)) problems.push(`${label}: offer displayName must be 1-80 characters`);
  if (!Number.isSafeInteger(o.amountCents) || (o.amountCents as number) <= 0 || (o.amountCents as number) > 10_000_000) problems.push(`${label}: offer amountCents must be a positive whole number of cents`);
  if (o.currency !== 'AUD') problems.push(`${label}: offer currency must be AUD`);
  if (o.gstIncluded !== true) problems.push(`${label}: offer gstIncluded must be true`);
  if (!(BILLING_INTERVALS as readonly unknown[]).includes(o.interval)) problems.push(`${label}: offer interval must be month or course`);
  if (!isText(o.description, 400)) problems.push(`${label}: offer description must be 1-400 characters`);
  for (const list of ['included', 'notIncluded'] as const) {
    const v = o[list];
    if (!Array.isArray(v) || !v.every(item => isText(item)) || new Set(v).size !== v.length) problems.push(`${label}: offer ${list} must be a list of distinct texts`);
  }
  if (!Array.isArray(o.included) || o.included.length === 0) problems.push(`${label}: offer included must list at least one item`);
  if (o.aiOption !== null && !(AI_OPTIONS as readonly unknown[]).includes(o.aiOption)) problems.push(`${label}: offer aiOption must be null or one of ${AI_OPTIONS.join(', ')}`);
  const st = o.smartTasks as Record<string, unknown> | null | undefined;
  const expected: Record<AiOption, string> = { own_keys: 'own_keys', standard_ai: 'daily_limit', unlimited_ai: 'monthly_fair_use' };
  if (st === null) {
    if (o.aiOption !== null) problems.push(`${label}: a plan with an AI option must declare its Smart Task allowance`);
  } else if (!st || typeof st !== 'object') {
    problems.push(`${label}: offer smartTasks must be null or an allowance`);
  } else {
    if (o.aiOption === null || expected[o.aiOption as AiOption] !== st.kind) problems.push(`${label}: Smart Task allowance ${JSON.stringify(st.kind)} does not match AI option ${JSON.stringify(o.aiOption)}`);
    if (st.kind === 'own_keys' && Object.keys(st).length !== 1) problems.push(`${label}: an own_keys allowance has no limit`);
    if ((st.kind === 'daily_limit' || st.kind === 'monthly_fair_use') && Object.keys(st).length !== 3) problems.push(`${label}: a Smart Task limit has exactly kind, its number and scope`);
    if (st.kind === 'daily_limit' && (st.perDay !== STANDARD_AI_SMART_TASKS_PER_DAY || st.scope !== 'per_app')) problems.push(`${label}: Standard AI is ${STANDARD_AI_SMART_TASKS_PER_DAY} Smart Tasks a day per app`);
    if (st.kind === 'monthly_fair_use' && (st.perMonth !== UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH || st.scope !== UNLIMITED_AI_FAIR_USE_SCOPE)) problems.push(`${label}: Unlimited AI is fair use of ${UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH} Smart Tasks a month, scope ${UNLIMITED_AI_FAIR_USE_SCOPE}`);
  }
  const fd = o.frontDesk as Record<string, unknown> | undefined;
  if (o.product === 'frontdesk') {
    if (!fd || !(FRONT_DESK_PAID_PLAN_LEVELS as readonly unknown[]).includes(fd.planLevel) || !(FRONT_DESK_USAGE_LEVELS as readonly unknown[]).includes(fd.usage) || Object.keys(fd).length !== 2) {
      problems.push(`${label}: a Front Desk plan must declare frontDesk.planLevel and frontDesk.usage`);
    }
    if (o.aiOption !== null) problems.push(`${label}: a Front Desk plan has no AI option`);
  } else if (fd !== undefined) {
    problems.push(`${label}: only a Front Desk plan declares frontDesk`);
  }
  if (o.pendingGrants !== undefined && !isText(o.pendingGrants, 400)) problems.push(`${label}: offer pendingGrants must be 1-400 characters`);
  if (problems.length !== before) return undefined;
  return Object.freeze({
    ...(o as unknown as PlanOffer),
    included: Object.freeze([...(o.included as string[])]),
    notIncluded: Object.freeze([...(o.notIncluded as string[])]),
    smartTasks: st ? Object.freeze({ ...st }) as SmartTaskAllowance : null,
    ...(fd ? { frontDesk: Object.freeze({ ...fd }) as PlanOffer['frontDesk'] } : {}),
  });
}

export interface ValidateOptions {
  /** Every plan must carry an offer (the declared catalogue). Default false, so small test catalogues stay short. */
  requireOffers?: boolean;
}

/** Validates a catalogue and returns a frozen copy. Throws CatalogueError listing every problem found. */
export function validateCatalogue(input: unknown, options: ValidateOptions = {}): PlanCatalogue {
  const problems: string[] = [];
  const root = input as Partial<PlanCatalogueDefinition> | null | undefined;
  if (!root || typeof root !== 'object' || typeof root.plans !== 'object' || root.plans === null || typeof root.addOns !== 'object' || root.addOns === null) {
    throw new CatalogueError(['catalogue must declare plans and addOns objects']);
  }
  const seen = new Set<string>();
  const check = (kind: 'plan' | 'addOn', table: Readonly<Record<string, unknown>>): Record<string, CatalogueEntry> => {
    const out: Record<string, CatalogueEntry> = {};
    for (const [id, raw] of Object.entries(table)) {
      const label = `${kind} "${id}"`;
      if (!ID_PATTERN.test(id)) problems.push(`${label}: id must match ${ID_PATTERN.source}`);
      if (seen.has(id)) problems.push(`${label}: id is declared more than once (plans and add-ons share one id space)`);
      seen.add(id);
      const products = (raw as { products?: unknown } | null)?.products;
      if (!products || typeof products !== 'object' || Array.isArray(products)) { problems.push(`${label}: products must be an object`); continue; }
      const rawOffer = (raw as { offer?: unknown }).offer;
      let offer: PlanOffer | undefined;
      if (rawOffer !== undefined) {
        if (kind === 'addOn') problems.push(`${label}: add-ons carry no offer yet`);
        else offer = checkOffer(label, rawOffer, problems);
      } else if (kind === 'plan' && options.requireOffers === true) {
        problems.push(`${label}: offer is required`);
      }
      const entries = Object.entries(products as Record<string, unknown>);
      // A plan may grant nothing only when its offer says why (a product with no application id yet).
      const pending = rawOffer !== undefined && typeof (rawOffer as { pendingGrants?: unknown }).pendingGrants === 'string';
      if (entries.length === 0 && !pending) problems.push(`${label}: must grant at least one product`);
      if (entries.length > 0 && pending) problems.push(`${label}: pendingGrants is only for a plan that grants no product`);
      const copy: Partial<Record<GrantApplicationId, readonly string[]>> = {};
      for (const [app, features] of entries) {
        if (!KNOWN_APPLICATIONS.has(app)) { problems.push(`${label}: unknown product "${app}"`); continue; }
        if (!Array.isArray(features) || features.length === 0) { problems.push(`${label}: product "${app}" must list features`); continue; }
        const allowed = knownFeatures(app as GrantApplicationId);
        const unique = new Set<string>();
        for (const f of features) {
          if (typeof f !== 'string' || !allowed.has(f)) problems.push(`${label}: feature ${JSON.stringify(f)} is not declared for product "${app}"`);
          else if (unique.has(f)) problems.push(`${label}: feature "${f}" repeated for "${app}"`);
          else unique.add(f);
        }
        copy[app as GrantApplicationId] = Object.freeze([...unique].sort());
      }
      out[id] = Object.freeze({ products: Object.freeze(copy), ...(offer ? { offer } : {}) });
    }
    return out;
  };
  const plans = check('plan', root.plans as Record<string, unknown>);
  const addOns = check('addOn', root.addOns as Record<string, unknown>);
  if (Object.keys(plans).length === 0) problems.push('catalogue declares no plans');
  if (problems.length) throw new CatalogueError(problems);
  return Object.freeze({ plans: Object.freeze(plans), addOns: Object.freeze(addOns), validated: true as const });
}

/** Grants for one subscription: the plan plus any add-ons, merged per application. Unknown ids throw. */
export function resolveGrants(catalogue: PlanCatalogue, planId: string, addOnIds: readonly string[]): ReadonlyMap<GrantApplicationId, readonly string[]> {
  const plan = Object.prototype.hasOwnProperty.call(catalogue.plans, planId) ? catalogue.plans[planId] : undefined;
  if (!plan) throw new CatalogueError([`unknown plan "${planId}"`]);
  const sources: CatalogueEntry[] = [plan];
  const seenAddOns = new Set<string>();
  for (const id of addOnIds) {
    if (seenAddOns.has(id)) throw new CatalogueError([`add-on "${id}" listed more than once`]);
    seenAddOns.add(id);
    const addOn = Object.prototype.hasOwnProperty.call(catalogue.addOns, id) ? catalogue.addOns[id] : undefined;
    if (!addOn) throw new CatalogueError([`unknown add-on "${id}"`]);
    sources.push(addOn);
  }
  const merged = new Map<GrantApplicationId, Set<string>>();
  for (const source of sources) {
    for (const [app, features] of Object.entries(source.products) as [GrantApplicationId, readonly string[]][]) {
      const set = merged.get(app) ?? new Set<string>();
      features.forEach(f => set.add(f));
      merged.set(app, set);
    }
  }
  return new Map([...merged].map(([app, set]) => [app, Object.freeze([...set].sort())]));
}

/** Applications a plan and its add-ons grant features in. A plan with pending grants covers none. Unknown ids throw. */
export function coveredApplications(catalogue: PlanCatalogue, planId: string, addOnIds: readonly string[]): ReadonlySet<GrantApplicationId> {
  return new Set(resolveGrants(catalogue, planId, addOnIds).keys());
}

/** Smart Task allowance of a plan, or null when it has none or no offer. Unknown ids throw. */
export function smartTaskAllowance(catalogue: PlanCatalogue, planId: string): SmartTaskAllowance | null {
  const plan = has(catalogue.plans, planId) ? catalogue.plans[planId] : undefined;
  if (!plan) throw new CatalogueError([`unknown plan "${planId}"`]);
  return plan.offer?.smartTasks ?? null;
}

/** The Front Desk plan level (titan.front_desk_sites.plan_level) a plan stands for, or null for any other plan. */
export function frontDeskPlanLevel(catalogue: PlanCatalogue, planId: string): FrontDeskPlanLevel | null {
  const plan = has(catalogue.plans, planId) ? catalogue.plans[planId] : undefined;
  if (!plan) throw new CatalogueError([`unknown plan "${planId}"`]);
  return plan.offer?.frontDesk?.planLevel ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Declared catalogue: owner decision 2026-12-13. All prices A$ per month, GST included, except Skilled (per course).

const SORTED_KEYS = ['session:open', 'session:continue', 'clients:read', 'jobs:read', 'visits:read', 'team:read'];
const SUPERCHARGED_KEYS = ['session:open', 'session:continue', 'communications:read', 'agents:read'];
const SKILLED_KEYS = ['session:open', 'session:continue', 'courses:read', 'learners:read', 'certificates:read'];
const SCHEDULED_KEYS = ['session:open', 'session:continue', 'bookings:read'];
const SYNCED_KEYS = ['session:open', 'session:continue'];
const SOLO_KEYS = ['session:open', 'session:continue'];

const OWN_KEYS: SmartTaskAllowance = { kind: 'own_keys' };
const STANDARD_AI: SmartTaskAllowance = { kind: 'daily_limit', perDay: STANDARD_AI_SMART_TASKS_PER_DAY, scope: 'per_app' };
const UNLIMITED_AI: SmartTaskAllowance = { kind: 'monthly_fair_use', perMonth: UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH, scope: UNLIMITED_AI_FAIR_USE_SCOPE };

const FRONT_DESK_ASSISTANT_INCLUDED = [
  'Answers site enquiries',
  'Guided booking',
  'Drafts replies and quotes for the owner to approve',
  'Owner summaries',
  'Handover to a person',
  "Replies in the customer's language",
];
const FRONT_DESK_AGENT_TEAM_INCLUDED = [
  'Everything in the AI Assistant',
  'Books, moves and cancels appointments',
  'Collects quote details',
  'Approved follow-ups and callbacks',
  'Asks the owner before decisions',
];
const FRONT_DESK_PENDING = 'Front Desk is a WordPress plugin, not a Central application. A paid plan is shown to the site as plan_level on GET /api/tzfd/entitlements; the PayPal route writes that level when TITAN_FRONT_DESK_BILLING_ENABLED=1 (docs/SUBSCRIPTIONS.md).';

function frontDeskPlan(level: FrontDeskPlanLevel, usage: FrontDeskUsageLevel, dollars: number): CatalogueEntry {
  const team = level === 'agent_team';
  const usageName = usage === 'light' ? 'Light' : usage === 'standard' ? 'Standard' : 'Heavy';
  return {
    products: {},
    offer: {
      product: 'frontdesk', displayName: `Front Desk ${team ? 'AI Agent Team' : 'AI Assistant'} (${usageName})`,
      amountCents: dollars * 100, currency: 'AUD', gstIncluded: true, interval: 'month',
      description: `Hosted AI for the Front Desk WordPress plugin, ${usageName} use. Cancelling returns the site to the free plugin.`,
      included: team ? FRONT_DESK_AGENT_TEAM_INCLUDED : FRONT_DESK_ASSISTANT_INCLUDED,
      notIncluded: team ? ["SMS and voice (they use the owner's own Twilio and are not live yet)"] : ['Text messages'],
      aiOption: null, smartTasks: null, frontDesk: { planLevel: level, usage }, pendingGrants: FRONT_DESK_PENDING,
    },
  };
}

interface AppPricing { product: Exclude<CatalogueProduct, 'frontdesk' | 'skilled'>; name: string; grants: CatalogueEntry['products']; pending?: string; prices: readonly [number, number, number] }

/** The three plans of one app: own AI keys, Standard AI, Unlimited AI. */
function appPlans(app: AppPricing): Record<string, CatalogueEntry> {
  const options: readonly [AiOption, string, string, SmartTaskAllowance, string][] = [
    ['own_keys', 'byo_keys', 'your own AI keys', OWN_KEYS, 'Uses your own AI provider keys; Central sets no Smart Task limit'],
    ['standard_ai', 'standard_ai', 'Standard AI', STANDARD_AI, `Standard AI: up to ${STANDARD_AI_SMART_TASKS_PER_DAY} Smart Tasks a day`],
    ['unlimited_ai', 'unlimited_ai', 'Unlimited AI', UNLIMITED_AI, `Unlimited AI: fair use of ${String(UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} Smart Tasks a month`],
  ];
  const out: Record<string, CatalogueEntry> = {};
  options.forEach(([aiOption, suffix, label, smartTasks, aiLine], i) => {
    out[`${app.product}_${suffix}`] = {
      products: app.grants,
      offer: {
        product: app.product, displayName: `${app.name}, ${label}`, amountCents: app.prices[i]! * 100, currency: 'AUD',
        gstIncluded: true, interval: 'month', description: `${app.name} app, per app per month, with ${label}.`,
        included: [`${app.name} app`, aiLine], notIncluded: [], aiOption, smartTasks,
        ...(app.pending ? { pendingGrants: app.pending } : {}),
      },
    };
  });
  return out;
}

/** Declared catalogue. Validated at module load with every plan's offer required. */
const DECLARED: PlanCatalogueDefinition = {
  plans: {
    frontdesk_assistant_light: frontDeskPlan('assistant', 'light', 19),
    frontdesk_assistant_standard: frontDeskPlan('assistant', 'standard', 29),
    frontdesk_assistant_heavy: frontDeskPlan('assistant', 'heavy', 39),
    frontdesk_agent_team_light: frontDeskPlan('agent_team', 'light', 79),
    frontdesk_agent_team_standard: frontDeskPlan('agent_team', 'standard', 99),
    frontdesk_agent_team_heavy: frontDeskPlan('agent_team', 'heavy', 129),
    ...appPlans({ product: 'scheduled', name: 'Scheduled', grants: { scheduled: SCHEDULED_KEYS }, prices: [49, 59, 89] }),
    ...appPlans({ product: 'supercharged', name: 'Supercharged', grants: { desk: SUPERCHARGED_KEYS }, prices: [99, 129, 179] }),
    ...appPlans({ product: 'sorted', name: 'Sorted', grants: { field: SORTED_KEYS }, prices: [49, 59, 99] }),
    ...appPlans({ product: 'synced', name: 'Synced', grants: { synced: SYNCED_KEYS }, prices: [49, 59, 99] }),
    ...appPlans({ product: 'solo', name: 'Solo', grants: { solo: SOLO_KEYS }, prices: [49, 79, 149] }),
    skilled_course: {
      products: { academy: SKILLED_KEYS },
      offer: {
        product: 'skilled', displayName: 'Skilled, one course', amountCents: 5900, currency: 'AUD', gstIncluded: true,
        interval: 'course', description: 'One course in Skilled (SkilledAt.Work, the LMS). Priced per course, not per month.',
        included: ['One course in Skilled'], notIncluded: [], aiOption: null, smartTasks: null,
      },
    },
  },
  addOns: {},
};
export const PLAN_CATALOGUE: PlanCatalogue = validateCatalogue(DECLARED, { requireOffers: true });
