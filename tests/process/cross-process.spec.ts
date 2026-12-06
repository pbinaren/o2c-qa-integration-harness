import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { expect, test } from "@playwright/test";
import { closeDatabase, initDatabase } from "../../src/db.js";

/**
 * Cross-process idempotency tests.
 *
 * Each test starts two independent Node.js processes running the built
 * application (dist/server.js). Both processes use different ports but the
 * same isolated temporary SQLite file. The database is created and seeded
 * through the application's own bootstrap (initDatabase) before the servers
 * start, so the two processes never race to create the schema.
 */

const REPO_ROOT = process.cwd();
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "server.js");

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_POLL_INTERVAL_MS = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 5_000;
const FORCE_EXIT_TIMEOUT_MS = 5_000;
const OUTPUT_LIMIT = 80_000;

interface ExitState {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface ServerProcess {
  readonly label: string;
  readonly port: number;
  readonly child: ChildProcess;
  stdout: string;
  stderr: string;
  exitState: ExitState | null;
  spawnError: Error | null;
  forcedKill: boolean;
  readonly closed: Promise<void>;
}

interface OrderItemPayload {
  productId: string;
  quantity: number;
  unitPricePaise: number;
}

interface OrderPayload {
  customerId: string;
  items: OrderItemPayload[];
}

interface PostResult {
  status: number;
  body: unknown;
  rawBody: string;
}

interface DispatchRequest {
  label: string;
  server: ServerProcess;
  payload: OrderPayload;
}

interface DispatchEntry extends DispatchRequest {
  result: PostResult;
}

interface OrderResponseBody {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
}

interface OrderRow {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
}

interface ItemRow {
  productId: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
}

interface ProcessContext {
  db: Database.Database;
  dbPath: string;
  serverA: ServerProcess;
  serverB: ServerProcess;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function appendOutput(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > OUTPUT_LIMIT ? next.slice(next.length - OUTPUT_LIMIT) : next;
}

function describeServer(server: ServerProcess): string {
  const lines = [
    `label: ${server.label}`,
    `port: ${server.port}`,
    `pid: ${server.child.pid ?? "unknown"}`,
    server.exitState
      ? `state: exited (code=${server.exitState.code}, signal=${server.exitState.signal})`
      : "state: running",
  ];

  if (server.forcedKill) {
    lines.push("termination: required force kill after the graceful deadline");
  }
  if (server.spawnError) {
    lines.push(
      `spawnError: ${server.spawnError.stack ?? server.spawnError.message}`
    );
  }

  lines.push(`stdout:\n${server.stdout || "<empty>"}`);
  lines.push(`stderr:\n${server.stderr || "<empty>"}`);
  return lines.join("\n");
}

function formatDiagnostics(
  requests: DispatchRequest[],
  servers: ServerProcess[]
): string {
  const lines: string[] = [];

  for (const request of requests) {
    lines.push(
      `request [${request.label}] port=${request.server.port} payload=${JSON.stringify(request.payload)}`
    );
  }

  for (const server of servers) {
    lines.push("");
    lines.push(`process [${server.label}]`);
    lines.push(describeServer(server));
  }

  return lines.join("\n");
}

function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();

    probe.once("error", (error) => {
      reject(error);
    });

    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close(() => {
          reject(new Error("Port probe did not expose a numeric port"));
        });
        return;
      }

      const port = address.port;
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function getTwoDistinctFreePorts(): Promise<[number, number]> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const first = await getFreePort();
    const second = await getFreePort();
    if (first !== second) {
      return [first, second];
    }
  }
  throw new Error("Could not allocate two distinct free ports");
}

function startServer(
  label: string,
  port: number,
  dbPath: string
): ServerProcess {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      O2C_DB_PATH: dbPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const server: ServerProcess = {
    label,
    port,
    child,
    stdout: "",
    stderr: "",
    exitState: null,
    spawnError: null,
    forcedKill: false,
    closed,
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    server.stdout = appendOutput(server.stdout, chunk);
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    server.stderr = appendOutput(server.stderr, chunk);
  });

  child.once("error", (error: Error) => {
    server.spawnError = error;
    // If spawning itself failed, no process will ever emit "close".
    resolveClosed();
  });

  child.once("close", (code, signal) => {
    server.exitState = { code, signal };
    resolveClosed();
  });

  return server;
}

