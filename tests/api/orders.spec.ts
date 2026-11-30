import crypto from "crypto";
import { test, expect } from "@playwright/test";
import { getDatabase } from "../../src/db.js";

test.describe("POST /api/orders", () => {
  test("successful order creation returns 201", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
          { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
        ],
      },
    });
    expect(response.status()).toBe(201);
  });

  test("response includes generated order ID", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    expect(typeof body.orderId).toBe("string");
    expect(body.orderId.length).toBeGreaterThan(0);
  });

  test("response includes correct customer ID", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    expect(body.customerId).toBe("CUST-001");
  });

  test("server calculates the correct total", async ({ request }) => {
    // 2 * 150000 + 1 * 50000 = 350000 paise
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
          { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
        ],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    expect(body.totalPaise).toBe(350000);
  });

  test("initial status is CREATED", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    expect(body.status).toBe("CREATED");
  });

  test("missing customer ID returns 400", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(400);
  });

  test("empty items array returns 400", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [],
      },
    });
    expect(response.status()).toBe(400);
  });

  test("zero quantity returns 400", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 0, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(400);
  });

  test("negative quantity returns 400", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: -1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(400);
  });

  test("invalid unit price returns 400", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: -500 }],
      },
    });
    expect(response.status()).toBe(400);
  });

  test("unknown customer returns 404", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-999",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(response.status()).toBe(404);
  });

  test("credit limit exceeded returns 409", async ({ request }) => {
    // Total: 2 * 600000 = 1200000 > 1000000 credit limit
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 2, unitPricePaise: 600000 }],
      },
    });
    expect(response.status()).toBe(409);
  });

  test("exact credit-limit boundary is accepted", async ({ request }) => {
    // Total: 1 * 1000000 = 1000000 == credit limit (accepted)
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 1000000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    expect(body.totalPaise).toBe(1000000);
    expect(body.status).toBe("CREATED");
  });
});

test.describe("POST /api/orders - database persistence", () => {
  test("order header is stored in SQLite", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 2, unitPricePaise: 150000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    const orderId = body.orderId;

    const db = getDatabase();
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
      } | undefined;

    expect(order).toBeDefined();
    expect(order!.orderId).toBe(orderId);
    expect(order!.customerId).toBe("CUST-001");
    expect(order!.totalPaise).toBe(300000);
    expect(order!.status).toBe("CREATED");
    expect(typeof order!.createdAt).toBe("string");

    // Cleanup test record
    db.prepare("DELETE FROM order_items WHERE orderId = ?").run(orderId);
    db.prepare("DELETE FROM orders WHERE orderId = ?").run(orderId);
  });

  test("all order items are stored in SQLite", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
          { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
        ],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    const orderId = body.orderId;

    const db = getDatabase();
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

    // Cleanup test record
    db.prepare("DELETE FROM order_items WHERE orderId = ?").run(orderId);
    db.prepare("DELETE FROM orders WHERE orderId = ?").run(orderId);
  });

  test("stored amounts match API response", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 3, unitPricePaise: 25000 }],
      },
    });
    expect(response.status()).toBe(201);
    const body = await response.json();
    const orderId = body.orderId;

    const db = getDatabase();
    const order = db
      .prepare("SELECT totalPaise FROM orders WHERE orderId = ?")
      .get(orderId) as { totalPaise: number } | undefined;

    expect(order).toBeDefined();
    expect(order!.totalPaise).toBe(body.totalPaise);
    expect(order!.totalPaise).toBe(75000);

    // Cleanup test record
    db.prepare("DELETE FROM order_items WHERE orderId = ?").run(orderId);
    db.prepare("DELETE FROM orders WHERE orderId = ?").run(orderId);
  });

  test("rejected requests do not create orders", async ({ request }) => {
    // Unknown customer returns 404 and should not persist anything
    const notFoundResponse = await request.post("/api/orders", {
      data: {
        customerId: "CUST-NOPE",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
      },
    });
    expect(notFoundResponse.status()).toBe(404);

    // Credit limit exceeded returns 409 and should not persist anything
    const conflictResponse = await request.post("/api/orders", {
      data: {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 2, unitPricePaise: 600000 }],
      },
    });
    expect(conflictResponse.status()).toBe(409);

    // Verify no order was created for CUST-NOPE
    const db = getDatabase();
    const nopeOrders = db
      .prepare("SELECT orderId FROM orders WHERE customerId = ?")
      .all("CUST-NOPE") as Array<{ orderId: string }>;
    expect(nopeOrders.length).toBe(0);
  });

  test("credit-limit rejected order is not persisted for unique customer", async ({ request }) => {
    const db = getDatabase();

    // Create a unique customer with a small credit limit (50000 paise = ₹500)
    const customerId = `cust_test_${crypto.randomUUID()}`;
    try {
      db.prepare(
        "INSERT INTO customers (customerId, creditLimitPaise) VALUES (?, ?)"
      ).run(customerId, 50000);

      // Submit an order exceeding the credit limit (100000 paise > 50000 paise)
      const response = await request.post("/api/orders", {
        data: {
          customerId,
          items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 100000 }],
        },
      });
      expect(response.status()).toBe(409);

      // Verify no order exists for this unique customer
      const orders = db
        .prepare("SELECT orderId FROM orders WHERE customerId = ?")
        .all(customerId) as Array<{ orderId: string }>;
      expect(orders.length).toBe(0);
    } finally {
      // Cleanup: delete dependent order items and orders before the customer,
      // respecting foreign keys. Do not hide cleanup errors.
      db.prepare("DELETE FROM order_items WHERE orderId IN (SELECT orderId FROM orders WHERE customerId = ?)").run(customerId);
      db.prepare("DELETE FROM orders WHERE customerId = ?").run(customerId);
      db.prepare("DELETE FROM customers WHERE customerId = ?").run(customerId);
    }
  });

  test("malformed JSON body returns structured 400 response", async ({ request }) => {
    const response = await request.post("/api/orders", {
      data: "{ invalid json",
      headers: { "Content-Type": "application/json" },
    });
    expect(response.status()).toBe(400);
    const body = await response.json();
    expect(body.error).toBeDefined();
    expect(body.code).toBe("INVALID_JSON");
  });
});
