import type { GrantApplicationId } from './contracts.js';
/** Products the owner prices (2026-12-13). Display grouping only; grants are keyed by application id. */
export declare const CATALOGUE_PRODUCTS: readonly ["frontdesk", "scheduled", "supercharged", "sorted", "synced", "solo", "skilled"];
export type CatalogueProduct = (typeof CATALOGUE_PRODUCTS)[number];
/** The three AI options of each app plan. Front Desk and Skilled plans have none (null). */
export declare const AI_OPTIONS: readonly ["own_keys", "standard_ai", "unlimited_ai"];
export type AiOption = (typeof AI_OPTIONS)[number];
export declare const BILLING_INTERVALS: readonly ["month", "course"];
export type BillingInterval = (typeof BILLING_INTERVALS)[number];
/** Front Desk usage levels (Light, Standard, Heavy). The owner gave no Smart Task numbers for them. */
export declare const FRONT_DESK_USAGE_LEVELS: readonly ["light", "standard", "heavy"];
export type FrontDeskUsageLevel = (typeof FRONT_DESK_USAGE_LEVELS)[number];
/** Values of titan.front_desk_sites.plan_level that a paid Front Desk plan stands for (migration 0031). */
export declare const FRONT_DESK_PAID_PLAN_LEVELS: readonly ["assistant", "agent_team"];
export type FrontDeskPlanLevel = (typeof FRONT_DESK_PAID_PLAN_LEVELS)[number];
/** Standard AI: up to this many Smart Tasks a day, per app (owner decision 2026-12-13). */
export declare const STANDARD_AI_SMART_TASKS_PER_DAY = 200;
/** Unlimited AI: fair use of this many Smart Tasks a month (owner decision 2026-12-13). */
export declare const UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH = 150000;
/** OPEN owner question: does the Unlimited AI fair use count per app or across the whole account? Counted per app
 * for now. This is the one setting to change; every Unlimited AI plan reads it. */
export declare const UNLIMITED_AI_FAIR_USE_SCOPE: 'per_app' | 'per_account';
/** Smart Task allowance of a plan. Central does not enforce it yet (docs/SUBSCRIPTIONS.md, "Smart Task limits"). */
export type SmartTaskAllowance = 
/** Own AI keys: Central sets no Smart Task limit. */
{
    readonly kind: 'own_keys';
} | {
    readonly kind: 'daily_limit';
    readonly perDay: number;
    readonly scope: 'per_app';
} | {
    readonly kind: 'monthly_fair_use';
    readonly perMonth: number;
    readonly scope: 'per_app' | 'per_account';
};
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
    readonly frontDesk?: {
        readonly planLevel: FrontDeskPlanLevel;
        readonly usage: FrontDeskUsageLevel;
    };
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
export declare class CatalogueError extends Error {
    readonly problems: readonly string[];
    constructor(problems: readonly string[]);
}
/** Features an application may grant: exactly the actions its registry declares (any role). */
export declare function knownFeatures(applicationId: GrantApplicationId): ReadonlySet<string>;
export interface ValidateOptions {
    /** Every plan must carry an offer (the declared catalogue). Default false, so small test catalogues stay short. */
    requireOffers?: boolean;
}
/** Validates a catalogue and returns a frozen copy. Throws CatalogueError listing every problem found. */
export declare function validateCatalogue(input: unknown, options?: ValidateOptions): PlanCatalogue;
/** Grants for one subscription: the plan plus any add-ons, merged per application. Unknown ids throw. */
export declare function resolveGrants(catalogue: PlanCatalogue, planId: string, addOnIds: readonly string[]): ReadonlyMap<GrantApplicationId, readonly string[]>;
/** Applications a plan and its add-ons grant features in. A plan with pending grants covers none. Unknown ids throw. */
export declare function coveredApplications(catalogue: PlanCatalogue, planId: string, addOnIds: readonly string[]): ReadonlySet<GrantApplicationId>;
/** Smart Task allowance of a plan, or null when it has none or no offer. Unknown ids throw. */
export declare function smartTaskAllowance(catalogue: PlanCatalogue, planId: string): SmartTaskAllowance | null;
/** The Front Desk plan level (titan.front_desk_sites.plan_level) a plan stands for, or null for any other plan. */
export declare function frontDeskPlanLevel(catalogue: PlanCatalogue, planId: string): FrontDeskPlanLevel | null;
export declare const PLAN_CATALOGUE: PlanCatalogue;
