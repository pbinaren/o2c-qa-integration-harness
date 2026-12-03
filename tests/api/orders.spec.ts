import crypto from "crypto";
import * as http from "node:http";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { getDatabase } from "../../src/db.js";

type Db = ReturnType<typeof getDatabase>;

const BASE_ORDER = {
  customerId: "CUST-001",
  items: [
    { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
    { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
  ],
};

function uniqueKey(prefix: string): string {
  return `idem_${prefix}_${crypto.randomUUID()}`;
}

function uniqueProductId(prefix: string): string {
  return `PROD_TEST_${prefix}_${crypto.randomUUID()}`;
}

async function postOrder(
  request: APIRequestContext,
  idempotencyKey: string | undefined,
  data: Record<string, unknown>
) {
  const headers: Record<string, string> = {};
  if (idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  return request.post("/api/orders", { headers, data });
}

// Playwright's request API accepts a headers object, so duplicate header fields
// cannot be expressed through it. Use Node's HTTP client, which emits one field
// per array entry when a header value is an array.
function postWithDuplicateIdempotencyKeyHeaders(
  baseUrl: string,
  idempotencyKeys: string[],
  data: Record<string, unknown>
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL("/api/orders", baseUrl);
    const payload = JSON.stringify(data);
    const request = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "Idempotency-Key": idempotencyKeys,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );

    request.on("error", reject);
    request.end(payload);
  });
}

// Foreign-key-safe cleanup order: idempotency_keys -> order_items -> orders.
function cleanupOrder(db: Db, orderId: string): void {
  db.prepare("DELETE FROM idempotency_keys WHERE orderId = ?").run(orderId);
  db.prepare("DELETE FROM order_items WHERE orderId = ?").run(orderId);
  db.prepare("DELETE FROM orders WHERE orderId = ?").run(orderId);
}

function cleanupByKey(db: Db, idempotencyKey: string): void {
  const record = db
    .prepare("SELECT orderId FROM idempotency_keys WHERE idempotencyKey = ?")
    .get(idempotencyKey) as { orderId: string } | undefined;
  if (record) {
    cleanupOrder(db, record.orderId);
  }
  db.prepare("DELETE FROM idempotency_keys WHERE idempotencyKey = ?").run(
    idempotencyKey
  );
}

test.describe("POST /api/orders", () => {
  test("successful order creation returns 201", async ({ request }) => {
    const key = uniqueKey("create");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, BASE_ORDER);
      expect(response.status()).toBe(201);
      orderId = (await response.json()).orderId;
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("response includes generated order ID", async ({ request }) => {
    const key = uniqueKey("order_id");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      });
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;
      expect(typeof body.orderId).toBe("string");
      expect(body.orderId.length).toBeGreaterThan(0);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("response includes correct customer ID", async ({ request }) => {
    const key = uniqueKey("customer_id");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      });
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;
      expect(body.customerId).toBe("CUST-001");
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("server calculates the correct total", async ({ request }) => {
    // 2 * 150000 + 1 * 50000 = 350000 paise
    const key = uniqueKey("total");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, BASE_ORDER);
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;
      expect(body.totalPaise).toBe(350000);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("initial status is CREATED", async ({ request }) => {
    const key = uniqueKey("status");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      });
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;
      expect(body.status).toBe("CREATED");
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("missing customer ID returns 400", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("missing_customer"), {
      customerId: "",
      items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
    });
    expect(response.status()).toBe(400);
  });

  test("empty items array returns 400", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("empty_items"), {
      customerId: "CUST-001",
      items: [],
    });
    expect(response.status()).toBe(400);
  });

  test("zero quantity returns 400", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("zero_quantity"), {
      customerId: "CUST-001",
      items: [{ productId: "PROD-001", quantity: 0, unitPricePaise: 10000 }],
    });
    expect(response.status()).toBe(400);
  });

  test("negative quantity returns 400", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("negative_quantity"), {
      customerId: "CUST-001",
      items: [{ productId: "PROD-001", quantity: -1, unitPricePaise: 10000 }],
    });
    expect(response.status()).toBe(400);
  });

  test("invalid unit price returns 400", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("invalid_price"), {
      customerId: "CUST-001",
      items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: -500 }],
    });
    expect(response.status()).toBe(400);
  });

  test("unknown customer returns 404", async ({ request }) => {
    const response = await postOrder(request, uniqueKey("unknown_customer"), {
      customerId: "CUST-999",
      items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
    });
    expect(response.status()).toBe(404);
  });

  test("credit limit exceeded returns 409", async ({ request }) => {
    // Total: 2 * 600000 = 1200000 > 1000000 credit limit
    const response = await postOrder(request, uniqueKey("credit_limit"), {
      customerId: "CUST-001",
      items: [{ productId: "PROD-001", quantity: 2, unitPricePaise: 600000 }],
    });
    expect(response.status()).toBe(409);
  });

  test("exact credit-limit boundary is accepted", async ({ request }) => {
    // Total: 1 * 1000000 = 1000000 == credit limit (accepted)
    const key = uniqueKey("credit_boundary");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 1000000 }],
      });
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;
      expect(body.totalPaise).toBe(1000000);
      expect(body.status).toBe("CREATED");
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });
});

