/** Salt for access-decision subject hashes (issue #16). Read once at startup.
 * Unset or empty means no salt, which keeps the earlier behaviour. A value that is set must be at least
 * 32 characters, otherwise startup fails. The error names the variable and never echoes the value. */
export const ACCESS_AUDIT_SALT_VARIABLE = 'TITAN_ACCESS_AUDIT_SALT';
const MIN_SALT_LENGTH = 32;

export function readAccessAuditSalt(env = process.env) {
  const raw = env?.[ACCESS_AUDIT_SALT_VARIABLE];
  if (raw === undefined || raw === '') return '';
  if (typeof raw !== 'string' || raw.length < MIN_SALT_LENGTH) {
    throw new Error(`${ACCESS_AUDIT_SALT_VARIABLE} must be at least ${MIN_SALT_LENGTH} characters`);
  }
  return raw;
}