async function waitForHealth(server: ServerProcess): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    if (server.spawnError) {
      throw new Error(
        `Failed to spawn process "${server.label}".\n${describeServer(server)}`
      );
    }

    if (server.exitState) {
      throw new Error(
        `Process "${server.label}" exited before becoming healthy ` +
          `(code=${server.exitState.code}, signal=${server.exitState.signal}).\n` +
          describeServer(server)
      );
    }

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/health`,
        { signal: AbortSignal.timeout(2_000) }
      );
      const text = await response.text();

      if (response.status === 200) {
        let body: unknown = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }

        if (
          body !== null &&
          typeof body === "object" &&
          (body as { status?: unknown }).status === "ok"
        ) {
          return;
        }

        lastError = new Error(
          `/health returned HTTP 200 with an unexpected body: ${text}`
        );
      } else {
        lastError = new Error(
          `/health returned HTTP ${response.status}: ${text}`
        );
      }
    } catch (error) {
      lastError = error;
    }

    await delay(HEALTH_POLL_INTERVAL_MS);
  }

  throw new Error(
    `Process "${server.label}" did not become healthy within ` +
      `${STARTUP_TIMEOUT_MS}ms on port ${server.port}. ` +
      `Last error: ${errorMessage(lastError)}\n${describeServer(server)}`
  );
}

async function stopServer(server: ServerProcess): Promise<void> {
  if (server.spawnError || server.exitState || server.child.pid === undefined) {
    return;
  }

  // First attempt: default termination. On Windows this maps to
  // TerminateProcess, so the application's SIGTERM handler is not guaranteed
  // to run. That is why we always wait for exit and keep a force fallback.
  const signalled = server.child.kill();
  if (signalled) {
    try {
      await withDeadline(
        server.closed,
        GRACEFUL_EXIT_TIMEOUT_MS,
        `Process "${server.label}" did not exit within ` +
          `${GRACEFUL_EXIT_TIMEOUT_MS}ms after the termination request`
      );
      return;
    } catch {
      // Fall through to force termination; the fallback failure, if any,
      // is reported by the second deadline below.
      server.forcedKill = true;
    }
  } else {
    server.forcedKill = true;
  }

  server.child.kill("SIGKILL");
  await withDeadline(
    server.closed,
    FORCE_EXIT_TIMEOUT_MS,
    `Process "${server.label}" did not exit within ` +
      `${FORCE_EXIT_TIMEOUT_MS}ms after force termination`
  );
}

interface CleanupStep {
  label: string;
  run: () => Promise<void> | void;
}

// Runs every cleanup step even when an earlier one fails, and returns all
// failures so they can be reported instead of silently swallowed.
async function runCleanup(steps: CleanupStep[]): Promise<Error[]> {
  const errors: Error[] = [];

  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      errors.push(
        new Error(`Cleanup step "${step.label}" failed: ${errorMessage(error)}`, {
          cause: error,
        })
      );
    }
  }

  return errors;
}

async function withTwoProcesses(
  scenario: (context: ProcessContext) => Promise<void>
): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "o2c-process-"));
  const dbPath = path.join(tempDir, "o2c-process.db");
  const servers: ServerProcess[] = [];

  let verifier: Database.Database | undefined;
  let hasPrimaryError = false;
  let primaryError: unknown;
  let cleanupErrors: Error[] = [];

  try {
    expect(
      fs.existsSync(SERVER_ENTRY),
      `Built server entry point not found at ${SERVER_ENTRY}. ` +
        `Run "npm run build" before running the process tests.`
    ).toBe(true);

    // Create the schema and seed data through the application's own bootstrap
    // so the two server processes never race to initialize a brand-new file.
    const initConnection = initDatabase(dbPath);
    try {
      const seeded = initConnection
        .prepare("SELECT customerId FROM customers WHERE customerId = ?")
        .get("CUST-001") as { customerId: string } | undefined;
      expect(
        seeded,
        "Expected the application seed to create customer CUST-001"
      ).toBeDefined();
    } finally {
      closeDatabase();
    }

    const [portA, portB] = await getTwoDistinctFreePorts();

    servers.push(startServer("server-a", portA, dbPath));
    servers.push(startServer("server-b", portB, dbPath));

    const readiness = await Promise.allSettled([
      waitForHealth(servers[0]),
      waitForHealth(servers[1]),
    ]);
    const readinessFailures = readiness.filter(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected"
    );
    if (readinessFailures.length > 0) {
      throw new Error(
        `Server readiness failed:\n${readinessFailures
          .map((failure) => errorMessage(failure.reason))
          .join("\n\n")}`
      );
    }

    verifier = new Database(dbPath);

    await scenario({
      db: verifier,
      dbPath,
      serverA: servers[0],
      serverB: servers[1],
    });
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  } finally {
    cleanupErrors = await runCleanup([
      {
        label: "stop server-b",
        run: async () => {
          if (servers[1]) {
            await stopServer(servers[1]);
          }
        },
      },
      {
        label: "stop server-a",
        run: async () => {
          if (servers[0]) {
            await stopServer(servers[0]);
          }
        },
      },
      {
        label: "close verifier database connection",
        run: () => {
          if (verifier) {
            verifier.close();
            verifier = undefined;
          }
        },
      },
      {
        label: "close application database singleton",
        run: () => {
          closeDatabase();
        },
      },
      {
        label: "remove temporary directory",
        run: () => {
          fs.rmSync(tempDir, { recursive: true, force: true });
        },
      },
    ]);
  }

  if (hasPrimaryError && cleanupErrors.length > 0) {
    throw new AggregateError(
      [primaryError, ...cleanupErrors],
      [
        "Cross-process scenario failed and cleanup also reported errors.",
        "",
        `Primary error:\n${errorMessage(primaryError)}`,
        "",
        ...cleanupErrors.map((error) => error.message),
      ].join("\n")
    );
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      [
        `Cleanup reported ${cleanupErrors.length} error(s).`,
        ...cleanupErrors.map((error) => error.message),
      ].join("\n")
    );
  }
}

async function postOrder(
  server: ServerProcess,
  idempotencyKey: string,
  payload: OrderPayload
): Promise<PostResult> {
  const response = await fetch(
    `http://127.0.0.1:${server.port}/api/orders`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );

  const rawBody = await response.text();
  let body: unknown = rawBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    // Keep the raw text so diagnostics show what the server returned.
  }

  return { status: response.status, body, rawBody };
}