test.describe("POST /api/orders - Idempotency-Key validation", () => {
  test("missing key returns 400 INVALID_IDEMPOTENCY_KEY and persists nothing", async ({
    request,
  }) => {
    const productId = uniqueProductId("missing_key");
    const response = await postOrder(request, undefined, {
      customerId: "CUST-001",
      items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
    });

    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("INVALID_IDEMPOTENCY_KEY");
    expect(typeof body.error).toBe("string");

    const db = getDatabase();
    const items = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(productId);
    expect(items.length).toBe(0);
  });

  test("empty key returns 400 INVALID_IDEMPOTENCY_KEY and persists nothing", async ({
    request,
  }) => {
    const key = "";
    const productId = uniqueProductId("empty_key");
    const response = await postOrder(request, key, {
      customerId: "CUST-001",
      items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
    });

    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("INVALID_IDEMPOTENCY_KEY");

    const db = getDatabase();
    const items = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(productId);
    expect(items.length).toBe(0);
    const keys = db
      .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
      .all(key);
    expect(keys.length).toBe(0);
  });

  test("whitespace-only key returns 400 INVALID_IDEMPOTENCY_KEY and persists nothing", async ({
    request,
  }) => {
    const key = "   ";
    const productId = uniqueProductId("whitespace_key");
    const response = await postOrder(request, key, {
      customerId: "CUST-001",
      items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
    });

    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("INVALID_IDEMPOTENCY_KEY");

    const db = getDatabase();
    const items = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(productId);
    expect(items.length).toBe(0);
    const blankKeys = db
      .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE TRIM(idempotencyKey) = ''")
      .all();
    expect(blankKeys.length).toBe(0);
  });

  test("key longer than 255 characters returns 400 INVALID_IDEMPOTENCY_KEY and persists nothing", async ({
    request,
  }) => {
    const key = "k".repeat(256);
    const productId = uniqueProductId("oversized_key");
    const response = await postOrder(request, key, {
      customerId: "CUST-001",
      items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
    });

    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("INVALID_IDEMPOTENCY_KEY");

    const db = getDatabase();
    const items = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(productId);
    expect(items.length).toBe(0);
    const keys = db
      .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
      .all(key);
    expect(keys.length).toBe(0);
  });

  test("single key containing a comma is accepted", async ({ request }) => {
    const key = `idem_comma_${crypto.randomUUID()},part-two`;
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      });
      expect(response.status()).toBe(201);
      orderId = (await response.json()).orderId;
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("duplicate Idempotency-Key header fields return 400 INVALID_IDEMPOTENCY_KEY and persist nothing", async () => {
    const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:3000";
    const customerId = `cust_duplicate_key_${crypto.randomUUID()}`;
    const productId = uniqueProductId("duplicate_key");
    const firstKey = uniqueKey("duplicate_key_first");
    const secondKey = uniqueKey("duplicate_key_second");
    const db = getDatabase();

    try {
      db.prepare(
        "INSERT INTO customers (customerId, creditLimitPaise) VALUES (?, ?)"
      ).run(customerId, 1000000);

      const response = await postWithDuplicateIdempotencyKeyHeaders(
        baseUrl,
        [firstKey, secondKey],
        {
          customerId,
          items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
        }
      );

      expect(response.status).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.code).toBe("INVALID_IDEMPOTENCY_KEY");
      expect(typeof body.error).toBe("string");

      // No order persisted for this unique customer.
      const orders = db
        .prepare("SELECT orderId FROM orders WHERE customerId = ?")
        .all(customerId) as Array<{ orderId: string }>;
      expect(orders.length).toBe(0);

      // No order items persisted for this unique product.
      const items = db
        .prepare("SELECT orderId FROM order_items WHERE productId = ?")
        .all(productId);
      expect(items.length).toBe(0);

      // No idempotency record persisted for either duplicate field.
      const keys = db
        .prepare(
          "SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey IN (?, ?)"
        )
        .all(firstKey, secondKey);
      expect(keys.length).toBe(0);
    } finally {
      // Cleanup in foreign-key-safe order. Do not hide cleanup errors.
      db.prepare(
        "DELETE FROM idempotency_keys WHERE orderId IN (SELECT orderId FROM orders WHERE customerId = ?)"
      ).run(customerId);
      db.prepare(
        "DELETE FROM order_items WHERE orderId IN (SELECT orderId FROM orders WHERE customerId = ?)"
      ).run(customerId);
      db.prepare("DELETE FROM orders WHERE customerId = ?").run(customerId);
      db.prepare("DELETE FROM customers WHERE customerId = ?").run(customerId);
      db.prepare(
        "DELETE FROM idempotency_keys WHERE idempotencyKey IN (?, ?)"
      ).run(firstKey, secondKey);
    }
  });
});

