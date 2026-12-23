import { randomBytes } from 'node:crypto';

// A ticket id is "<branchId>.<128 random bits>". The branch prefix lets any router find
// the owning cell from the URL alone, without a lookup in a shared database.
export const BRANCH_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SECRET = /^[A-Za-z0-9_-]{22}$/;

export const newSecret = () => randomBytes(16).toString('base64url');
export const newTicketId = (branchId) => `${branchId}.${newSecret()}`;

/** Returns the branch id, or null when the ticket id is malformed. */
export function branchOfTicket(id) {
  const [branchId, secret, ...rest] = String(id).split('.');
  return rest.length === 0 && BRANCH_ID.test(branchId) && SECRET.test(secret ?? '') ? branchId : null;
}
