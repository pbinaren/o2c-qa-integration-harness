import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

const DEFAULT_DB_PATH = path.join(process.cwd(), "data", "o2c.db");

export function resolveDatabasePath(
  customDbPath?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (customDbPath !== undefined) {
    return customDbPath;
  }

  const envPath = env.O2C_DB_PATH;
  if (typeof envPath === "string" && envPath.trim() !== "") {
    return envPath;
  }

  return DEFAULT_DB_PATH;
}

let dbPath: string = DEFAULT_DB_PATH;
let db: Database.Database | undefined;

export function initDatabase(customDbPath?: string): Database.Database {
  if (db) {
    throw new Error(
      "Database already initialized. Call closeDatabase() before initializing a new database."
    );
  }
  dbPath = resolveDatabasePath(customDbPath);
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const newDb = new Database(dbPath);
  try {
    newDb.pragma("foreign_keys = ON");
    initializeSchema(newDb);
    seedCustomers(newDb);
  } catch (error) {
    newDb.close();
    throw error;
  }
  db = newDb;
  return newDb;
}

export function getDatabase(): Database.Database {
  return db ?? initDatabase();
}

export function closeDatabase(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}

function initializeSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      customerId TEXT PRIMARY KEY,
      creditLimitPaise INTEGER NOT NULL,
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS orders (
      orderId TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      totalPaise INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'CREATED',
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (customerId) REFERENCES customers(customerId)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      orderId TEXT NOT NULL,
      productId TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unitPricePaise INTEGER NOT NULL,
      lineTotalPaise INTEGER NOT NULL,
      FOREIGN KEY (orderId) REFERENCES orders(orderId)
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      idempotencyKey TEXT PRIMARY KEY,
      requestHash TEXT NOT NULL,
      orderId TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (orderId) REFERENCES orders(orderId)
    );
  `);
}

function seedCustomers(database: Database.Database): void {
  // Single upsert so concurrent initializers cannot observe a missing row and
  // then both attempt to insert it. Existing customer data is left untouched.
  database
    .prepare(
      `INSERT INTO customers (customerId, creditLimitPaise)
       VALUES (?, ?)
       ON CONFLICT(customerId) DO NOTHING`
    )
    .run("CUST-001", 1000000);
}
