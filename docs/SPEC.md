# TapTicket: Specification v0.2

A no-app, no-account queue ticket. Tap an NFC tag or scan a QR code, press one button, and follow your place in the queue in the browser.

This version replaces draft v0.1 with the decisions made in review. How it scales is explained in [ARCHITECTURE.md](ARCHITECTURE.md).

## Decisions

| # | Topic | Decision |
|---|---|---|
| 1 | Expiry | A waiting ticket is valid until the end of the branch's local day. A called ticket becomes a no-show after 10 minutes. |
| 2 | Entry | Opening the URL creates nothing. A "Take a ticket" button does, and the ticket has its own URL. |
| 3 | Counters | Several per branch. The visitor is told which one to go to. |
| 4 | Parallel queues | TapTicket is the only queue at a branch. Can be changed later. |
| 5 | Remote joining | Allowed for now. The no-show rate shows whether it becomes a problem. |
| 6 | Statistics | Anonymous daily totals only. |
| 7 | Stack | Node.js, SQLite (better-sqlite3), server-rendered HTML, a little plain JavaScript, no framework, no build step. |
| 8 | Hosting | Open. Runs anywhere with a persistent disk. |

## Non-goals

- Integrating with existing queue software or counter screens
- Identifying customers
- Alerting a locked phone. Web pages cannot do this reliably, so **the branch must still announce numbers** aloud or on a display.
- Strong protection against ticket abuse

## Visitor flow

1. Tap or scan; the phone opens `/t/<branch>`. The page shows how many people are waiting.
2. "Take a ticket" creates the ticket and redirects to `/ticket/<id>`. That URL *is* the ticket and works from the browser history.
3. The page polls every 4 seconds and shows the number, people ahead, numbers being served and, after three calls within an hour, an estimated wait. It refreshes at once when the phone is unlocked.
4. When called, the page turns green and shows "Your turn" and the counter.
5. Afterwards it shows that the ticket was served, cancelled, missed or expired, and offers a new one.

A browser with an active ticket is sent back to it. This applies per branch: a visitor can hold tickets at two branches. Everything works without JavaScript, by reloading.

Vibration is attempted, but browsers allow it only after the visitor has touched the ticket page, and iOS never does.

## Staff flow

`/staff/<branch>` asks for the counter, then shows the current number, the number waiting and "Call next". Pressing it marks the counter's current ticket as served and calls the next one. A double click calls nobody extra.

Each branch has its own password: `STAFF_SECRET=… npm run -s staff-password -- <branch>`. The user name can be anything.

**Known limit:** staff do not confirm arrivals, so a service longer than 10 minutes is counted as a no-show. The totals therefore overstate no-shows wherever services run long. A "customer is here" button would fix it (first candidate for v1.1).

## Ticket states

```
waiting ──▶ called ──▶ served       (next call at the same counter)
   │           ├─────▶ no_show      (10 minutes)
   │           └─────▶ cancelled    (by the visitor)
   ├─────────────────▶ cancelled
   └─────────────────▶ expired      (end of the local day)
```

- Numbers start at 1 each local day, per branch.
- "People ahead" counts waiting tickets with a lower number.

## HTTP interface

| Method | Path | Purpose |
|---|---|---|
| GET | `/t/:branch` | Entry page, or redirect to the active ticket |
| POST | `/t/:branch` | Take a ticket |
| GET | `/ticket/:id` | Ticket page |
| GET | `/api/ticket/:id` | Ticket as JSON, used for polling |
| POST | `/api/ticket/:id/cancel` | Cancel |
| GET | `/staff/:branch`, `?counter=N` | Staff page (password) |
| POST | `/staff/:branch/next` | Call next (password) |
| GET | `/staff/:branch/stats` | Daily totals as JSON (password) |
| GET | `/healthz` | Health check |

## Privacy and security

- No names, accounts or contact details, no third parties, no analytics.
- Tickets are deleted 24 hours after they were created. Daily totals remain: issued, served, cancelled, no-show, expired, median wait.
- IP addresses are used in memory for rate limiting (10 new tickets per minute per address and branch) and never stored or logged by the app.
- Ticket ids hold 128 random bits. Cookies are HttpOnly, SameSite and Secure.
- Forms sent from other sites are refused.

## Languages

German, French, Italian and English, one file each in `locales/`. Order: manual switch, browser language, branch default. The German, French and Italian texts need a review by native speakers.

## Hardware

- NFC sticker (NTAG213 or similar) and a printed QR code with the same URL.
- Print the domain in plain text next to the code, so a fake sticker is easier to spot.
- **Lock the NFC tag, but only once the final domain is fixed.** Locking is permanent; an unlocked tag can be rewritten by anyone.

## Success criteria

- Ticket on screen within 5 seconds of the page opening
- Position correct within 5 seconds of a change, while the page is visible
- Staff call the next ticket with one press
- All four languages work

Still to be checked on real phones: NFC on iPhone and Android, and the time from tap to ticket.
