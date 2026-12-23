import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { MINUTE, SECRET, staffAuth, startApp } from './helpers.js';
import { staffPassword } from '../src/auth.js';

const CHROME = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && existsSync(p));

let browser;
before(async () => {
  // Fails instead of skipping: an untested page must not look like a passing one.
  assert.ok(CHROME, 'Chrome was not found. Set CHROME_PATH.');
  browser = await puppeteer.launch({ executablePath: CHROME, args: process.env.CI ? ['--no-sandbox'] : [] });
});
after(() => browser?.close());

async function open(t, { javaScript = true } = {}) {
  const app = await startApp(t, { secureCookies: false });
  const context = await browser.createBrowserContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setJavaScriptEnabled(javaScript);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en' });
  const problems = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  const text = () => page.evaluate(() => document.body.innerText);
  const press = (selector) => Promise.all([page.waitForNavigation(), page.click(selector)]);
  const waitFor = (needle) => page.waitForFunction((n) => document.body.innerText.includes(n), { timeout: 8000 }, needle);
  return { app, page, problems, text, press, waitFor };
}

test('a visitor taps, waits, is called and served, without reloading', async (t) => {
  const { app, page, problems, text, press, waitFor } = await open(t);
  await app.take();
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  assert.match(page.url(), /\/ticket\/branch-001\./);
  assert.match(await text(), /Your number\s+2\s+People ahead of you\s+1/);
  assert.doesNotMatch(await text(), /Your turn|Estimated wait|No connection/);
  await page.evaluate(() => {
    window.sameDocument = true;
    window.vibrations = 0;
    Object.defineProperty(navigator, 'vibrate', { value: () => { window.vibrations += 1; } });
  });

  await app.next('branch-001', 1, 0);
  const start = Date.now();
  await page.waitForFunction(() => document.querySelector('[data-field=peopleAhead]').textContent === '0', { timeout: 8000 });
  assert.ok(Date.now() - start < 5000, 'the position is current within 5 seconds');

  const waitingColour = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await app.next('branch-001', 3, 0);
  await waitFor('Your turn');
  assert.match(await text(), /Go to counter 3/);
  assert.doesNotMatch(await text(), /People ahead/);
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), waitingColour);
  await page.waitForResponse((res) => res.url().includes('/api/ticket/'));
  await page.waitForResponse((res) => res.url().includes('/api/ticket/')); // the first one is fully handled by now
  assert.equal(await page.evaluate(() => window.vibrations), 1, 'vibrates once, not on every poll');

  await app.next('branch-001', 3, 2);
  await waitFor('You have been served');
  assert.equal(await page.evaluate(() => window.sameDocument), true);
  assert.deepEqual(problems, []);

  await page.goto(`${app.base}/t/branch-001`);
  assert.match(await text(), /Take a ticket/);
});

test('coming back to the page refreshes at once', async (t) => {
  const { app, page, press } = await open(t);
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  await app.next('branch-001', 1, 0);
  const ms = await page.evaluate(() => new Promise((resolve) => {
    const start = performance.now();
    new MutationObserver(() => resolve(performance.now() - start))
      .observe(document.querySelector('[data-status]'), { attributeFilter: ['data-status'] });
    document.dispatchEvent(new Event('visibilitychange'));
  }));
  assert.ok(ms < 1000, `took ${ms} ms`);
});

test('losing the connection is shown, and the page recovers', async (t) => {
  const { app, page, press, waitFor, text } = await open(t);
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  await page.setOfflineMode(true);
  await waitFor('No connection');
  await app.next('branch-001', 1, 0);
  await page.setOfflineMode(false);
  await waitFor('Your turn');
  assert.doesNotMatch(await text(), /No connection/);
});

test('phones back off when the server answers with errors', async (t) => {
  const { app, page, press, waitFor } = await open(t);
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  const { queue } = app.branches.get('branch-001');
  let polls = 0;
  queue.view = () => { polls += 1; throw new Error('overloaded'); };
  await waitFor('No connection');
  await new Promise((r) => setTimeout(r, 5500));
  assert.equal(polls, 1, 'the next poll waits about 8 seconds, not 4');
  delete queue.view;
  await page.waitForFunction(() => document.querySelector('[data-offline]').hidden, { timeout: 8000 });
});

test('cancel, no-show and language switch', async (t) => {
  const { app, page, press, waitFor, text } = await open(t);
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  await press('a[lang=fr]');
  assert.match(await text(), /Votre numéro/);
  await press('form button');
  assert.match(await text(), /Vous avez annulé/);
  await press('a[lang=en]');
  await press('a.button');
  await press('button');
  assert.match(await text(), /Your number\s+2/);
  await app.next('branch-001', 1, 0);
  await waitFor('Your turn');
  app.clock.now += 10 * MINUTE;
  await waitFor('nobody came');
});

test('staff call people with one press, and the page stays current by itself', async (t) => {
  const { app, page, problems, press, text } = await open(t);
  await page.authenticate({ username: 'staff', password: staffPassword(SECRET, 'branch-001') });
  await page.goto(`${app.base}/staff/branch-001`);
  await press('a.button');
  assert.match(await text(), /Current number\s+–\s+People waiting\s+0/);
  const { id } = await app.take();
  await page.waitForFunction(() => document.querySelector('[data-live=waiting]').textContent === '1', { timeout: 8000 });
  await press('button');
  assert.match(await text(), /Current number\s+1\s+People waiting\s+0/);
  assert.equal((await app.status(id)).counter, 1);
  assert.deepEqual(problems.filter((p) => !p.includes('401')), []);
});

test('everything also works with JavaScript switched off', async (t) => {
  const { app, page, press } = await open(t, { javaScript: false });
  await page.goto(`${app.base}/t/branch-001`);
  await press('button');
  assert.match(await page.content(), /<noscript><meta http-equiv="refresh" content="10"><\/noscript>/);
  await app.next('branch-001', 1, 0);
  await page.reload();
  assert.equal(await page.$eval('.turn', (el) => el.offsetHeight > 0), true);
  await press('form button');
  assert.equal(await page.$eval('[data-show=cancelled]', (el) => el.offsetHeight > 0), true);
});
