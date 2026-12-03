interface ErrorResponse {
  error: string;
  code: string;
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export function validateIdempotencyKey(
  headerValue: string | string[] | undefined
): { valid: true; key: string } | { valid: false; error: ErrorResponse } {
  let rawValue: string | undefined;

  if (Array.isArray(headerValue)) {
    if (headerValue.length === 0) {
      rawValue = undefined;
    } else if (headerValue.length > 1) {
      return {
        valid: false,
        error: {
          error: "Idempotency-Key header must contain a single value",
          code: "INVALID_IDEMPOTENCY_KEY",
        },
      };
    } else {
      rawValue = headerValue[0];
    }
  } else {
    rawValue = headerValue;
  }

  if (rawValue === undefined) {
    return {
      valid: false,
      error: {
        error: "Idempotency-Key header is required",
        code: "INVALID_IDEMPOTENCY_KEY",
      },
    };
  }

  const key = rawValue.trim();

  if (key === "") {
    return {
      valid: false,
      error: {
        error: "Idempotency-Key header must not be blank",
        code: "INVALID_IDEMPOTENCY_KEY",
      },
    };
  }

  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return {
      valid: false,
      error: {
        error: `Idempotency-Key header must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
        code: "INVALID_IDEMPOTENCY_KEY",
      },
    };
  }

  return { valid: true, key };
}
