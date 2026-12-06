# Milestone 6 — Order Idempotency

**Status:** Steps 1–4A implemented and committed. Step 4B/4C cross-process verification was completed manually at the time of Milestone 6. Milestone 7 later added an automated process suite and changed `SQLITE_BUSY` handling; see [Milestone 7 — Reliability hardening](milestone-07-reliability.md).
**Scope:** Making `POST /api/orders` safe to retry, across both repeated calls and multiple server processes sharing one SQLite file.
**Documentation snapshot:** 2026-12-06.

---

## 1. Problem

Clients retry. Networks time out after the server has already committed. Two requests carrying the same intent can arrive at two server processes at the same time. Without protection, each path creates a duplicate order.

Milestone 6 adds an `Idempotency-Key` contract so that:

- the same key and the same request produce the original order instead of a duplicate;
- the same key with a different request is rejected rather than silently mangled;
- the guarantee is enforced in the database transaction, not only in application memory;
- independent processes sharing one database still agree on the outcome.

---

## 2. Step 1 — Repository-level idempotency

**File:** `src/repositories/order.repository.ts`
**Schema:** `src/db.ts`

### Table

```sql
CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotencyKey TEXT PRIMARY KEY,
  requestHash    TEXT NOT NULL,
  orderId        TEXT NOT NULL,
  createdAt      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (orderId) REFERENCES orders(orderId)
);
```

| Column | Purpose |
|---|---|
| `idempotencyKey` | The client-supplied key. `PRIMARY KEY` provides uniqueness at the database level. |
| `requestHash` | SHA-256 fingerprint of the normalized request, used to distinguish replay from mismatch. |
| `orderId` | The order created for this key, with a foreign key to `orders`. |
| `createdAt` | Audit timestamp. |

### Atomic transaction

`createOrderWithIdempotency(order, idempotencyKey, requestHash)` wraps all work in a `better-sqlite3` transaction and executes it with `.immediate()`:

```ts
const runTransaction = db.transaction((): IdempotencyResult => {
  // authoritative recheck
  // ...
});
return runTransaction.immediate();
```

`.immediate()` begins the transaction with a write lock (`BEGIN IMMEDIATE`). This prevents two writers from both passing a read-then-insert check and is the core reason the guarantee holds at the database layer rather than only in process memory.

Contention beyond the driver's default five-second busy timeout (`timeout: 5000` in `better-sqlite3`) causes SQLite to raise `SQLITE_BUSY`. At Milestone 6 completion, the application had no retry or backoff handling and that error fell through to the catch-all handler as `HTTP 500 INTERNAL_ERROR`.

> **Milestone 7 update:** an exact `SQLITE_BUSY` now maps to `503 DATABASE_BUSY` with a public, non-leaking body. Other SQLite errors remain `500 INTERNAL_ERROR`. The backend still does not retry automatically; a client should retry with the same idempotency key and identical payload after a bounded backoff. See [Milestone 7 — Reliability hardening](milestone-07-reliability.md).

### Authoritative check inside the transaction

The key is looked up **inside** the transaction:

- If the key exists with the same `requestHash`, the referenced order is loaded and returned as `{ kind: "replayed", order }`. No rows are written.
- If the key exists with a different hash, the result is `{ kind: "mismatch", existingOrderId }`. No rows are written.
- If the key does not exist, the repository inserts the order header, every order item, and the idempotency record in that same transaction, then returns `{ kind: "created", order }`.
- If the stored record references a missing order, the transaction throws so the inconsistency is not masked.

Any failure rolls back the entire unit: no order without items, and no idempotency record without an order.

### Evidence

Repository tests in `tests/repository/order.repository.test.ts` cover:

- first call creates order, items, and idempotency record;
- same key + same hash replays without duplicating records;
- same key + different hash returns mismatch without mutating records;
- rollback of order, items, and idempotency record when an item insert fails;
- rollback of order and items when the idempotency insert fails.

---

## 3. Step 2 — Service-level idempotency

**File:** `src/services/order.service.ts`

`OrderService.createOrderIdempotent()` implements the policy above the repository:

```ts
createOrderIdempotent(input: IdempotentCreateOrderInput): IdempotentOrderResult
```

It returns either `{ kind: "created", order }` or `{ kind: "replayed", order }` and throws typed errors for the failure paths.

### SHA-256 request fingerprint

`hashRequest()` hashes a normalized object containing only validated, client-derived data:

```json
{
  "customerId": "...",
  "items": [{ "productId": "...", "quantity": 1, "unitPricePaise": 10000 }],
  "totalPaise": 10000
}
```

via `crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex")`.

