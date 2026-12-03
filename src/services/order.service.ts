import crypto from "crypto";
import {
  findCustomerById,
  findOrderById,
  findIdempotencyKey,
  createOrder,
  createOrderWithIdempotency,
} from "../repositories/order.repository.js";
import type {
  CustomerRecord,
  OrderItem,
  OrderRecord,
} from "../repositories/order.repository.js";
import type { OrderItemInput } from "../validators/order.validator.js";

export class CustomerNotFoundError extends Error {
  readonly code = "CUSTOMER_NOT_FOUND";
  constructor(public readonly customerId: string) {
    super(`Customer not found: ${customerId}`);
    this.name = "CustomerNotFoundError";
  }
}

export class CreditLimitExceededError extends Error {
  readonly code = "CREDIT_LIMIT_EXCEEDED";
  constructor(
    public readonly customerId: string,
    public readonly orderTotal: number,
    public readonly creditLimit: number
  ) {
    super(
      `Order total ${orderTotal} exceeds credit limit ${creditLimit} for customer ${customerId}`
    );
    this.name = "CreditLimitExceededError";
  }
}

export class IdempotencyKeyMismatchError extends Error {
  readonly code = "IDEMPOTENCY_KEY_MISMATCH";
  constructor(public readonly idempotencyKey: string) {
    super(
      `Idempotency key was already used with a different request: ${idempotencyKey}`
    );
    this.name = "IdempotencyKeyMismatchError";
  }
}

export class OrderIntegrityError extends Error {
  readonly code = "ORDER_INTEGRITY_ERROR";
  constructor(public readonly orderId: string) {
    super(`Order referenced by idempotency record was not found: ${orderId}`);
    this.name = "OrderIntegrityError";
  }
}

export interface OrderResult {
  orderId: string;
  customerId: string;
  totalPaise: number;
  status: string;
  createdAt: string;
}

export interface CreateOrderServiceInput {
  customerId: string;
  items: OrderItemInput[];
  totalPaise: number;
}

export interface IdempotentCreateOrderInput {
  customerId: string;
  items: OrderItemInput[];
  totalPaise: number;
  idempotencyKey: string;
}

export type IdempotentOrderResult =
  | { kind: "created"; order: OrderResult }
  | { kind: "replayed"; order: OrderResult };

export class OrderService {
  createOrder(input: CreateOrderServiceInput): OrderResult {
    const customer = this.findCustomerOrThrow(input.customerId);
    this.assertWithinCreditLimit(input.customerId, input.totalPaise, customer);

    const orderId: string = `ord_${crypto.randomUUID()}`;
    const now: string = new Date().toISOString();
    const orderItems = this.buildOrderItems(input.items);

    createOrder({
      orderId,
      customerId: input.customerId,
      totalPaise: input.totalPaise,
      status: "CREATED",
      createdAt: now,
      items: orderItems,
    });

    return {
      orderId,
      customerId: input.customerId,
      totalPaise: input.totalPaise,
      status: "CREATED",
      createdAt: now,
    };
  }

  createOrderIdempotent(
    input: IdempotentCreateOrderInput
  ): IdempotentOrderResult {
    const requestHash = this.hashRequest(input);

    // Preliminary lookup only. The repository transaction remains authoritative.
    const existingKey = findIdempotencyKey(input.idempotencyKey);

    if (existingKey) {
      if (existingKey.requestHash !== requestHash) {
        throw new IdempotencyKeyMismatchError(input.idempotencyKey);
      }

      const existingOrder = findOrderById(existingKey.orderId);
      if (!existingOrder) {
        throw new OrderIntegrityError(existingKey.orderId);
      }

      // Replay must not repeat customer lookup or credit-limit validation.
      return { kind: "replayed", order: this.toOrderResult(existingOrder) };
    }

    const customer = this.findCustomerOrThrow(input.customerId);
    this.assertWithinCreditLimit(input.customerId, input.totalPaise, customer);

    const orderId: string = `ord_${crypto.randomUUID()}`;
    const now: string = new Date().toISOString();
    const orderItems = this.buildOrderItems(input.items);

    const repositoryResult = createOrderWithIdempotency(
      {
        orderId,
        customerId: input.customerId,
        totalPaise: input.totalPaise,
        status: "CREATED",
        createdAt: now,
        items: orderItems,
      },
      input.idempotencyKey,
      requestHash
    );

    if (repositoryResult.kind === "mismatch") {
      throw new IdempotencyKeyMismatchError(input.idempotencyKey);
    }

    if (repositoryResult.kind === "created") {
      return {
        kind: "created",
        order: this.toOrderResult(repositoryResult.order),
      };
    }

    return {
      kind: "replayed",
      order: this.toOrderResult(repositoryResult.order),
    };
  }

  private findCustomerOrThrow(customerId: string): CustomerRecord {
    const customer: CustomerRecord | undefined = findCustomerById(customerId);

    if (!customer) {
      throw new CustomerNotFoundError(customerId);
    }

    return customer;
  }

  private assertWithinCreditLimit(
    customerId: string,
    totalPaise: number,
    customer: CustomerRecord
  ): void {
    // Preserve the existing per-order credit-limit rule.
    // Exact boundary is accepted; exceeding is rejected.
    if (totalPaise > customer.creditLimitPaise) {
      throw new CreditLimitExceededError(
        customerId,
        totalPaise,
        customer.creditLimitPaise
      );
    }
  }

  private buildOrderItems(items: OrderItemInput[]): OrderItem[] {
    return items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      unitPricePaise: item.unitPricePaise,
      lineTotalPaise: item.quantity * item.unitPricePaise,
    }));
  }

  private toOrderResult(record: OrderRecord): OrderResult {
    return {
      orderId: record.orderId,
      customerId: record.customerId,
      totalPaise: record.totalPaise,
      status: record.status,
      createdAt: record.createdAt,
    };
  }

  private hashRequest(input: IdempotentCreateOrderInput): string {
    // Hash only normalized, validated request data. Server-generated values
    // (orderId, createdAt, status) are intentionally excluded.
    const normalized = {
      customerId: input.customerId,
      items: input.items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
        unitPricePaise: item.unitPricePaise,
      })),
      totalPaise: input.totalPaise,
    };

    return crypto
      .createHash("sha256")
      .update(JSON.stringify(normalized))
      .digest("hex");
  }
}