async function dispatchConcurrently(
  idempotencyKey: string,
  requests: DispatchRequest[],
  servers: ServerProcess[]
): Promise<DispatchEntry[]> {
  const settled = await Promise.allSettled(
    requests.map((request) =>
      postOrder(request.server, idempotencyKey, request.payload)
    )
  );

  const entries: DispatchEntry[] = [];
  const failures: string[] = [];

  settled.forEach((outcome, index) => {
    const request = requests[index];
    if (outcome.status === "fulfilled") {
      entries.push({ ...request, result: outcome.value });
    } else {
      failures.push(
        `POST to ${request.label} failed: ${errorMessage(outcome.reason)}`
      );
    }
  });

  if (failures.length > 0) {
    throw new Error(
      `Concurrent dispatch failed:\n${failures.join("\n")}\n\n` +
        formatDiagnostics(requests, servers)
    );
  }

  return entries;
}

function expectOrderResponse(
  body: unknown,
  expected: { label: string; customerId: string; totalPaise: number }
): OrderResponseBody {
  expect(
    body !== null && typeof body === "object",
    `${expected.label}: response body must be a JSON object`
  ).toBe(true);

  const record = body as Record<string, unknown>;

  expect(
    typeof record.orderId,
    `${expected.label}: orderId must be a string`
  ).toBe("string");
  expect(
    (record.orderId as string).length,
    `${expected.label}: orderId must not be empty`
  ).toBeGreaterThan(0);
  expect(record.customerId, `${expected.label}: customerId`).toBe(
    expected.customerId
  );
  expect(record.totalPaise, `${expected.label}: totalPaise`).toBe(
    expected.totalPaise
  );
  expect(record.status, `${expected.label}: status`).toBe("CREATED");
  expect(
    typeof record.createdAt,
    `${expected.label}: createdAt must be a string`
  ).toBe("string");
  expect(
    Number.isNaN(Date.parse(record.createdAt as string)),
    `${expected.label}: createdAt must be a parseable date`
  ).toBe(false);

  return record as unknown as OrderResponseBody;
}

