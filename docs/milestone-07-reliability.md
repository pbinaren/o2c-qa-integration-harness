# Milestone 7 — Reliability Hardening

**Status:** Implemented and verified. The implementation and this document were uncommitted at the time of writing.
**Scope:** Hardening the Milestone 6 idempotency guarantee around SQLite contention, cross-process verification, HTTP error mapping, and customer seeding.
**Documentation snapshot:** 2026-12-06.

---

## 1. Objective and scope

Milestone 6 established the idempotency contract and proved it at the repository and service layers. It left several reliability gaps:

- cross-process verification was manual, and the repository had no deterministic lock-contention test;
- every `SQLITE_BUSY` surfaced as a generic `500 INTERNAL_ERROR`;
- the default customer seed used a non-atomic `SELECT` followed by `INSERT`, so two processes initializing a new database could race on the customer primary key.

Milestone 7 addressed those gaps in four steps:

1. a deterministic two-connection repository contention test, enabled by an optional connection parameter;
2. an automated two-process Playwright suite against one shared temporary database;
3. explicit HTTP mapping for exact `SQLITE_BUSY`, without automatic retry;
4. a single concurrency-safe customer seed statement.

The order and idempotency semantics themselves were not redesigned.

---

## 2. Step 1 — Deterministic repository contention testing

**Files:**
- `src/repositories/order.repository.ts`
- `tests/repository/order.repository.contention.test.ts`

### Optional connection injection

`createOrderWithIdempotency` gained an optional fourth parameter:

```ts
export function createOrderWithIdempotency(
  order: CreateOrderInput,
  idempotencyKey: string,
  requestHash: string,
  database: Database.Database = getDatabase()
): IdempotencyResult
```

Production callers still pass three arguments and therefore keep using the module-level singleton from `getDatabase()`. The seam exists so a test can supply two independent handles to the same temporary file. No schema, transaction, journal-mode, timeout, or path behaviour changed.

### Deterministic test flow

`tests/repository/order.repository.contention.test.ts` performs the following:

1. Creates a temporary directory and database file; `initDatabase(tempDbPath)` opens connection A, creates the schema, and seeds the default customer.
2. Opens connection B as a second `better-sqlite3` handle to the same file with `timeout: 0`.
3. Creates an order through the real repository using connection A.
4. Executes `BEGIN IMMEDIATE` on connection A, acquiring the write lock without changing rows.
5. Calls the real repository through connection B; the transaction start is refused with `SQLITE_BUSY` rather than queued.
6. Rolls back the lock on connection A.
7. Retries through connection B and asserts the result is a replay of the original order.
8. Verifies the database contains exactly one order, one order item, and one idempotency record.

The test asserts the busy error's `code` is `SQLITE_BUSY`. Cleanup is ordered through nested `finally` blocks: roll back any held transaction, close connection B, close connection A through `closeDatabase()`, and remove only the test's temporary directory.

This is the deterministic lock-contention evidence. It is separate from the process suite, which exercises concurrent request dispatch rather than forced transaction overlap.

---

## 3. Step 2 — Cross-process idempotency testing

**Files:**
- `playwright.process.config.ts`
- `tests/process/cross-process.spec.ts`
- `package.json` (`test:process`)
- `playwright.config.ts` (process tests excluded from the default API run)

### Configuration

`playwright.process.config.ts` targets `./tests/process` only, disables full parallelism, uses one worker, and sets a 90-second test timeout. It intentionally configures no `baseURL` and no `webServer`; the tests start and stop their own servers.

`npm run test:process` runs `npm run build` first, then `playwright test --config playwright.process.config.ts`. The default `playwright.config.ts` ignores `tests/process/**`, so `npm run test:api` continues to discover only the API suite.

### Harness

`tests/process/cross-process.spec.ts`:

- creates one temporary directory and SQLite file per scenario;
- initializes schema and seed data through the application's own `initDatabase()` before spawning servers, so the two servers do not race to create a brand-new file;
- allocates two distinct free ports;
- spawns two independent `node dist/server.js` processes with `O2C_DB_PATH` pointing at the same file;
- polls `/health` on both processes with a bounded timeout;
- opens a verifier connection for direct database assertions;
- runs the scenario;
- stops both child processes with a grace period and force-kill fallback, closes the verifier and the application singleton, and removes the temporary directory.

Cleanup is implemented as an ordered list in which every step runs even if an earlier step fails. Cleanup failures are accumulated and reported instead of being silently swallowed. On Windows, `child.kill()` may terminate the process without running the application's `SIGTERM` handler, so the harness always waits for the `close` event and has a bounded force-kill fallback.

