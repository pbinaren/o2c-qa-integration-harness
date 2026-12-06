import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  initDatabase,
  closeDatabase,
  resolveDatabasePath,
} from "../../src/db.js";

const DEFAULT_DB_PATH = path.join(process.cwd(), "data", "o2c.db");

describe("Database path selection", () => {
  beforeEach(() => {
    closeDatabase();
  });

  afterEach(() => {
    closeDatabase();
  });

  describe("A. Path precedence", () => {
    it("should use the default path when no override or env value is present", () => {
      expect(resolveDatabasePath(undefined, {})).toBe(DEFAULT_DB_PATH);
    });

    it("should use O2C_DB_PATH when no explicit custom path is supplied", () => {
      expect(
        resolveDatabasePath(undefined, { O2C_DB_PATH: "/tmp/env.db" })
      ).toBe("/tmp/env.db");
    });

    it("should give an explicit custom path precedence over O2C_DB_PATH", () => {
      expect(
        resolveDatabasePath("/tmp/custom.db", {
          O2C_DB_PATH: "/tmp/env.db",
        })
      ).toBe("/tmp/custom.db");
    });

    it("should preserve the :memory: override over O2C_DB_PATH", () => {
      expect(
        resolveDatabasePath(":memory:", { O2C_DB_PATH: "/tmp/env.db" })
      ).toBe(":memory:");
    });

    it("should fall back to the default path when O2C_DB_PATH is blank", () => {
      expect(resolveDatabasePath(undefined, { O2C_DB_PATH: "   " })).toBe(
        DEFAULT_DB_PATH
      );
    });
  });

  describe("B. Environment variable initialization", () => {
    it("should initialize a database at O2C_DB_PATH without touching the default path", () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "o2c-db-path-"));
      const tempDbPath = path.join(tempDir, "test.db");
      const previousEnvPath = process.env.O2C_DB_PATH;

      try {
        // Ensure no existing connection is reused for this isolated test.
        closeDatabase();
        process.env.O2C_DB_PATH = tempDbPath;

        const database = initDatabase();

        expect(fs.existsSync(tempDbPath)).toBe(true);

        const customer = database
          .prepare(
            "SELECT customerId, creditLimitPaise FROM customers WHERE customerId = ?"
          )
          .get("CUST-001") as
          | { customerId: string; creditLimitPaise: number }
          | undefined;

        expect(customer).toBeDefined();
        expect(customer!.customerId).toBe("CUST-001");
        expect(customer!.creditLimitPaise).toBe(1000000);
      } finally {
        closeDatabase();

        if (previousEnvPath === undefined) {
          delete process.env.O2C_DB_PATH;
        } else {
          process.env.O2C_DB_PATH = previousEnvPath;
        }

        // Remove only this test's temporary directory.
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("C. Default customer seeding", () => {
    function readDefaultCustomer(
      database: ReturnType<typeof initDatabase>
    ): {
      customerId: string;
      creditLimitPaise: number;
      createdAt: string;
    } {
      const customer = database
        .prepare(
          "SELECT customerId, creditLimitPaise, createdAt FROM customers WHERE customerId = ?"
        )
        .get("CUST-001") as
        | { customerId: string; creditLimitPaise: number; createdAt: string }
        | undefined;

      expect(customer, "Expected seeded customer CUST-001").toBeDefined();
      return customer!;
    }

    it("seeds CUST-001 with the default credit limit in a fresh database", () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "o2c-db-seed-"));
      const tempDbPath = path.join(tempDir, "seed.db");

      try {
        const database = initDatabase(tempDbPath);
        const customer = readDefaultCustomer(database);

        expect(customer.customerId).toBe("CUST-001");
        expect(customer.creditLimitPaise).toBe(1000000);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("preserves a modified credit limit when the database is reinitialized", () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "o2c-db-seed-"));
      const tempDbPath = path.join(tempDir, "seed.db");

      try {
        const firstConnection = initDatabase(tempDbPath);
        const before = readDefaultCustomer(firstConnection);

        firstConnection
          .prepare(
            "UPDATE customers SET creditLimitPaise = ? WHERE customerId = ?"
          )
          .run(250000, "CUST-001");
        closeDatabase();

        const secondConnection = initDatabase(tempDbPath);
        const after = readDefaultCustomer(secondConnection);

        expect(after.creditLimitPaise).toBe(250000);
        expect(after.creditLimitPaise).not.toBe(1000000);
        expect(after.customerId).toBe("CUST-001");
        expect(after.createdAt).toBe(before.createdAt);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("does not create duplicate customer rows when reinitialized", () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "o2c-db-seed-"));
      const tempDbPath = path.join(tempDir, "seed.db");

      try {
        initDatabase(tempDbPath);
        closeDatabase();

        const secondConnection = initDatabase(tempDbPath);
        const rowCount = secondConnection
          .prepare(
            "SELECT COUNT(*) AS count FROM customers WHERE customerId = ?"
          )
          .get("CUST-001") as { count: number };
        const totalCustomers = secondConnection
          .prepare("SELECT COUNT(*) AS count FROM customers")
          .get() as { count: number };

        expect(rowCount.count).toBe(1);
        expect(totalCustomers.count).toBe(1);
      } finally {
        closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