- Server-generated values (`orderId`, `createdAt`, `status`) are excluded.
- Item array order is preserved, so reordering items changes the fingerprint and is treated as a different request.
- `totalPaise` is deterministic from the items but is included in the hash.

### Flow

1. Compute the request hash.
2. Preliminary lookup via `findIdempotencyKey`. This is an optimisation and is explicitly **not** authoritative.
3. If a record exists:
   - different hash → throw `IdempotencyKeyMismatchError`;
   - same hash but missing order → throw `OrderIntegrityError`;
   - same hash and order present → return `{ kind: "replayed" }`.
4. If no record exists:
   - look up the customer, throwing `CustomerNotFoundError` if absent;
   - enforce the credit limit, throwing `CreditLimitExceededError` if exceeded;
   - generate the order ID and timestamp, build line totals;
   - call `createOrderWithIdempotency(...)`.
5. Interpret the repository result: `created` and `replayed` map to service results; `mismatch` throws `IdempotencyKeyMismatchError`.

### Error types

| Error | Meaning | HTTP mapping (Step 3) |
|---|---|---|
| `CustomerNotFoundError` | Customer does not exist | `404 CUSTOMER_NOT_FOUND` |
| `CreditLimitExceededError` | Order total exceeds the customer's per-order limit | `409 CREDIT_LIMIT_EXCEEDED` |
| `IdempotencyKeyMismatchError` | Key reused with a different request fingerprint | `409 IDEMPOTENCY_KEY_MISMATCH` |
| `OrderIntegrityError` | Idempotency record points at a missing order | `500 INTERNAL_ERROR` |

### Replay semantics

