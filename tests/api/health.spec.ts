import { test, expect } from "@playwright/test";

test.describe("GET /health", () => {
  test("returns HTTP 200", async ({ request }) => {
    const response = await request.get("/health");
    expect(response.status()).toBe(200);
  });

  test("response status field equals 'ok'", async ({ request }) => {
    const response = await request.get("/health");
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("ok");
  });

  test("service name equals 'o2c-qa-integration-harness'", async ({ request }) => {
    const response = await request.get("/health");
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.service).toBe("o2c-qa-integration-harness");
  });

  test("timestamp is a valid ISO date string", async ({ request }) => {
    const response = await request.get("/health");
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(typeof body.timestamp).toBe("string");
    expect(body.timestamp).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    );
    // Round-trip check: a valid ISO string parses back to itself.
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  });

  test("Content-Type indicates JSON", async ({ request }) => {
    const response = await request.get("/health");
    expect(response.status()).toBe(200);
    const contentType = response.headers()["content-type"] ?? "";
    expect(contentType).toContain("application/json");
  });
});
