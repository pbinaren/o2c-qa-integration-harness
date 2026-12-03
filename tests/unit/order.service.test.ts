import crypto from "crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  OrderService,
  CustomerNotFoundError,
  CreditLimitExceededError,
  IdempotencyKeyMismatchError,
  OrderIntegrityError,
} from "../../src/services/order.service.js";
import {
  findCustomerById,
  createOrder,
  findOrderById,
  findIdempotencyKey,
  createOrderWithIdempotency,
} from "../../src/repositories/order.repository.js";
import type { OrderItemInput } from "../../src/validators/order.validator.js";

vi.mock("../../src/repositories/order.repository.js");

const mockedFindCustomerById = vi.mocked(findCustomerById);
const mockedCreateOrder = vi.mocked(createOrder);
const mockedFindOrderById = vi.mocked(findOrderById);
const mockedFindIdempotencyKey = vi.mocked(findIdempotencyKey);
const mockedCreateOrderWithIdempotency = vi.mocked(createOrderWithIdempotency);

function hashRequest(input: {
  customerId: string;
  items: OrderItemInput[];
  totalPaise: number;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        customerId: input.customerId,
        items: input.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          unitPricePaise: item.unitPricePaise,
        })),
        totalPaise: input.totalPaise,
      })
    )
    .digest("hex");
}

