import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  CustomerNotFoundError,
  CreditLimitExceededError,
  IdempotencyKeyMismatchError,
} from "../../src/services/order.service.js";
import {
  isDatabaseBusyError,
  mapErrorToResponse,
} from "../../src/http/error-response.js";

function sqliteError(message: string, code: string) {
  return new Database.SqliteError(message, code);
}

describe("mapErrorToResponse - SQLITE_BUSY", () => {
  it("maps SQLITE_BUSY to HTTP 503 DATABASE_BUSY", () => {
    const response = mapErrorToResponse(
      sqliteError("database is locked", "SQLITE_BUSY")
    );

    expect(response).toEqual({
      status: 503,
      body: {
        error: "Database temporarily unavailable",
        code: "DATABASE_BUSY",
      },
    });
  });

  it("does not expose internal SQLite details", () => {
    const response = mapErrorToResponse(
      sqliteError(
        "database is locked: internal detail from the SQLite driver",
        "SQLITE_BUSY"
      )
    );

    expect(response.status).toBe(503);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("SQLITE");
    expect(serialized).not.toContain("locked");
    expect(serialized).not.toContain("internal detail");
    expect(Object.keys(response.body).sort()).toEqual(["code", "error"]);
  });

  it("does not classify other SQLite errors as DATABASE_BUSY", () => {
    const otherCodes = [
      "SQLITE_CONSTRAINT_PRIMARYKEY",
      "SQLITE_CONSTRAINT_TRIGGER",
      "SQLITE_CONSTRAINT",
      "SQLITE_IOERR",
      "SQLITE_BUSY_SNAPSHOT",
    ];

    for (const code of otherCodes) {
      const response = mapErrorToResponse(sqliteError("sqlite failure", code));
      expect(response.status, code).toBe(500);
      expect(response.body, code).toEqual({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      });
    }
  });

  it("does not classify a non-SQLite error that carries a SQLITE_BUSY code", () => {
    const error = Object.assign(new Error("not a SQLite error"), {
      code: "SQLITE_BUSY",
    });

    const response = mapErrorToResponse(error);
    expect(response.status).toBe(500);
    expect(response.body.code).toBe("INTERNAL_ERROR");
  });
});

describe("mapErrorToResponse - existing mappings", () => {
  it("maps unexpected errors to the existing 500 response", () => {
    const response = mapErrorToResponse(new Error("unexpected failure"));
    expect(response).toEqual({
      status: 500,
      body: {
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      },
    });
  });

  it("maps CustomerNotFoundError to 404 CUSTOMER_NOT_FOUND", () => {
    const response = mapErrorToResponse(new CustomerNotFoundError("CUST-999"));
    expect(response).toEqual({
      status: 404,
      body: {
        error: "Customer not found",
        code: "CUSTOMER_NOT_FOUND",
      },
    });
  });

  it("maps CreditLimitExceededError to 409 CREDIT_LIMIT_EXCEEDED", () => {
    const response = mapErrorToResponse(
      new CreditLimitExceededError("CUST-001", 150000, 100000)
    );
    expect(response).toEqual({
      status: 409,
      body: {
        error: "Order total exceeds customer credit limit",
        code: "CREDIT_LIMIT_EXCEEDED",
      },
    });
  });

  it("maps IdempotencyKeyMismatchError to 409 IDEMPOTENCY_KEY_MISMATCH", () => {
    const response = mapErrorToResponse(
      new IdempotencyKeyMismatchError("idem_key_001")
    );
    expect(response).toEqual({
      status: 409,
      body: {
        error: "Idempotency key was already used with a different request",
        code: "IDEMPOTENCY_KEY_MISMATCH",
      },
    });
  });
});

describe("isDatabaseBusyError", () => {
  it("matches only an exact SQLITE_BUSY SqliteError", () => {
    expect(isDatabaseBusyError(sqliteError("busy", "SQLITE_BUSY"))).toBe(true);
    expect(isDatabaseBusyError(sqliteError("busy", "SQLITE_BUSY_SNAPSHOT"))).toBe(
      false
    );
    expect(isDatabaseBusyError(new Error("busy"))).toBe(false);
    expect(
      isDatabaseBusyError(
        Object.assign(new Error("busy"), { code: "SQLITE_BUSY" })
      )
    ).toBe(false);
  });
});
