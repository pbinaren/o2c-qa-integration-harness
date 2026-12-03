import express from "express";
import { getDatabase, closeDatabase } from "./db.js";
import { validateOrderInput } from "./validators/order.validator.js";
import { validateIdempotencyKey } from "./validators/idempotency-key.validator.js";
import {
  OrderService,
  CustomerNotFoundError,
  CreditLimitExceededError,
  IdempotencyKeyMismatchError,
} from "./services/order.service.js";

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

app.post("/api/orders", (req, res) => {
  try {
    const keyValidation = validateIdempotencyKey(
      req.headersDistinct["idempotency-key"]
    );

    if (!keyValidation.valid) {
      res.status(400).json(keyValidation.error);
      return;
    }

    const validation = validateOrderInput(req.body);

    if (!validation.valid) {
      res.status(400).json(validation.error);
      return;
    }

    const orderService = new OrderService();
    const result = orderService.createOrderIdempotent({
      ...validation.data,
      idempotencyKey: keyValidation.key,
    });

    res.status(result.kind === "created" ? 201 : 200).json({
      orderId: result.order.orderId,
      customerId: result.order.customerId,
      totalPaise: result.order.totalPaise,
      status: result.order.status,
      createdAt: result.order.createdAt,
    });
  } catch (error) {
    if (error instanceof CustomerNotFoundError) {
      res.status(404).json({
        error: "Customer not found",
        code: "CUSTOMER_NOT_FOUND",
      });
      return;
    }
    if (error instanceof CreditLimitExceededError) {
      res.status(409).json({
        error: "Order total exceeds customer credit limit",
        code: "CREDIT_LIMIT_EXCEEDED",
      });
      return;
    }
    if (error instanceof IdempotencyKeyMismatchError) {
      res.status(409).json({
        error: "Idempotency key was already used with a different request",
        code: "IDEMPOTENCY_KEY_MISMATCH",
      });
      return;
    }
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