### Scenarios

**Same key and identical payload**

Two processes dispatch the same key and payload concurrently. The assertions require exactly one `201`, one `200`, the same `orderId`, and the same order representation. Direct database checks require exactly one order, the expected item rows, and exactly one idempotency record whose `requestHash` is a SHA-256 hex digest.

**Same key and different payloads**

Two processes dispatch the same key with different payloads concurrently. The assertions require exactly one `201`, one `409 IDEMPOTENCY_KEY_MISMATCH`, and one persisted order matching the payload that received `201`. The losing request must create no order, no order items, and no additional idempotency record.

### What this proves and what it does not

The suite proves that the implementation behaves correctly when two independent processes dispatch requests against a shared database, in either arrival order. It does **not** guarantee that the two transactions overlap: the assertions tolerate serialization. Deterministic transaction overlap under a barrier remains unproven, and the deterministic lock-contention evidence comes from the repository test in Step 1.

---

## 4. Step 3 — SQLite busy HTTP handling

**Files:**
- `src/http/error-response.ts`
- `src/server.ts`
- `tests/unit/error-response.test.ts`
- `tests/process/cross-process.spec.ts` (real HTTP tests)

### Classification

`isDatabaseBusyError` returns true only when both conditions hold:

```ts
error instanceof Database.SqliteError && error.code === "SQLITE_BUSY"
```

This excludes `SQLITE_CONSTRAINT_PRIMARYKEY`, `SQLITE_CONSTRAINT_TRIGGER`, `SQLITE_CONSTRAINT`, `SQLITE_IOERR`, `SQLITE_BUSY_SNAPSHOT`, and ordinary errors that merely carry a `code` property.

### Mapping

| Error | Status | Body |
|---|---|---|
| Exact `SQLITE_BUSY` | `503` | `{ "error": "Database temporarily unavailable", "code": "DATABASE_BUSY" }` |
| Any other SQLite error | `500` | `{ "error": "Internal server error", "code": "INTERNAL_ERROR" }` |
| Unexpected non-SQLite error | `500` | `{ "error": "Internal server error", "code": "INTERNAL_ERROR" }` |

The response never includes the driver message, SQL text, or a stack trace. Existing mappings for validation, customer-not-found, credit-limit, idempotency mismatch, invalid JSON, and unexpected errors are preserved. `src/server.ts` delegates its route catch block to `mapErrorToResponse`.

### Retry policy

There is no automatic backend retry. A client receiving `503 DATABASE_BUSY` may retry the same logical request with the same `Idempotency-Key` and identical payload after a bounded backoff. Reusing the key keeps the retry safe if the original commit succeeded but the response was lost.

### Real HTTP evidence

The process suite covers both directions:

- A test holds `BEGIN IMMEDIATE` on the verifier connection. The server's own `BEGIN IMMEDIATE` exhausts the existing 5-second busy timeout, returning `503 DATABASE_BUSY` with no internal text; the failed transaction persists no order or idempotency row.
- A temporary trigger raises a non-busy SQLite constraint error during item insertion. The response is `500 INTERNAL_ERROR` with no trigger text, and the transaction is rolled back.

Unit tests additionally cover the classifier, the no-leakage body, other SQLite error codes, and every existing mapping.

---

## 5. Step 4 — Concurrency-safe customer seeding

**Files:**
- `src/db.ts`
- `tests/unit/db.test.ts`

### Previous race

The Milestone 6 seed used a check-then-insert sequence:

```ts
const existing = database
  .prepare("SELECT customerId FROM customers WHERE customerId = ?")
  .get("CUST-001");

if (!existing) {
  database
    .prepare("INSERT INTO customers (customerId, creditLimitPaise) VALUES (?, ?)")
    .run("CUST-001", 1000000);
}
```

Two processes initializing the same brand-new file could both observe no row and both attempt the insert. The loser received `SQLITE_CONSTRAINT_PRIMARYKEY`, which was not a busy error and surfaced as `500 INTERNAL_ERROR`.

### Current statement

The seed is now one statement:

```sql
INSERT INTO customers (customerId, creditLimitPaise)
VALUES (?, ?)
ON CONFLICT(customerId) DO NOTHING
```

`customerId` is the table's primary key, so the conflict target is valid. If `CUST-001` exists, the statement is a no-op and preserves the existing `creditLimitPaise` and `createdAt`. If it does not exist, the row is inserted with `1,000,000` paise. `INSERT OR REPLACE` is not used, and no unrelated SQLite error is caught or suppressed.

### Tests

`tests/unit/db.test.ts` exercises the real `initDatabase()` path, not a duplicated SQL statement:

