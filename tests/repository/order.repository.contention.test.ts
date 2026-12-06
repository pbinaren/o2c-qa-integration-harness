import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { describe, it, expect } from "vitest";
import {
  createOrderWithIdempotency,
  type CreateOrderInput,
} from "../../src/repositories/order.repository.js";
import { closeDatabase, initDatabase } from "../../src/db.js";

const IDEMPOTENCY_KEY = "idem_contention_001";
const REQUEST_HASH = "hash_contention_001";

function buildOrder(): CreateOrderInput {
  return {
    orderId: "ord_contention_001",
    customerId: "CUST-001",
    totalPaise: 10000,
    status: "CREATED",
    createdAt: "2026-01-01T00:00:00.000Z",
    items: [
      {
        productId: "PROD-001",
        quantity: 1,
        unitPricePaise: 10000,
        lineTotalPaise: 10000,
      },
    ],
  };
}

describe("OrderRepository - SQLite write-lock contention", () => {
  it("should return SQLITE_BUSY while another connection holds BEGIN IMMEDIATE, then replay after release", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "o2c-repo-contention-")
    );
    const tempDbPath = path.join(tempDir, "contention.db");
    const order = buildOrder();

    let connectionA: Database.Database | undefined;
    let connectionB: Database.Database | undefined;
    let lockHeld = false;

    try {
      // Start from a clean singleton so initDatabase() can open the temp file.
      closeDatabase();

      // Connection A owns the schema and seed data for the temporary database.
      connectionA = initDatabase(tempDbPath);

      // Connection B is an independent handle to the same file with no busy wait.
      connectionB = new Database(tempDbPath, { timeout: 0 });

      // Create the original order through the real repository implementation.
      const firstResult = createOrderWithIdempotency(
        order,
        IDEMPOTENCY_KEY,
        REQUEST_HASH,
        connectionA
      );
      expect(firstResult.kind).toBe("created");
      expect(firstResult.order.orderId).toBe(order.orderId);

      // Hold a write lock on connection A. No row changes are needed; the lock
      // itself is what the second connection will contend with.
      connectionA.exec("BEGIN IMMEDIATE");
      lockHeld = true;

      let busyError: unknown;
      try {
        createOrderWithIdempotency(
          order,
          IDEMPOTENCY_KEY,
          REQUEST_HASH,
          connectionB
        );
      } catch (error) {
        busyError = error;
      }

      // The immediate transaction must be refused, not queued.
      expect(busyError).toBeDefined();
      expect((busyError as { code?: string }).code).toBe("SQLITE_BUSY");

      // Release the lock; the retry must now observe the committed order.
      connectionA.exec("ROLLBACK");
      lockHeld = false;

      const replayResult = createOrderWithIdempotency(
        order,
        IDEMPOTENCY_KEY,
        REQUEST_HASH,
        connectionB
      );
      expect(replayResult.kind).toBe("replayed");
      expect(replayResult.order.orderId).toBe(order.orderId);

      // Exactly one order, one order item, and one idempotency record.
      const orderCount = connectionA
        .prepare("SELECT COUNT(*) AS count FROM orders")
        .get() as { count: number };
      expect(orderCount.count).toBe(1);

      const itemCount = connectionA
        .prepare("SELECT COUNT(*) AS count FROM order_items WHERE orderId = ?")
        .get(order.orderId) as { count: number };
      expect(itemCount.count).toBe(1);

      const idempotencyRows = connectionA
        .prepare(
          "SELECT idempotencyKey, orderId FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .all(IDEMPOTENCY_KEY) as Array<{
        idempotencyKey: string;
        orderId: string;
      }>;
      expect(idempotencyRows).toHaveLength(1);
      expect(idempotencyRows[0].idempotencyKey).toBe(IDEMPOTENCY_KEY);
      expect(idempotencyRows[0].orderId).toBe(order.orderId);
    } finally {
      try {
        // Never leave connection A inside a transaction, even on assertion failure.
        if (connectionA && lockHeld) {
          connectionA.exec("ROLLBACK");
        }
      } finally {
        try {
          if (connectionB) {
            connectionB.close();
          }
        } finally {
          try {
            // closeDatabase() closes connection A, the initialized singleton.
            closeDatabase();
          } finally {
            // Remove only this test's temporary directory.
            fs.rmSync(tempDir, { recursive: true, force: true });
          }
        }
      }
    }
  });
});
