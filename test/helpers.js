import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { staffPassword } from '../src/auth.js';
import { newSecret } from '../src/ids.js';
import { Queue } from '../src/queue.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const NOON = Date.parse('2026-06-15T10:00:00Z'); // 12:00 in Zurich
export const SECRET = 'test-secret-0123456789';
export const BRANCH = { id: 'branch-001', name: 'Test <Branch>', language: 'de', timeZone: 'Europe/Zurich', counters: 3 };
export const BRANCH_2 = { id: 'branch-002', name: 'Lugano', language: 'it', timeZone: 'Europe/Zurich', counters: 1 };

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tapticket-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts the real HTTP app on a random port with a clock the test controls. */
export async function startApp(t, options = {}) {
  const dir = tempDir(t);
  const clock = { now: NOON };
  const logs = [];
  const branches = new Map([BRANCH, BRANCH_2].map((branch) =>
    [branch.id, { branch, queue: new Queue(join(dir, `${branch.id}.db`), branch) }]));
  const server = createApp({
    branches, staffSecret: SECRET, rateLimit: 1000, clock: () => clock.now, log: (e) => logs.push(e), ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const { queue } of branches.values()) queue.close();
  });
  return { ...client(`http://127.0.0.1:${server.address().port}`), clock, logs, dir, branches };
}

export const staffAuth = (branchId) =>
  `Basic ${Buffer.from(`staff:${staffPassword(SECRET, branchId)}`).toString('base64')}`;

export function client(base) {
  const request = (path, options = {}) => fetch(base + path, { redirect: 'manual', ...options });
  const post = (path, form = {}, headers = {}) =>
    request(path, { method: 'POST', body: new URLSearchParams(form), headers });
  const take = async (branchId = BRANCH.id, { key = newSecret(), headers } = {}) => {
    const res = await post(`/t/${branchId}`, { request: key }, headers);
    return { res, id: res.headers.get('location')?.replace('/ticket/', ''), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const next = (branchId, counter, last) =>
    post(`/staff/${branchId}/next`, { counter, last }, { authorization: staffAuth(branchId) });
  const status = async (id) => (await request(`/api/ticket/${id}`)).json();
  return { base, request, post, take, next, status };
}

/** Starts src/cell.js or src/router.js as a real process and waits until it listens. */
export async function startProcess(t, script, env) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: '0', STAFF_SECRET: SECRET, INSECURE_HTTP: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  t.after(() => child.kill('SIGKILL'));
  const deadline = Date.now() + 10_000;
  while (!/"port":\d+/.test(output)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`${script} did not start: ${output}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  const port = Number(/"port":(\d+)/.exec(output)[1]);
  return { child, port, output: () => output, ...client(`http://127.0.0.1:${port}`) };
}

export function writeJson(dir, name, value) {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}
