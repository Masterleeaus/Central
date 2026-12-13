/** Provider-agnostic billing adapter boundary (issue #35). An adapter is the only code that knows a provider's
 * payload format. It verifies a delivery and turns it into a ProviderEvent. It never receives or stores card
 * data, bank details or provider API keys: the event carries only the subscription state and identifiers.
 */
import type { SubscriptionSnapshot } from './subscription-model.js';
import type { WebhookVerification } from './webhook-verifier.js';

export interface ProviderRequest {
  /** Exact bytes received. Signatures are checked over these bytes, before any JSON parsing. */
  readonly rawBody: string;
  /** Lower-case header names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface ProviderEvent {
  readonly provider: string;
  /** The provider's unique event id. Used for dedupe, and kept as the tie-break in ordering. */
  readonly providerEventId: string;
  readonly subscriptionId: string;
  /** Our organisation id, copied from the checkout metadata that the provider signed. */
  readonly organisationId: string;
  /** When the provider says the change happened (ISO 8601). Used for ordering, not the delivery time. */
  readonly occurredAt: string;
  readonly snapshot: SubscriptionSnapshot;
}

export class AdapterParseError extends Error {
  constructor(message: string) { super(message); this.name = 'AdapterParseError'; }
}

/** The provider's API could not be reached or answered in a way a later retry may fix. Thrown by an adapter's
 * `resolve`; the lifecycle lets it through without recording anything, and the route answers 503 so the provider
 * redelivers. `code` is a fixed outcome code, safe to log; the message never holds a token, secret or body. */
export class ProviderUnavailableError extends Error {
  constructor(readonly code: string) { super(`billing provider unavailable: ${code}`); this.name = 'ProviderUnavailableError'; }
}

export interface BillingProviderAdapter {
  /** Stable provider name, stored with every event. */
  readonly name: string;
  /** Verifies the delivery. The secret is owned by the caller and passed per call. */
  verify(request: ProviderRequest, secret: string, now: Date): WebhookVerification;
  /** Parses a verified body. Throws AdapterParseError for any shape it does not recognise. */
  parse(rawBody: string): ProviderEvent;
  /** Optional async form of `parse`, for events that need data from the provider's API (for example a renewal, whose
   * payload carries only a subscription id). When present the lifecycle calls it instead of `parse`, and only after
   * `verify` succeeded. Throws AdapterParseError for an invalid payload and ProviderUnavailableError for a fault that a
   * redelivery may fix. */
  resolve?(rawBody: string): Promise<ProviderEvent>;
}