test.describe("POST /api/orders - idempotent replay", () => {
  test("retry with same key and identical body returns 200", async ({ request }) => {
    const key = uniqueKey("replay_status");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const first = await postOrder(request, key, BASE_ORDER);
      expect(first.status()).toBe(201);
      orderId = (await first.json()).orderId;

      const second = await postOrder(request, key, BASE_ORDER);
      expect(second.status()).toBe(200);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("retry response contains the same original order ID", async ({ request }) => {
    const key = uniqueKey("replay_order_id");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const first = await postOrder(request, key, BASE_ORDER);
      expect(first.status()).toBe(201);
      const firstBody = await first.json();
      orderId = firstBody.orderId;

      const second = await postOrder(request, key, BASE_ORDER);
      expect(second.status()).toBe(200);
      const secondBody = await second.json();

      expect(secondBody.orderId).toBe(orderId);
      expect(secondBody.customerId).toBe(firstBody.customerId);
      expect(secondBody.totalPaise).toBe(firstBody.totalPaise);
      expect(secondBody.status).toBe(firstBody.status);
      expect(secondBody.createdAt).toBe(firstBody.createdAt);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("same key with a different body returns 409 IDEMPOTENCY_KEY_MISMATCH", async ({
    request,
  }) => {
    const key = uniqueKey("replay_mismatch");
    const productId = uniqueProductId("replay_mismatch");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const first = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
      });
      expect(first.status()).toBe(201);
      orderId = (await first.json()).orderId;

      const second = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId, quantity: 2, unitPricePaise: 10000 }],
      });
      expect(second.status()).toBe(409);
      const secondBody = await second.json();
      expect(secondBody.code).toBe("IDEMPOTENCY_KEY_MISMATCH");
      expect(typeof secondBody.error).toBe("string");

      // Original order remains the only one, and the key still points to it.
      const storedKey = db
        .prepare("SELECT orderId FROM idempotency_keys WHERE idempotencyKey = ?")
        .get(key) as { orderId: string } | undefined;
      expect(storedKey).toBeDefined();
      expect(storedKey!.orderId).toBe(orderId);

      const orders = db
        .prepare("SELECT DISTINCT orderId FROM order_items WHERE productId = ?")
        .all(productId) as Array<{ orderId: string }>;
      expect(orders.length).toBe(1);
      expect(orders[0].orderId).toBe(orderId);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("replay does not create a second order", async ({ request }) => {
    const key = uniqueKey("replay_no_duplicate");
    const productId = uniqueProductId("replay_no_duplicate");
    const orderBody = {
      customerId: "CUST-001",
      items: [{ productId, quantity: 1, unitPricePaise: 10000 }],
    };
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const first = await postOrder(request, key, orderBody);
      expect(first.status()).toBe(201);
      orderId = (await first.json()).orderId;

      const second = await postOrder(request, key, orderBody);
      expect(second.status()).toBe(200);
      expect((await second.json()).orderId).toBe(orderId);

      const orders = db
        .prepare("SELECT DISTINCT orderId FROM order_items WHERE productId = ?")
        .all(productId) as Array<{ orderId: string }>;
      expect(orders.length).toBe(1);
      expect(orders[0].orderId).toBe(orderId);

      const keys = db
        .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
        .all(key);
      expect(keys.length).toBe(1);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });
});

