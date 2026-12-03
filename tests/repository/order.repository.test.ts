import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import {
  findCustomerById,
  createOrder,
  createOrderWithIdempotency,
  findOrderById,
  findIdempotencyKey,
  CreateOrderInput,
  OrderItem,
} from "../../src/repositories/order.repository.js";
import { initDatabase, closeDatabase } from "../../src/db.js";

describe("OrderRepository", () => {
  let db: Database.Database;

  beforeEach(() => {
    closeDatabase();
    db = initDatabase(":memory:");
  });

  afterEach(() => {
    closeDatabase();
  });

  describe("A. Existing customer lookup", () => {
    it("should return the seeded customer CUST-001", () => {
      const customer = findCustomerById("CUST-001");

      expect(customer).toBeDefined();
      expect(customer!.customerId).toBe("CUST-001");
      expect(customer!.creditLimitPaise).toBe(1000000);
    });
  });

  describe("B. Missing customer lookup", () => {
    it("should return undefined for a non-existent customer", () => {
      const customer = findCustomerById("CUST-999");

      expect(customer).toBeUndefined();
    });
  });

  describe("C. Successful order creation", () => {
    it("should insert order header and items", () => {
      const orderId = "ord_test_001";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 350000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 2,
            unitPricePaise: 150000,
            lineTotalPaise: 300000,
          },
          {
            productId: "PROD-002",
            quantity: 1,
            unitPricePaise: 50000,
            lineTotalPaise: 50000,
          },
        ],
      };

      createOrder(input);

      // Verify order header
      const order = db
        .prepare(
          "SELECT orderId, customerId, totalPaise, status, createdAt FROM orders WHERE orderId = ?"
        )
        .get(orderId) as {
          orderId: string;
          customerId: string;
          totalPaise: number;
          status: string;
          createdAt: string;
        };

      expect(order).toBeDefined();
      expect(order.orderId).toBe(orderId);
      expect(order.customerId).toBe("CUST-001");
      expect(order.totalPaise).toBe(350000);
      expect(order.status).toBe("CREATED");
      expect(order.createdAt).toBe(now);

      // Verify order items
      const items = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise FROM order_items WHERE orderId = ?"
        )
        .all(orderId) as OrderItem[];

      expect(items.length).toBe(2);
      expect(
        items.some(
          (i) =>
            i.productId === "PROD-001" &&
            i.quantity === 2 &&
            i.unitPricePaise === 150000 &&
            i.lineTotalPaise === 300000
        )
      ).toBe(true);
      expect(
        items.some(
          (i) =>
            i.productId === "PROD-002" &&
            i.quantity === 1 &&
            i.unitPricePaise === 50000 &&
            i.lineTotalPaise === 50000
        )
      ).toBe(true);
    });
  });

  describe("D. Persistence of multiple order items", () => {
    it("should store all items with correct values", () => {
      const orderId = "ord_test_multi";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 100000,
        status: "CREATED",
        createdAt: now,
        items: [
          { productId: "PROD-A", quantity: 1, unitPricePaise: 10000, lineTotalPaise: 10000 },
          { productId: "PROD-B", quantity: 3, unitPricePaise: 30000, lineTotalPaise: 90000 },
        ],
      };

      createOrder(input);

      const items = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise FROM order_items WHERE orderId = ? ORDER BY id"
        )
        .all(orderId) as OrderItem[];

      expect(items.length).toBe(2);
      expect(items[0].productId).toBe("PROD-A");
      expect(items[0].quantity).toBe(1);
      expect(items[0].unitPricePaise).toBe(10000);
      expect(items[0].lineTotalPaise).toBe(10000);
      expect(items[1].productId).toBe("PROD-B");
      expect(items[1].quantity).toBe(3);
      expect(items[1].unitPricePaise).toBe(30000);
      expect(items[1].lineTotalPaise).toBe(90000);
    });
  });

  describe("E. Transaction rollback on item insertion failure", () => {
    it("should roll back order and items when an item insert fails", () => {
      const orderId = "ord_rollback_test";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 10000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 5000,
            lineTotalPaise: 5000,
          },
          // NULL productId violates NOT NULL constraint
          {
            productId: null as unknown as string,
            quantity: 1,
            unitPricePaise: 5000,
            lineTotalPaise: 5000,
          },
        ],
      };

      expect(() => createOrder(input)).toThrow(
        "NOT NULL constraint failed: order_items.productId"
      );

      // Verify order header was rolled back
      const order = db
        .prepare("SELECT orderId FROM orders WHERE orderId = ?")
        .get(orderId);
      expect(order).toBeUndefined();

      // Verify order items were rolled back
      const items = db
        .prepare("SELECT id FROM order_items WHERE orderId = ?")
        .all(orderId);
      expect(items.length).toBe(0);
    });
  });

  describe("F. Foreign key constraint enforcement", () => {
    it("should reject order for non-existent customer", () => {
      const orderId = "ord_fk_test";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "NONEXISTENT_CUSTOMER",
        totalPaise: 10000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 10000,
            lineTotalPaise: 10000,
          },
        ],
      };

      expect(() => createOrder(input)).toThrow(
        "FOREIGN KEY constraint failed"
      );

      // Verify no order was created
      const order = db
        .prepare("SELECT orderId FROM orders WHERE orderId = ?")
        .get(orderId);
      expect(order).toBeUndefined();
    });
  });

  describe("G. Idempotency key operations", () => {
    it("should create order, items and idempotency record on first call", () => {
      const orderId = "ord_idem_001";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 350000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 2,
            unitPricePaise: 150000,
            lineTotalPaise: 300000,
          },
          {
            productId: "PROD-002",
            quantity: 1,
            unitPricePaise: 50000,
            lineTotalPaise: 50000,
          },
        ],
      };

      const result = createOrderWithIdempotency(
        input,
        "idem_key_001",
        "hash_abc123"
      );

      expect(result.kind).toBe("created");
      expect(result.order.orderId).toBe(orderId);
      expect(result.order.customerId).toBe("CUST-001");
      expect(result.order.totalPaise).toBe(350000);

      // Order header persisted
      const order = findOrderById(orderId);
      expect(order).toBeDefined();
      expect(order!.customerId).toBe("CUST-001");
      expect(order!.totalPaise).toBe(350000);
      expect(order!.status).toBe("CREATED");
      expect(order!.createdAt).toBe(now);

      // All order items persisted
      const items = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise FROM order_items WHERE orderId = ? ORDER BY productId"
        )
        .all(orderId) as OrderItem[];
      expect(items).toEqual([
        {
          productId: "PROD-001",
          quantity: 2,
          unitPricePaise: 150000,
          lineTotalPaise: 300000,
        },
        {
          productId: "PROD-002",
          quantity: 1,
          unitPricePaise: 50000,
          lineTotalPaise: 50000,
        },
      ]);

      // Idempotency record persisted
      const keyRecord = findIdempotencyKey("idem_key_001");
      expect(keyRecord).toBeDefined();
      expect(keyRecord!.idempotencyKey).toBe("idem_key_001");
      expect(keyRecord!.requestHash).toBe("hash_abc123");
      expect(keyRecord!.orderId).toBe(orderId);
      expect(keyRecord!.createdAt).toBe(now);
    });

    it("should return replayed for same key and same hash without duplicating records", () => {
      const orderId = "ord_idem_replay";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 200000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 200000,
            lineTotalPaise: 200000,
          },
        ],
      };

      // First call creates
      const firstResult = createOrderWithIdempotency(
        input,
        "idem_key_replay",
        "hash_replay"
      );
      expect(firstResult.kind).toBe("created");
      expect(firstResult.order.orderId).toBe(orderId);

      // Second call with same key and hash replays
      const secondResult = createOrderWithIdempotency(
        input,
        "idem_key_replay",
        "hash_replay"
      );
      expect(secondResult.kind).toBe("replayed");
      expect(secondResult.order.orderId).toBe(orderId);
      expect(secondResult.order.totalPaise).toBe(200000);

      // Exactly one order exists
      const orders = db
        .prepare("SELECT orderId FROM orders WHERE orderId = ?")
        .all(orderId);
      expect(orders.length).toBe(1);

      // Expected items exist, not duplicated
      const items = db
        .prepare("SELECT productId, quantity FROM order_items WHERE orderId = ?")
        .all(orderId) as { productId: string; quantity: number }[];
      expect(items.length).toBe(1);
      expect(items[0].productId).toBe("PROD-001");
      expect(items[0].quantity).toBe(1);

      // Exactly one idempotency record exists
      const keys = db
        .prepare(
          "SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .all("idem_key_replay");
      expect(keys.length).toBe(1);
    });

    it("should return mismatch for same key and different hash without mutating records", () => {
      const orderId = "ord_idem_mismatch";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 150000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 150000,
            lineTotalPaise: 150000,
          },
        ],
      };

      // First call creates
      const firstResult = createOrderWithIdempotency(
        input,
        "idem_key_mismatch",
        "hash_first"
      );
      expect(firstResult.kind).toBe("created");

      // Second call with same key but different hash mismatches
      const secondResult = createOrderWithIdempotency(
        input,
        "idem_key_mismatch",
        "hash_second"
      );
      expect(secondResult.kind).toBe("mismatch");
      expect(secondResult.existingOrderId).toBe(orderId);

      // Original order remains unchanged
      const order = findOrderById(orderId);
      expect(order).toBeDefined();
      expect(order!.customerId).toBe("CUST-001");
      expect(order!.totalPaise).toBe(150000);
      expect(order!.createdAt).toBe(now);

      // No duplicate order was created
      const orders = db
        .prepare("SELECT orderId FROM orders WHERE orderId = ?")
        .all(orderId);
      expect(orders.length).toBe(1);

      // No duplicate idempotency record; original hash retained
      const keys = db
        .prepare(
          "SELECT idempotencyKey, requestHash, orderId FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .all("idem_key_mismatch") as {
        idempotencyKey: string;
        requestHash: string;
        orderId: string;
      }[];
      expect(keys.length).toBe(1);
      expect(keys[0].requestHash).toBe("hash_first");
      expect(keys[0].orderId).toBe(orderId);
    });

    it("should roll back order, items and idempotency record when an item insert fails", () => {
      const orderId = "ord_idem_item_fail";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 10000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 5000,
            lineTotalPaise: 5000,
          },
          // NULL productId violates NOT NULL constraint
          {
            productId: null as unknown as string,
            quantity: 1,
            unitPricePaise: 5000,
            lineTotalPaise: 5000,
          },
        ],
      };

      expect(() =>
        createOrderWithIdempotency(
          input,
          "idem_key_item_fail",
          "hash_item_fail"
        )
      ).toThrow("NOT NULL constraint failed: order_items.productId");

      // Order header was rolled back
      expect(findOrderById(orderId)).toBeUndefined();

      // Order items were rolled back
      const items = db
        .prepare("SELECT id FROM order_items WHERE orderId = ?")
        .all(orderId);
      expect(items.length).toBe(0);

      // Idempotency record was rolled back
      expect(findIdempotencyKey("idem_key_item_fail")).toBeUndefined();
    });

    it("should roll back order and items when idempotency key insert fails", () => {
      // Create a trigger that aborts inserts into idempotency_keys
      db.prepare(
        `CREATE TRIGGER fail_idempotency_insert
         BEFORE INSERT ON idempotency_keys
         BEGIN
           SELECT RAISE(ABORT, 'Simulated idempotency insert failure');
         END`
      ).run();

      const orderId = "ord_idem_fail";
      const now = "2026-01-01T00:00:00.000Z";
      const input: CreateOrderInput = {
        orderId,
        customerId: "CUST-001",
        totalPaise: 10000,
        status: "CREATED",
        createdAt: now,
        items: [
          {
            productId: "PROD-001",
            quantity: 1,
            unitPricePaise: 10000,
            lineTotalPaise: 10000,
          },
        ],
      };

      expect(() =>
        createOrderWithIdempotency(input, "idem_key_fail", "hash_fail")
      ).toThrow("Simulated idempotency insert failure");

      // Verify order header was rolled back
      const order = db
        .prepare("SELECT orderId FROM orders WHERE orderId = ?")
        .get(orderId);
      expect(order).toBeUndefined();

      // Verify order items were rolled back
      const items = db
        .prepare("SELECT id FROM order_items WHERE orderId = ?")
        .all(orderId);
      expect(items.length).toBe(0);

      // Verify no idempotency key was inserted
      const keys = db
        .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
        .get("idem_key_fail");
      expect(keys).toBeUndefined();

      // Clean up the trigger
      db.prepare("DROP TRIGGER IF EXISTS fail_idempotency_insert").run();
    });
  });
});