# Development seed data runbook

The deterministic seed resets a **local** SQLite database to a known campaign
and pledge layout. It never touches Friendbot, Freighter, or live Stellar
networks.

Implementation: [`backend/src/services/seedDeterministic.ts`](../backend/src/services/seedDeterministic.ts)  
CLI: `cd backend && npm run seed` (optional `--count N`)

## What a successful run looks like

| Signal                                 | Meaning                                       |
| -------------------------------------- | --------------------------------------------- |
| Exit code `0`                          | Seed transaction committed                    |
| Stdout `Seeded N campaign(s): 1, 2, …` | Inserted IDs in order                         |
| Default `N = 3`                        | Fixed open, funded, and claimed fixtures      |
| `N > 3`                                | Extra campaigns cycle open → funded → claimed |

### Fixed fixtures (IDs 1–3)

All timestamps are relative to `FIXED_NOW = 1_750_000_000` (the internal seed
clock, not the wall clock).

| ID | Scenario     | `asset_code` | `target_amount` | `pledged_amount` | `deadline`                  | `claimed_at`               |
| -- | ------------ | ------------ | --------------- | ---------------- | --------------------------- | -------------------------- |
| 1  | **Open**     | USDC         | 500             | 100              | `FIXED_NOW + 86 400`        | null                       |
| 2  | **Funded**   | XLM          | 250             | 250              | `FIXED_NOW + 43 200`        | null                       |
| 3  | **Claimed**  | USDC         | 300             | 300              | `FIXED_NOW − 600`           | `FIXED_NOW − 100`          |

Each campaign has one matching pledge. `pledged_amount` on the campaign always
equals the sum of non-refunded pledge amounts — the seed transaction writes both
in the same atomic write.

### Extra fixtures (IDs 4+ when `--count > 3`)

When `--count N` is greater than 3, the seed generates `N − 3` additional
campaigns. They repeat the same open → funded → claimed cycle and alternate
between USDC and XLM.

For extra campaign at zero-based index `i` (so ID = `i + 4`):

| Field            | Formula                                                  |
| ---------------- | -------------------------------------------------------- |
| `scenario`       | `['open', 'funded', 'claimed'][i % 3]`                   |
| `asset_code`     | `['USDC', 'XLM'][i % 2]`                                 |
| `target_amount`  | `200 + i × 50`                                           |
| `pledged_amount` | `floor(target × 0.4)` if open; `target` if funded/claimed |
| `deadline`       | open: `FIXED_NOW + 86 400 + i × 1 000`                  |
|                  | funded: `FIXED_NOW + 43 200 + i × 1 000`                |
|                  | claimed: `FIXED_NOW − 600 − i × 1 000`                  |
| `claimed_at`     | null for open/funded; `FIXED_NOW − 100 − i × 1 000` for claimed |

Concrete values for the first full extra cycle (`--count 6`, IDs 4–6):

| ID | Scenario    | Asset | `target` | `pledged` | `deadline`               | `claimed_at`             |
| -- | ----------- | ----- | -------- | --------- | ------------------------ | ------------------------ |
| 4  | **Open**    | USDC  | 200      | 80        | `FIXED_NOW + 86 400`     | null                     |
| 5  | **Funded**  | XLM   | 250      | 250       | `FIXED_NOW + 44 200`     | null                     |
| 6  | **Claimed** | USDC  | 300      | 300       | `FIXED_NOW − 2 600`      | `FIXED_NOW − 2 100`      |

The same pattern continues for IDs 7, 8, 9 … with `i = 3, 4, 5 …`.

Running the command **twice on the same database** is guarded: the seed detects
the existing deterministic fixtures and stops with an `already seeded` message
instead of wiping data. Counts and amounts stay identical across reruns.

### Rerun guard and recovery

A second `npm run seed` on an already-seeded local database exits non-zero with
a clear `already seeded` message and makes no changes. To reseed:

- `cd backend && npm run seed:force` — passes `--force` to the seed, which
  wipes notifications, comments, events, pledges, campaigns, and `campaigns_fts`
  inside one transaction, then re-inserts the same rows; or
- delete the local DB file (`rm "${DB_PATH:-./data/campaigns.db}"`) and restart
  the backend, then run `npm run seed` again.

## How to inspect outcomes

```bash
cd backend
npm run seed
# or: npm run seed -- --count 10

sqlite3 "${DB_PATH:-./data/campaigns.db}" \
  "SELECT id, title, target_amount, pledged_amount, claimed_at FROM campaigns ORDER BY CAST(id AS INTEGER);"
```

Focused regression coverage (no live funds):

```bash
cd backend
npm test -- src/services/seedDeterministic.test.ts
```

## Observable failure signals

| Signal                                                       | Likely cause                                                    | What to do                                                                      |
| ------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Development seed data is blocked in production environment` | `NODE_ENV=production` set                                       | Development seed cannot run in production; use only in development/test         |
| `Development seed data is blocked on mainnet network`        | `NETWORK=mainnet` or mainnet passphrase/RPC                     | Switch to testnet or local network before running seed                          |
| `Invalid --count value` / `count must be a positive integer` | `--count` or `SEED_COUNT` missing, `0`, negative, float, or NaN | Pass a positive integer, e.g. `--count 5` or `SEED_COUNT=5`                     |
| `exceeds maximum allowed limit`                              | Requested count > 10,000 (`MAX_SEED_COUNT`)                     | Reduce seed count below 10,000                                                  |
| `Database path "..." is a directory`                         | `DB_PATH` points to a directory instead of a SQLite file        | Set `DB_PATH` to a valid file path                                              |
| `already seeded` (non-zero exit)                             | Deterministic fixtures already exist in this DB                 | Reseed with `npm run seed:force`, or delete the DB file and restart the backend |
| `--force` ignored / unknown flag                             | Older seed build without rerun guard                            | Update the backend, then use `npm run seed:force`                               |
| `SQLITE_CANTOPEN` / cannot open DB                           | `DB_PATH` directory missing or not writable                     | Create the directory; see [TROUBLESHOOTING](./TROUBLESHOOTING.md)               |
| `FOREIGN KEY` / constraint errors mid-seed                   | Unexpected schema or partial manual edits                       | Re-run seed (atomic wipe) or delete the DB file and restart the backend         |
| Seed IDs or amounts change between two runs                  | Different `--count`, or not using this seed path                | Re-run with the same `--count`; compare against the test file                   |
| Tests fail only on a dirty shared DB                         | Concurrent test process holding the file                        | Stop other vitest processes; clear `test-temp-*.db*` / the seed test DB path    |

## Safety & Input Validation

- **Environment & Network Protection**: Blocked when `NODE_ENV=production`, `NETWORK=mainnet` (or `public`), or when mainnet passphrase / RPC endpoints are detected. Fails fast before connecting to DB or executing transactions.
- **File Validation**: `DB_PATH` is verified to be non-empty and not a directory before any database handle or transaction is opened.
- **Count Limits**: Validates positive integer and caps count at `MAX_SEED_COUNT` (10,000). Accepts CLI `--count` or `SEED_COUNT` / `CAMPAIGN_SEED_COUNT` environment variable.
- **Fixture Integrity**: Seed counts above the 3 fixed base campaigns deterministically generate valid synthetic `G…` addresses, valid timestamps, and balanced pledge amounts.
- Synthetic `G…` addresses only; no funded accounts.
- Related E2E wallet mocks: [`e2e/README.md`](../e2e/README.md).
