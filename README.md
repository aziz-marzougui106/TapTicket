# TapTicket

Queue tickets without an app or an account: tap an NFC tag or scan a QR code, press one button, and follow your place in the queue.

- [Specification](docs/SPEC.md)
- [Architecture, and why](docs/ARCHITECTURE.md)

## Run it

Needs Node.js 22 or newer.

```sh
npm install
npm run dev
```

- Visitor: <http://localhost:3000/t/branch-001>
- Staff: <http://localhost:3000/staff/branch-001>, any user name, password from
  `STAFF_SECRET=local-development-only npm run -s staff-password -- branch-001`

## Test it

```sh
npm test               # everything, including a real Chrome; fails below the coverage limits
npm run test:mutation  # plants bugs on purpose and fails if the tests miss one
npm run bench          # load test
```

`npm test` needs Chrome. Set `CHROME_PATH` if it is not found.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `STAFF_SECRET` | required | At least 16 characters. Staff passwords are derived from it, so changing it changes all of them |
| `PORT` | 3000 (router: 8080) | |
| `DATA_DIR` | `data` | Must be a persistent disk |
| `BRANCHES_FILE` | `config/branches.json` | The branches this cell owns |
| `RATE_LIMIT_PER_MINUTE` | 10 | New tickets per address and branch |
| `TRUSTED_PROXIES` | 0 | Number of proxies in front, including the TapTicket router |
| `INSECURE_HTTP` | off | `1` allows cookies without HTTPS, for local use only |
| `DIRECTORY_FILE` | `config/directory.json` | Router only; see `config/directory.example.json` |

In production, put an HTTPS proxy in front. Set `TRUSTED_PROXIES` to match: if it is too low, all visitors share one rate limit; if too high, they can evade it.

## Several cells

```sh
PORT=3001 DATA_DIR=data/a BRANCHES_FILE=a.json TRUSTED_PROXIES=1 STAFF_SECRET=… npm start
PORT=3002 DATA_DIR=data/b BRANCHES_FILE=b.json TRUSTED_PROXIES=1 STAFF_SECRET=… npm start
DIRECTORY_FILE=directory.json npm run router
```
