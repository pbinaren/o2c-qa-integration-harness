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
});
