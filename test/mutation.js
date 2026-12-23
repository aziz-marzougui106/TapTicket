// Tests the tests: plants one bug at a time in a copy of the project and expects the suite to fail.
// A surviving bug means a gap in the tests, and makes this command fail.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FAST = ['queue', 'model', 'http', 'config'];
const Q = 'src/queue.js', A = 'src/app.js', R = 'src/router.js', T = 'public/ticket.js', S = 'public/staff.js';
const MUTANTS = [
  [Q, 'NO_SHOW_MS = 10 * MINUTE', 'NO_SHOW_MS = 11 * MINUTE'],
  [Q, 'RETENTION_MS = 24', 'RETENTION_MS = 25'],
  [Q, 'COALESCE(MAX(number), 0) + 1', 'COALESCE(MAX(number), 0) + 2'],
  [Q, 'FROM ticket WHERE day = @day`', 'FROM ticket`'],
  [Q, 'ORDER BY number LIMIT 1)`', 'ORDER BY number DESC LIMIT 1)`'],
  [Q, 'AND day = ? AND number < ?', 'AND day = ? AND number <= ?'],
  [Q, "WHERE status = 'called' AND counter = @counter\"", "WHERE status = 'called'\""],
  [Q, "WHERE id = @id AND status IN ('waiting','called')", 'WHERE id = @id'],
  [Q, "WHERE status = 'waiting' AND day < @day\"", "WHERE status = 'waiting'\""],
  [Q, "finished_at = expires_at WHERE status = 'called' AND expires_at <= ?", "finished_at = expires_at WHERE status = 'called' AND expires_at < ?"],
  [Q, "!== expectedLast) return 'stale'", "< 0) return 'stale'"],
  [Q, 'if (existing) return existing.id;', ''],
  [Q, 'timeZone: branch.timeZone, year', "timeZone: 'UTC', year"],
  [Q, 'interval * (ahead + 1)', 'interval * ahead'],
  [Q, 'if (calls.length < 3) return null;', 'if (calls.length < 2) return null;'],
  [Q, ' AND day IN (SELECT day FROM daily_stats)\'', "'"],
  [Q, "HAVING SUM(status IN ('waiting','called')) = 0", ''],
  [Q, 'this.#q.purge.run(now - RETENTION_MS);', ''],
  [Q, 'if (this.#q.callDue.get(now) ||', 'if ('],
  [Q, "|| this.#q.dayDue.get(this.dayOf(now))", ''],
  [Q, '(waits[mid - 1] + waits[mid]) / 2', 'waits[mid]'],
  [Q, 'UNIQUE (day, number),', ''],
  [Q, "CREATE UNIQUE INDEX one_called_per_counter ON ticket (counter) WHERE status = 'called';", ''],
  [Q, "counter > this.#branch.counters", 'false'],
  [A, "if (foreign) throw", 'if (false) throw'],
  [A, "!['same-origin', 'none'].includes(site)", "!['same-origin', 'same-site', 'none'].includes(site)"],
  [A, 'if (!staffAllowed(req.headers.authorization, staffSecret, id))', 'if (!req.headers.authorization)'],
  [A, 'hops.length - 1 - trustedProxies', '0'],
  [A, '`${branch.id} ${clientIp(req)}`', '`${clientIp(req)}`'],
  [A, '!queue.hasRequest(requestKey) && ', ''],
  [A, "; HttpOnly; SameSite=Lax", '; SameSite=Lax'],
  [A, "secureCookies ? '; Secure' : ''", "''"],
  [A, "'Cache-Control': 'no-store',", ''],
  [A, "'Referrer-Policy': 'same-origin',", ''],
  [A, 'if (!known) log(', 'if (false) log('],
  [A, 'if (ticket) return redirect(`/ticket/${ticket}`);', ''],
  [A, "if (size > MAX_BODY) throw new HttpError(413, 'badRequest', { headers: { Connection: 'close' } });", ''],
  [A, 'branches.values().next().value.queue.waitingCount(now);', ''],
  [A, "return redirect(`/staff/${branch.id}?counter=${counter}${result === 'stale' ? '&stale=1' : ''}`)", 'return redirect(`/staff/${branch.id}?counter=${counter}`)'],
  ['src/auth.js', '`staff:${branchId}`', "'staff'"],
  ['src/rate-limit.js', 'count >= this.#limit', 'count > this.#limit'],
  ['src/rate-limit.js', 'this.#counts.clear();', ''],
  ['src/i18n.js', '.sort((a, b) => b.q - a.q)', ''],
  ['src/views.js', '.replace(/[&<>"\']/g, (c) => ENTITIES[c])', ''],
  ['src/config.js', 'staffSecret.length >= 16', 'staffSecret.length >= 0'],
  ['src/ids.js', 'randomBytes(16)', 'randomBytes(8)'],
  ['locales/fr.json', '"yourTurn": "C\'est à vous",', ''],
  [R, "[req.headers['x-forwarded-for'], req.socket.remoteAddress]", "[req.headers['x-forwarded-for']]", 'processes'],
  [R, "if (!cell) return fail(res, 404, 'Not found');", 'if (!cell) return res.destroy();', 'processes'],
  [R, 'upstream.setTimeout(timeoutMs,', 'upstream.setTimeout(0,', 'processes'],
  [R, "fail(res, 503, 'This branch", "fail(res, 200, 'This branch", 'processes'],
  ['src/cell.js', 'for (const { queue } of branches.values()) queue.close();\n    process.exit(0);', 'process.exit(1);', 'processes'],
  [T, 'const POLL_MS = 4000;', 'const POLL_MS = 7000;', 'browser'],
  [T, "document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });", '', 'browser'],
  [T, "ticket.status === 'called' && root.dataset.status !== 'called'", "ticket.status === 'called'", 'browser'],
  [T, 'offline.hidden = failures === 0;', '', 'browser'],
  [T, '2 ** serverErrors', '1 ** serverErrors', 'browser'],
  [T, "el.hidden = !el.dataset.show.split(' ').includes(ticket.status);", '', 'browser'],
  [S, 'setTimeout(refresh, 4000);\n})();', '})();', 'browser'],
  ['public/style.css', 'body:has([data-status="called"]) { background: #0a6b35; color: #fff; }', '', 'browser'],
];

