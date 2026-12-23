import { readFileSync } from 'node:fs';
import { BRANCH_ID } from './ids.js';
import { LANGUAGES } from './i18n.js';

function check(ok, message) { if (!ok) throw new Error(`Invalid configuration: ${message}`); }

export function parseBranches(list) {
  check(Array.isArray(list) && list.length > 0, 'branches must be a non-empty array');
  const seen = new Set();
  for (const b of list) {
    check(BRANCH_ID.test(b?.id ?? ''), `branch id ${JSON.stringify(b?.id)}`);
    check(!seen.has(b.id), `duplicate branch ${b.id}`);
    seen.add(b.id);
    check(typeof b.name === 'string' && b.name.trim() !== '', `${b.id}: name is missing`);
    check(LANGUAGES.includes(b.language), `${b.id}: language must be one of ${LANGUAGES}`);
    check(Number.isInteger(b.counters) && b.counters > 0 && b.counters < 100, `${b.id}: counters must be 1-99`);
    check(typeof b.timeZone === 'string', `${b.id}: timeZone is missing`);
    try { new Intl.DateTimeFormat('en', { timeZone: b.timeZone }); } catch { check(false, `${b.id}: unknown timeZone ${b.timeZone}`); }
  }
  return list;
}

/** Which cell owns which branch. Used by the router. */
export function parseDirectory({ cells, branches } = {}) {
  check(cells && Object.keys(cells).length > 0, 'directory has no cells');
  check(branches && Object.keys(branches).length > 0, 'directory has no branches');
  for (const [name, url] of Object.entries(cells)) {
    check(URL.canParse(url) && new URL(url).protocol === 'http:', `cell ${name}: ${url} is not an http URL`);
  }
  for (const [id, cell] of Object.entries(branches)) {
    check(BRANCH_ID.test(id), `branch id ${id}`);
    check(Object.hasOwn(cells, cell), `branch ${id} points to unknown cell ${cell}`);
  }
  return new Map(Object.entries(branches).map(([id, cell]) => [id, new URL(cells[cell])]));
}

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function wholeNumber(env, name, fallback) {
  const raw = env[name] ?? String(fallback);
  check(/^\d{1,9}$/.test(raw), `${name} must be a whole number`);
  return Number(raw);
}

export function cellConfig(env) {
  const staffSecret = env.STAFF_SECRET ?? '';
  check(staffSecret.length >= 16, 'STAFF_SECRET must be set and at least 16 characters long');
  const rateLimit = wholeNumber(env, 'RATE_LIMIT_PER_MINUTE', 10);
  check(rateLimit > 0, 'RATE_LIMIT_PER_MINUTE must be at least 1');
  return {
    port: wholeNumber(env, 'PORT', 3000),
    dataDir: env.DATA_DIR ?? 'data',
    branches: parseBranches(readJson(env.BRANCHES_FILE ?? 'config/branches.json')),
    staffSecret,
    rateLimit,
    trustedProxies: wholeNumber(env, 'TRUSTED_PROXIES', 0),
    secureCookies: env.INSECURE_HTTP !== '1',
  };
}
