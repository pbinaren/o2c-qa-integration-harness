export interface OrderItemInput {
  productId: string;
  quantity: number;
  unitPricePaise: number;
}

interface ValidatedOrderData {
  customerId: string;
  items: OrderItemInput[];
  totalPaise: number;
}

interface ErrorResponse {
  error: string;
  code: string;
}

export function validateOrderInput(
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
