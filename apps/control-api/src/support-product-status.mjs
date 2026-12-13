/** Live product health for the support console (issues #29 and #39).
 *
 * Wires probeProduct (packages/control-plane/src/product-probe.ts) in as the support console's productStatus.
 * Off by default: createOperatorPlane builds it only when TITAN_SUPPORT_PRODUCT_PROBES=1 and the support console is on.
 *
 * - Only products in the validated registry are probed, at their registered service origin. Nothing from the request
 *   (organisation id, operator, grant) is sent to the product. No credentials are sent.
 * - Each probe request has its own timeout, and the support handler bounds the whole call again.
 * - The answer is reduced to a status (ok, degraded, down), a checked-at time, and a reason code from a fixed list.
 *   Remote bodies, versions, origins and error text are never returned.
 * - The probe is a service-level check, the same for every organisation. It never reads or writes tenant data and is
 *   never read by access checks.
 */
import { probeProduct } from '../../../packages/control-plane/dist/index.js';

/** Per request. probeProduct makes two requests in sequence, so two of these fit inside SUPPORT_PRODUCT_TIMEOUT_MS. */
export const SUPPORT_PROBE_REQUEST_TIMEOUT_MS = 600;
export const SUPPORT_PROBE_MAX_BODY_BYTES = 4096;
/** Reason codes probeProduct can return. Anything else is dropped. */
export const SUPPORT_PROBE_REASONS = Object.freeze([
  'not_configured', 'timeout', 'network_error', 'redirect', 'http_status', 'body_too_large', 'invalid_body',
  'health_not_ok', 'contract_incompatible',
]);

/** Maps one probe result to the support console report. Pure. */
export function probeResultToStatus(result, checkedAt) {
  const reason = (r) => (SUPPORT_PROBE_REASONS.includes(r) ? r : 'network_error');
  if (result?.health?.ok === true && result?.version?.ok === true) return { status: 'ok', checkedAt };
  // Health answered but the contract does not match or could not be read: reachable, not fully usable.
  if (result?.health?.ok === true) return { status: 'degraded', checkedAt, reason: reason(result?.version?.reason) };
  return { status: 'down', checkedAt, reason: reason(result?.health?.reason) };
}

/**
 * productStatus(productId, organisationId) for createSupportHandler.
 * registry: the validated product registry (loadProductRegistry). fetch: injected; the server passes global fetch.
 * Returns null for a product with no registered service origin, so the console reports it as not configured.
 */
export function createProbeProductStatus({
  registry, fetch: fetchImpl, clock = () => Date.now(),
  requestTimeoutMs = SUPPORT_PROBE_REQUEST_TIMEOUT_MS, maxBodyBytes = SUPPORT_PROBE_MAX_BODY_BYTES,
} = {}) {
  if (!Array.isArray(registry) || registry.length === 0) throw new TypeError('product registry required');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch required');
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 5000) throw new TypeError('invalid probe timeout');
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 64 || maxBodyBytes > 65536) throw new TypeError('invalid probe body limit');
  const products = new Map(registry.map((p) => [p.id, p]));
  // The organisation id is accepted to match the productStatus signature and is deliberately unused.
  return async function productStatus(productId /* , organisationId */) {
    const product = products.get(productId);
    if (!product || product.serviceOrigin === null) return null;
    const result = await probeProduct(product, { fetch: fetchImpl, timeoutMs: requestTimeoutMs, maxBodyBytes });
    return probeResultToStatus(result, new Date(clock()).toISOString());
  };
}
