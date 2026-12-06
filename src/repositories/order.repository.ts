import type Database from "better-sqlite3";
import { getDatabase } from "../db.js";

export interface CustomerRecord {
  customerId: string;
  creditLimitPaise: number;
}

export interface OrderItem {
  productId: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
}

export interface CreateOrderInput {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
  items: OrderItem[];
}

export interface IdempotencyKeyRecord {
  idempotencyKey: string;
  requestHash: string;
  orderId: string;
  createdAt: string;
}

export interface OrderRecord {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
}

export type IdempotencyResult =
  | { kind: "created"; order: OrderRecord }
  | { kind: "replayed"; order: OrderRecord }
  | { kind: "mismatch"; existingOrderId: string };

export function findCustomerById(customerId: string): CustomerRecord | undefined {
  const db = getDatabase();
  return db
    .prepare(
      "SELECT customerId, creditLimitPaise FROM customers WHERE customerId = ?"
    )
    .get(customerId) as CustomerRecord | undefined;
}

export function findOrderById(orderId: string): OrderRecord | undefined {
  const db = getDatabase();
  return db
    .prepare(
      "SELECT orderId, customerId, totalPaise, status, createdAt FROM orders WHERE orderId = ?"
    )
    .get(orderId) as OrderRecord | undefined;
}

export function findIdempotencyKey(idempotencyKey: string): IdempotencyKeyRecord | undefined {
  const db = getDatabase();
  return db
    .prepare(
      "SELECT idempotencyKey, requestHash, orderId, createdAt FROM idempotency_keys WHERE idempotencyKey = ?"
    )
    .get(idempotencyKey) as IdempotencyKeyRecord | undefined;
}

export function createOrder(order: CreateOrderInput): void {
  const db = getDatabase();
  const insertOrder = db.transaction(() => {
    db.prepare(
      `INSERT INTO orders (orderId, customerId, totalPaise, status, createdAt)
       VALUES (?, ?, ?, ?, ?)`
    ).run(order.orderId, order.customerId, order.totalPaise, order.status, order.createdAt);

    for (const item of order.items) {
      db.prepare(
        `INSERT INTO order_items (orderId, productId, quantity, unitPricePaise, lineTotalPaise)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        order.orderId,
        item.productId,
        item.quantity,
        item.unitPricePaise,
        item.lineTotalPaise
      );
    }
  });

  insertOrder();
}

export function createOrderWithIdempotency(
  order: CreateOrderInput,
  idempotencyKey: string,
  requestHash: string,
  database: Database.Database = getDatabase()
): IdempotencyResult {
  const db = database;
  const runTransaction = db.transaction((): IdempotencyResult => {
    // Authoritative recheck inside the transaction
    const existing = db
      .prepare(
        "SELECT idempotencyKey, requestHash, orderId, createdAt FROM idempotency_keys WHERE idempotencyKey = ?"
      )
      .get(idempotencyKey) as IdempotencyKeyRecord | undefined;

    if (existing) {
      if (existing.requestHash === requestHash) {
        const orderRecord = db
          .prepare(
            "SELECT orderId, customerId, totalPaise, status, createdAt FROM orders WHERE orderId = ?"
          )
          .get(existing.orderId) as OrderRecord | undefined;
        if (!orderRecord) {
          throw new Error(
            `Order ${existing.orderId} referenced by idempotency key not found`
          );
        }
        return { kind: "replayed", order: orderRecord };
      }
      return { kind: "mismatch", existingOrderId: existing.orderId };
    }

    db.prepare(
      `INSERT INTO orders (orderId, customerId, totalPaise, status, createdAt)
       VALUES (?, ?, ?, ?, ?)`
    ).run(order.orderId, order.customerId, order.totalPaise, order.status, order.createdAt);

    for (const item of order.items) {
      db.prepare(
        `INSERT INTO order_items (orderId, productId, quantity, unitPricePaise, lineTotalPaise)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        order.orderId,
        item.productId,
        item.quantity,
        item.unitPricePaise,
        item.lineTotalPaise
      );
    }

    db.prepare(
      `INSERT INTO idempotency_keys (idempotencyKey, requestHash, orderId, createdAt)
       VALUES (?, ?, ?, ?)`
    ).run(idempotencyKey, requestHash, order.orderId, order.createdAt);

    const orderRecord: OrderRecord = {
      orderId: order.orderId,
      customerId: order.customerId,
      totalPaise: order.totalPaise,
      status: order.status,
      createdAt: order.createdAt,
    };
    return { kind: "created", order: orderRecord };
  });

  return runTransaction.immediate();
}