function readCount(
  db: Database.Database,
  sql: string,
  ...params: unknown[]
): number {
  const row = db.prepare(sql).get(...params) as { count: number } | undefined;
  if (!row) {
    throw new Error(`Count query returned no row: ${sql}`);
  }
  return row.count;
}

function expectedItemRows(items: OrderItemPayload[]): ItemRow[] {
  return items
    .map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      unitPricePaise: item.unitPricePaise,
      lineTotalPaise: item.quantity * item.unitPricePaise,
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId));
}

function totalPaiseOf(items: OrderItemPayload[]): number {
  return items.reduce(
    (total, item) => total + item.quantity * item.unitPricePaise,
    0
  );
}

test.describe("Cross-process idempotency", () => {
  test("same key and identical payload produce one 201, one 200 and one order", async () => {
    await withTwoProcesses(async ({ db, serverA, serverB }) => {
      const idempotencyKey = `idem_process_same_${randomUUID()}`;
      const payload: OrderPayload = {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
          { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
        ],
      };
      const expectedTotalPaise = totalPaiseOf(payload.items);
      const requests: DispatchRequest[] = [
        { label: "server-a", server: serverA, payload },
        { label: "server-b", server: serverB, payload },
      ];

      const entries = await dispatchConcurrently(idempotencyKey, requests, [
        serverA,
        serverB,
      ]);

      const statuses = entries
        .map((entry) => entry.result.status)
        .sort((left, right) => left - right);
      const responseSummary = entries
        .map(
          (entry) =>
            `${entry.label}: HTTP ${entry.result.status} ${entry.result.rawBody}`
        )
        .join("\n");

      expect(
        statuses,
        `Expected exactly one HTTP 201 and one HTTP 200.\n` +
          `${responseSummary}\n\n` +
          formatDiagnostics(requests, [serverA, serverB])
      ).toEqual([200, 201]);

      const responses = entries.map((entry) => ({
        label: entry.label,
        body: expectOrderResponse(entry.result.body, {
          label: entry.label,
          customerId: "CUST-001",
          totalPaise: expectedTotalPaise,
        }),
      }));

      expect(
        responses[0].body.orderId,
        "Both processes must return the same orderId"
      ).toBe(responses[1].body.orderId);
      expect(
        responses[0].body,
        "A replay must return the original persisted order representation"
      ).toEqual(responses[1].body);

      const orderId = responses[0].body.orderId;
      const orderBody = responses[0].body;

      const orderRows = db
        .prepare(
          "SELECT orderId, customerId, totalPaise, status, createdAt " +
            "FROM orders WHERE orderId = ?"
        )
        .all(orderId) as OrderRow[];
      expect(orderRows, "Expected exactly one order row").toHaveLength(1);
      expect(orderRows[0]).toEqual({
        orderId: orderBody.orderId,
        customerId: orderBody.customerId,
        totalPaise: orderBody.totalPaise,
        status: orderBody.status,
        createdAt: orderBody.createdAt,
      });

      const keyRows = db
        .prepare(
          "SELECT idempotencyKey, orderId, requestHash " +
            "FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .all(idempotencyKey) as Array<{
        idempotencyKey: string;
        orderId: string;
        requestHash: string;
      }>;
      expect(
        keyRows,
        "Expected exactly one idempotency record for the key"
      ).toHaveLength(1);
      expect(keyRows[0].idempotencyKey).toBe(idempotencyKey);
      expect(keyRows[0].orderId).toBe(orderId);
      expect(keyRows[0].requestHash).toMatch(/^[a-f0-9]{64}$/);

      const itemRows = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise " +
            "FROM order_items WHERE orderId = ? ORDER BY productId"
        )
        .all(orderId) as ItemRow[];
      expect(itemRows).toEqual(expectedItemRows(payload.items));

      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM orders"),
        "Expected exactly one order in the isolated database"
      ).toBe(1);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM order_items"),
        "Expected the order items to be persisted exactly once"
      ).toBe(payload.items.length);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM idempotency_keys"),
        "Expected exactly one idempotency record"
      ).toBe(1);
    });
  });

  test("same key and different payloads produce one 201, one 409 and one order", async () => {
    await withTwoProcesses(async ({ db, serverA, serverB }) => {
      const idempotencyKey = `idem_process_diff_${randomUUID()}`;
      const payloadA: OrderPayload = {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-RACE-A", quantity: 1, unitPricePaise: 10000 },
        ],
      };
      const payloadB: OrderPayload = {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-RACE-B", quantity: 2, unitPricePaise: 20000 },
        ],
      };

      const requests: DispatchRequest[] = [
        { label: "server-a", server: serverA, payload: payloadA },
        { label: "server-b", server: serverB, payload: payloadB },
      ];

      const entries = await dispatchConcurrently(idempotencyKey, requests, [
        serverA,
        serverB,
      ]);

      const statuses = entries
        .map((entry) => entry.result.status)
        .sort((left, right) => left - right);
      const responseSummary = entries
        .map(
          (entry) =>
            `${entry.label}: HTTP ${entry.result.status} ${entry.result.rawBody}`
        )
        .join("\n");

      expect(
        statuses,
        `Expected exactly one HTTP 201 and one HTTP 409.\n` +
          `${responseSummary}\n\n` +
          formatDiagnostics(requests, [serverA, serverB])
      ).toEqual([201, 409]);

      const conflictEntries = entries.filter(
        (entry) => entry.result.status === 409
      );
      const createdEntries = entries.filter(
        (entry) => entry.result.status === 201
      );
      expect(conflictEntries, "Expected exactly one conflicting request").toHaveLength(1);
      expect(createdEntries, "Expected exactly one creating request").toHaveLength(1);

      const conflictBody = conflictEntries[0].result.body as Record<
        string,
        unknown
      >;
      expect(
        conflictBody.code,
        `409 response from ${conflictEntries[0].label} must report an ` +
          `idempotency key mismatch`
      ).toBe("IDEMPOTENCY_KEY_MISMATCH");
      expect(
        typeof conflictBody.error,
        "Conflict response must include an error message"
      ).toBe("string");

      // The winner is whichever process returned 201; no ordering is assumed.
      const winner = createdEntries[0];
      const winnerTotalPaise = totalPaiseOf(winner.payload.items);
      const winnerBody = expectOrderResponse(winner.result.body, {
        label: winner.label,
        customerId: "CUST-001",
        totalPaise: winnerTotalPaise,
      });

      const orderRows = db
        .prepare(
          "SELECT orderId, customerId, totalPaise, status, createdAt " +
            "FROM orders WHERE orderId = ?"
        )
        .all(winnerBody.orderId) as OrderRow[];
      expect(orderRows, "Expected exactly one order row").toHaveLength(1);
      expect(orderRows[0]).toEqual({
        orderId: winnerBody.orderId,
        customerId: winnerBody.customerId,
        totalPaise: winnerBody.totalPaise,
        status: winnerBody.status,
        createdAt: winnerBody.createdAt,
      });
      expect(
        orderRows[0].totalPaise,
        "Persisted order must match the payload that received HTTP 201"
      ).toBe(winnerTotalPaise);

      const itemRows = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise " +
            "FROM order_items WHERE orderId = ? ORDER BY productId"
        )
        .all(winnerBody.orderId) as ItemRow[];
      expect(
        itemRows,
        "Persisted items must match the payload that received HTTP 201"
      ).toEqual(expectedItemRows(winner.payload.items));

      const keyRows = db
        .prepare(
          "SELECT idempotencyKey, orderId, requestHash " +
            "FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .all(idempotencyKey) as Array<{
        idempotencyKey: string;
        orderId: string;
        requestHash: string;
      }>;
      expect(
        keyRows,
        "Expected exactly one idempotency record for the key"
      ).toHaveLength(1);
      expect(keyRows[0].idempotencyKey).toBe(idempotencyKey);
      expect(keyRows[0].orderId).toBe(winnerBody.orderId);
      expect(keyRows[0].requestHash).toMatch(/^[a-f0-9]{64}$/);

      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM orders"),
        "The losing request must not create an order"
      ).toBe(1);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM order_items"),
        "The losing request must not create order items"
      ).toBe(winner.payload.items.length);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM idempotency_keys"),
        "The losing request must not create another idempotency record"
      ).toBe(1);
    });
  });
});

