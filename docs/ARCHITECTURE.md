# Architecture: independent cells, one SQLite file per branch

## Decision

TapTicket scales by **splitting the country by branch**, not by growing a central database.

```
 phone ──HTTPS──▶ load balancer ──▶ router (stateless, any number)
                                      │  reads the branch from the URL
                    ┌─────────────────┼─────────────────┐
                    ▼                 ▼                 ▼
                 cell A            cell B            cell C      one Node process each
              branch-001.db     branch-251.db     branch-501.db  one SQLite file per branch
              branch-002.db     branch-252.db     branch-502.db
```

- A **cell** is one Node process that owns a fixed set of branches, with one SQLite file per branch. Cells share nothing and do not know about each other.
- A **router** forwards each request to the cell that owns the branch. It holds no data. The mapping is one small JSON file, the *directory*.
- Every URL names its branch: `/t/branch-001`, `/staff/branch-001`, `/ticket/branch-001.<secret>`. The router never has to look anything up in a database.

A single branch runs the same code as one cell with no router (`npm start`). Going national adds copies; it does not change the application.

## Why this fits the problem

**A queue never crosses a branch.** Nobody waiting in Geneva affects a number in Lugano. Every write touches one branch and every read is about one branch. The data is already partitioned by the real world, so a shared national database would create coordination that nobody needs.

**The load is almost all small reads.** A visitor writes once and then polls every 4 seconds. SQLite runs inside the process, so a poll makes no network call.

**A failure should stay local.** If a cell dies, its branches are affected and the rest of the country does not notice. With one central database, one bad migration or outage closes every branch at once.

## Does it carry a country?

Measured with `npm run bench` on one Apple M4 Pro. The load generator ran on the same machine, and 20 new tickets per second were being issued during the test. There were no errors.

| Setup | Polls per second | Open ticket pages (one poll per 4 s) | Poll p99 | New ticket p99 |
|---|---|---|---|---|
| 1 cell, 200 branches, 50 waiting in each | 15,566 | 62,264 | 8.0 ms | 11.4 ms |
| 1 cell, 1,000 branches, 50 waiting in each | 14,518 | 58,072 | 8.5 ms | 12.9 ms |
| 1 cell, 200 branches, 300 waiting in each | 14,323 | 57,292 | 8.6 ms | 11.9 ms |
| Router + 1 cell, 200 branches, 50 waiting in each | 11,440 | 45,760 | 8.2 ms | 9.9 ms |

Sizing example. The country figures are **assumptions**; replace them with real ones:

- 2,000 branches with 50 people waiting in each, all at the same moment = 100,000 open pages = 25,000 polls per second.
- Plan each cell at a quarter of the measured rate, about 3,600 per second. That leaves room for slower servers, peaks and TLS.
- Result: **7 cells of about 290 branches each**, plus a similar number of routers.

Doubling the country means doubling the cells. No component has to grow with the total.

Laptop numbers are not server numbers: macOS also flushes to disk less strictly than Linux. Run the benchmark on the real hardware before buying any.

## How correctness is protected

| Risk | Protection |
|---|---|
| Two people get the same number | Number assignment is one write transaction, and `UNIQUE (day, number)` makes the database refuse a duplicate |
| Two tickets called at one counter | Unique index on the counter for called tickets |
| Double tap on "Take a ticket" | A request key in the form returns the same ticket |
| Double click on "Call next" | The form says which number it last saw; a mismatch calls nobody |
| Crash or power cut | WAL with `synchronous = FULL`: a ticket is on disk before the visitor sees it |
| Cleanup job late or stopped | Reads check for overdue tickets themselves; the job only tidies up |

## Alternatives rejected

**One central PostgreSQL.** The usual choice, and it could carry this load with caching and replicas. But it makes every branch depend on one system, adds a network call to each poll, and needs failover and connection pooling, all to share data that no feature shares.

**Redis for the queue plus a database for history.** Fast, but the queue would live in two places that can disagree, and Redis usually loses the last moments of writes in a crash. A lost ticket is the one failure a visitor cannot fix.

**Serverless functions.** They have no local disk, so they bring the central database back.

**Durable Objects or similar.** Nearly this same design as a managed service, and technically a good fit. Rejected because it ties the project to one provider and cannot run inside a postal operator's own data centre.

**WebSockets or server-sent events instead of polling.** Fewer requests, but 100,000 long-lived connections to keep open and restore after each deployment. Phones drop them when locked anyway. Polling recovers by itself.

**One SQLite file per cell instead of per branch.** Slightly simpler, but moving a branch would mean extracting rows. With one file per branch, moving a branch is copying a file, and a damaged file affects one branch.

## What it costs

These are real weaknesses, accepted on purpose:

1. **No automatic failover.** While a cell restarts, its branches answer "temporarily unavailable" and the open pages say they are out of date. The queue is intact when it returns.
2. **A lost disk loses that cell's live queues** unless it is replicated. Before a national rollout, each cell needs continuous backup, for example Litestream to object storage. This is **not built yet**.
3. **National reports have to be collected** from every branch (`/staff/<branch>/stats`). There is no single database to query.
4. **Moving a branch interrupts it briefly**: stop the cell, copy the file, start, reload the router with `SIGHUP`. Do it outside opening hours.
5. **One branch cannot outgrow one cell.** At more than 50,000 visitors per cell, no real branch comes close.
6. **Schema changes happen cell by cell.** That is slower, but a bad one is noticed after one cell instead of nationwide.

Choose again if a feature needs live data from many branches in one transaction, such as one ticket valid at any branch.

## Growing in steps

| Stage | Setup |
|---|---|
| Pilot, 1 to a few branches | 1 cell behind an HTTPS proxy, disk snapshots |
| Region, up to a few hundred branches | 1 or 2 cells, 2 routers, continuous backup |
| Country | About 7 or more cells, several routers behind a load balancer, monitoring on `/healthz` |

For the national stage, still to be built: continuous backup, metrics and alerting, and generating the directory and branch files from one source.