const root = mkdtempSync(join(tmpdir(), 'tapticket-mutation-'));
let created = 0;

function makeCopy() {
  const dir = join(root, String(created += 1));
  for (const part of ['src', 'public', 'locales', 'config', 'test', 'package.json']) cpSync(part, join(dir, part), { recursive: true });
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  return dir;
}

function suitePasses(dir, suites) {
  const child = spawn(process.execPath, ['--test', '--test-force-exit', ...suites.map((s) => `test/${s}.test.js`)],
    { cwd: dir, stdio: 'ignore' });
  const limit = setTimeout(() => child.kill('SIGKILL'), 240_000); // a suite that hangs has not passed
  return new Promise((done) => { child.on('exit', (code) => { clearTimeout(limit); done(code === 0); }); });
}

let failed = false;
try {
  if (!await suitePasses(makeCopy(), [...FAST, 'processes', 'browser'])) throw new Error('The suite fails without any planted bug. Fix that first.');
  const queue = MUTANTS.entries();
  let survivors = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const [i, [file, from, to, suite]] of queue) {
      const dir = makeCopy();
      const source = readFileSync(join(dir, file), 'utf8');
      if (source.split(from).length !== 2) throw new Error(`Bug ${i + 1} no longer matches ${file} exactly once: ${from}`);
      writeFileSync(join(dir, file), source.replace(from, () => to));
      const survived = await suitePasses(dir, suite ? [suite] : FAST);
      if (survived) survivors += 1;
      console.log(`${survived ? 'SURVIVED' : 'caught  '} ${file}: ${from.slice(0, 90).replaceAll('\n', ' ')}`);
      rmSync(dir, { recursive: true, force: true });
    }
  }));
  console.log(`\n${MUTANTS.length - survivors} of ${MUTANTS.length} planted bugs caught.`);
  failed = survivors > 0;
} catch (error) {
  console.error(error.message);
  failed = true;
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
