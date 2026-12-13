export class AdapterParseError extends Error {
    constructor(message) { super(message); this.name = 'AdapterParseError'; }
}
/** The provider's API could not be reached or answered in a way a later retry may fix. Thrown by an adapter's
 * `resolve`; the lifecycle lets it through without recording anything, and the route answers 503 so the provider
 * redelivers. `code` is a fixed outcome code, safe to log; the message never holds a token, secret or body. */
export class ProviderUnavailableError extends Error {
    code;
    constructor(code) {
        super(`billing provider unavailable: ${code}`);
        this.code = code;
        this.name = 'ProviderUnavailableError';
    }
}
