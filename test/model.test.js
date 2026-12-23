import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { newSecret } from '../src/ids.js';
import { Queue } from '../src/queue.js';
import { BRANCH, HOUR, MINUTE, tempDir } from './helpers.js';

// A second, deliberately simple implementation of the rules. Random operations run against both;
// any difference is a bug. Failures print the seed so they can be repeated.
class Model {
  tickets = [];
  constructor(dayOf) { this.dayOf = dayOf; }
  settle(now) {
    for (const t of this.tickets) {
      if (t.status === 'called' && now >= t.calledAt + 10 * MINUTE) t.status = 'no_show';
      if (t.status === 'waiting' && t.day !== this.dayOf(now)) t.status = 'expired';
    }
  }
  issue(id, now) {
    const day = this.dayOf(now);
    this.tickets.push({ id, day, status: 'waiting', number: this.tickets.filter((t) => t.day === day).length + 1, createdAt: now });
  }
  lastAt(counter, now) {
    const calls = this.tickets.filter((t) => t.day === this.dayOf(now) && t.counter === counter);
    return calls.reduce((best, t) => Math.max(best, t.number), 0);
  }
  callNext(counter, expected, now) {
    if (expected !== this.lastAt(counter, now)) return 'stale';
    const current = this.tickets.find((t) => t.status === 'called' && t.counter === counter);
    if (current) current.status = 'served';
    const next = this.tickets.find((t) => t.status === 'waiting');
    if (!next) return 'empty';
    Object.assign(next, { status: 'called', counter, calledAt: now });
    return 'called';
  }
}

function random(seed) { // mulberry32
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const zurichDay = (now) => new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Europe/Zurich' });
const seeds = process.env.SEED ? [Number(process.env.SEED)]
  : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ...Array.from({ length: 10 }, () => Math.floor(Math.random() * 1e9))];

for (const seed of seeds) {
  test(`random operations match the reference model (SEED=${seed})`, (t) => {
    const rnd = random(seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const file = join(tempDir(t), 'q.db');
    let queue = new Queue(file, BRANCH);
    t.after(() => queue.close());
    const model = new Model(zurichDay);
    let now = Date.parse('2026-10-24T08:00:00Z') + Math.floor(rnd() * 24 * HOUR);

    for (let step = 0; step < 400; step += 1) {
      now += Math.floor(rnd() * (rnd() < 0.01 ? 14 * HOUR : 90_000));
      model.settle(now);
      const action = rnd();
      if (action < 0.45) {
        model.issue(queue.issue(newSecret(), now), now);
      } else if (action < 0.8) {
        const counter = pick([1, 2, 3]);
        const last = rnd() < 0.1 ? 9999 : model.lastAt(counter, now);
        assert.equal(queue.callNext(counter, last, now), model.callNext(counter, last, now), `step ${step}`);
      } else if (action < 0.9 && model.tickets.length) {
        const ticket = pick(model.tickets.slice(-20));
        const active = ['waiting', 'called'].includes(ticket.status);
        assert.equal(queue.cancel(ticket.id, now), active, `step ${step}`);
        if (active) ticket.status = 'cancelled';
      } else if (action < 0.95) {
        queue.cleanup(now);
      } else {
        queue.close();
        queue = new Queue(file, BRANCH);
      }

      for (const m of model.tickets) {
        const actual = queue.view(m.id, now);
        if (!actual) {
          assert.ok(now - m.createdAt >= 24 * HOUR, `step ${step}: ticket ${m.number} was deleted too early`);
          continue;
        }
        const ahead = model.tickets.filter((o) => o.status === 'waiting' && o.number < m.number).length;
        assert.deepEqual(
          { number: actual.number, status: actual.status, counter: actual.counter, ahead: actual.peopleAhead },
          { number: m.number, status: m.status, counter: m.counter ?? null, ahead: m.status === 'waiting' ? ahead : 0 },
          `step ${step}`);
      }
      assert.equal(queue.waitingCount(now), model.tickets.filter((m) => m.status === 'waiting').length);
    }

    const stats = queue.stats(now);
    for (const day of new Set(model.tickets.map((m) => m.day))) {
      const mine = model.tickets.filter((m) => m.day === day);
      const count = (status) => mine.filter((m) => m.status === status).length;
      const row = stats.find((s) => s.day === day);
      if (!row) { assert.ok(count('called') > 0, `${day} has no totals`); continue; }
      assert.deepEqual([row.issued, row.served, row.cancelled, row.noShow, row.expired],
        [mine.length, count('served'), count('cancelled'), count('no_show'), count('expired')], day);
    }
  });
}
