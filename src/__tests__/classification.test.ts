import { describe, it, expect } from "bun:test"
import { classifyResponse } from "../classification"

function mockRes(status: number, body = "ok", headers?: HeadersInit) {
  return new Response(body, { status, headers })
}

const goSubscriptionRequired = "An active OpenCode Go subscription is required to use Go models."
const goKeyExpired = "This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store. Signing in again will not renew this key."

async function expectRotatableBody(body: string, contentType = "text/plain", status = 403) {
  const response = mockRes(status, body, { "content-type": contentType })
  const result = await classifyResponse(response, 100, Date.now)
  expect(["auth", "quota"]).toContain(result?.class)
  expect(await response.text()).toBe(body)
}

async function expectNonRotatableBody(body: string, contentType = "text/plain", status = 400) {
  const response = mockRes(status, body, { "content-type": contentType })
  expect(await classifyResponse(response, 100, Date.now)).toBeNull()
  expect(await response.text()).toBe(body)
}

describe("classifyResponse", () => {
  it("uses the default cooldown for malformed, zero or past Retry-After and caps delays at ten minutes", async () => {
    const now = 1_800_000_000_000
    const date = (delta: number) => new Date(now + delta).toUTCString()
    for (const [retryAfter, cooldownMs] of [
      ["invalid", 60_000], ["0", 60_000], [date(-1_000), 60_000],
      ["120", 120_000], [date(240_000), 240_000], [date(3_600_000), 600_000],
      ["3600", 600_000], ["9".repeat(400), 600_000],
    ] as const) {
      const response = mockRes(429, "quota exceeded", { "Retry-After": retryAfter })
      expect(await classifyResponse(response, 100, () => now)).toMatchObject({
        class: "quota", cooldownUntil: now + cooldownMs, cooldownMs,
      })
    }
  })

  it("preserves an absolute Retry-After date when response inspection advances the clock", async () => {
    const startedAt = 1_800_000_000_000
    let now = startedAt
    const response = mockRes(429, "quota exceeded", {
      "Retry-After": new Date(startedAt + 10_000).toUTCString(),
    })
    const originalClone = response.clone.bind(response)
    response.clone = () => {
      now += 5_000
      return originalClone()
    }
    expect(await classifyResponse(response, 100, () => now)).toMatchObject({
      class: "quota", cooldownUntil: startedAt + 10_000, cooldownMs: 5_000,
    })
  })

  for (const testCase of [
    { name: "rate limit exceeded", body: "rate limit exceeded" },
    { name: "rate limited", body: "request was rate limited" },
    { name: "too many requests", body: "too many requests" },
    { name: "usage limit reached", body: "usage limit reached" },
    { name: "usage limit exceeded", body: "usage limit exceeded" },
    { name: "usage limit exhausted", body: "usage limit exhausted" },
    { name: "quota exceeded", body: "monthly quota exceeded" },
    { name: "quota exhausted", body: "monthly quota exhausted" },
    { name: "insufficient quota", body: "insufficient quota" },
    { name: "invalid API key", body: "invalid API key" },
    { name: "API key is invalid", body: "API key is invalid" },
    { name: "API key is not valid", body: "This API key is not valid" },
    { name: "API key expired", body: "API key expired" },
    { name: "API key has expired", body: "This API key has expired." },
    { name: "Go API key expired", body: goKeyExpired },
    { name: "authentication failed", body: "authentication failed" },
    { name: "authentication required", body: "authentication required" },
    { name: "model entitlement", body: "not entitled to use this model" },
    { name: "model access", body: "You do not have access to this model" },
    { name: "entitlement required", body: "entitlement required" },
    { name: "Go subscription required", body: goSubscriptionRequired },
    { name: "Go subscription required with upstream prefix", body: `Upstream request failed: ${goSubscriptionRequired}` },
  ]) {
    it(`rotates on the terminal phrase: ${testCase.name}`, async () => {
      await expectRotatableBody(testCase.body)
    })
  }

  for (const status of [500, 502]) {
    for (const [contentType, body] of [
      ["text/plain", `Upstream request failed: ${goSubscriptionRequired}`],
      ["application/json", JSON.stringify({ error: { message: `Upstream request failed: ${goSubscriptionRequired}` } })],
    ] as const) {
      it(`rotates on the Go subscription error wrapped in a ${status} ${contentType} response`, async () => {
        await expectRotatableBody(body, contentType, status)
      })
    }
  }

  for (const testCase of [
    { name: "nested authentication_error code", body: { error: { code: "authentication_error" } } },
    { name: "nested invalid_api_key type", body: { error: { type: "invalid_api_key" } } },
    { name: "top-level incorrect_api_key code", body: { code: "incorrect_api_key" } },
    { name: "top-level rate_limit_error type", body: { type: "rate_limit_error" } },
    { name: "nested rate_limit_exceeded code", body: { error: { code: "rate_limit_exceeded" } } },
    { name: "nested insufficient_quota type", body: { error: { type: "insufficient_quota" } } },
    { name: "top-level quota_exceeded code", body: { code: "quota_exceeded" } },
    { name: "nested usage_limit_reached code", body: { error: { code: "usage_limit_reached" } } },
    { name: "top-level usage_limit_exceeded type", body: { type: "usage_limit_exceeded" } },
    { name: "nested entitlement_required type", body: { error: { type: "entitlement_required" } } },
    { name: "top-level model_access_denied code", body: { code: "model_access_denied" } },
    { name: "nested model_not_entitled code", body: { error: { code: "model_not_entitled" } } },
    { name: "string authentication_error discriminator", body: { error: "authentication_error" } },
    { name: "nested terminal message", body: { error: { message: "entitlement required" } } },
    { name: "top-level Go subscription message", body: { message: goSubscriptionRequired } },
    { name: "string error Go subscription message", body: { error: `Upstream request failed: ${goSubscriptionRequired}` } },
    { name: "nested Go expired-key message", body: { error: { message: goKeyExpired } } },
    { name: "string error Go expired-key message", body: { error: goKeyExpired } },
    {
      name: "terminal message without a blocking discriminator",
      body: { error: { type: "provider_error", message: "rate limit exceeded" } },
    },
    {
      name: "terminal description without a blocking discriminator",
      body: { error: { type: "provider_error", description: "authentication failed" } },
    },
  ]) {
    it(`rotates on the structured discriminator: ${testCase.name}`, async () => {
      await expectRotatableBody(JSON.stringify(testCase.body), "application/json")
    })
  }

  for (const testCase of [
    {
      name: "request validation requiring an authentication field",
      body: "request validation failed: authentication required field is missing",
      contentType: "text/plain",
      status: 403,
    },
    {
      name: "API key format validation",
      body: "invalid API key must match the expected format",
      contentType: "text/plain",
    },
    {
      name: "rate-limit enumeration validation",
      body: "rate limit exceeded must be one of the allowed enumeration values",
      contentType: "text/plain",
    },
    {
      name: "quota schema example",
      body: "schema example: quota exceeded",
      contentType: "text/plain",
    },
    {
      name: "missing usage-limit field",
      body: "usage limit exceeded because required field usage_window is missing",
      contentType: "text/plain",
    },
    {
      name: "model access expected type",
      body: "You do not have access to this model: expected type is string",
      contentType: "text/plain",
    },
    {
      name: "overload schema example",
      body: "schema example: engine overloaded",
      contentType: "text/plain",
    },
    { name: "rate-limit validation", body: "rate_limit must be a positive integer", contentType: "text/plain" },
    { name: "usage-limit validation", body: "usage limit must be between 1 and 100", contentType: "text/plain" },
    { name: "bare authentication token", body: "authentication_error", contentType: "text/plain" },
    {
      name: "a generic subscription requirement",
      body: "An active subscription is required to use billing reports.",
      contentType: "text/plain",
      status: 403,
    },
    {
      name: "a subscription requirement for another product",
      body: JSON.stringify({ error: { message: "An active OpenCode Zen subscription is required." } }),
      contentType: "application/json",
      status: 403,
    },
    {
      name: "invalid request quoting the Go subscription message",
      body: JSON.stringify({ error: { type: "invalid_request_error", message: goSubscriptionRequired } }),
      contentType: "application/json",
    },
    {
      name: "invalid request quoting the Go expired-key message",
      body: JSON.stringify({ error: { type: "invalid_request_error", message: goKeyExpired } }),
      contentType: "application/json",
    },
    { name: "an expired session that is not an API key", body: "Your session has expired.", contentType: "text/plain", status: 403 },
    { name: "an expired API key example in a schema", body: "schema example: API key has expired", contentType: "text/plain" },
    {
      name: "invalid request enumerating authentication_error",
      body: JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "type must be one of: invalid_request_error, authentication_error",
        },
      }),
      contentType: "application/json",
    },
    {
      name: "allowlisted discriminator alongside a validation discriminator",
      body: JSON.stringify({
        error: { type: "validation_error", code: "insufficient_quota", message: "validation failed" },
      }),
      contentType: "application/json",
    },
    {
      name: "invalid request enumerating terminal reasons",
      body: JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "reason must be one of: validation failed, rate limit exceeded",
        },
      }),
      contentType: "application/json",
    },
    {
      name: "validation error containing a terminal description",
      body: JSON.stringify({
        error: { code: "validation_error", description: "authentication failed" },
      }),
      contentType: "application/json",
    },
    {
      name: "request validation error containing a terminal message",
      body: JSON.stringify({
        type: "request_validation_error",
        message: "quota exceeded",
      }),
      contentType: "application/json",
    },
    {
      name: "description containing a terminal phrase",
      body: JSON.stringify({ type: "invalid_request_error", description: "rate limit exceeded" }),
      contentType: "application/json",
    },
    {
      name: "validation error containing an overload signal",
      body: JSON.stringify({ type: "validation_error", message: "engine overloaded" }),
      contentType: "application/json",
    },
    {
      name: "schema containing an allowlisted code",
      body: JSON.stringify({ schema: { enum: ["authentication_error"] } }),
      contentType: "application/json",
    },
    {
      name: "example containing an allowlisted code",
      body: JSON.stringify({ example: { error: { code: "invalid_api_key" } } }),
      contentType: "application/json",
    },
  ]) {
    it(`does not rotate on ${testCase.name}`, async () => {
      await expectNonRotatableBody(testCase.body, testCase.contentType, testCase.status)
    })
  }

  function streamed(chunks: string[], close: boolean) {
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        if (close) controller.close()
      },
    }), { status: 403, headers: { "content-type": "text/plain" } })
  }

  it("waits until the deadline before classifying never-closing plaintext", async () => {
    const response = streamed(["quota exhausted"], false)
    const start = performance.now()
    expect(await classifyResponse(response, 20, Date.now)).toMatchObject({ class: "quota" })
    expect(performance.now() - start).toBeGreaterThanOrEqual(18)
    void response.body!.cancel()
  })

  it("leaves undecided never-closing plaintext readable at the deadline", async () => {
    const response = streamed(["request validation failed"], false)
    expect(await classifyResponse(response, 20, Date.now)).toBeNull()
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("request validation failed")
    await reader.cancel()
  })

  it("discards a pending terminal reason at the size cap or on later validation text", async () => {
    const prefix = "authentication required"
    for (const tail of ["x".repeat(64 * 1024 - prefix.length), " field is missing: request validation failed"]) {
      const response = streamed([prefix, tail], true)
      expect(await classifyResponse(response, 100, Date.now)).toBeNull()
      expect(await response.text()).toBe(prefix + tail)
    }
  })

  it("leaves an unclonable response readable", async () => {
    const response = mockRes(403, "invalid API key")
    response.clone = () => { throw new TypeError("cannot clone") }
    expect(await classifyResponse(response, 100, Date.now)).toBeNull()
    expect(await response.text()).toBe("invalid API key")
  })

  it("does not classify a bare 500 or unknown 429 with Retry-After", async () => {
    await expectNonRotatableBody("internal server error", "text/plain", 500)
    const unknown = mockRes(429, "slow down", { "Retry-After": "60" })
    expect(await classifyResponse(unknown, 100, Date.now)).toBeNull()
  })

  it("handles 401, 402, and successful or failed SSE without inspecting a stream", async () => {
    for (const status of [401, 402, 200, 500]) {
      const response = mockRes(status, "data: quota exhausted\n\n", { "content-type": "text/event-stream" })
      let cloned = false
      response.clone = () => { cloned = true; throw new Error() }
      const expected = status === 401 || status === 402 ? { class: "auth", reason: `http_${status}` } : null
      expect(await classifyResponse(response, 100, Date.now)).toEqual(expected)
      expect(cloned).toBe(false)
      expect(await response.text()).toBe("data: quota exhausted\n\n")
    }
  })

  it("does not inspect SSE when media type parameters have preceding whitespace", async () => {
    await expectNonRotatableBody("data: quota exhausted\n\n", "text/event-stream ; charset=utf-8")
  })

  it("parses JSON when media type parameters have preceding whitespace", async () => {
    await expectRotatableBody(
      JSON.stringify({ error: { code: "invalid_api_key" } }),
      "application/json ; charset=utf-8",
    )
  })
})
