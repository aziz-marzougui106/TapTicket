import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { newSecret } from '../src/ids.js';
import { HOUR, MINUTE, NOON, staffAuth, startApp } from './helpers.js';

test('opening the entry URL never creates a ticket, however often it is fetched', async (t) => {
  const app = await startApp(t);
  for (let i = 0; i < 5; i += 1) {
    const res = await app.request('/t/branch-001');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.match(await res.text(), /<dd>0<\/dd>/);
  }
  assert.equal((await app.request('/t/branch-001', { method: 'HEAD' })).status, 200);
  assert.equal(app.branches.get('branch-001').queue.waitingCount(NOON), 0);
});

test('taking a ticket redirects to its own URL and sets a private cookie', async (t) => {
  const app = await startApp(t);
  const { res, id } = await app.take();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('set-cookie'),
    `ticket=${id}; Path=/t/branch-001; Max-Age=86400; HttpOnly; SameSite=Lax; Secure`);
  const page = await app.request(`/ticket/${id}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<p class="number">1<\/p>/);
  assert.deepEqual(await app.status(id), {
    number: 1, status: 'waiting', counter: null, peopleAhead: 0, nowServing: [], estimatedWaitSeconds: null, secondsLeft: null,
  });
});

test('one active ticket per browser and branch', async (t) => {
  const app = await startApp(t);
  const { id, cookie } = await app.take();
  assert.equal((await app.request('/t/branch-001', { headers: { cookie } })).headers.get('location'), `/ticket/${id}`);
  assert.equal((await app.take('branch-001', { headers: { cookie } })).id, id);
  const other = await app.take('branch-002', { headers: { cookie } });
  assert.match(other.id, /^branch-002\./);
  await app.post(`/api/ticket/${id}/cancel`);
  assert.equal((await app.request('/t/branch-001', { headers: { cookie } })).status, 200);
  assert.notEqual((await app.take('branch-001', { headers: { cookie } })).id, id);
});

test('a double tap or a retry returns the same ticket, even when both arrive at once', async (t) => {
  const app = await startApp(t);
  const key = newSecret();
  const taken = await Promise.all(Array.from({ length: 20 }, () => app.take('branch-001', { key })));
  assert.equal(new Set(taken.map((x) => x.id)).size, 1);
});

test('200 simultaneous visitors get 200 different consecutive numbers', async (t) => {
  const app = await startApp(t);
  const taken = await Promise.all(Array.from({ length: 200 }, () => app.take()));
  const numbers = await Promise.all(taken.map(async ({ id }) => (await app.status(id)).number));
  assert.deepEqual(numbers.sort((a, b) => a - b), Array.from({ length: 200 }, (_, i) => i + 1));
});

test('full visit: wait, get called to a counter, get served', async (t) => {
  const app = await startApp(t);
  const a = await app.take();
  const b = await app.take();
  assert.equal((await app.status(b.id)).peopleAhead, 1);
  const res = await app.next('branch-001', 2, 0);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/staff/branch-001?counter=2');
  const called = await app.status(a.id);
  assert.deepEqual([called.status, called.counter, called.secondsLeft], ['called', 2, 600]);
  assert.equal((await app.status(b.id)).peopleAhead, 0);
  const page = await (await app.request(`/ticket/${a.id}?lang=en`)).text();
  assert.match(page, /<section role="alert" data-show="called" >/);
  assert.match(page, /Go to counter <span data-field="counter">2<\/span>/);
  assert.match(page, /data-show="waiting" hidden/);
  await app.next('branch-001', 2, 1);
  assert.equal((await app.status(a.id)).status, 'served');
  assert.equal((await app.status(b.id)).status, 'called');
});

test('a stale staff page calls nobody and says so', async (t) => {
  const app = await startApp(t);
  await app.take();
  const { id } = await app.take();
  await app.next('branch-001', 1, 0);
  const res = await app.next('branch-001', 1, 0);
  assert.equal(res.headers.get('location'), '/staff/branch-001?counter=1&stale=1');
  assert.equal((await app.status(id)).status, 'waiting');
  const headers = { authorization: staffAuth('branch-001'), 'accept-language': 'en' };
  assert.match(await (await app.request('/staff/branch-001?counter=1&stale=1', { headers })).text(), /nobody was called/);
  assert.doesNotMatch(await (await app.request('/staff/branch-001?counter=1', { headers })).text(), /nobody was called/);
});

test('staff routes need the password of that exact branch', async (t) => {
  const app = await startApp(t);
  const { id } = await app.take();
  const attempts = [undefined, 'Basic', 'Basic !!!', 'Bearer abc', `Basic ${btoa('staff:wrong')}`, `Basic ${btoa('staff:')}`,
    staffAuth('branch-002')];
  for (const authorization of attempts) {
    const headers = authorization ? { authorization } : {};
    for (const path of ['/staff/branch-001', '/staff/branch-001?counter=1', '/staff/branch-001/stats']) {
      const res = await app.request(path, { headers });
      assert.equal(res.status, 401, `${path} ${authorization}`);
      assert.match(res.headers.get('www-authenticate'), /^Basic realm=/);
    }
    assert.equal((await app.post('/staff/branch-001/next', { counter: 1, last: 0 }, headers)).status, 401);
  }
  assert.equal((await app.status(id)).status, 'waiting');
  assert.equal((await app.request('/staff/branch-001', { headers: { authorization: staffAuth('branch-001') } })).status, 200);
});

test('staff pages: counter choice, current number, totals', async (t) => {
  const app = await startApp(t);
  const headers = { authorization: staffAuth('branch-001') };
  const choice = await (await app.request('/staff/branch-001', { headers })).text();
  assert.equal(choice.match(/\?counter=\d/g).length, 3);
  await app.take(); await app.take();
  await app.next('branch-001', 1, 0);
  const page = await (await app.request('/staff/branch-001?counter=1', { headers })).text();
  assert.match(page, /data-live="current">1</);
  assert.match(page, /data-live="waiting">1</);
  assert.match(page, /name="last" value="1"/);
  const [today] = await (await app.request('/staff/branch-001/stats', { headers })).json();
  assert.deepEqual([today.day, today.issued, today.served], ['2026-06-15', 2, 0]);
});

test('forms sent from other sites are refused', async (t) => {
  const app = await startApp(t);
  const { id } = await app.take();
  const auth = { authorization: staffAuth('branch-001') };
  for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { origin: 'https://evil.example' }, { origin: 'null' }]) {
    assert.equal((await app.post('/staff/branch-001/next', { counter: 1, last: 0 }, { ...auth, ...headers })).status, 403);
    assert.equal((await app.post(`/api/ticket/${id}/cancel`, {}, headers)).status, 403);
    assert.equal((await app.take('branch-001', { headers })).res.status, 403);
  }
  assert.equal((await app.status(id)).status, 'waiting');
  assert.equal((await app.take('branch-001', { headers: { origin: app.base } })).res.status, 303);
  assert.equal((await app.take('branch-001', { headers: { 'sec-fetch-site': 'same-origin' } })).res.status, 303);
});

test('bad input gets a clear refusal and changes nothing', async (t) => {
  const app = await startApp(t);
  const auth = { authorization: staffAuth('branch-001') };
  const secret = 'A'.repeat(22);
  const cases = [
    [404, 'GET', '/'], [404, 'GET', '/t/unknown'], [404, 'GET', '/t/'], [404, 'GET', '/t/__proto__'], [404, 'GET', '/t/%2e%2e%2f'],
    [404, 'GET', '/ticket/branch-001'], [404, 'GET', `/ticket/branch-001.${secret}`], [404, 'GET', `/ticket/nope.${secret}`],
    [404, 'GET', `/ticket/branch-001.${secret}.x`], [404, 'GET', `/api/ticket/branch-001.${secret}`],
    [404, 'GET', '/static/../src/app.js'], [404, 'GET', '/static/app.js'], [404, 'GET', '//evil.example'],
    [405, 'DELETE', '/t/branch-001'], [405, 'GET', `/api/ticket/branch-001.${secret}/cancel`],
    [400, 'POST', '/t/branch-001', {}], [400, 'POST', '/t/branch-001', { request: 'short' }],
    [413, 'POST', '/t/branch-001', { request: 'x'.repeat(5000) }],
    [400, 'GET', '/staff/branch-001?counter=0'], [400, 'GET', '/staff/branch-001?counter=4'], [400, 'GET', '/staff/branch-001?counter=x'],
    [400, 'POST', '/staff/branch-001/next', { counter: 4, last: 0 }], [400, 'POST', '/staff/branch-001/next', { counter: 1 }],
    [400, 'POST', '/staff/branch-001/next', { counter: 1, last: '-1' }],
  ];
  for (const [status, method, path, form] of cases) {
    const res = await app.request(path, { method, headers: auth, body: form && new URLSearchParams(form) });
    assert.equal(res.status, status, `${method} ${path}`);
  }
  assert.equal((await app.request('/t/branch-001', { method: 'DELETE' })).headers.get('allow'), 'GET, POST');
  assert.equal(app.branches.get('branch-001').queue.waitingCount(NOON), 0);
  assert.deepEqual(app.logs, []);
});

test('the rate limit is per address and branch, recovers, and does not count repeats', async (t) => {
  const app = await startApp(t, { rateLimit: 3, trustedProxies: 1 });
  const from = (ip) => ({ headers: { 'x-forwarded-for': `6.6.6.${Math.floor(Math.random() * 255)}, ${ip}` } });
  const key = newSecret();
  for (let i = 0; i < 5; i += 1) assert.equal((await app.take('branch-001', { key, ...from('1.1.1.1') })).res.status, 303);
  assert.equal((await app.take('branch-001', from('1.1.1.1'))).res.status, 303);
  assert.equal((await app.take('branch-001', from('1.1.1.1'))).res.status, 303);
  const { res } = await app.take('branch-001', from('1.1.1.1'));
  assert.equal(res.status, 429, 'a forged first hop does not help');
  assert.equal(res.headers.get('retry-after'), '60');
  assert.equal((await app.take('branch-001', from('2.2.2.2'))).res.status, 303);
  assert.equal((await app.take('branch-002', from('1.1.1.1'))).res.status, 303);
  app.clock.now += MINUTE;
  assert.equal((await app.take('branch-001', from('1.1.1.1'))).res.status, 303);
});

test('without a trusted proxy, X-Forwarded-For is ignored', async (t) => {
  const app = await startApp(t, { rateLimit: 1 });
  assert.equal((await app.take('branch-001', { headers: { 'x-forwarded-for': '1.1.1.1' } })).res.status, 303);
  assert.equal((await app.take('branch-001', { headers: { 'x-forwarded-for': '2.2.2.2' } })).res.status, 429);
});

test('language: switch, then cookie, then browser, then the branch default', async (t) => {
  const app = await startApp(t);
  const lang = async (path, headers = {}) =>
    /<html lang="(..)">/.exec(await (await app.request(path, { headers })).text())[1];
  assert.equal(await lang('/t/branch-002', { 'accept-language': 'ja' }), 'it');
  assert.equal(await lang('/t/branch-001', { 'accept-language': 'es, en;q=0.5, fr-CH;q=0.9, de;q=0' }), 'fr');
  assert.equal(await lang('/t/branch-001', { 'accept-language': 'fr', cookie: 'lang=en' }), 'en');
  assert.equal(await lang('/t/branch-001', { 'accept-language': 'fr', cookie: 'lang=xx' }), 'fr');
  assert.equal(await lang('/t/branch-001?lang=it', { cookie: 'lang=en' }), 'it');
  const res = await app.request('/t/branch-001?lang=it');
  assert.match(res.headers.get('set-cookie'), /^lang=it; Path=\/; /);
  assert.equal((await app.request('/t/branch-001?lang=xx')).headers.get('set-cookie'), null);
});

test('an old ticket link explains itself and offers a new ticket', async (t) => {
  const app = await startApp(t);
  const { id } = await app.take();
  app.clock.now += 25 * HOUR;
  app.branches.get('branch-001').queue.cleanup(app.clock.now);
  const res = await app.request(`/ticket/${id}?lang=en`);
  assert.equal(res.status, 404);
  const page = await res.text();
  assert.match(page, /Ticket expired/);
  assert.match(page, /href="\/t\/branch-001"/);
});

test('every page is private, uncached, escaped and free of third parties', async (t) => {
  const app = await startApp(t);
  const { id } = await app.take();
  for (const path of ['/t/branch-001', `/ticket/${id}`, `/api/ticket/${id}`, '/staff/branch-001', '/nothing']) {
    const res = await app.request(path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
    assert.equal(res.headers.get('referrer-policy'), 'same-origin', path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'; script-src 'self';/, path);
    const body = await res.text();
    assert.doesNotMatch(body, /https?:\/\//, `${path} links to another site`);
    assert.doesNotMatch(body, /<Branch>/, `${path} has an unescaped name`);
    assert.ok(body.length < 5000, `${path} is ${body.length} bytes`);
  }
});

test('a crash inside a handler gives a 500, is logged without the ticket id, and the server lives on', async (t) => {
  const app = await startApp(t);
  const { id } = await app.take();
  const { queue } = app.branches.get('branch-001');
  queue.view = () => { throw new Error('disk on fire'); };
  const res = await app.request(`/ticket/${id}`);
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /disk on fire/);
  assert.equal(app.logs.length, 1);
  assert.match(app.logs[0].error, /disk on fire/);
  assert.ok(!JSON.stringify(app.logs).includes(id));
  delete queue.view;
  assert.equal((await app.status(id)).number, 1);
});

test('health check fails when the database is unusable', async (t) => {
  const app = await startApp(t);
  assert.deepEqual(await (await app.request('/healthz')).json(), { ok: true, branches: 2 });
  app.branches.get('branch-001').queue.waitingCount = () => { throw new Error('gone'); };
  assert.equal((await app.request('/healthz')).status, 500);
});

test('assets are served with their type and cached forever under a versioned URL', async (t) => {
  const app = await startApp(t);
  const page = await (await app.request('/t/branch-001')).text();
  const css = /href="(\/static\/style\.css\?v=[0-9a-f]{12})"/.exec(page)[1];
  const res = await app.request(css);
  assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(res.headers.get('cache-control'), /immutable/);
  assert.ok((await res.text()).includes('.number'));
  assert.equal((await app.request('/static/ticket.js', { method: 'HEAD' })).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await app.request('/static/ticket.js', { method: 'POST' })).status, 404);
});

test('an oversized form is refused before it has been uploaded', async (t) => {
  const app = await startApp(t);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${app.base}/t/branch-001`, { method: 'POST', headers: { 'content-length': 1_000_000 } },
      (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
    req.on('error', reject);
    req.write('x'.repeat(2000));
  });
  assert.equal(status, 413);
});

test('an endless chunked upload is cut off', async (t) => {
  const app = await startApp(t);
  const outcome = await new Promise((resolve) => {
    const req = http.request(`${app.base}/t/branch-001`, { method: 'POST' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('cut'));
    const timer = setInterval(() => req.write('x'.repeat(600)), 2);
    req.on('close', () => clearInterval(timer));
  });
  assert.ok(outcome === 'cut' || outcome === 413, String(outcome));
  assert.equal((await app.request('/healthz')).status, 200);
});
