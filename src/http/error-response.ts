import Database from "better-sqlite3";
import {
  CustomerNotFoundError,
  CreditLimitExceededError,
  IdempotencyKeyMismatchError,
} from "../services/order.service.js";

export interface ErrorResponse {
  status: number;
  body: {
    error: string;
    code: string;
  };
}

/**
 * True only for better-sqlite3 errors whose code is exactly SQLITE_BUSY.
 * Other SQLite errors (for example constraint or I/O failures) are not
 * classified as a temporary database outage.
 */
export function isDatabaseBusyError(error: unknown): boolean {
  return (
    error instanceof Database.SqliteError && error.code === "SQLITE_BUSY"
  );
}

/**
 * Maps an error thrown while handling an order request to the HTTP status and
 * public response body. Internal error messages and stack traces are never
 * included in the response.
 */
export function mapErrorToResponse(error: unknown): ErrorResponse {
  if (isDatabaseBusyError(error)) {
    return {
      status: 503,
      body: {
        error: "Database temporarily unavailable",
        code: "DATABASE_BUSY",
      },
    };
  }

  if (error instanceof CustomerNotFoundError) {
    return {
      status: 404,
      body: {
        error: "Customer not found",
        code: "CUSTOMER_NOT_FOUND",
      },
    };
  }

  if (error instanceof CreditLimitExceededError) {
    return {
      status: 409,
      body: {
        error: "Order total exceeds customer credit limit",
        code: "CREDIT_LIMIT_EXCEEDED",
      },
    };
  }

  if (error instanceof IdempotencyKeyMismatchError) {
    return {
      status: 409,
      body: {
        error: "Idempotency key was already used with a different request",
        code: "IDEMPOTENCY_KEY_MISMATCH",
      },
    };
  }

  return {
    status: 500,
    body: {
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    },
  };
}
