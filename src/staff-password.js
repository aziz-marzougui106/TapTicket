import { BRANCH_ID } from './ids.js';
import { staffPassword } from './auth.js';

const branchId = process.argv[2] ?? '';
const secret = process.env.STAFF_SECRET ?? '';
if (!BRANCH_ID.test(branchId) || secret.length < 16) {
  console.error('Usage: STAFF_SECRET=<at least 16 characters> npm run -s staff-password -- <branch-id>');
  process.exit(1);
}
console.log(staffPassword(secret, branchId));
