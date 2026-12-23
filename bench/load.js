// Measures one cell process under polling load, with a trickle of new tickets and calls.
// Usage: node bench/load.js [branches] [waiting per branch] [seconds] [via-router]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { newSecret } from '../src/ids.js';
import { Queue } from '../src/queue.js';

if (!isMainThread) {
  const { port, ids, seconds, connections } = workerData;
  const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
  const end = Date.now() + seconds * 1000;
  const latencies = [];
  let errors = 0;
  const get = (path) => new Promise((resolve) => {
    const start = performance.now();
    http.get({ port, agent, path }, (res) => {
      res.resume();
      res.on('end', () => { latencies.push(performance.now() - start); if (res.statusCode !== 200) errors += 1; resolve(); });
    }).on('error', () => { errors += 1; resolve(); });
  });
  await Promise.all(Array.from({ length: connections }, async () => {
    while (Date.now() < end) await get(`/api/ticket/${ids[Math.floor(Math.random() * ids.length)]}`);
  }));
  agent.destroy();
  parentPort.postMessage({ latencies: Float64Array.from(latencies), errors });
} else {
  const [branchCount = 200, waiting = 50, seconds = 10] = process.argv.slice(2, 5).map(Number);
  const viaRouter = process.argv[5] === 'via-router';
  const dir = mkdtempSync(join(tmpdir(), 'tapticket-bench-'));
  const branches = Array.from({ length: branchCount }, (_, i) =>
    ({ id: `b${i}`, name: `Branch ${i}`, language: 'de', timeZone: 'Europe/Zurich', counters: 3 }));
  writeFileSync(join(dir, 'branches.json'), JSON.stringify(branches));
  const ids = [];
  for (const branch of branches) {
    const queue = new Queue(join(dir, `${branch.id}.db`), branch);
    for (let i = 0; i < waiting + 4; i += 1) ids.push(queue.issue(newSecret(), Date.now()));
    for (let i = 0; i < 4; i += 1) queue.callNext(1, i, Date.now());
    queue.close();
  }
  const start = async (script, env) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: '0', ...env } });
    const [line] = await once(child.stdout, 'data');
    return { child, port: JSON.parse(line.toString().split('\n')[0]).port };
  };
  const cell = await start('src/cell.js', { DATA_DIR: dir, BRANCHES_FILE: join(dir, 'branches.json'),
    STAFF_SECRET: 'benchmark-only-secret', RATE_LIMIT_PER_MINUTE: '1000000' });
  let router;
  if (viaRouter) {
    writeFileSync(join(dir, 'directory.json'), JSON.stringify({ cells: { a: `http://127.0.0.1:${cell.port}` },
      branches: Object.fromEntries(branches.map((b) => [b.id, 'a'])) }));
    router = await start('src/router.js', { DIRECTORY_FILE: join(dir, 'directory.json') });
  }
  const port = (router ?? cell).port;

  // New visitors arrive while everyone else polls: 20 tickets per second across the cell.
  const writes = [];
  const writer = setInterval(async () => {
    const began = performance.now();
    const res = await fetch(`http://127.0.0.1:${port}/t/b${Math.floor(Math.random() * branchCount)}`,
      { method: 'POST', redirect: 'manual', body: new URLSearchParams({ request: newSecret() }) });
    writes.push(res.status === 303 ? performance.now() - began : NaN);
  }, 50);

  const results = await Promise.all(Array.from({ length: 4 }, async () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { port, ids, seconds, connections: 16 } });
    return (await once(worker, 'message'))[0];
  }));
  clearInterval(writer);
  const all = Float64Array.from(results.flatMap((r) => [...r.latencies])).sort();
  const at = (list, p) => Number(list[Math.floor(list.length * p)].toFixed(2));
  const sortedWrites = writes.filter((w) => !Number.isNaN(w)).sort((a, b) => a - b);
  const rps = Math.round(all.length / seconds);
  console.log(JSON.stringify({
    via: viaRouter ? 'router + cell' : 'cell', branches: branchCount, waitingPerBranch: waiting,
    pollsPerSecond: rps, visitorsAtOnePollPer4s: rps * 4,
    pollMs: { p50: at(all, 0.5), p99: at(all, 0.99) },
    ticketMs: { p50: at(sortedWrites, 0.5), p99: at(sortedWrites, 0.99) },
    errors: results.reduce((n, r) => n + r.errors, 0) + writes.filter(Number.isNaN).length,
  }));
  for (const p of [router, cell]) p?.child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}