test.describe("HTTP error mapping (process-level)", () => {
  test("SQLITE_BUSY returns HTTP 503 DATABASE_BUSY without internal details", async () => {
    await withTwoProcesses(async ({ db, serverA }) => {
      const idempotencyKey = `idem_process_busy_${randomUUID()}`;
      const payload: OrderPayload = {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 1, unitPricePaise: 10000 },
        ],
      };

      // Hold a write lock so the server's BEGIN IMMEDIATE exceeds its busy
      // timeout. Reads are still allowed; the transaction start is what fails.
      db.exec("BEGIN IMMEDIATE");
      let response: PostResult;
      try {
        response = await postOrder(serverA, idempotencyKey, payload);
      } finally {
        db.exec("ROLLBACK");
      }

      expect(response!.status).toBe(503);
      expect(response!.body).toEqual({
        error: "Database temporarily unavailable",
        code: "DATABASE_BUSY",
      });
      expect(response!.rawBody).not.toMatch(/SQLITE|locked|SqliteError/i);

      // The failed transaction must not persist anything.
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM orders")
      ).toBe(0);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM idempotency_keys")
      ).toBe(0);
    });
  });

  test("non-BUSY SQLite errors retain HTTP 500 INTERNAL_ERROR", async () => {
    await withTwoProcesses(async ({ db, serverA }) => {
      const productId = `PROD_TRIGGER_${randomUUID()}`;
      const idempotencyKey = `idem_process_internal_${randomUUID()}`;

      // Raise a constraint error (SQLITE_CONSTRAINT_TRIGGER), which must not
      // be classified as a temporary database outage.
      db.exec(
        `CREATE TRIGGER fail_order_item_insert
         BEFORE INSERT ON order_items
         WHEN NEW.productId = '${productId}'
         BEGIN
           SELECT RAISE(ABORT, 'simulated internal failure');
         END`
      );

      let response: PostResult;
      try {
        response = await postOrder(serverA, idempotencyKey, {
          customerId: "CUST-001",
          items: [
            { productId, quantity: 1, unitPricePaise: 10000 },
          ],
        });
      } finally {
        db.exec("DROP TRIGGER IF EXISTS fail_order_item_insert");
      }

      expect(response!.status).toBe(500);
      expect(response!.body).toEqual({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      });
      expect(response!.rawBody).not.toMatch(
        /SQLITE|simulated internal failure|SqliteError|trigger/i
      );

      // The failed transaction must be rolled back.
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM orders")
      ).toBe(0);
      expect(
        readCount(db, "SELECT COUNT(*) AS count FROM idempotency_keys")
      ).toBe(0);
    });
  });
});
