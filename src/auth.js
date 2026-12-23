import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Each branch gets its own password, derived from one secret. A leaked one opens one branch only. */
export const staffPassword = (secret, branchId) =>
  createHmac('sha256', secret).update(`staff:${branchId}`).digest('base64url').slice(0, 20);

const digest = (s) => createHash('sha256').update(s).digest();

/** Checks an HTTP Basic header. The user name is ignored. */
export function staffAllowed(header, secret, branchId) {
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? '')?.[1];
  if (!encoded) return false;
  const credentials = Buffer.from(encoded, 'base64').toString();
  const password = credentials.slice(credentials.indexOf(':') + 1);
  return timingSafeEqual(digest(password), digest(staffPassword(secret, branchId)));
}