A replay deliberately does **not** repeat customer lookup or credit-limit validation. It returns the originally persisted order. This preserves the original decision even if the customer record has since changed. The consequences of that choice are discussed under [Known limitations](#8-known-limitations-and-future-work).

### Evidence

`tests/unit/order.service.test.ts` covers new-key creation, same-key/same-hash replay, mismatch, replay without repeated customer lookup or credit validation, customer-not-found and credit-exceeded for new keys, repository-reported replay and mismatch, database-error propagation, and the missing-order integrity error.

---

## 4. Step 3 — Express API integration

**File:** `src/server.ts`
**Validator:** `src/validators/idempotency-key.validator.ts`

### Key validation

The route validates the key before the body:

```ts
const keyValidation = validateIdempotencyKey(
  req.headersDistinct["idempotency-key"]
);
```

`validateIdempotencyKey` is a pure function with no Express dependency. It accepts `string | string[] | undefined` and enforces:

| Input | Result |
|---|---|
| Header absent (`undefined`) | `400` — "Idempotency-Key header is required" |
| No distinct values (`[]`) | `400` — required |
| More than one distinct field | `400` — "must contain a single value" |
| Blank or whitespace-only | `400` — "must not be blank" |
| Longer than 255 characters (after trim) | `400` — "must not exceed 255 characters" |
| One non-blank value ≤ 255 chars | Accepted; value trimmed |

All failures use the code `INVALID_IDEMPOTENCY_KEY`.

### Duplicate header handling

Node exposes incoming headers in two useful forms:

- `req.headers["idempotency-key"]` joins duplicate fields into `"value-one, value-two"`.
- `req.headersDistinct["idempotency-key"]` preserves them as `["value-one", "value-two"]`.

A comma check on `req.headers` would reject legitimate keys that contain commas, so the server uses `req.headersDistinct` and lets the validator reject arrays with more than one entry. The key policy remains "any non-empty value up to 255 characters"; commas are allowed within a single field.

This was verified against Node.js v26.13.0 and Express 5. The API test sends genuinely separate header fields using Node's `http.request` with an array header value, because Playwright's request API only accepts a headers object.

### HTTP response behaviour

| Condition | Status | Code / body |
|---|---|---|
| New key, valid request, within limit | `201` | Order payload |
| Existing key, same fingerprint | `200` | Original order payload |
| Existing key, different fingerprint | `409` | `IDEMPOTENCY_KEY_MISMATCH` |
| Invalid/missing/duplicate key | `400` | `INVALID_IDEMPOTENCY_KEY` |
| Invalid body | `400` | Specific validation code |
| Malformed JSON | `400` | `INVALID_JSON` |
| Customer not found | `404` | `CUSTOMER_NOT_FOUND` |
| Credit limit exceeded | `409` | `CREDIT_LIMIT_EXCEEDED` |
| Unhandled failure | `500` | `INTERNAL_ERROR` |

> **Milestone 7 update:** an exact `SQLITE_BUSY` is now `503 DATABASE_BUSY`. Every other unhandled failure, including non-busy SQLite errors, remains `500 INTERNAL_ERROR`.

The route distinguishes creation from replay with `result.kind`:

```ts
res.status(result.kind === "created" ? 201 : 200).json({ ... });
```

### Evidence

`tests/api/orders.spec.ts` covers missing, empty, whitespace-only, and oversized keys; duplicate header fields rejected with no persistence; a single comma-containing key accepted; `201` creation; `200` replay with the same order ID; `409` mismatch; replay not creating a second order; and persistence/rejection checks against SQLite.

---

## 5. Step 4A — Configurable database path

**File:** `src/db.ts`
**Tests:** `tests/unit/db.test.ts`
**Commit:** `e462126` — `feat: support configurable database path` (2026-12-05)

### Implementation

```ts
export function resolveDatabasePath(
  customDbPath?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (customDbPath !== undefined) {
    return customDbPath;
  }

  const envPath = env.O2C_DB_PATH;
  if (typeof envPath === "string" && envPath.trim() !== "") {
    return envPath;
  }

  return DEFAULT_DB_PATH; // path.join(process.cwd(), "data", "o2c.db")
}
```

`initDatabase()` now calls `resolveDatabasePath(customDbPath)`; the schema, seed, foreign-key pragma, and connection lifecycle are unchanged.

### Precedence

1. Explicit `customDbPath` argument (including `:memory:`).
2. Non-blank `O2C_DB_PATH`.
3. Default `data/o2c.db` under `process.cwd()`.

A blank or whitespace-only `O2C_DB_PATH` is treated as unset. The variable is read when the database is first initialized in a process.

### Focused tests

`tests/unit/db.test.ts` adds 6 tests:

- default path when neither override nor environment value is present;
- environment path when no explicit override is supplied;
- explicit override wins over the environment;
- `:memory:` wins over the environment;
- blank environment value falls back to the default;
- one isolated integration test that points `O2C_DB_PATH` at an OS temp directory, initializes the database, verifies file creation and the `CUST-001` seed, then closes the connection, restores the previous environment value, and removes only its own temporary directory.

The tests never open the default `data/o2c.db`.

---

## 6. Step 4B/4C — Cross-process verification experiments

These experiments were executed manually by the project owner with two independent Node.js server processes at the time of Milestone 6. They are **not** automated tests in this milestone's record, and they were not re-run during this documentation task.

> **Milestone 7 update:** the concurrent-dispatch scenarios below were later automated in `tests/process/cross-process.spec.ts` (run with `npm run test:process`). That suite still dispatches requests concurrently; it does not force deterministic transaction overlap. A separate repository contention test deterministically holds a `BEGIN IMMEDIATE` lock against a second connection. See [Milestone 7 — Reliability hardening](milestone-07-reliability.md).

**Shared setup**

- Two processes built from the same code and started independently.
- Ports `3001` and `3002`.
- Both configured with `O2C_DB_PATH` pointing at the same file, `data/concurrency-test.db`.
- Each process has its own SQLite connection to the same on-disk database.

### Experiment 1 — Same key, same payload

| Observation | Result |
|---|---|
| Process A response | `201` |
| Process B response | `200` |
| Order ID in both responses | Identical |
| Database: matching orders | Exactly one |
| Database: matching idempotency records | Exactly one |
| Persisted total | `3,000` paise |

**Interpretation:** the second process found the committed idempotency record, matched the request fingerprint, and replayed the original order instead of inserting a second one.

### Experiment 2 — Same key, different payloads

| Observation | Result |
|---|---|
| Process A request | Returned `409` with `IDEMPOTENCY_KEY_MISMATCH` |
| Process B request | Returned `201` |
| Database: matching orders | Exactly one |
| Database: matching idempotency records | Exactly one |
| Winning order total | `3,000` paise |

**Interpretation:** whichever request committed first won. The other request's fingerprint differed, so it was rejected rather than allowed to overwrite or duplicate the stored intent.

### What these experiments do and do not show

They demonstrate correct behaviour when two independent processes dispatch requests against a shared database. They were concurrent-dispatch experiments. They do **not** prove that the transactions deterministically overlapped, and they are not an exhaustive concurrency stress test. The Milestone 7 process suite automates the same outcomes but retains that limitation. See the limitations below.

---

## 7. Evidence classification

To avoid overstating maturity, evidence is grouped by how it was obtained.

### 7.1 Automated tests — previously reported

These results were reported earlier in the project conversation. Git history records the implementation changes, not test output. The results were **not** freshly executed as part of this documentation task.

| Check | Previously reported result |
|---|---|
| `npm run typecheck` | Passed |
| `npm run build` | Passed |
| `npm run test:unit` | 32 tests passed (15 service + 11 repository + 6 database-path) |
| Focused database tests (`tests/unit/db.test.ts`) | 6 tests passed (included in the 32 above, not additional) |
| API suite (`tests/api/orders.spec.ts`) | 30 tests passed at the time of the duplicate-header correction |
| Repository suite | Previously reported as passing at the time of the Step 1 implementation; no stored test output or CI artifact is available |

Earlier API and repository results are part of the project history. No test was run while producing this document, so this document does not certify current test status.

### 7.2 Manual experiments — executed and verified by the project owner

- Two processes sharing `data/concurrency-test.db` on ports `3001` and `3002`.
- Same key + same payload → `201` then `200`, same order ID, one order and one idempotency record, total `3,000` paise.
- Same key + different payloads → one `201`, one `409 IDEMPOTENCY_KEY_MISMATCH`, one order and one idempotency record, winning total `3,000` paise.

Milestone 7 later automated these two concurrent-dispatch scenarios; the manual results above remain the Milestone 6 record.

### 7.3 Conceptual only — discussed, not experimentally verified

- Crash before commit.
- Crash after commit but before the client receives a response.
- Replay after the customer is deleted or its credit limit is reduced.
- Deterministic transaction overlap under a controlled barrier.

These have not been tested and must not be described as completed.

---

## 8. Known limitations and future work

### Concurrency

- Concurrent dispatch across two processes was verified manually at Milestone 6 and is now covered by an automated process suite, but **deterministic full transaction overlap across separate processes was not proven**.
- The Milestone 7 repository contention test deterministically proves lock contention and `SQLITE_BUSY` for one two-connection pair; it is not a full cross-process overlap stress test.
- No exhaustive concurrency stress test has been performed (many processes, many keys, sustained load, mixed replays and mismatches).
- `BEGIN IMMEDIATE` plus the in-transaction re-check provides the mechanism; the experiments demonstrate outcomes, not a formal proof.

### Crash behaviour

- **Crash before commit:** reasoned about — the transaction should roll back and the client can retry with the same key. Not experimentally tested.
- **Crash after commit:** reasoned about — the idempotency record and order commit together, so a retry should replay. Not experimentally tested.
- No crash-injection or process-kill test exists.

### Customer-state replay

- A replay returns the original order without re-checking whether the customer still exists or whether its credit limit has since been reduced.
- This is deliberate, but the business consequences have been discussed rather than tested.
- There is no test asserting behaviour after customer deletion or a credit-limit change.

### Retention and operations

- Idempotency records have no retention, expiry, or cleanup policy. The table grows with every unique key.
- No index beyond the primary key is needed for current access patterns, but long-term storage growth is unaddressed.
- The API has no authentication, rate limiting, or structured audit logging.

### Next-step candidates (not decided)

These are open options, not an approved plan:

1. Add a deterministic barrier-based full transaction-overlap stress test across separate processes. Milestone 7 already added an automated two-process concurrent-dispatch suite; that suite does not force overlap.
2. Add crash-injection tests for the before-commit and after-commit windows.
3. Decide and document an idempotency retention policy.
4. Decide whether replay should revalidate current customer state, and record the rationale either way.

---

## 9. Related files

| Path | Relevance |
|---|---|
| `src/db.ts` | Schema, connection lifecycle, path resolution, concurrency-safe seed |
| `src/server.ts` | Route, header extraction, delegation to error mapping |
| `src/http/error-response.ts` | Error-to-HTTP mapping, including `503 DATABASE_BUSY` (Milestone 7) |
| `src/services/order.service.ts` | Idempotency policy and SHA-256 fingerprint |
| `src/repositories/order.repository.ts` | SQL, `.immediate()` transaction, authoritative re-check, optional connection injection |
| `src/validators/idempotency-key.validator.ts` | Pure key validation |
| `tests/api/orders.spec.ts` | End-to-end idempotency and persistence tests |
| `tests/unit/order.service.test.ts` | Service-level idempotency tests |
| `tests/unit/error-response.test.ts` | SQLite busy and existing error-mapping tests (Milestone 7) |
| `tests/repository/order.repository.test.ts` | Transaction and rollback tests |
| `tests/repository/order.repository.contention.test.ts` | Deterministic two-connection `SQLITE_BUSY` test (Milestone 7) |
| `tests/process/cross-process.spec.ts` | Automated two-process idempotency and HTTP mapping tests (Milestone 7) |
| `tests/unit/db.test.ts` | Database-path precedence and seed preservation tests |
