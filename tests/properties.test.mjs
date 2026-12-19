import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { onResponse } from "../failover-guard.middleware.mjs";
import {
  MAX_RESET_DELAY_MS,
  isOpenBotBalanceDiagnostic,
  parseOpenBotResetDelayMs,
} from "../src/reset-delay.mjs";
import { rewriteResponseBody } from "../src/rewrite.mjs";

const NON_RETRYABLE_PATTERN =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])/i;

const RETRYABLE_PATTERN =
  /overloaded|rate.?limit|too many requests|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|server.?error|internal.?error|upstream.?request.?failed|retry delay|ResourceExhausted/i;

function isPiRetryable(message) {
  if (NON_RETRYABLE_PATTERN.test(message)) return false;
  return RETRYABLE_PATTERN.test(message);
}

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe("property invariants across 500 generated trials", () => {
  it("caps at 6h, prevents OpenBot spent state, matches delays, preserves retryability semantics, is idempotent, and leaves non-quota errors untouched", () => {
    const baseNowMs = Date.parse("2026-12-19T08:00:00Z");
    const rng = createRng(20261220);
    const protocols = ["chat", "responses", "anthropic", "gemini"];
    const nonQuotaStatuses = [400, 401, 403, 404, 500, 502, 503];

    for (let trial = 0; trial < 500; trial += 1) {
      const delaySeconds =
        trial % 4 === 0 ? 1 + Math.floor(rng() * 300) :
        trial % 4 === 1 ? 301 + Math.floor(rng() * 21_300) :
        21_601 + Math.floor(rng() * 500_000);
      const expectedMs = Math.min(delaySeconds * 1_000, MAX_RESET_DELAY_MS);
      const protocol = protocols[trial % protocols.length];
      const mode = trial % 6;

      let body;
      if (mode === 0) {
        body = {
          error: {
            code: "quota_exhausted",
            type: "usage_limit_reached",
            message: "upstream quota is exhausted",
            resets_in_seconds: delaySeconds,
          },
        };
      } else if (mode === 1) {
        body = {
          error: {
            code: "quota_exhausted",
            type: "usage_limit_reached",
            message: "upstream quota is exhausted",
            resets_at: Math.floor(baseNowMs / 1_000) + delaySeconds,
          },
        };
      } else if (mode === 2) {
        const target = new Date(baseNowMs + delaySeconds * 1_000);
        const months = [
          "Jan",
          "Feb",
          "Mar",
          "Apr",
          "May",
          "Jun",
          "Jul",
          "Aug",
          "Sep",
          "Oct",
          "Nov",
          "Dec",
        ];
        const heldLabel = `${months[target.getUTCMonth()]} ${target.getUTCDate()} ${String(target.getUTCHours()).padStart(2, "0")}:${String(target.getUTCMinutes()).padStart(2, "0")} UTC+0`;
        body = {
          error: {
            code: null,
            type: "rate_limit_error",
            message: `upstream quota exhausted (out of its allowance: not asked again before ${heldLabel})`,
          },
        };
      } else if (mode === 3) {
        body = {
          error: {
            code: "insufficient_quota",
            type: "rate_limit_error",
            message: `Individual quota reached. Resets in ${delaySeconds}s.`,
          },
        };
      } else if (mode === 4) {
        body = {
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "quota exhausted",
            details: [{ retryDelay: `${delaySeconds}s` }],
          },
        };
      } else {
        body = {
          error: {
            code: "insufficient_quota",
            type: "rate_limit_error",
            message: "upstream quota exhausted with no timestamp",
          },
        };
      }

      const ctx = { status: 429, protocol };
      const rewrittenBody = rewriteResponseBody(body, ctx, baseNowMs);
      if (mode === 3 && delaySeconds <= 21_600) {
        assert.equal(rewrittenBody, undefined, `trial ${trial} mode 3: under-cap message should preserve bytes`);
      } else {
        assert.ok(rewrittenBody, `trial ${trial} mode ${mode}: expected rewrite`);
      }
      const effectiveBody = rewrittenBody ?? body;
      const rewrittenMsg = effectiveBody.error.message;

      const parsedMs = parseOpenBotResetDelayMs(rewrittenMsg, baseNowMs);
      assert.notEqual(parsedMs, null, `trial ${trial} mode ${mode}: missing reset delay in ${rewrittenMsg}`);
      assert.ok(parsedMs <= MAX_RESET_DELAY_MS, `trial ${trial}: ${parsedMs} exceeded 6h`);

      const spent = parsedMs === null && isOpenBotBalanceDiagnostic(rewrittenMsg);
      assert.equal(spent, false, `trial ${trial}: OpenBot spent became true`);

      if (mode === 2) {
        assert.ok(
          Math.abs(parsedMs - expectedMs) <= 60_000 || (expectedMs === MAX_RESET_DELAY_MS && parsedMs <= MAX_RESET_DELAY_MS),
          `trial ${trial} mode 2: parsed ${parsedMs} too far from ${expectedMs}`,
        );
      } else if (mode !== 5) {
        assert.equal(parsedMs, expectedMs, `trial ${trial} mode ${mode}: delay mismatch`);
      }

      if (((mode === 0 || mode === 1) && delaySeconds > 300) || (mode === 2 && delaySeconds > 360)) {
        assert.equal(isPiRetryable(`429: ${rewrittenMsg}`), false, `trial ${trial}: far quota stayed retryable`);
      }

      const secondPass = rewriteResponseBody(effectiveBody, ctx, baseNowMs);
      assert.equal(secondPass, undefined, `trial ${trial} mode ${mode}: rewrite was not idempotent`);

      const transientRateLimit = {
        error: {
          code: null,
          type: "rate_limit_error",
          message: `rate limit exceeded (reset after ${Math.min(delaySeconds, 120)}s)`,
        },
      };
      const transientOut = rewriteResponseBody(transientRateLimit, ctx, baseNowMs);
      assert.equal(transientOut, undefined, `trial ${trial}: short transient 429 should preserve bytes`);
      assert.equal(
        isPiRetryable(`429: ${transientRateLimit.error.message}`),
        true,
        `trial ${trial}: short transient 429 lost retryability`,
      );

      const status = nonQuotaStatuses[trial % nonQuotaStatuses.length];
      const plain = { error: { message: `plain error number ${trial}` } };
      assert.equal(onResponse(plain, { status, protocol }), undefined);
    }
  });
});
