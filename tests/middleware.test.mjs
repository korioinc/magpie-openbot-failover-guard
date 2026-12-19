import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { events, onEvent, onResponse } from "../failover-guard.middleware.mjs";

const FAR_MSG =
  "codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)";

describe("middleware exports and protocol handling", () => {
  it("exports only events, onResponse, and onEvent", () => {
    assert.deepEqual(events, ["error", "response.failed"]);
    assert.equal(typeof onResponse, "function");
    assert.equal(typeof onEvent, "function");
  });

  it("handles chat, responses, anthropic, and gemini error responses while preserving sibling fields", () => {
    const chatBody = {
      error: {
        message: "upstream quota is exhausted",
        type: "usage_limit_reached",
        code: "quota_exhausted",
        param: "model",
        resets_in_seconds: 360162,
        resets_at: 1797894052,
      },
    };
    const chatOut = onResponse(chatBody, { status: 429, protocol: "chat", model: "codex-pooler-hermes/gpt-6.3-astra" });
    assert.equal(chatOut, chatBody);
    assert.equal(chatOut.error.message, "upstream quota is exhausted (quota exceeded; resets in 6h)");
    assert.equal(chatOut.error.type, "usage_limit_reached");
    assert.equal(chatOut.error.code, "quota_exhausted");
    assert.equal(chatOut.error.param, "model");
    assert.equal(chatOut.error.resets_in_seconds, 360162);
    assert.equal(chatOut.error.resets_at, 1797894052);

    const responsesBody = {
      error: {
        message: FAR_MSG,
        type: "rate_limit_error",
        code: null,
        param: null,
        request_id: "req_123",
      },
    };
    const responsesOut = onResponse(responsesBody, { status: 429, protocol: "responses" });
    assert.match(responsesOut.error.message, /\(quota exceeded; resets in (?:[1-6]h(?:\s\d+m)?(?:\s\d+s)?|\d+m(?:\s\d+s)?|\d+s)\)$/u);
    assert.equal(responsesOut.error.code, null);
    assert.equal(responsesOut.error.request_id, "req_123");

    const anthropicBody = {
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "usage limit reached (reset after 115h0m0s)",
      },
    };
    const anthropicOut = onResponse(anthropicBody, { status: 429, protocol: "anthropic" });
    assert.equal(anthropicOut.type, "error");
    assert.equal(anthropicOut.error.type, "rate_limit_error");
    assert.equal(anthropicOut.error.message, "usage limit reached (resets in 6h) (quota exceeded)");

    const geminiBody = {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Quota exhausted",
        details: [
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "226800s" },
        ],
      },
    };
    const geminiOut = onResponse(geminiBody, { status: 429, protocol: "gemini" });
    assert.equal(geminiOut.error.code, 429);
    assert.equal(geminiOut.error.status, "RESOURCE_EXHAUSTED");
    assert.equal(geminiOut.error.details.length, 1);
    assert.equal(geminiOut.error.message, "Quota exhausted (quota exceeded; resets in 6h)");
  });

  it("returns undefined for 200 OK, non-object bodies, and malformed options", () => {
    const okBody = Object.freeze({ id: "resp_1", choices: [] });
    assert.equal(onResponse(okBody, { status: 200, protocol: "chat" }), undefined);

    for (const invalidBody of [null, undefined, "err", 42, []]) {
      assert.equal(onResponse(invalidBody, { status: 429, protocol: "chat" }), undefined);
    }

    const frozenError = Object.freeze({
      error: Object.freeze({
        message: "upstream quota exhausted",
        code: "quota_exhausted",
        resets_in_seconds: 3600,
      }),
    });
    const badOptions = [
      "bad",
      [],
      123,
      { maxResetDelaySeconds: 0 },
      { maxResetDelaySeconds: -10 },
      { maxResetDelaySeconds: 99_999_999 },
      { maxResetDelaySeconds: "600" },
      { maxResetDelaySeconds: Number.NaN },
    ];
    for (const options of badOptions) {
      assert.equal(onResponse(frozenError, { status: 429, protocol: "chat", options }), undefined);
    }
  });

  it("applies uniformly across all callers and agents", () => {
    const contexts = [
      { status: 429, agent: "pi" },
      { status: 429, agent: "magpie", caller: { agent: "claude" } },
      { status: 429, agent: "codex" },
      { status: 429 },
    ];
    for (const ctx of contexts) {
      const out = onResponse(
        { error: { message: "upstream quota exhausted", code: "quota_exhausted", resets_in_seconds: 7200 } },
        ctx,
      );
      assert.equal(out.error.message, "upstream quota exhausted (quota exceeded; resets in 2h)");
    }
  });

  it("respects custom maxResetDelaySeconds option", () => {
    const body = {
      error: { message: "upstream quota exhausted", code: "quota_exhausted", resets_in_seconds: 7200 },
    };
    const out = onResponse(body, {
      status: 429,
      options: {
        maxResetDelaySeconds: 1800,
      },
    });
    assert.equal(out.error.message, "upstream quota exhausted (quota exceeded; resets in 30m)");

    const fallbackBody = { error: { message: "quota exhausted" } };
    const fallbackOut = onResponse(fallbackBody, {
      status: 429,
      options: {
        maxResetDelaySeconds: 300,
      },
    });
    assert.equal(fallbackOut.error.message, "quota exhausted (resets in 5m)");
  });

  it("handles SSE onEvent for Anthropic error and Responses response.failed", () => {
    const anthropicEvent = {
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "usage limit reached (reset after 115h0m0s)",
      },
    };
    const anthropicOut = onEvent(anthropicEvent, { protocol: "anthropic" });
    assert.equal(anthropicOut, anthropicEvent);
    assert.equal(
      anthropicOut.error.message,
      "usage limit reached (resets in 6h) (quota exceeded)",
    );

    const responsesEvent = {
      type: "response.failed",
      response: {
        id: "resp_fail",
        error: {
          code: "quota_exhausted",
          type: "usage_limit_reached",
          message: "upstream quota exhausted",
          resets_in_seconds: 5400,
        },
      },
    };
    const responsesOut = onEvent(responsesEvent, { protocol: "responses" });
    assert.equal(responsesOut, responsesEvent);
    assert.equal(
      responsesOut.response.error.message,
      "upstream quota exhausted (quota exceeded; resets in 1h 30m)",
    );

    const overloadedEvent = Object.freeze({
      type: "error",
      error: Object.freeze({
        type: "overloaded_error",
        message: "server overloaded",
      }),
    });
    assert.equal(onEvent(overloadedEvent, { protocol: "anthropic" }), undefined);

    const flatErrorEvent = {
      type: "error",
      code: "rate_limit_exceeded",
      message: "upstream quota exhausted",
      resets_in_seconds: 3600,
    };
    const flatOut = onEvent(flatErrorEvent, { protocol: "chat" });
    assert.equal(flatOut.message, "upstream quota exhausted (quota exceeded; resets in 1h)");
  });
});
