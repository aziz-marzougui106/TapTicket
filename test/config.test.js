import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { staffAllowed, staffPassword } from '../src/auth.js';
import { cellConfig, parseBranches, parseDirectory, readJson } from '../src/config.js';
import { LANGUAGES, MESSAGES } from '../src/i18n.js';
import { BRANCH, SECRET } from './helpers.js';

test('the shipped configuration files are valid', () => {
  parseBranches(readJson('config/branches.json'));
  parseDirectory(readJson('config/directory.example.json'));
});

test('invalid branches are refused at startup', () => {
  const bad = [[], {}, [null], [BRANCH, BRANCH], [{ ...BRANCH, id: 'Has Space' }], [{ ...BRANCH, id: '../x' }], [{ ...BRANCH, name: ' ' }],
    [{ ...BRANCH, language: 'xx' }], [{ ...BRANCH, counters: 0 }], [{ ...BRANCH, counters: '3' }], [{ ...BRANCH, counters: 100 }],
    [{ ...BRANCH, timeZone: 'Mars/Base' }], [{ ...BRANCH, timeZone: undefined }]];
  for (const list of bad) assert.throws(() => parseBranches(list), /Invalid configuration/, JSON.stringify(list));
});

test('invalid directories are refused', () => {
  const cells = { a: 'http://localhost:1' };
  const bad = [undefined, {}, { cells }, { cells: {}, branches: { x: 'a' } }, { cells, branches: {} }, { cells, branches: { x: 'b' } },
    { cells, branches: { 'X Y': 'a' } }, { cells: { a: 'nope' }, branches: { x: 'a' } }, { cells: { a: 'https://h' }, branches: { x: 'a' } },
    { cells, branches: { x: 'toString' } }];
  for (const d of bad) assert.throws(() => parseDirectory(d), /Invalid configuration/, JSON.stringify(d));
  assert.equal(parseDirectory({ cells, branches: { x: 'a' } }).get('x').port, '1');
});

test('settings are validated and default to the safe choice', () => {
  const env = { STAFF_SECRET: SECRET };
  const config = cellConfig(env);
  assert.deepEqual([config.port, config.rateLimit, config.trustedProxies, config.secureCookies], [3000, 10, 0, true]);
  assert.equal(cellConfig({ ...env, INSECURE_HTTP: '1' }).secureCookies, false);
  for (const wrong of [{}, { STAFF_SECRET: 'short' }, { ...env, PORT: 'abc' }, { ...env, RATE_LIMIT_PER_MINUTE: '0' }, { ...env, TRUSTED_PROXIES: '-1' }]) {
    assert.throws(() => cellConfig(wrong), /Invalid configuration/, JSON.stringify(wrong));
  }
});

test('a cell without a staff secret refuses to start', () => {
  const env = { ...process.env, PORT: '0' };
  delete env.STAFF_SECRET;
  const { status, stderr } = spawnSync(process.execPath, ['src/cell.js'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(status, 1);
  assert.match(stderr, /STAFF_SECRET/);
});

test('the password command prints a password that works', () => {
  const run = (id, secret) => spawnSync(process.execPath, ['src/staff-password.js', id],
    { env: { ...process.env, STAFF_SECRET: secret }, encoding: 'utf8' });
  const password = run('branch-001', SECRET).stdout.trim();
  assert.equal(password, staffPassword(SECRET, 'branch-001'));
  assert.equal(password.length, 20);
  assert.ok(staffAllowed(`Basic ${btoa(`anyone:${password}`)}`, SECRET, 'branch-001'));
  assert.ok(!staffAllowed(`Basic ${btoa(`anyone:${password}`)}`, SECRET, 'branch-002'));
  assert.equal(run('Bad Id', SECRET).status, 1);
  assert.equal(run('branch-001', 'short').status, 1);
});

test('every language has every text, and every text is used', () => {
  const keys = Object.keys(MESSAGES.en).sort();
  const source = readFileSync('src/views.js', 'utf8') + readFileSync('src/app.js', 'utf8');
  for (const lang of LANGUAGES) {
    assert.deepEqual(Object.keys(MESSAGES[lang]).sort(), keys, lang);
    for (const [key, text] of Object.entries(MESSAGES[lang])) {
      assert.ok(typeof text === 'string' && text.trim() === text && text !== '', `${lang}.${key}`);
      if (lang !== 'en') assert.notEqual(text, MESSAGES.en[key], `${lang}.${key} is not translated`);
    }
  }
  for (const key of keys) assert.match(source, new RegExp(`t\\.${key}\\b|'${key}'`), `${key} is unused`);
  for (const [, key] of source.matchAll(/\bt\.([a-zA-Z]+)\b/g)) assert.ok(keys.includes(key), `${key} has no text`);
});

test('no test is skipped or focused', () => {
  for (const file of readdirSync('test').filter((f) => f.endsWith('.test.js'))) {
    assert.doesNotMatch(readFileSync(`test/${file}`, 'utf8'), /\.(skip|only|todo)\(|\b(skip|only|todo): /, file);
  }
});
