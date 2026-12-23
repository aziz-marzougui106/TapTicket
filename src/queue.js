import Database from 'better-sqlite3';
import { newTicketId } from './ids.js';

const MINUTE = 60_000;
export const NO_SHOW_MS = 10 * MINUTE;
export const RETENTION_MS = 24 * 60 * MINUTE;
const ESTIMATE_WINDOW_MS = 60 * MINUTE;
const ESTIMATE_SAMPLES = 10;
const SCHEMA_VERSION = 1;

// The rules that must never break are constraints, so a bug in the code below
// becomes a failed transaction instead of two people holding the same number.
const SCHEMA = `
CREATE TABLE ticket (
  id          TEXT PRIMARY KEY,
  request_key TEXT NOT NULL,
  day         TEXT NOT NULL,
  number      INTEGER NOT NULL CHECK (number > 0),
  status      TEXT NOT NULL CHECK (status IN ('waiting','called','served','cancelled','no_show','expired')),
  counter     INTEGER,
  created_at  INTEGER NOT NULL,
  called_at   INTEGER,
  expires_at  INTEGER,
  finished_at INTEGER,
  UNIQUE (day, number),
  CHECK (status <> 'waiting' OR (counter IS NULL AND called_at IS NULL)),
  CHECK (status NOT IN ('called','served','no_show')
         OR (counter IS NOT NULL AND called_at IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK ((status IN ('waiting','called')) = (finished_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX one_called_per_counter ON ticket (counter) WHERE status = 'called';
CREATE UNIQUE INDEX one_active_per_request ON ticket (request_key) WHERE status IN ('waiting','called');
CREATE INDEX by_status ON ticket (status, day, number);
CREATE INDEX by_call ON ticket (day, called_at) WHERE called_at IS NOT NULL;
CREATE TABLE daily_stats (
  day TEXT PRIMARY KEY,
  issued INTEGER NOT NULL, served INTEGER NOT NULL, cancelled INTEGER NOT NULL,
  no_show INTEGER NOT NULL, expired INTEGER NOT NULL,
  median_wait_seconds INTEGER
) STRICT;
`;

/** The queue of one branch, stored in its own SQLite file. All times are epoch milliseconds. */
export class Queue {
  #db; #branch; #dayFormat; #q; #write;

