import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

const DB_PATH = path.join(process.cwd(), "data", "o2c.db");

let db: Database.Database | undefined;

export function getDatabase(): Database.Database {
  if (!db) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new Database(DB_PATH);
    db.pragma("foreign_keys = ON");
    initializeSchema(db);
    seedCustomers(db);
  }
  return db;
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
  `);
}

function seedCustomers(database: Database.Database): void {
  const existing = database
    .prepare("SELECT customerId FROM customers WHERE customerId = ?")
    .get("CUST-001");

  if (!existing) {
    database
      .prepare(
        "INSERT INTO customers (customerId, creditLimitPaise) VALUES (?, ?)"
      )
      .run("CUST-001", 1000000);
  }
}
