/** Unified, company-scoped activity history (issue #36). Read-only and pure: no I/O, no clock reads, no mutation of inputs.
 *
 * Inputs are plain arrays, as read by the caller:
 *   ledgerEntries: entries from the privacy ledger store (privacy-ledger.mjs), each with organisationId and occurredAt.
 *   auditEvents: records from the activity recorder (packages/control-plane/src/activity-events.ts), each with
 *     organisationId and occurredAt.
 *
 * Output: one list for one company, newest first. Each item is built from an allowlist, so a field only appears if this
 * file names it. Personal and internal fields (actor identity, ledger receipts, recorder user, stripped-key lists and
 * any detail key that looks personal) are dropped. Events from any other company are never returned. */

const PERSONAL_KEY = /e-?mail|phone|mobile|address|birth|dob|name|ip_?address|ssn|passport|subject|actor|user|account/i;
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;

/** Drops any detail key that looks personal. Other flat values pass through unchanged. */
function safeDetail(detail) {
  const out = {};
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return out;
  for (const [key, value] of Object.entries(detail)) {
    if (PERSONAL_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function ledgerItem(entry) {
  return {
    source: 'privacy_ledger',
    occurredAt: entry.occurredAt,
    kind: entry.kind,
    action: entry.action ?? null,
    product: entry.product ?? null,
    purpose: entry.purpose ?? null,
    scope: entry.scope ?? null,
    siteId: entry.siteId ?? null,
    requestId: entry.requestId ?? null,
    provider: entry.provider ?? null,
  };
}

function auditItem(event) {
  return {
    source: 'audit',
    eventId: event.eventId ?? null,
    occurredAt: event.occurredAt,
    action: event.action,
    sourceProduct: event.sourceProduct,
    targetType: event.targetType,
    targetId: event.targetId,
    outcome: event.outcome,
    correlationId: event.correlationId ?? null,
    detail: safeDetail(event.detail),
  };
}

/** Newest first. Ties keep the later-appended record first, so the order is deterministic. */
function newestFirst(a, b) {
  if (a.occurredAt === b.occurredAt) return b.order - a.order;
  return a.occurredAt < b.occurredAt ? 1 : -1;
}

/**
 * Builds the activity list for one company.
 * Throws if organisationId is missing or not a non-empty string, so an unscoped read cannot happen by accident.
 */
export function buildActivityHistory({ organisationId, ledgerEntries = [], auditEvents = [], limit = DEFAULT_LIMIT } = {}) {
  if (typeof organisationId !== 'string' || organisationId.length === 0) throw new TypeError('activity history requires an organisationId');
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT;

  const rows = [];
  let order = 0;
  for (const entry of Array.isArray(ledgerEntries) ? ledgerEntries : []) {
    if (entry?.organisationId !== organisationId || typeof entry.occurredAt !== 'string') continue;
    rows.push({ order: order++, occurredAt: entry.occurredAt, item: ledgerItem(entry) });
  }
  for (const event of Array.isArray(auditEvents) ? auditEvents : []) {
    if (event?.organisationId !== organisationId || typeof event.occurredAt !== 'string') continue;
    rows.push({ order: order++, occurredAt: event.occurredAt, item: auditItem(event) });
  }

  rows.sort(newestFirst);
  return rows.slice(0, cap).map((r) => r.item);
}
