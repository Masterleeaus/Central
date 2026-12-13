import { frontDeskPlanLevel, resolveGrants } from './plan-catalogue.js';
export const SUBSCRIPTION_STATES = ['trial', 'active', 'grace', 'cancelled', 'refunded', 'expired'];
export function isSubscriptionState(value) {
    return typeof value === 'string' && SUBSCRIPTION_STATES.includes(value);
}
/** Allowed transitions. A self-transition is a renewal or a date update, not a state change.
 * `refunded` and `expired` are terminal: no later event can move a subscription back to an access state.
 * Starting a new paid period after expiry is a new subscription id. */
export const SUBSCRIPTION_TRANSITIONS = Object.freeze({
    trial: ['trial', 'active', 'grace', 'cancelled', 'refunded', 'expired'],
    active: ['active', 'grace', 'cancelled', 'refunded', 'expired'],
    grace: ['grace', 'active', 'cancelled', 'refunded', 'expired'],
    cancelled: ['cancelled', 'active', 'refunded', 'expired'],
    refunded: ['refunded'],
    expired: ['expired'],
});
/** A subscription with no recorded state may start only in these states. */
export const INITIAL_SUBSCRIPTION_STATES = Object.freeze(['trial', 'active']);
export function isAllowedTransition(from, to) {
    if (from === undefined)
        return INITIAL_SUBSCRIPTION_STATES.includes(to);
    return SUBSCRIPTION_TRANSITIONS[from].includes(to);
}
export class SubscriptionMappingError extends Error {
    constructor(message) { super(message); this.name = 'SubscriptionMappingError'; }
}
export const APPLICATION_IDS = Object.freeze(['field', 'desk', 'academy']);
/** Applications with no legacy id. A change is produced for one only when the plan or an add-on grants it, so a plan
 * for a legacy application maps exactly as before (one change per legacy application). */
export const CANONICAL_GRANT_APPLICATION_IDS = Object.freeze(['scheduled', 'synced', 'solo']);
/** Access states grant features while the expiry allows. Anything else grants nothing. */
const ACCESS_GRANT_STATES = new Set(['active', 'trialing']);
export function isAccessGrantState(state) { return ACCESS_GRANT_STATES.has(state); }
function required(snapshot, field) {
    const value = snapshot[field];
    if (!value)
        throw new SubscriptionMappingError(`${snapshot.state} requires ${field}`);
    return value;
}
/** Deterministic mapping from one subscription snapshot to one entitlement change per application.
 *  - trial     -> trialing until trialEndsAt
 *  - active    -> active until periodEndsAt
 *  - grace     -> active until graceEndsAt (payment failed; access continues only for the grace window)
 *  - cancelled -> active until accessEndsAt when given; otherwise revoked now (TO DECIDE)
 *  - refunded  -> revoked, no features
 *  - expired   -> expired, no features
 * An application that the plan and add-ons do not cover is always revoked with no features. Scheduled, Synced and
 * Solo appear only when the plan or an add-on grants them.
 * Throws SubscriptionMappingError or CatalogueError; the caller must treat both as a rejected event. */
export function mapSubscriptionToEntitlements(snapshot, catalogue) {
    const grants = resolveGrants(catalogue, snapshot.planId, snapshot.addOnIds);
    let access;
    switch (snapshot.state) {
        case 'trial':
            access = { state: 'trialing', expiresAt: required(snapshot, 'trialEndsAt'), granting: true };
            break;
        case 'active':
            access = { state: 'active', expiresAt: required(snapshot, 'periodEndsAt'), granting: true };
            break;
        case 'grace':
            access = { state: 'active', expiresAt: required(snapshot, 'graceEndsAt'), granting: true };
            break;
        case 'cancelled':
            access = snapshot.accessEndsAt
                ? { state: 'active', expiresAt: snapshot.accessEndsAt, granting: true }
                : { state: 'revoked', expiresAt: null, granting: false };
            break;
        case 'refunded':
            access = { state: 'revoked', expiresAt: null, granting: false };
            break;
        case 'expired':
            access = { state: 'expired', expiresAt: null, granting: false };
            break;
        default: throw new SubscriptionMappingError('unknown subscription state');
    }
    const applications = [...APPLICATION_IDS, ...CANONICAL_GRANT_APPLICATION_IDS.filter(id => grants.has(id))];
    return applications.map((applicationId) => {
        const features = grants.get(applicationId);
        if (features && features.length > 0 && access.granting) {
            return { applicationId, state: access.state, features: [...features], expiresAt: access.expiresAt };
        }
        return { applicationId, state: features ? access.state : 'revoked', features: [], expiresAt: null };
    });
}
/** When access from one subscription snapshot ends: the trial, period, grace or paid access end, or null when the
 * snapshot gives no access (refunded, expired, cancelled without an access end). Recorded on the billing ledger
 * (titan.billing_subscriptions.access_until, migration 0044) so Smart Task limits can find the current plan.
 * Throws SubscriptionMappingError when a required date is missing. */
export function subscriptionAccessUntil(snapshot) {
    switch (snapshot.state) {
        case 'trial': return required(snapshot, 'trialEndsAt');
        case 'active': return required(snapshot, 'periodEndsAt');
        case 'grace': return required(snapshot, 'graceEndsAt');
        case 'cancelled': return snapshot.accessEndsAt ?? null;
        case 'refunded':
        case 'expired': return null;
        default: throw new SubscriptionMappingError('unknown subscription state');
    }
}
/** What a Front Desk site's plan_level (GET /api/tzfd/entitlements, contract tzfd-entitlements/1) should be for one
 * subscription snapshot. The paid level holds in trial, active, grace and in cancelled with an access end, until
 * `until`; refunded, expired and cancelled without an access end return the site to the free plugin. Pure: the
 * billing route passes the result to the Front Desk plan level writer (docs/SUBSCRIPTIONS.md). Throws SubscriptionMappingError
 * for a plan that is not a Front Desk plan, and CatalogueError for an unknown plan. */
export function frontDeskPlanLevelForSnapshot(snapshot, catalogue) {
    const level = frontDeskPlanLevel(catalogue, snapshot.planId);
    if (level === null)
        throw new SubscriptionMappingError(`plan "${snapshot.planId}" is not a Front Desk plan`);
    switch (snapshot.state) {
        case 'trial': return { planLevel: level, until: required(snapshot, 'trialEndsAt') };
        case 'active': return { planLevel: level, until: required(snapshot, 'periodEndsAt') };
        case 'grace': return { planLevel: level, until: required(snapshot, 'graceEndsAt') };
        case 'cancelled': return snapshot.accessEndsAt ? { planLevel: level, until: snapshot.accessEndsAt } : { planLevel: 'free', until: null };
        case 'refunded':
        case 'expired': return { planLevel: 'free', until: null };
        default: throw new SubscriptionMappingError('unknown subscription state');
    }
}
