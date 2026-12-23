import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { Queue } from '../src/queue.js';
import { branchOfPath, createRouter } from '../src/router.js';
import { BRANCH, BRANCH_2, client, startProcess, staffAuth, tempDir, writeJson } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what) {
  const deadline = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(25);
  }
}

test('kill -9 under load loses no confirmed ticket and repeats no number', async (t) => {
  const dir = tempDir(t);
  const env = { DATA_DIR: dir, BRANCHES_FILE: writeJson(dir, 'b.json', [BRANCH]), RATE_LIMIT_PER_MINUTE: '100000' };
  const confirmed = new Map();
  for (let round = 0; round < 3; round += 1) {
    const cell = await startProcess(t, 'src/cell.js', env);
    const before = confirmed.size;
    let running = true;
    const visitors = Array.from({ length: 10 }, async () => {
      while (running) {
        try {
          const { id } = await cell.take();
          confirmed.set(id, null);
        } catch { return; }
      }
    });
    await until(() => confirmed.size > before + 100, 'tickets');
    cell.child.kill('SIGKILL');
    await once(cell.child, 'exit');
    running = false;
    await Promise.all(visitors);
  }
  const cell = await startProcess(t, 'src/cell.js', env);
  for (const id of confirmed.keys()) confirmed.set(id, (await cell.status(id)).number);
  assert.ok(confirmed.size > 300);
  assert.ok([...confirmed.values()].every(Number.isInteger), 'a confirmed ticket was lost');
  assert.equal(new Set(confirmed.values()).size, confirmed.size, 'a number was issued twice');
  const db = new Database(join(dir, 'branch-001.db'), { readonly: true });
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  db.close();
});

