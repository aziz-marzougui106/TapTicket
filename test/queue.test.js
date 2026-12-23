import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { newSecret } from '../src/ids.js';
import { Queue } from '../src/queue.js';
import { BRANCH, HOUR, MINUTE, NOON, tempDir } from './helpers.js';

function open(t, branch = BRANCH) {
  const file = join(tempDir(t), 'q.db');
  const queue = new Queue(file, branch);
  t.after(() => queue.close());
  return { queue, file, issue: (now = NOON) => queue.issue(newSecret(), now) };
}

test('numbers are sequential and ids are unguessable', (t) => {
  const { queue, issue } = open(t);
  const ids = Array.from({ length: 50 }, () => issue());
  assert.deepEqual(ids.map((id) => queue.view(id, NOON).number), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.equal(new Set(ids).size, 50);
  for (const id of ids) assert.match(id, /^branch-001\.[A-Za-z0-9_-]{22}$/);
});

test('the same request key returns the same ticket while it is active, and a new one afterwards', (t) => {
  const { queue } = open(t);
  const key = newSecret();
  assert.equal(queue.hasRequest(key), false);
  const first = queue.issue(key, NOON);
  assert.equal(queue.hasRequest(key), true);
  assert.equal(queue.issue(key, NOON + 1), first);
  assert.equal(queue.waitingCount(NOON), 1);
  queue.cancel(first, NOON + 2);
  const second = queue.issue(key, NOON + 3);
  assert.notEqual(second, first);
  assert.equal(queue.view(second, NOON + 3).number, 2);
});

test('people ahead counts waiting tickets, not the difference between numbers', (t) => {
  const { queue, issue } = open(t);
  const [a, b, c, d] = [issue(), issue(), issue(), issue()];
  assert.equal(queue.view(d, NOON).peopleAhead, 3);
  queue.cancel(b, NOON);
  assert.equal(queue.view(d, NOON).peopleAhead, 2);
  queue.callNext(1, 0, NOON);
  assert.equal(queue.view(d, NOON).peopleAhead, 1);
  assert.equal(queue.view(c, NOON).peopleAhead, 0);
  assert.equal(queue.view(a, NOON).status, 'called');
});

test('call next serves this counter\'s ticket, skips cancelled ones and tells the visitor where to go', (t) => {
  const { queue, issue } = open(t);
  const [a, b, c] = [issue(), issue(), issue()];
  queue.cancel(b, NOON);
  assert.equal(queue.callNext(2, 0, NOON), 'called');
  assert.deepEqual(queue.view(a, NOON), {
    number: 1, status: 'called', counter: 2, peopleAhead: 0, nowServing: [{ number: 1, counter: 2 }],
    estimatedWaitSeconds: null, secondsLeft: 600,
  });
  assert.equal(queue.callNext(2, 1, NOON + 1), 'called');
  assert.equal(queue.view(a, NOON + 1).status, 'served');
  assert.equal(queue.view(c, NOON + 1).status, 'called');
  assert.equal(queue.callNext(2, 3, NOON + 2), 'empty');
  assert.equal(queue.view(c, NOON + 2).status, 'served');
});

test('counters work independently and never share a ticket', (t) => {
  const { queue, issue } = open(t);
  const [a, b, c] = [issue(), issue(), issue()];
  queue.callNext(1, 0, NOON);
  queue.callNext(3, 0, NOON + 1);
  assert.deepEqual(queue.view(c, NOON + 1).nowServing, [{ number: 2, counter: 3 }, { number: 1, counter: 1 }]);
  queue.callNext(3, 2, NOON + 2);
  assert.equal(queue.view(a, NOON + 2).status, 'called');
  assert.equal(queue.view(b, NOON + 2).status, 'served');
  assert.equal(queue.view(c, NOON + 2).counter, 3);
  assert.deepEqual(queue.counterView(1, NOON + 2), { current: 1, last: 1, waiting: 0 });
  assert.deepEqual(queue.counterView(2, NOON + 2), { current: null, last: 0, waiting: 0 });
});

test('a double click on call next skips nobody', (t) => {
  const { queue, issue } = open(t);
  const [a, b] = [issue(), issue()];
  assert.equal(queue.callNext(1, 0, NOON), 'called');
  assert.equal(queue.callNext(1, 0, NOON), 'stale');
  assert.equal(queue.view(a, NOON).status, 'called');
  assert.equal(queue.view(b, NOON).status, 'waiting');
});

test('counters that do not exist are refused', (t) => {
  const { queue, issue } = open(t);
  issue();
  for (const counter of [0, -1, 4, 1.5, NaN, '1']) assert.throws(() => queue.callNext(counter, 0, NOON), RangeError);
  assert.equal(queue.waitingCount(NOON), 1);
});

test('a called ticket becomes a no-show after exactly 10 minutes', (t) => {
  const { queue, issue } = open(t);
  const a = issue();
  issue();
  queue.callNext(1, 0, NOON);
  assert.equal(queue.view(a, NOON + 10 * MINUTE - 1).status, 'called');
  assert.equal(queue.view(a, NOON + 10 * MINUTE - 1).secondsLeft, 1);
  assert.equal(queue.view(a, NOON + 10 * MINUTE).status, 'no_show');
  assert.deepEqual(queue.counterView(1, NOON + 10 * MINUTE), { current: null, last: 1, waiting: 1 });
  assert.equal(queue.callNext(1, 1, NOON + 11 * MINUTE), 'called', 'the counter can move on');
});

test('every reading method notices an overdue ticket without the cleanup job', (t) => {
  for (const read of [
    (q, id, now) => q.isActive(id, now) === false,
    (q, id, now) => q.counterView(1, now).current === null,
    (q, id, now) => q.cancel(id, now) === false,
    (q, id, now) => q.stats(now)[0].noShow === 1,
  ]) {
    const { queue, issue } = open(t);
    const id = issue();
    queue.callNext(1, 0, NOON);
    assert.ok(read(queue, id, NOON + 10 * MINUTE), read.toString());
  }
});

test('waiting tickets survive long waits and close when the branch\'s day ends', (t) => {
  const { queue, issue } = open(t);
  const early = issue(Date.parse('2026-06-14T22:00:00Z')); // 00:00 Zurich on the 15th
  const lastMoment = Date.parse('2026-06-15T21:59:59.999Z');
  assert.equal(queue.view(early, lastMoment).status, 'waiting', 'still valid after 24 hours in line');
  assert.equal(queue.waitingCount(lastMoment), 1);
  assert.equal(queue.waitingCount(lastMoment + 1), 0);
  assert.equal(queue.view(early, lastMoment + 1).status, 'expired');
});

test('numbering restarts at local midnight, in summer, in winter and when clocks change', (t) => {
  for (const [before, after] of [
    ['2026-06-15T21:59:59Z', '2026-06-15T22:00:00Z'],
    ['2026-01-15T22:59:59Z', '2026-01-15T23:00:00Z'],
    ['2026-03-29T21:59:59Z', '2026-03-29T22:00:00Z'], // 23-hour day
    ['2026-10-25T22:59:59Z', '2026-10-25T23:00:00Z'], // 25-hour day
  ]) {
    const { queue, issue } = open(t);
    issue(Date.parse(before));
    const b = issue(Date.parse(before));
    const c = issue(Date.parse(after));
    assert.equal(queue.view(b, Date.parse(before)).number, 2);
    assert.equal(queue.view(c, Date.parse(after)).number, 1, after);
    assert.equal(queue.view(b, Date.parse(after)).status, 'expired');
    assert.equal(queue.callNext(1, 0, Date.parse(after)), 'called');
    assert.equal(queue.view(c, Date.parse(after)).status, 'called');
  }
});

test('someone called just before midnight keeps their 10 minutes', (t) => {
  const { queue, issue } = open(t);
  const called = Date.parse('2026-06-15T21:55:00Z');
  const a = issue(called);
  queue.callNext(1, 0, called);
  assert.equal(queue.view(a, called + 9 * MINUTE).status, 'called');
  queue.cleanup(called + 9 * MINUTE);
  assert.equal(queue.stats(called + 9 * MINUTE).length, 1, 'the day is not totalled while a ticket is open');
  queue.cleanup(called + 10 * MINUTE);
  assert.equal(queue.stats(called + 10 * MINUTE)[1].noShow, 1);
});

test('the wait estimate follows recent calls and is hidden without enough data', (t) => {
  const { queue, issue } = open(t);
  const ids = Array.from({ length: 6 }, () => issue());
  queue.callNext(1, 0, NOON);
  queue.callNext(1, 1, NOON + 2 * MINUTE);
  assert.equal(queue.view(ids[5], NOON + 2 * MINUTE).estimatedWaitSeconds, null);
  queue.callNext(1, 2, NOON + 4 * MINUTE);
  assert.equal(queue.view(ids[3], NOON + 4 * MINUTE).estimatedWaitSeconds, 120);
  assert.equal(queue.view(ids[5], NOON + 4 * MINUTE).estimatedWaitSeconds, 360);
  assert.equal(queue.view(ids[5], NOON + 70 * MINUTE).estimatedWaitSeconds, null, 'old calls say nothing about now');
});

test('cancelling works once, only for active tickets, and only for that ticket', (t) => {
  const { queue, issue } = open(t);
  const [a, b, c] = [issue(), issue(), issue()];
  assert.equal(queue.cancel(b, NOON), true);
  assert.equal(queue.cancel(b, NOON), false);
  queue.callNext(1, 0, NOON);
  assert.equal(queue.cancel(a, NOON), true, 'a called visitor can still cancel');
  queue.callNext(1, 1, NOON);
  queue.callNext(1, 3, NOON);
  assert.equal(queue.cancel(c, NOON), false);
  assert.equal(queue.view(c, NOON).status, 'served');
  assert.equal(queue.cancel('branch-001.unknown', NOON), false);
});

test('tickets are deleted after 24 hours and only anonymous totals remain', (t) => {
  const { queue, issue, file } = open(t);
  const ids = Array.from({ length: 5 }, () => issue());
  queue.callNext(1, 0, NOON + 2 * MINUTE);
  queue.callNext(1, 1, NOON + 4 * MINUTE);
  queue.callNext(1, 2, NOON + 9 * MINUTE);
  queue.cancel(ids[3], NOON + 9 * MINUTE);
  const totals = { day: '2026-06-15', issued: 5, served: 2, cancelled: 1, noShow: 1, expired: 1, medianWaitSeconds: 240 };
  queue.cleanup(NOON + 24 * HOUR - 1);
  assert.equal(queue.view(ids[0], NOON + 24 * HOUR - 1).status, 'served');
  queue.cleanup(NOON + 24 * HOUR);
  for (const id of ids) assert.equal(queue.view(id, NOON + 24 * HOUR), null);
  const [today, yesterday] = queue.stats(NOON + 24 * HOUR);
  assert.deepEqual(yesterday, totals);
  assert.deepEqual(today, { day: '2026-06-16', issued: 0, served: 0, cancelled: 0, noShow: 0, expired: 0, medianWaitSeconds: null });
  const db = new Database(file, { readonly: true });
  assert.equal(db.prepare('SELECT COUNT(*) FROM ticket').pluck().get(), 0);
  db.close();
});

test('cleanup catches up after days of downtime', (t) => {
  const { queue, issue } = open(t);
  issue(NOON);
  issue(NOON + 24 * HOUR);
  const later = NOON + 30 * 24 * HOUR;
  queue.cleanup(later);
  assert.deepEqual(queue.stats(later).map((s) => [s.day, s.issued, s.expired]),
    [['2026-07-15', 0, 0], ['2026-06-16', 1, 1], ['2026-06-15', 1, 1]]);
});

test('the median of an even number of waits is the middle of the two', (t) => {
  const { queue, issue } = open(t);
  issue(); issue();
  queue.callNext(1, 0, NOON + MINUTE);
  queue.callNext(1, 1, NOON + 2 * MINUTE);
  assert.equal(queue.stats(NOON + 2 * MINUTE)[0].medianWaitSeconds, 90);
});

test('reopening keeps the queue; an unknown schema version is refused', (t) => {
  const file = join(tempDir(t), 'q.db');
  const first = new Queue(file, BRANCH);
  const id = first.issue(newSecret(), NOON);
  first.close();
  const second = new Queue(file, BRANCH);
  assert.equal(second.view(id, NOON).number, 1);
  assert.equal(second.view(second.issue(newSecret(), NOON), NOON).number, 2);
  second.close();
  const db = new Database(file);
  db.pragma('user_version = 99');
  db.close();
  assert.throws(() => new Queue(file, BRANCH), /schema version 99/);
});

test('the database itself refuses impossible states', (t) => {
  const { queue, issue, file } = open(t);
  issue(); issue();
  queue.callNext(1, 0, NOON);
  const db = new Database(file);
  t.after(() => db.close());
  for (const sql of [
    'UPDATE ticket SET number = 1 WHERE number = 2',
    "UPDATE ticket SET status = 'called' WHERE number = 2",
    "UPDATE ticket SET status = 'called', counter = 1, called_at = 1, expires_at = 1 WHERE number = 2",
    "UPDATE ticket SET status = 'expired' WHERE number = 2",
    "UPDATE ticket SET status = 'nonsense' WHERE number = 2",
    'UPDATE ticket SET finished_at = 1 WHERE number = 2',
  ]) assert.throws(() => db.exec(sql), /constraint/i, sql);
});
