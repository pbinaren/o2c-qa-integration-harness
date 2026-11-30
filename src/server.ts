import express from "express";
import crypto from "crypto";
import { getDatabase, closeDatabase } from "./db.js";

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.use(express.json());

// Malformed JSON error handler: Express body-parser passes parse errors
// to next(err) with status 400 and type 'entity.parse.failed'. We convert
// those into a consistent JSON error response without exposing internals.
app.use(
  (
    err: Error & { status?: number; type?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    if (err.status === 400 && err.type === "entity.parse.failed") {
      res.status(400).json({
        error: "Invalid JSON in request body",
        code: "INVALID_JSON",
      });
      return;
    }
    res.status(500).json({
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    });
  }
);

let server: ReturnType<typeof app.listen> | undefined;

app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "o2c-qa-integration-harness",
    timestamp: new Date().toISOString(),
  });
});

interface OrderItemInput {
  productId: string;
  quantity: number;
  unitPricePaise: number;
}

interface CreateOrderRequest {
  customerId: string;
  items: OrderItemInput[];
}

interface ValidatedOrderData {
  customerId: string;
  items: OrderItemInput[];
  totalPaise: number;
}

interface CreateOrderResponse {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
}

interface ErrorResponse {
  error: string;
  code: string;
}

function validateOrderInput(
  body: unknown
): { valid: true; data: ValidatedOrderData } | { valid: false; error: ErrorResponse } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      valid: false,
      error: { error: "Request body must be a JSON object", code: "INVALID_BODY" },
    };
  }

  const raw = body as Record<string, unknown>;
  const { customerId, items } = raw;

  if (typeof customerId !== "string" || customerId.trim() === "") {
    return {
      valid: false,
      error: { error: "customerId must be a non-empty string", code: "INVALID_CUSTOMER_ID" },
    };
  }

  if (!Array.isArray(items) || items.length === 0) {
    return {
      valid: false,
      error: { error: "items must be a non-empty array", code: "INVALID_ITEMS" },
    };
  }

  const validatedItems: OrderItemInput[] = [];

  for (const item of items) {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item)
    ) {
      return {
        valid: false,
        error: { error: "Each item must be an object", code: "INVALID_ITEM" },
      };
    }

    const itemRecord = item as Record<string, unknown>;

    if (
      typeof itemRecord.productId !== "string" ||
      itemRecord.productId.trim() === ""
    ) {
      return {
        valid: false,
        error: {
          error: "Each item must have a non-empty productId",
          code: "INVALID_PRODUCT_ID",
        },
      };
    }

    const quantity = itemRecord.quantity as number;
    const unitPricePaise = itemRecord.unitPricePaise as number;

    if (!Number.isInteger(quantity) || quantity <= 0) {
      return {
        valid: false,
        error: {
          error: "Each item quantity must be a positive integer",
          code: "INVALID_QUANTITY",
        },
      };
    }

    if (!Number.isSafeInteger(unitPricePaise) || unitPricePaise <= 0) {
      return {
        valid: false,
        error: {
          error: "Each item unitPricePaise must be a positive safe integer",
          code: "INVALID_UNIT_PRICE",
        },
      };
    }

    validatedItems.push({
      productId: itemRecord.productId as string,
      quantity,
      unitPricePaise,
    });
  }

  // Calculate total on the server using integer paise arithmetic.
  // Do not trust a client-provided total.
  let totalPaise = 0;
  for (const item of validatedItems) {
    const lineTotal = item.quantity * item.unitPricePaise;
    if (!Number.isSafeInteger(lineTotal)) {
      return {
        valid: false,
        error: {
          error: "Order line total exceeds safe integer limit",
          code: "LINE_TOTAL_UNSAFE",
        },
      };
    }
    totalPaise += lineTotal;
  }

  if (!Number.isSafeInteger(totalPaise)) {
    return {
      valid: false,
      error: {
        error: "Order total exceeds safe integer limit",
        code: "TOTAL_UNSAFE",
      },
    };
  }

  return {
    valid: true,
    data: {
      customerId: customerId.trim(),
      items: validatedItems,
      totalPaise,
    },
  };
}

app.post("/api/orders", (_req, res) => {
  try {
    const validation = validateOrderInput(_req.body);

    if (!validation.valid) {
      res.status(400).json(validation.error);
      return;
    }

    const { customerId, items, totalPaise } = validation.data;
    const db = getDatabase();

    // Look up the customer in SQLite.
    const customer = db
      .prepare(
        "SELECT customerId, creditLimitPaise FROM customers WHERE customerId = ?"
      )
      .get(customerId) as { customerId: string; creditLimitPaise: number } | undefined;

    if (!customer) {
      res.status(404).json({
        error: "Customer not found",
        code: "CUSTOMER_NOT_FOUND",
      });
      return;
    }

    // Credit limit check: exact boundary is accepted, exceeding is rejected.
    // totalPaise was calculated once during validation and is reused here
    // for both the credit-limit check and database persistence.
    if (totalPaise > customer.creditLimitPaise) {
      res.status(409).json({
        error: "Order total exceeds customer credit limit",
        code: "CREDIT_LIMIT_EXCEEDED",
      });
      return;
    }

    // Generate order ID on the server.
    const orderId = `ord_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    // Persist order and items in a transaction; roll back on failure.
    const insertOrder = db.transaction(() => {
      db.prepare(
        `INSERT INTO orders (orderId, customerId, totalPaise, status, createdAt)
         VALUES (?, ?, ?, ?, ?)`
      ).run(orderId, customerId, totalPaise, "CREATED", now);

      for (const item of items) {
        db.prepare(
          `INSERT INTO order_items (orderId, productId, quantity, unitPricePaise, lineTotalPaise)
           VALUES (?, ?, ?, ?, ?)`
        ).run(
          orderId,
          item.productId,
          item.quantity,
          item.unitPricePaise,
          item.quantity * item.unitPricePaise
        );
      }
    });

    insertOrder();

    const response: CreateOrderResponse = {
      orderId,
      customerId,
      totalPaise,
      status: "CREATED",
      createdAt: now,
    };

    res.status(201).json(response);
  } catch (_error) {
    // Do not expose internal error details to API clients.
    res.status(500).json({
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    });
  }
});

server = app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});

// Graceful shutdown: stop accepting new connections, wait for active
// requests to finish, then close the SQLite database and exit.
// Safe against being triggered more than once.
let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`Received ${signal}, shutting down gracefully...`);

  // Stop accepting new connections; wait for active requests to complete.
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  closeDatabase();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