- fresh database receives `CUST-001` with `creditLimitPaise = 1000000`;
- after changing the limit to `250000`, closing, and re-initializing the same file, the changed limit and the original `createdAt` are preserved;
- re-initializing does not create a duplicate `CUST-001` row, and the table still contains exactly one customer.

Each test uses a temporary directory and removes only that directory after closing the connection.

---

## 6. Architecture decisions

- **Atomic persistence.** The order header, all order items, and the idempotency record are written in one `better-sqlite3` transaction invoked with `.immediate()`. Any failure rolls back the whole unit.
- **Indefinite idempotency retention.** Idempotency records are kept indefinitely in this version. There is no expiry, cleanup job, or retention policy.
- **Same key + same payload returns the original order.** The replay path does not create rows and does not re-run customer lookup or credit-limit validation.
- **Same key + different payload returns `409 IDEMPOTENCY_KEY_MISMATCH`.** Nothing is mutated.
- **Different keys + identical payloads create separate orders.** Idempotency is scoped to the key, not to payload equality.
- **Credit-limit validation stays outside the idempotent repository transaction.** The service validates the customer and credit limit before entering the repository transaction. This is accepted because the application currently has no customer credit-limit update workflow; there is no concurrent path that can change the limit between validation and commit. If such a workflow is added, this boundary should be revisited.
- **Connection injection is a production API seam.** The optional `database` parameter remains part of the repository signature so the deterministic contention test can use two real connections. Production callers are unchanged.

---

## 7. Verification evidence

The final Milestone 7 regression run (Stage B) executed the complete uncommitted implementation on 2026-12-06.

| Check | Result |
|---|---|
| `npm run typecheck` | Passed, exit 0 |
| `npm run build` | Passed, exit 0 |
| `npm run test:unit` | 5 files, **45 tests passed** |
| `npx vitest run tests/repository` | 2 files, **12 tests passed** |
| `npm run test:process` | **4 tests passed** (1 worker) |
| `npx playwright test` (default API suite) | **35 tests passed** (6 workers) |
| `git diff --check` | Passed, exit 0 (only LF→CRLF notices) |
| Whitespace checks for untracked files | No diagnostics; no trailing whitespace |

There were no failed or skipped tests.

The API suite was run against a freshly built server and a unique temporary database. The server and Playwright process shared the same `O2C_DB_PATH`; the normal `data/o2c.db` was not opened. Its last-write timestamp and size were unchanged after the run. The temporary server was stopped, its process exit was awaited, and the temporary directory was removed. The process suite's `SQLITE_BUSY` test took approximately 5.9 seconds because it intentionally waits out the existing 5-second busy timeout.

These results describe this final regression run only. They are not a standing CI guarantee.

---

## 8. Known limitations and deferred work

- No deterministic full transaction-overlap stress test across separate processes. The process suite covers concurrent dispatch only.
- Concurrent first-time schema initialization has not been tested end-to-end. The seed is a single concurrency-safe upsert, but schema DDL still runs independently in each process.
- Schema DDL remains outside an explicit initialization transaction.
- The SQLite busy timeout remains at its existing 5 seconds.
- There is no automatic retry and no WAL configuration.
- Idempotency records are retained indefinitely, with no expiry or cleanup policy.
- Crash-before-commit and crash-after-commit scenarios were reasoned about, not experimentally fault-injected.
- Test files are not included in the current `tsconfig.json` typecheck scope; they are transpiled by Vitest and Playwright when they run.

None of these limitations are fixed by Milestone 7.

---

## 9. Related files and documentation

| Path | Relevance |
|---|---|
| `src/repositories/order.repository.ts` | Idempotent transaction and optional connection parameter |
| `src/http/error-response.ts` | Error classification and HTTP mapping |
| `src/server.ts` | Route catch delegation and malformed-JSON handling |
| `src/db.ts` | Schema, connection lifecycle, path resolution, concurrency-safe seed |
| `tests/repository/order.repository.contention.test.ts` | Deterministic two-connection `SQLITE_BUSY` test |
| `tests/process/cross-process.spec.ts` | Automated two-process idempotency and HTTP mapping |
| `tests/unit/error-response.test.ts` | Busy and existing error-mapping unit tests |
| `tests/unit/db.test.ts` | Path precedence and seed preservation tests |
| `playwright.process.config.ts` | Dedicated process-test configuration |
| [Milestone 6 — Order Idempotency](milestone-06-idempotency.md) | Original idempotency design and manual cross-process record |
| [README](../README.md) | Current usage, test commands, and project structure |