test('even two processes on one file never issue the same number', async (t) => {
  const dir = tempDir(t);
  new Queue(join(dir, 'q.db'), BRANCH).close();
  const script = `
    const { Queue } = await import('./src/queue.js');
    const { newSecret } = await import('./src/ids.js');
    const q = new Queue(${JSON.stringify(join(dir, 'q.db'))}, ${JSON.stringify(BRANCH)});
    for (let i = 0; i < 300; i += 1) q.issue(newSecret(), ${Date.now()});`;
  const children = [1, 2, 3].map(() => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' }));
  for (const [code] of await Promise.all(children.map((c) => once(c, 'exit')))) assert.equal(code, 0);
  const db = new Database(join(dir, 'q.db'), { readonly: true });
  assert.deepEqual(db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT number) d, MAX(number) m FROM ticket').get(), { n: 900, d: 900, m: 900 });
  db.close();
});

test('SIGTERM shuts a cell down cleanly', async (t) => {
  const dir = tempDir(t);
  const cell = await startProcess(t, 'src/cell.js', { DATA_DIR: dir, BRANCHES_FILE: writeJson(dir, 'b.json', [BRANCH]) });
  await cell.take();
  cell.child.kill('SIGTERM');
  assert.deepEqual(await once(cell.child, 'exit'), [0, null]);
  assert.doesNotMatch(cell.output(), /error/);
});

test('two cells behind a router: routing, isolation when one dies, recovery, moving a branch', async (t) => {
  const dirs = { a: tempDir(t), b: tempDir(t) };
  const startCell = (name, branches, port = '0') => startProcess(t, 'src/cell.js', {
    DATA_DIR: dirs[name], BRANCHES_FILE: writeJson(dirs[name], 'b.json', branches), TRUSTED_PROXIES: '1', RATE_LIMIT_PER_MINUTE: '2', PORT: port,
  });
  const a = await startCell('a', [BRANCH]);
  const b = await startCell('b', [BRANCH_2]);
  const directory = (map) => writeJson(dirs.a, 'directory.json', { cells: { a: a.base, b: b.base }, branches: map });
  const router = await startProcess(t, 'src/router.js', { DIRECTORY_FILE: directory({ 'branch-001': 'a', 'branch-002': 'b' }) });

  const one = await router.take('branch-001');
  const two = await router.take('branch-002');
  assert.equal(one.res.status, 303);
  assert.equal((await router.status(one.id)).number, 1);
  assert.equal((await router.status(two.id)).number, 1);
  assert.equal((await a.status(one.id)).number, 1);
  assert.equal((await a.request(`/api/ticket/${two.id}`)).status, 404, 'cells share nothing');
  assert.equal((await router.next('branch-002', 1, 0)).headers.get('location'), '/staff/branch-002?counter=1');
  assert.equal((await router.status(two.id)).status, 'called');
  assert.equal((await router.request('/staff/branch-002')).status, 401);
  assert.equal((await router.request('/staff/branch-002', { headers: { authorization: staffAuth('branch-002') } })).status, 200);
  assert.equal((await router.request('/t/nowhere')).status, 404);
  assert.equal((await router.request('/static/ticket.js')).status, 200);
  assert.equal((await router.request('/healthz')).status, 200);
  assert.equal((await router.post('/t/branch-001', { request: 'bad' })).status, 400);
  assert.equal((await router.take('branch-001', { headers: { origin: router.base } })).res.status, 303, 'Host survives the router');
  assert.equal((await router.take('branch-001', { headers: { 'x-forwarded-for': '9.9.9.9' } })).res.status, 429,
    'the router reports the real address');

  b.child.kill('SIGKILL');
  await once(b.child, 'exit');
  const down = await router.request(`/api/ticket/${two.id}`);
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('retry-after'), '5');
  assert.equal((await router.status(one.id)).number, 1, 'other cells are unaffected');

  const b2 = await startCell('b', [BRANCH_2], String(b.port));
  assert.equal((await router.status(two.id)).status, 'called', 'the queue is back after a restart');

  // Move branch-002 to cell a: stop, copy one file, start, switch the directory.
  b2.child.kill('SIGTERM');
  await once(b2.child, 'exit');
  a.child.kill('SIGTERM');
  await once(a.child, 'exit');
  const source = new Database(join(dirs.b, 'branch-002.db'));
  await source.backup(join(dirs.a, 'branch-002.db'));
  source.close();
  await startCell('a', [BRANCH, BRANCH_2], String(a.port));
  directory({ 'branch-001': 'a', 'branch-002': 'a' });
  router.child.kill('SIGHUP');
  await until(() => router.output().includes('reloaded'), 'reload');
  assert.equal((await router.status(two.id)).status, 'called');
  assert.equal((await router.status(one.id)).status, 'waiting');

  directory({ 'branch-001': 'missing' });
  router.child.kill('SIGHUP');
  await until(() => router.output().includes('unknown cell'), 'refused reload');
  assert.equal((await router.status(one.id)).status, 'waiting', 'a broken directory is not applied');
  router.child.kill('SIGTERM');
  assert.deepEqual(await once(router.child, 'exit'), [0, null]);
});

test('the router gives up on a cell that hangs', async (t) => {
  const stuck = http.createServer(() => {});
  stuck.listen(0, '127.0.0.1');
  await once(stuck, 'listening');
  const router = createRouter({ timeoutMs: 100, directory: new Map([['x', new URL(`http://127.0.0.1:${stuck.address().port}`)]]) });
  router.listen(0, '127.0.0.1');
  await once(router, 'listening');
  t.after(() => { for (const s of [router, stuck]) { s.closeAllConnections(); s.close(); } });
  assert.equal((await client(`http://127.0.0.1:${router.address().port}`).request('/t/x')).status, 503);
});

test('the branch is read from the URL alone', () => {
  const id = `branch-001.${'a'.repeat(22)}`;
  for (const path of ['/t/branch-001', '/staff/branch-001', '/staff/branch-001/next', `/ticket/${id}`, `/api/ticket/${id}`, `/api/ticket/${id}/cancel`]) {
    assert.equal(branchOfPath(path), 'branch-001', path);
  }
  for (const path of ['/', '/t', '/ticket/branch-001', '/api/other/x', '/healthz']) assert.equal(branchOfPath(path), null, path);
});