test.describe("POST /api/orders - database persistence", () => {
  test("order header is stored in SQLite", async ({ request }) => {
    const key = uniqueKey("persist_header");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 2, unitPricePaise: 150000 }],
      });
      expect(response.status()).toBe(201);
      orderId = (await response.json()).orderId;

      const order = db
        .prepare(
          "SELECT orderId, customerId, totalPaise, status, createdAt FROM orders WHERE orderId = ?"
        )
        .get(orderId) as
        | {
            orderId: string;
            customerId: string;
            totalPaise: number;
            status: string;
            createdAt: string;
          }
        | undefined;

      expect(order).toBeDefined();
      expect(order!.orderId).toBe(orderId);
      expect(order!.customerId).toBe("CUST-001");
      expect(order!.totalPaise).toBe(300000);
      expect(order!.status).toBe("CREATED");
      expect(typeof order!.createdAt).toBe("string");
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("all order items are stored in SQLite", async ({ request }) => {
    const key = uniqueKey("persist_items");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, BASE_ORDER);
      expect(response.status()).toBe(201);
      orderId = (await response.json()).orderId;

      const items = db
        .prepare(
          "SELECT productId, quantity, unitPricePaise, lineTotalPaise FROM order_items WHERE orderId = ?"
        )
        .all(orderId) as Array<{
        productId: string;
        quantity: number;
        unitPricePaise: number;
        lineTotalPaise: number;
      }>;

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
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("stored amounts match API response", async ({ request }) => {
    const key = uniqueKey("persist_amounts");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 3, unitPricePaise: 25000 }],
      });
      expect(response.status()).toBe(201);
      const body = await response.json();
      orderId = body.orderId;

      const order = db
        .prepare("SELECT totalPaise FROM orders WHERE orderId = ?")
        .get(orderId) as { totalPaise: number } | undefined;

      expect(order).toBeDefined();
      expect(order!.totalPaise).toBe(body.totalPaise);
      expect(order!.totalPaise).toBe(75000);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("idempotency record is stored in SQLite", async ({ request }) => {
    const key = uniqueKey("persist_idempotency");
    const db = getDatabase();
    let orderId: string | undefined;

    try {
      const response = await postOrder(request, key, {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      });
      expect(response.status()).toBe(201);
      orderId = (await response.json()).orderId;

      const record = db
        .prepare(
          "SELECT idempotencyKey, requestHash, orderId FROM idempotency_keys WHERE idempotencyKey = ?"
        )
        .get(key) as
        | { idempotencyKey: string; requestHash: string; orderId: string }
        | undefined;

      expect(record).toBeDefined();
      expect(record!.idempotencyKey).toBe(key);
      expect(record!.orderId).toBe(orderId);
      expect(record!.requestHash).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      if (orderId) {
        cleanupOrder(db, orderId);
      } else {
        cleanupByKey(db, key);
      }
    }
  });

  test("rejected requests do not create orders or idempotency records", async ({
    request,
  }) => {
    const db = getDatabase();
    const notFoundKey = uniqueKey("rejected_not_found");
    const creditKey = uniqueKey("rejected_credit");
    const notFoundProduct = uniqueProductId("rejected_not_found");
    const creditProduct = uniqueProductId("rejected_credit");

    // Unknown customer returns 404 and should not persist anything
    const notFoundResponse = await postOrder(request, notFoundKey, {
      customerId: "CUST-NOPE",
      items: [
        { productId: notFoundProduct, quantity: 1, unitPricePaise: 10000 },
      ],
    });
    expect(notFoundResponse.status()).toBe(404);

    // Credit limit exceeded returns 409 and should not persist anything
    const conflictResponse = await postOrder(request, creditKey, {
      customerId: "CUST-001",
      items: [
        { productId: creditProduct, quantity: 2, unitPricePaise: 600000 },
      ],
    });
    expect(conflictResponse.status()).toBe(409);

    const notFoundItems = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(notFoundProduct);
    expect(notFoundItems.length).toBe(0);

    const creditItems = db
      .prepare("SELECT orderId FROM order_items WHERE productId = ?")
      .all(creditProduct);
    expect(creditItems.length).toBe(0);

    const notFoundKeys = db
      .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
      .all(notFoundKey);
    expect(notFoundKeys.length).toBe(0);

    const creditKeys = db
      .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
      .all(creditKey);
    expect(creditKeys.length).toBe(0);

    // Verify no order was created for CUST-NOPE
    const nopeOrders = db
      .prepare("SELECT orderId FROM orders WHERE customerId = ?")
      .all("CUST-NOPE") as Array<{ orderId: string }>;
    expect(nopeOrders.length).toBe(0);
  });

  test("credit-limit rejected order is not persisted for unique customer", async ({
    request,
  }) => {
    const db = getDatabase();
    const key = uniqueKey("unique_customer");
    const productId = uniqueProductId("unique_customer");

    // Create a unique customer with a small credit limit (50000 paise = ₹500)
    const customerId = `cust_test_${crypto.randomUUID()}`;
    try {
      db.prepare(
        "INSERT INTO customers (customerId, creditLimitPaise) VALUES (?, ?)"
      ).run(customerId, 50000);

      // Submit an order exceeding the credit limit (100000 paise > 50000 paise)
      const response = await postOrder(request, key, {
        customerId,
        items: [{ productId, quantity: 1, unitPricePaise: 100000 }],
      });
      expect(response.status()).toBe(409);

      // Verify no order exists for this unique customer
      const orders = db
        .prepare("SELECT orderId FROM orders WHERE customerId = ?")
        .all(customerId) as Array<{ orderId: string }>;
      expect(orders.length).toBe(0);

      // Verify no idempotency record was created
      const keys = db
        .prepare("SELECT idempotencyKey FROM idempotency_keys WHERE idempotencyKey = ?")
        .all(key);
      expect(keys.length).toBe(0);
    } finally {
      // Cleanup in foreign-key-safe order. Do not hide cleanup errors.
      db.prepare(
        "DELETE FROM idempotency_keys WHERE orderId IN (SELECT orderId FROM orders WHERE customerId = ?)"
      ).run(customerId);
      db.prepare(
        "DELETE FROM order_items WHERE orderId IN (SELECT orderId FROM orders WHERE customerId = ?)"
      ).run(customerId);
      db.prepare("DELETE FROM orders WHERE customerId = ?").run(customerId);
      db.prepare("DELETE FROM customers WHERE customerId = ?").run(customerId);
    }
  });

  test("malformed JSON body returns structured 400 response", async ({
    request,
  }) => {
    const response = await request.post("/api/orders", {
      data: "{ invalid json",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": uniqueKey("invalid_json"),
      },
    });
    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.error).toBeDefined();
    expect(body.code).toBe("INVALID_JSON");
  });
});