  constructor(file, branch) {
    this.#branch = branch;
    // en-CA formats dates as YYYY-MM-DD, which also sorts correctly as text.
    this.#dayFormat = new Intl.DateTimeFormat('en-CA', {
      timeZone: branch.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const db = this.#db = new Database(file, { timeout: 5000 });
    db.pragma('journal_mode = WAL');
    // FULL: a number shown to a visitor survives a power cut, so it can never be issued twice.
    db.pragma('synchronous = FULL');
    this.#write = (fn) => db.transaction(fn).immediate();
    this.#write(() => {
      const version = db.pragma('user_version', { simple: true });
      if (version === 0) {
        db.exec(SCHEMA);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
      } else if (version !== SCHEMA_VERSION) {
        throw new Error(`${file}: schema version ${version}, this build needs ${SCHEMA_VERSION}`);
      }
    });
    const p = (sql) => db.prepare(sql);
    this.#q = {
      byId: p('SELECT * FROM ticket WHERE id = ?'),
      byRequest: p("SELECT id FROM ticket WHERE request_key = ? AND status IN ('waiting','called')"),
      insert: p(`INSERT INTO ticket (id, request_key, day, number, status, created_at)
                 SELECT @id, @requestKey, @day, COALESCE(MAX(number), 0) + 1, 'waiting', @now
                 FROM ticket WHERE day = @day`),
      callDue: p("SELECT 1 FROM ticket WHERE status = 'called' AND expires_at <= ? LIMIT 1"),
      dayDue: p("SELECT 1 FROM ticket WHERE status = 'waiting' AND day < ? LIMIT 1"),
      noShow: p("UPDATE ticket SET status = 'no_show', finished_at = expires_at WHERE status = 'called' AND expires_at <= ?"),
      closeDay: p("UPDATE ticket SET status = 'expired', finished_at = @now WHERE status = 'waiting' AND day < @day"),
      serve: p("UPDATE ticket SET status = 'served', finished_at = @now WHERE status = 'called' AND counter = @counter"),
      call: p(`UPDATE ticket SET status = 'called', counter = @counter, called_at = @now, expires_at = @expiresAt
               WHERE id = (SELECT id FROM ticket WHERE status = 'waiting' AND day = @day ORDER BY number LIMIT 1)`),
      cancel: p("UPDATE ticket SET status = 'cancelled', finished_at = @now WHERE id = @id AND status IN ('waiting','called')"),
      ahead: p("SELECT COUNT(*) FROM ticket WHERE status = 'waiting' AND day = ? AND number < ?").pluck(),
      waiting: p("SELECT COUNT(*) FROM ticket WHERE status = 'waiting' AND day = ?").pluck(),
      serving: p("SELECT number, counter FROM ticket WHERE status = 'called' ORDER BY called_at DESC, number DESC"),
      lastAtCounter: p(`SELECT number FROM ticket WHERE day = ? AND counter = ? AND called_at IS NOT NULL
                        ORDER BY called_at DESC, number DESC LIMIT 1`).pluck(),
      recentCalls: p(`SELECT called_at FROM ticket WHERE day = ? AND called_at > ?
                      ORDER BY called_at DESC LIMIT ${ESTIMATE_SAMPLES}`).pluck(),
      closedDays: p(`SELECT day FROM ticket WHERE day < ? AND day NOT IN (SELECT day FROM daily_stats)
                     GROUP BY day HAVING SUM(status IN ('waiting','called')) = 0`).pluck(),
      dayTickets: p('SELECT status, created_at, called_at FROM ticket WHERE day = ?'),
      saveStats: p(`INSERT INTO daily_stats VALUES
                    (@day, @issued, @served, @cancelled, @noShow, @expired, @medianWaitSeconds)`),
      allStats: p(`SELECT day, issued, served, cancelled, no_show AS noShow, expired,
                   median_wait_seconds AS medianWaitSeconds FROM daily_stats ORDER BY day DESC LIMIT 366`),
      purge: p('DELETE FROM ticket WHERE created_at <= ? AND day IN (SELECT day FROM daily_stats)'),
    };
  }

  close() { this.#db.close(); }

  /** The branch's local calendar day, which is when numbering restarts. */
  dayOf(now) { return this.#dayFormat.format(now); }

  /** Creates a ticket. Repeating a request key (double tap, retry) returns the same active ticket. */
  issue(requestKey, now) {
    return this.#write(() => {
      this.#expire(now);
      const existing = this.#q.byRequest.get(requestKey);
      if (existing) return existing.id;
      const id = newTicketId(this.#branch.id);
      this.#q.insert.run({ id, requestKey, day: this.dayOf(now), now });
      return id;
    });
  }

  /** True when this request key already has an active ticket. */
  hasRequest(requestKey) { return this.#q.byRequest.get(requestKey) !== undefined; }

  /** What the visitor sees, or null when the ticket does not exist (any more). */
  view(id, now) {
    this.#expireIfDue(now);
    const t = this.#q.byId.get(id);
    if (!t) return null;
    const waiting = t.status === 'waiting';
    const ahead = waiting ? this.#q.ahead.get(t.day, t.number) : 0;
    return {
      number: t.number,
      status: t.status,
      counter: t.counter,
      peopleAhead: ahead,
      nowServing: this.#q.serving.all(),
      estimatedWaitSeconds: waiting ? this.#estimate(ahead, now) : null,
      secondsLeft: t.status === 'called' ? Math.ceil((t.expires_at - now) / 1000) : null,
    };
  }

  isActive(id, now) {
    this.#expireIfDue(now);
    return ['waiting', 'called'].includes(this.#q.byId.get(id)?.status);
  }

  cancel(id, now) {
    return this.#write(() => {
      this.#expire(now);
      return this.#q.cancel.run({ id, now }).changes === 1;
    });
  }

  waitingCount(now) {
    this.#expireIfDue(now);
    return this.#q.waiting.get(this.dayOf(now));
  }

  /**
   * Marks this counter's current ticket as served and calls the next one.
   * `expectedLast` is the last number the staff page showed for this counter. If it no longer
   * matches, the press was a double click or came from an old page, and nothing changes.
   */
  callNext(counter, expectedLast, now) {
    if (!Number.isInteger(counter) || counter < 1 || counter > this.#branch.counters) {
      throw new RangeError(`counter ${counter} does not exist`);
    }
    return this.#write(() => {
      this.#expire(now);
      const day = this.dayOf(now);
      if ((this.#q.lastAtCounter.get(day, counter) ?? 0) !== expectedLast) return 'stale';
      this.#q.serve.run({ counter, now });
      const { changes } = this.#q.call.run({ counter, now, day, expiresAt: now + NO_SHOW_MS });
      return changes === 1 ? 'called' : 'empty';
    });
  }

  counterView(counter, now) {
    this.#expireIfDue(now);
    const day = this.dayOf(now);
    return {
      current: this.#q.serving.all().find((t) => t.counter === counter)?.number ?? null,
      last: this.#q.lastAtCounter.get(day, counter) ?? 0,
      waiting: this.#q.waiting.get(day),
    };
  }

  /** Anonymous totals: today so far, then finished days. */
  stats(now) {
    this.cleanup(now);
    const today = this.dayOf(now);
    return [this.#summarise(today), ...this.#q.allStats.all().filter((s) => s.day !== today)];
  }

  /** Expires, records the totals of finished days, then deletes tickets older than 24 hours. */
  cleanup(now) {
    this.#write(() => {
      this.#expire(now);
      for (const day of this.#q.closedDays.all(this.dayOf(now))) this.#q.saveStats.run(this.#summarise(day));
      this.#q.purge.run(now - RETENTION_MS);
    });
  }

  #expire(now) {
    this.#q.noShow.run(now);
    this.#q.closeDay.run({ now, day: this.dayOf(now) });
  }

  // Reads never depend on the cleanup job having run: they check for overdue tickets first.
  #expireIfDue(now) {
    if (this.#q.callDue.get(now) || this.#q.dayDue.get(this.dayOf(now))) this.#write(() => this.#expire(now));
  }

  #estimate(ahead, now) {
    const calls = this.#q.recentCalls.all(this.dayOf(now), now - ESTIMATE_WINDOW_MS);
    if (calls.length < 3) return null;
    const interval = (calls[0] - calls.at(-1)) / (calls.length - 1);
    return Math.round((interval * (ahead + 1)) / 1000);
  }

  #summarise(day) {
    const tickets = this.#q.dayTickets.all(day);
    const count = (status) => tickets.filter((t) => t.status === status).length;
    const waits = tickets.filter((t) => t.called_at !== null)
      .map((t) => t.called_at - t.created_at).sort((a, b) => a - b);
    const mid = waits.length >> 1;
    const median = waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2;
    return {
      day, issued: tickets.length, served: count('served'), cancelled: count('cancelled'),
      noShow: count('no_show'), expired: count('expired'),
      medianWaitSeconds: waits.length ? Math.round(median / 1000) : null,
    };
  }
}
