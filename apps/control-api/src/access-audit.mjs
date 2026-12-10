/** Access decision audit events (issue #16). One JSON line per allow or deny decision.
 * Fields are fixed: ts, event, decision, reason, subject_hash, route. Reasons are an enum, so no
 * free text reaches the line. The subject is hashed, never written raw. Tokens, codes and
 * secrets are never passed in, and the route is reduced to its path. */
import {createHash} from 'node:crypto';

export const ACCESS_REASONS = Object.freeze([
 'allowed',
 'unauthenticated',
 'method_not_allowed',
 'invalid_request',
 'account_not_authorised',
 'decision_unavailable',
]);

/** SHA-256 of the subject, truncated to 32 hex characters. Returns null when there is no subject. */
export function hashSubject(subject, salt = '') {
 if (typeof subject !== 'string' || subject === '') return null;
 return createHash('sha256').update(`${String(salt)}:${subject}`, 'utf8').digest('hex').slice(0, 32);
}

/** Keeps only the path of a route. The query string is dropped, so nothing carried in it is logged. */
function safeRoute(route) {
 if (typeof route !== 'string') return null;
 return route.split('?')[0].slice(0, 200);
}

/**
 * Returns emit({ decision, reason, subject, route }). decision is 'allow' or 'deny'.
 * write receives one JSON line without a newline. clock and salt are injectable for tests.
 * Emitting never throws, so an audit failure cannot change the response.
 */
export function createAccessAuditEmitter({ write = () => {}, clock = () => new Date().toISOString(), salt = '' } = {}) {
 return ({ decision, reason, subject, route } = {}) => {
  try {
   const line = {
    ts: clock(),
    event: 'access_decision',
    decision: decision === 'allow' ? 'allow' : 'deny',
    reason: ACCESS_REASONS.includes(reason) ? reason : 'invalid_request',
    subject_hash: hashSubject(subject, salt),
    route: safeRoute(route),
   };
   write(JSON.stringify(line));
  } catch { /* audit failure never alters the response */ }
 };
}