function idempotentInput() {
  return {
    customerId: "CUST-001",
    items: [
      { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
      { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
    ],
    totalPaise: 350000,
    idempotencyKey: "idem_key_001",
  };
}

function originalOrder() {
  return {
    orderId: "ord_original_001",
    customerId: "CUST-001",
    totalPaise: 350000,
    status: "CREATED",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("OrderService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("A. Customer does not exist", () => {
    it("should throw CustomerNotFoundError when findCustomerById returns undefined", () => {
      mockedFindCustomerById.mockReturnValue(undefined);

      const service = new OrderService();
      const input = {
        customerId: "CUST-999",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
        totalPaise: 10000,
      };

      expect(() => service.createOrder(input)).toThrow(CustomerNotFoundError);
      expect(mockedCreateOrder).not.toHaveBeenCalled();
    });
  });

  describe("B. Credit limit exceeded", () => {
    it("should throw CreditLimitExceededError when order exceeds credit limit", () => {
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 100000,
      });

      const service = new OrderService();
      const input = {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 150000 }],
        totalPaise: 150000,
      };

      expect(() => service.createOrder(input)).toThrow(CreditLimitExceededError);
      expect(mockedCreateOrder).not.toHaveBeenCalled();
    });
  });

  describe("C. Successful order", () => {
    it("should create order and return order details", () => {
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });

      const service = new OrderService();
      const input = {
        customerId: "CUST-001",
        items: [
          { productId: "PROD-001", quantity: 2, unitPricePaise: 150000 },
          { productId: "PROD-002", quantity: 1, unitPricePaise: 50000 },
        ],
        totalPaise: 350000,
      };

      const result = service.createOrder(input);

      expect(result.orderId).toMatch(/^ord_/);
      expect(result.customerId).toBe("CUST-001");
      expect(result.totalPaise).toBe(350000);
      expect(result.status).toBe("CREATED");
      expect(result.createdAt).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
      );

      expect(mockedCreateOrder).toHaveBeenCalledTimes(1);
      expect(mockedCreateOrder).toHaveBeenCalledWith({
        orderId: result.orderId,
        customerId: "CUST-001",
        totalPaise: 350000,
        status: "CREATED",
        createdAt: result.createdAt,
        items: [
          {
            productId: "PROD-001",
            quantity: 2,
            unitPricePaise: 150000,
            lineTotalPaise: 300000,
          },
          {
            productId: "PROD-002",
            quantity: 1,
            unitPricePaise: 50000,
            lineTotalPaise: 50000,
          },
        ],
      });
    });
  });

  describe("D. Repository failure", () => {
    it("should propagate database error from findCustomerById", () => {
      const dbError = new Error("Database connection failed");
      mockedFindCustomerById.mockImplementation(() => {
        throw dbError;
      });

      const service = new OrderService();
      const input = {
        customerId: "CUST-001",
        items: [{ productId: "PROD-001", quantity: 1, unitPricePaise: 10000 }],
        totalPaise: 10000,
      };

      expect(() => service.createOrder(input)).toThrow("Database connection failed");
    });
  });

  describe("E. Idempotent order creation", () => {
    it("should create an order for a new idempotency key", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });
      mockedCreateOrderWithIdempotency.mockImplementation((order) => ({
        kind: "created",
        order: {
          orderId: order.orderId,
          customerId: order.customerId,
          totalPaise: order.totalPaise,
          status: order.status,
          createdAt: order.createdAt,
        },
      }));

      const service = new OrderService();
      const result = service.createOrderIdempotent(input);

      expect(result.kind).toBe("created");
      expect(result.order.customerId).toBe("CUST-001");
      expect(result.order.totalPaise).toBe(350000);
      expect(result.order.status).toBe("CREATED");
      expect(result.order.orderId).toMatch(/^ord_/);

      expect(mockedFindIdempotencyKey).toHaveBeenCalledWith("idem_key_001");
      expect(mockedCreateOrderWithIdempotency).toHaveBeenCalledTimes(1);

      const [orderArg, keyArg, hashArg] =
        mockedCreateOrderWithIdempotency.mock.calls[0];

      expect(keyArg).toBe("idem_key_001");
      expect(hashArg).toMatch(/^[a-f0-9]{64}$/);
      expect(hashArg).toBe(hashRequest(input));
      expect(orderArg).toMatchObject({
        customerId: "CUST-001",
        totalPaise: 350000,
        status: "CREATED",
        items: [
          {
            productId: "PROD-001",
            quantity: 2,
            unitPricePaise: 150000,
            lineTotalPaise: 300000,
          },
          {
            productId: "PROD-002",
            quantity: 1,
            unitPricePaise: 50000,
            lineTotalPaise: 50000,
          },
        ],
      });
    });

    it("should return the original order when key and hash match", () => {
      const input = idempotentInput();
      const order = originalOrder();

      mockedFindIdempotencyKey.mockReturnValue({
        idempotencyKey: input.idempotencyKey,
        requestHash: hashRequest(input),
        orderId: order.orderId,
        createdAt: order.createdAt,
      });
      mockedFindOrderById.mockReturnValue(order);
      // If replay performs a customer lookup, this would throw.
      mockedFindCustomerById.mockReturnValue(undefined);

      const service = new OrderService();
      const result = service.createOrderIdempotent(input);

      expect(result).toEqual({ kind: "replayed", order });
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });

    it("should throw IdempotencyKeyMismatchError when key exists with a different hash", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue({
        idempotencyKey: input.idempotencyKey,
        requestHash: "a".repeat(64),
        orderId: "ord_original_001",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        IdempotencyKeyMismatchError
      );
      expect(mockedFindOrderById).not.toHaveBeenCalled();
      expect(mockedFindCustomerById).not.toHaveBeenCalled();
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });

    it("should not repeat customer lookup or credit validation on replay", () => {
      const input = idempotentInput();
      const order = originalOrder();

      mockedFindIdempotencyKey.mockReturnValue({
        idempotencyKey: input.idempotencyKey,
        requestHash: hashRequest(input),
        orderId: order.orderId,
        createdAt: order.createdAt,
      });
      mockedFindOrderById.mockReturnValue(order);
      mockedFindCustomerById.mockImplementation(() => {
        throw new Error("customer lookup must not run on replay");
      });

      const service = new OrderService();
      const result = service.createOrderIdempotent(input);

      expect(result.kind).toBe("replayed");
      expect(mockedFindCustomerById).not.toHaveBeenCalled();
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });

    it("should throw CustomerNotFoundError for a new key when the customer is missing", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue(undefined);

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        CustomerNotFoundError
      );
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });

    it("should throw CreditLimitExceededError for a new key when the limit is exceeded", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 100000,
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        CreditLimitExceededError
      );
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });

    it("should return a replay result when the repository reports a replay", () => {
      const input = idempotentInput();
      const order = originalOrder();

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });
      mockedCreateOrderWithIdempotency.mockReturnValue({
        kind: "replayed",
        order,
      });

      const service = new OrderService();
      const result = service.createOrderIdempotent(input);

      expect(result).toEqual({ kind: "replayed", order });
      expect(mockedCreateOrderWithIdempotency).toHaveBeenCalledTimes(1);
    });

    it("should throw IdempotencyKeyMismatchError when the repository reports a mismatch", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });
      mockedCreateOrderWithIdempotency.mockReturnValue({
        kind: "mismatch",
        existingOrderId: "ord_existing_001",
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        IdempotencyKeyMismatchError
      );
    });

    it("should propagate database errors from the preliminary idempotency lookup", () => {
      const input = idempotentInput();
      const dbError = new Error("idempotency lookup failed");

      mockedFindIdempotencyKey.mockImplementation(() => {
        throw dbError;
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        "idempotency lookup failed"
      );
    });

    it("should propagate database errors from createOrderWithIdempotency", () => {
      const input = idempotentInput();
      const dbError = new Error("transaction failed");

      mockedFindIdempotencyKey.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });
      mockedCreateOrderWithIdempotency.mockImplementation(() => {
        throw dbError;
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        "transaction failed"
      );
    });

    it("should throw OrderIntegrityError when the referenced order is missing", () => {
      const input = idempotentInput();

      mockedFindIdempotencyKey.mockReturnValue({
        idempotencyKey: input.idempotencyKey,
        requestHash: hashRequest(input),
        orderId: "ord_missing_001",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      mockedFindOrderById.mockReturnValue(undefined);
      mockedFindCustomerById.mockReturnValue({
        customerId: "CUST-001",
        creditLimitPaise: 1000000,
      });

      const service = new OrderService();

      expect(() => service.createOrderIdempotent(input)).toThrow(
        OrderIntegrityError
      );
      expect(mockedFindCustomerById).not.toHaveBeenCalled();
      expect(mockedCreateOrderWithIdempotency).not.toHaveBeenCalled();
    });
  });
});
