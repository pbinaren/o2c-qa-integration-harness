# O2C AI Quality Engineering Platform

A TypeScript/Express service and test harness for the Order-to-Cash (O2C) domain, built as the deterministic system under test for an AI-assisted quality engineering platform.

> **Documentation snapshot:** 2026-12-06. This describes the code that exists today. It is not a description of a finished AI evaluation platform.

---

## Table of contents

- [Project overview](#project-overview)
- [Architecture](#architecture)
- [Current functionality](#current-functionality)
- [Idempotency API contract](#idempotency-api-contract)
- [Database configuration](#database-configuration)
- [Setup and execution](#setup-and-execution)
- [Testing strategy](#testing-strategy)
- [Project structure](#project-structure)
- [Known limitations](#known-limitations)
- [Roadmap](#roadmap)
- [Related documentation](#related-documentation)

---

## Project overview

**Name:** `o2c-qa-integration-harness`
**Description (from `package.json`):** Order-to-Cash AI Quality Engineering and API Automation Platform

The project's direction is to apply AI-assisted quality engineering — test generation, failure analysis, and evaluation — to a realistic, deterministic target: a small but non-trivial order-creation API with persistence, business rules, and idempotency. The order flow is implemented with explicit validation, service, and repository boundaries so those capabilities can be assessed against a codebase with real invariants.

### Engineering objectives

- Implement a correct, testable order-creation flow rather than a mock.
- Separate HTTP concerns, validation, business rules, and persistence.
- Make unsafe retries in distributed clients safe through idempotency keys.
- Keep every layer independently testable (unit, repository, API).
- Record verification evidence and limitations honestly.

### Current implementation status

| Area | Status |
|---|---|
| Health endpoint (`GET /health`) | Implemented |
| Order creation (`POST /api/orders`) | Implemented |
| Request validation | Implemented |
| Server-side total calculation | Implemented |
| Per-order credit-limit check | Implemented |
| Idempotency-key validation | Implemented |
| SHA-256 request fingerprinting | Implemented |
| Atomic idempotent persistence | Implemented |
| Configurable database path (`O2C_DB_PATH`) | Implemented |
| Unit and repository tests (Vitest) | Implemented |
| API tests (Playwright) | Implemented |
| Cross-process concurrency verification | Manually verified; see the Milestone 6 document |
| AI evaluation / model-driven test generation | **Not implemented — future direction** |

The current codebase is an order API plus its test harness. It does not yet contain AI evaluation, model scoring, or autonomous test generation; those remain future development directions.

### Technology stack

| Component | Version (from `package.json`) | Role |
|---|---|---|
| Node.js | v26.13.0 observed in the development environment; no `engines` field is declared | Runtime |
| TypeScript | `^7.0.2` | Language / build |
| Express | `^5.3.0` | HTTP layer |
| better-sqlite3 | `^13.2.0` | Synchronous SQLite driver |
| tsx | `^4.23.15` | Development watch runner |
| Vitest | `^5.1.2` | Unit and repository tests |
| Playwright Test | `^1.65.1` | HTTP API tests |

The project is ESM (`"type": "module"`), compiles with `module`/`moduleResolution` set to `NodeNext`, and emits to `dist/`. Source imports use explicit `.js` extensions, as required by NodeNext.

---

## Architecture

```mermaid
flowchart LR
    Client[HTTP client] -->|POST /api/orders| Express[Express HTTP layer<br/>src/server.ts]
    Express --> KeyVal[Idempotency-key validator<br/>pure function]
    Express --> OrderVal[Order validator<br/>pure function]
    OrderVal --> Service[OrderService<br/>business rules + SHA-256]
    Service --> Repo[Order repository<br/>SQL + transactions]
    Repo --> DB[(SQLite<br/>better-sqlite3)]

    Express -->|GET /health| Health[Health handler]

    DB --> Tables[customers<br/>orders<br/>order_items<br/>idempotency_keys]
```

### Responsibilities

**Express HTTP layer — `src/server.ts`**

- Declares the routes `GET /health` and `POST /api/orders`.
- Configures `express.json()` body parsing and the listening port (`PORT`, default `3000`).
- Converts malformed JSON into a structured `400 INVALID_JSON` response.
- Extracts the `Idempotency-Key` header as a list of distinct fields using `req.headersDistinct["idempotency-key"]`, so duplicate header fields are visible rather than silently joined.
- Maps domain errors to HTTP status codes and stable error codes.
- Never exposes internal error details; unexpected failures return `500 INTERNAL_ERROR`.
- Handles `SIGINT`/`SIGTERM` by stopping new connections, waiting for in-flight requests, closing the database, and exiting.

**Request validation — `src/validators/`**

- `order.validator.ts` validates the JSON body shape, item fields, positive integer quantities, positive safe-integer unit prices, and safe-integer arithmetic. It computes `totalPaise` on the server from the validated items; a client-supplied total is ignored.
- `idempotency-key.validator.ts` is a pure, Express-independent function. It accepts `string | string[] | undefined` and enforces: exactly one header field, a non-blank value, and a maximum length of 255 characters. The key is trimmed before use.
- Both validators return a discriminated result (`{valid: true, ...}` or `{valid: false, error}`) rather than throwing.

**Order service — `src/services/order.service.ts`**

- Owns business rules: customer existence, per-order credit-limit enforcement, order ID and timestamp generation, and conversion of persisted records to API results.
- Owns idempotency semantics in `createOrderIdempotent()`: computes the SHA-256 request fingerprint, performs a preliminary (non-authoritative) idempotency lookup, decides between replay and mismatch, and throws typed domain errors.
- Uses `crypto.randomUUID()` for order IDs (`ord_<uuid>`).
- Defines `CustomerNotFoundError`, `CreditLimitExceededError`, `IdempotencyKeyMismatchError`, and `OrderIntegrityError`.

**Order repository — `src/repositories/order.repository.ts`**

- Owns the runtime order and idempotency data-access SQL. Uses prepared statements only. Connection setup, schema DDL, and seeding live in `src/db.ts`; API tests also issue verification SQL directly.
- Provides lookups (`findCustomerById`, `findOrderById`, `findIdempotencyKey`) and writes (`createOrder`, `createOrderWithIdempotency`).
- `createOrderWithIdempotency` runs inside `db.transaction(...)` and is invoked with `.immediate()`, taking a write lock at transaction start.
- Re-checks the idempotency key **inside** the transaction. That check — not the service's preliminary lookup — is authoritative.
- Inserts the order header, all order items, and the idempotency record in one atomic unit; any failure rolls the whole unit back.

**SQLite database — `src/db.ts`**

- Opens a single `better-sqlite3` connection lazily on first use and caches it.
- Enables `foreign_keys = ON`.
- Creates the schema with `CREATE TABLE IF NOT EXISTS`.
- Seeds customer `CUST-001` with a credit limit of `1,000,000` paise when absent.
- Resolves the database file path with the precedence described under [Database configuration](#database-configuration).
- Supports `:memory:` for isolated tests.

**Separation of concerns.** Express knows about HTTP. Validators know about input shape and are framework-free. The service knows business rules and idempotency policy. The repository knows SQL and transaction mechanics. `src/db.ts` owns creation of the `better-sqlite3` connection, the repository performs runtime data access through it, and the API tests use `getDatabase()` to verify persistence. The service and HTTP layers do not access the driver directly.

---

## Current functionality

### Endpoint: `POST /api/orders`

Creates an order for an existing customer. The `Idempotency-Key` header is required.

Request body:

```json
{
  "customerId": "CUST-001",
  "items": [
    { "productId": "PROD-001", "quantity": 2, "unitPricePaise": 150000 },
    { "productId": "PROD-002", "quantity": 1, "unitPricePaise": 50000 }
  ]
}
```

Request header:

```text
Idempotency-Key: client-generated-unique-key
Content-Type: application/json
```

Success response (first request `201`, replay `200`):

```json
{
  "orderId": "ord_<uuid>",
  "customerId": "CUST-001",
  "totalPaise": 350000,
  "status": "CREATED",
  "createdAt": "2026-12-06T00:00:00.000Z"
}
```

### Validation order

For a new idempotency key (first dispatch), the API validates in this order:

1. `Idempotency-Key` header — `400 INVALID_IDEMPOTENCY_KEY` if missing, blank, oversized, or supplied as multiple header fields.
2. Request body — `400` with a specific code (`INVALID_BODY`, `INVALID_CUSTOMER_ID`, `INVALID_ITEMS`, `INVALID_ITEM`, `INVALID_PRODUCT_ID`, `INVALID_QUANTITY`, `INVALID_UNIT_PRICE`, `LINE_TOTAL_UNSAFE`, `TOTAL_UNSAFE`).
3. Customer lookup — `404 CUSTOMER_NOT_FOUND`.
4. Credit-limit check — `409 CREDIT_LIMIT_EXCEEDED`.
5. Persistence — transaction with authoritative idempotency re-check.

A matching replay short-circuits before steps 3–5: once the stored fingerprint matches, the original order is returned with `200` without customer lookup or credit-limit validation. A mismatched fingerprint returns `409` at the same point.

Malformed JSON is rejected by Express before the route runs, returning `400 INVALID_JSON`.

### Customer validation

`customerId` must be a non-empty string after trimming. The customer must exist in the `customers` table. The schema seeds one customer, `CUST-001`, with `creditLimitPaise = 1000000`.

### Server-side total calculation

- Each item requires a non-empty `productId`, an integer `quantity > 0`, and a safe-integer `unitPricePaise > 0`.
- Each line is `quantity × unitPricePaise`; the order total is the sum of the lines.
- Every intermediate line total and the final total must be safe integers, otherwise validation fails.
- Totals are integer paise; there is no floating-point money arithmetic.
- A client-supplied total is not read.

### Credit-limit validation

- The rule is **per order**, not cumulative exposure: `totalPaise > customer.creditLimitPaise` is rejected with `409 CREDIT_LIMIT_EXCEEDED`.
- A total exactly equal to the credit limit is accepted.
- The credit limit is read from the `customers` table, not from the request.

### Idempotency key handling

- The key is required and is trimmed before use.
- Exactly one header field is allowed. A single field may contain commas or spaces; the policy is "any non-empty value up to 255 characters", not a restricted character set.
- Duplicate `Idempotency-Key` fields are rejected with `400 INVALID_IDEMPOTENCY_KEY`. Node's `req.headers` joins duplicates into a comma-separated string, which would be ambiguous with a legitimate comma-containing key, so the server uses `req.headersDistinct` and passes the array to the validator.

### Request fingerprinting

- The service computes a SHA-256 hex digest of the normalized, validated request:

  ```json
  {
    "customerId": "<customerId>",
    "items": [
      { "productId": "<id>", "quantity": 1, "unitPricePaise": 10000 }
    ],
    "totalPaise": 10000
  }
  ```

- The digest is over `JSON.stringify` of that object. Item array order is preserved, so reordering items produces a different fingerprint. Server-generated values (order ID, timestamp, status) are excluded.
- The fingerprint is stored in `idempotency_keys.requestHash`.

### Duplicate request handling

- If the key exists and the stored hash matches: the original order is returned with `200`. No second order, item set, or idempotency record is created. Customer lookup and credit validation are **not** repeated on this replay path.
- If the key exists and the hash differs: `409 IDEMPOTENCY_KEY_MISMATCH`; nothing is mutated.
- If the key does not exist: the order is persisted in one transaction with its items and the idempotency record.
- If a stored idempotency record references a missing order, the service raises `OrderIntegrityError` (mapped to `500 INTERNAL_ERROR` at the HTTP boundary, without internal detail).
- The repository's in-transaction re-check can still return `replayed` or `mismatch` after the service's preliminary lookup, which is why the service handles both outcomes.

---

## Idempotency API contract

| Scenario | Expected response |
|---|---|
| First valid request | `201 Created` |
| Same key and same payload | `200 OK` |
| Same key and different payload | `409 Conflict` — `IDEMPOTENCY_KEY_MISMATCH` |
| Invalid or missing idempotency key | `400 Bad Request` — `INVALID_IDEMPOTENCY_KEY` |
| Customer not found | `404 Not Found` — `CUSTOMER_NOT_FOUND` |
| Credit limit exceeded | `409 Conflict` — `CREDIT_LIMIT_EXCEEDED` |

Additional responses implemented by the same endpoint:

| Scenario | Response |
|---|---|
| Malformed JSON | `400` — `INVALID_JSON` |
| Invalid body shape or item values | `400` — specific validation code |
| Unexpected failure | `500` — `INTERNAL_ERROR` |

Notes:

- "Same payload" means the same SHA-256 fingerprint of normalized request data. Identical JSON with reordered `items` is treated as different.
- A replay returns the originally persisted order, not a freshly computed one.
- The 409 body for a mismatch contains `{ "error": "...", "code": "IDEMPOTENCY_KEY_MISMATCH" }`.

---

## Database configuration

### Default location

```text
path.join(process.cwd(), "data", "o2c.db")
```

When the server is started from the repository root, this is `data/o2c.db`. The directory is created recursively if missing. `data/` and `*.db` are ignored by Git.

### `O2C_DB_PATH`

Set `O2C_DB_PATH` to point the process at a different SQLite file. This is how two independent server processes can share one database for concurrency experiments.

### Precedence

`src/db.ts` exports `resolveDatabasePath(customDbPath?, env = process.env)` with this order:

1. Explicit `customDbPath` argument (including `:memory:`).
2. Non-blank `O2C_DB_PATH`.
3. The default `data/o2c.db` path.

A blank or whitespace-only `O2C_DB_PATH` is treated as unset. The environment variable is read when the database is first initialized in a process, and the database opens lazily on first repository use.

### `:memory:`

Supported. `initDatabase(":memory:")` opens an in-memory database and skips directory creation. The repository tests use this for isolation. Because connections are per process, `:memory:` cannot be shared across server processes.

### PowerShell example

```powershell
# Point this process at an isolated database file
$env:O2C_DB_PATH = "C:\Projects\o2c-qa-integration-harness\data\concurrency-test.db"

# Start the server (after `npm run build`)
node dist/server.js

# Remove the variable for subsequent shells
Remove-Item Env:O2C_DB_PATH
```

To share one file between two processes, open two shells and set the same absolute `O2C_DB_PATH` in both, then start them on different ports:

```powershell
$env:PORT = "3001"; $env:O2C_DB_PATH = "C:\Projects\o2c-qa-integration-harness\data\concurrency-test.db"; node dist/server.js
```

```powershell
$env:PORT = "3002"; $env:O2C_DB_PATH = "C:\Projects\o2c-qa-integration-harness\data\concurrency-test.db"; node dist/server.js
```

---

## Setup and execution

All commands are run from the repository root.

### Install dependencies

```powershell
npm install
```

### Development server

```powershell
npm run dev
```

Runs `tsx watch src/server.ts` on `http://localhost:3000` by default. Set `PORT` to change it.

### Build

```powershell
npm run build
```

Runs `tsc` and emits JavaScript to `dist/`.

### Typecheck

```powershell
npm run typecheck
```

Runs `tsc --noEmit`; no output on success.

### Production server

```powershell
npm run build
npm start
```

`npm start` runs `node dist/server.js`. Build first, because it serves the emitted output.

### Unit and repository tests

```powershell
npm run test:unit
```

Runs `vitest run` over `tests/unit/**/*.test.ts` and `tests/repository/**/*.test.ts`, as configured in `vitest.config.ts`. Service unit tests do not require a database (the repository is mocked); repository tests use in-memory SQLite; database-path tests use a temporary file. None of these suites require a running HTTP server.

### API tests

```powershell
# Terminal 1 — start a server the tests can reach
npm run build
node dist/server.js

# Terminal 2
npm run test:api
```

`npm run test:api` runs `playwright test` over `tests/api/**`. The base URL is `process.env.BASE_URL ?? "http://127.0.0.1:3000"` (`playwright.config.ts`). There is **no** `webServer` configuration, so Playwright does not start the server for you.

View the last HTML report:

```powershell
npm run test:api:report
```

> **Warning — API tests write to a real database.**
>
> The API tests import `getDatabase()` from `src/db.ts` and inspect the database directly to verify persistence and clean up after themselves. By default, the server and the test runner both use `data/o2c.db`. That means an API-test run writes orders, order items, and idempotency rows into your normal development database (cleanup runs in `finally`, but a crash or interruption can leave rows behind).
>
> To keep the development database untouched, point **both** the server process and the Playwright process at a throwaway file:
>
> ```powershell
> # Terminal 1
> $env:O2C_DB_PATH = "$PWD\data\api-test.db"
> npm run build
> node dist/server.js
>
> # Terminal 2 — must use the same path, because the tests open the DB directly
> $env:O2C_DB_PATH = "$PWD\data\api-test.db"
> npm run test:api
>
> # Afterwards
> # Terminal 1: press Ctrl+C to stop the server before deleting the file
> # Then, in each shell you used, clear the variable and remove the temporary database
> Remove-Item Env:O2C_DB_PATH
> Remove-Item "$PWD\data\api-test.db"
> ```
>
> Setting the variable for only one process will make the tests read a different database than the server uses, and assertions will fail.

Both `data/` and `*.db` are git-ignored, so database files and test artifacts are not committed.

---

## Testing strategy

The tests are split by the boundary they exercise.

| Suite | Location | Tool | What it covers |
|---|---|---|---|
| Unit — service and database path | `tests/unit/` | Vitest | Business rules and idempotency decisions (repository mocked), plus database-path precedence (temporary file) |
| Repository | `tests/repository/` | Vitest + in-memory SQLite | SQL correctness, transaction atomicity, rollback, foreign keys |
| API | `tests/api/` | Playwright | HTTP status codes, response bodies, and direct database persistence checks |

Notable coverage already present:

- Service: customer-not-found, credit-limit boundary, replay, mismatch, integrity error, and database-error propagation.
- Repository: rollback when item insertion fails, rollback when the idempotency insert fails, and no mutation on a hash mismatch.
- API: 201/200/409 idempotency behaviour, duplicate-header rejection, comma-containing keys, persistence of headers/items/amounts, rejected requests leaving no rows, and malformed JSON.

Database use by test category:

- Service unit tests mock the repository and do not open a database.
- Repository tests use in-memory SQLite (`:memory:`).
- Database-path tests use a temporary file under the OS temp folder and restore `O2C_DB_PATH` afterwards.
- Dedicated validator unit tests do not exist; validator behaviour (body and idempotency-key rules) is exercised through the API suite.

For the historical test evidence and its status, see [docs/milestone-06-idempotency.md](docs/milestone-06-idempotency.md).

---

## Project structure

```text
o2c-qa-integration-harness/
├── src/
│   ├── db.ts                          # Connection, path resolution, schema, seed
│   ├── server.ts                      # Express app, routes, error mapping, shutdown
│   ├── repositories/
│   │   └── order.repository.ts        # SQL, lookups, transactions
│   ├── services/
│   │   └── order.service.ts           # Business rules, SHA-256, idempotency policy
│   └── validators/
│       ├── idempotency-key.validator.ts
│       └── order.validator.ts
├── tests/
│   ├── api/
│   │   ├── health.spec.ts             # GET /health
│   │   └── orders.spec.ts             # POST /api/orders
│   ├── repository/
│   │   └── order.repository.test.ts
│   └── unit/
│       ├── db.test.ts
│       └── order.service.test.ts
├── docs/
│   └── milestone-06-idempotency.md
├── data/                              # Runtime SQLite files (git-ignored)
├── dist/                              # Compiled output (git-ignored)
├── package.json
├── package-lock.json
├── playwright.config.ts
├── tsconfig.json
└── vitest.config.ts
```

---

## Known limitations

- Only order creation and health checking are implemented; there are no read, update, cancel, or listing endpoints.
- Credit checking is per order and does not aggregate a customer's existing exposure.
- Cross-process idempotency was verified for concurrent dispatch, not for deterministic transaction overlap; no exhaustive concurrency stress test exists.
- Crash-before-commit and crash-after-commit behaviour has been reasoned about but not experimentally tested.
- Replay does not re-validate the customer's current existence or credit limit; the original result is returned by design, but the consequences of later customer changes are untested.
- Idempotency records have no retention, expiry, or cleanup policy.
- The API has no authentication, authorisation, rate limiting, or structured request logging.
- SQLite is a single-file, single-writer store; the design is not a substitute for a production database.
- There is no CI workflow and no aggregated test script; checks are run manually.

---

## Roadmap

The following are future directions, not implemented functionality:

- AI-assisted test generation and failure analysis against this API as the system under test.
- An evaluation harness with scoring and regression tracking for generated tests.
- A deterministic, harnessed multi-process concurrency test (barrier/lock, forced overlap) to replace the manual experiments.
- Crash-injection tests for before-commit and after-commit windows.
- A documented idempotency retention policy.
- CI that runs typecheck, build, unit tests, and API tests against an isolated database.

---

## Related documentation

- [Milestone 6 — Idempotency implementation and verification](docs/milestone-06-idempotency.md)
