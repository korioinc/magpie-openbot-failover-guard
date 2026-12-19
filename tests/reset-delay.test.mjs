import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOptions } from "../src/options.mjs";
import {
  MAX_RESET_DELAY_MS,
  clampResetDelayMs,
  formatResetDuration,
  isOpenBotBalanceDiagnostic,
  parseOpenBotResetDelayMs,
  resolveResetDelay,
} from "../src/reset-delay.mjs";
import { rewriteErrorMessage } from "../src/rewrite.mjs";

const BASE_NOW_MS = Date.parse("2026-12-19T08:00:00Z");
const DEFAULT_OPTIONS = parseOptions(undefined);

const NON_RETRYABLE_PATTERN =
  /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])/i;

const RETRYABLE_PATTERN =
  /overloaded|rate.?limit|too many requests|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|server.?error|internal.?error|upstream.?request.?failed|retry delay|ResourceExhausted/i;

function isPiRetryable(message) {
  if (NON_RETRYABLE_PATTERN.test(message)) return false;
  return RETRYABLE_PATTERN.test(message);
}

function isOpenBotSpent(message, nowMs) {
  return parseOpenBotResetDelayMs(message, nowMs) === null && isOpenBotBalanceDiagnostic(message);
}

function rewrite(input) {
  return rewriteErrorMessage({
    options: DEFAULT_OPTIONS,
    nowMs: BASE_NOW_MS,
    ...input,
  });
}

describe("formatResetDuration and clampResetDelayMs", () => {
  it("formats durations cleanly and caps values above 6h", () => {
    assert.equal(formatResetDuration(1), "1s");
    assert.equal(formatResetDuration(30_000), "30s");
    assert.equal(formatResetDuration(45 * 60_000), "45m");
    assert.equal(formatResetDuration(2 * 3_600_000 + 15 * 60_000), "2h 15m");
    assert.equal(formatResetDuration(2 * 3_600_000 + 15 * 60_000 + 30_000), "2h 15m 30s");
    assert.equal(formatResetDuration(MAX_RESET_DELAY_MS), "6h");
    assert.equal(formatResetDuration(2 * 86_400_000 + 15 * 3_600_000), "2d 15h");
    assert.equal(clampResetDelayMs(500), 1_000);
    assert.equal(clampResetDelayMs(1_001), 2_000);
    assert.equal(clampResetDelayMs(226_800_000), MAX_RESET_DELAY_MS);
  });
});

describe("Firefly Hit #1 and Hit #2 resolution", () => {
  it("normalizes live Codex Pooler Hit #1 429 and suppresses client retries", () => {
    const errorObject = {
      type: "usage_limit_reached",
      code: "quota_exhausted",
      message:
        "codex-pooler-hermes: upstream quota is exhausted until its reset time (HTTP 429, quota_exhausted, request id GPIfjKSZmRCFgIIArWIB)",
      param: "model",
      resets_in_seconds: 360162,
      resets_at: 1797894052,
    };
    const rewritten = rewrite({
      errorMessage: errorObject.message,
      status: 429,
      errorObject,
    });
    assert.equal(rewritten, `${errorObject.message} (quota exceeded; resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, BASE_NOW_MS), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(rewritten, BASE_NOW_MS), false);
    assert.equal(isPiRetryable(`429: ${rewritten}`), false);
  });

  it("normalizes cached Magpie quotaHeld Hit #2 over and under 6h", () => {
    const msg =
      "codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)";
    assert.equal(isOpenBotSpent(msg, BASE_NOW_MS), true);

    const overCap = rewrite({
      errorMessage: msg,
      status: 429,
      errorObject: { code: null, type: "rate_limit_error", message: msg },
    });
    assert.equal(overCap, `${msg} (quota exceeded; resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(overCap, BASE_NOW_MS), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(overCap, BASE_NOW_MS), false);
    assert.equal(isPiRetryable(`429: ${overCap}`), false);

    const underCapNow = Date.parse("2026-12-21T20:15:00Z");
    const underCap = rewrite({
      errorMessage: msg,
      status: 429,
      errorObject: { code: null, type: "rate_limit_error", message: msg },
      nowMs: underCapNow,
    });
    assert.equal(underCap, `${msg} (quota exceeded; resets in 2h 45m)`);
    assert.equal(parseOpenBotResetDelayMs(underCap, underCapNow), (2 * 60 + 45) * 60_000);
    assert.equal(isPiRetryable(`429: ${underCap}`), false);
  });

  it("does not duplicate quota exceeded when sibling code is insufficient_quota", () => {
    const msg =
      "codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)";
    const rewritten = rewrite({
      errorMessage: msg,
      status: 429,
      errorObject: { code: "insufficient_quota", type: "rate_limit_error", message: msg },
    });
    assert.equal(rewritten, `${msg} (resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, BASE_NOW_MS), MAX_RESET_DELAY_MS);
  });

  it("reads resets_at seconds, milliseconds, and ISO strings from structured objects", () => {
    const secTarget = Math.floor((BASE_NOW_MS + 7_200_000) / 1000);
    assert.equal(
      rewrite({
        errorMessage: "quota exhausted",
        status: 429,
        errorObject: { code: "quota_exhausted", resets_at: secTarget },
      }),
      "quota exhausted (quota exceeded; resets in 2h)",
    );

    const msTarget = BASE_NOW_MS + 5_400_000;
    assert.equal(
      rewrite({
        errorMessage: "quota exhausted",
        status: 429,
        errorObject: { code: "quota_exhausted", resets_at: msTarget },
      }),
      "quota exhausted (quota exceeded; resets in 1h 30m)",
    );

    const isoTarget = new Date(BASE_NOW_MS + 3_600_000).toISOString();
    assert.equal(
      rewrite({
        errorMessage: "quota exhausted",
        status: 429,
        rootObject: { resets_at: isoTarget },
        errorObject: { code: "quota_exhausted" },
      }),
      "quota exhausted (quota exceeded; resets in 1h)",
    );
  });

  it("prefers resets_in_seconds over resets_at", () => {
    const extracted = resolveResetDelay({
      errorMessage: "quota exhausted",
      errorObject: {
        resets_in_seconds: 5400,
        resets_at: Math.floor((BASE_NOW_MS + 7200_000) / 1000),
      },
      nowMs: BASE_NOW_MS,
    });
    assert.deepEqual(extracted, { delayMs: 5_400_000, source: "structured-body" });
  });
});

describe("heldClock truncated-minute, calendar, timezone, and multi-account cases", () => {
  it("handles same-minute truncated-second heldClock as remaining seconds instead of past", () => {
    const nowMs = Date.parse("2026-12-19T12:00:10Z");
    const msg = "quota hit (out of its allowance: not asked again before 12:00 UTC+0)";
    assert.deepEqual(resolveResetDelay({ errorMessage: msg, nowMs }), {
      delayMs: 50_000,
      source: "held-clock",
    });
    const rewritten = rewrite({ errorMessage: msg, status: 429, nowMs });
    assert.equal(rewritten, `${msg} (resets in 50s)`);
    assert.equal(isPiRetryable(`429: ${rewritten}`), true);

    const exactStart = Date.parse("2026-12-19T12:00:00Z");
    assert.deepEqual(resolveResetDelay({ errorMessage: msg, nowMs: exactStart }), {
      delayMs: 60_000,
      source: "held-clock",
    });
  });

  it("rejects past heldClock values older than the current minute", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00Z");
    assert.equal(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before 11:30 UTC+0)",
        nowMs,
      }),
      null,
    );
    assert.equal(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before Dec 18 12:00 UTC+0)",
        nowMs,
      }),
      null,
    );
  });

  it("handles UTC+8 time-only, negative half-hour offsets, year rollover, leap years, and midnight rollover", () => {
    const utc8Now = Date.parse("2026-10-15T10:12:00Z");
    assert.deepEqual(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before 20:12 UTC+8)",
        nowMs: utc8Now,
      }),
      { delayMs: 2 * 3_600_000, source: "held-clock" },
    );

    const halfHourNow = Date.parse("2026-10-16T12:00:00Z");
    assert.deepEqual(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before Oct 16 09:00 UTC-5:30)",
        nowMs: halfHourNow,
      }),
      { delayMs: 2 * 3_600_000 + 30 * 60_000, source: "held-clock" },
    );

    const dec31Now = Date.parse("2026-12-31T22:00:00Z");
    const dec31Msg = "quota hit (out of its allowance: not asked again before Jan 2 01:00 UTC+0)";
    assert.equal(resolveResetDelay({ errorMessage: dec31Msg, nowMs: dec31Now })?.delayMs, 27 * 3_600_000);
    assert.equal(
      rewrite({ errorMessage: dec31Msg, status: 429, nowMs: dec31Now }),
      `${dec31Msg} (quota exceeded; resets in 6h)`,
    );

    const leapNow = Date.parse("2028-02-28T22:00:00Z");
    assert.equal(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before Feb 29 01:00 UTC+0)",
        nowMs: leapNow,
      })?.delayMs,
      3 * 3_600_000,
    );
    assert.equal(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before Feb 30 01:00 UTC+0)",
        nowMs: leapNow,
      }),
      null,
    );

    const midnightNow = Date.parse("2026-12-19T23:59:50Z");
    assert.equal(
      resolveResetDelay({
        errorMessage: "quota hit (out of its allowance: not asked again before 00:05 UTC+0)",
        nowMs: midnightNow,
      })?.delayMs,
      310_000,
    );
  });

  it("picks the soonest future reset across multiple accounts in Magpie cappedError", () => {
    const msg =
      'usage limit reached: every account that serves "gpt-5" is held — acct-a (a) is at 100%, until Dec 21 23:00 UTC+0; acct-b (b) is at 100%, until 10:15 UTC+0';
    assert.deepEqual(resolveResetDelay({ errorMessage: msg, nowMs: BASE_NOW_MS }), {
      delayMs: (2 * 60 + 15) * 60_000,
      source: "held-clock",
    });
    assert.equal(
      rewrite({ errorMessage: msg, status: 429 }),
      `${msg} (quota exceeded; resets in 2h 15m)`,
    );
  });
});

describe("Codex Desktop, Zhipu, Anthropic, Antigravity, Gemini, and Server retry text", () => {
  it("parses Codex Pooler Desktop 400 pool_usage_limit_message", () => {
    const msg =
      "The Pool's usage limit is reached. Try again on 2026-12-21 at 23:00 UTC (in about 2 days 15 h).";
    assert.equal(
      rewrite({ errorMessage: msg, status: 400, errorObject: { code: "invalid_prompt", message: msg } }),
      `${msg} (resets in 6h)`,
    );
  });

  it("parses Zhipu UTC+8 English and Chinese timestamps and respects numeric code 1308", () => {
    const zhipuNow = Date.parse("2026-10-15T10:12:00Z");
    const enMsg = "Usage limit reached for 5 hour. Your limit will reset at 2026-10-15 20:12";
    assert.equal(
      rewrite({ errorMessage: enMsg, status: 429, nowMs: zhipuNow }),
      `${enMsg} (quota exceeded; resets in 2h)`,
    );

    const zhMsg = "已达到 5 小时的使用上限。您的限额将在 2026-10-15 20:12 重置。";
    assert.equal(
      rewrite({ errorMessage: zhMsg, status: 429, errorObject: { code: 1308, message: zhMsg }, nowMs: zhipuNow }),
      `${zhMsg} (resets in 2h)`,
    );
  });

  it("parses Magpie Anthropic reset after hint and clamps Antigravity Resets in duration", () => {
    const resetAfterMsg = "usage limit reached (reset after 115h0m0s)";
    assert.equal(
      rewrite({ errorMessage: resetAfterMsg, status: 429 }),
      "usage limit reached (resets in 6h) (quota exceeded)",
    );

    const agyMsg =
      "agy bridge: Antigravity quota reached: Individual quota reached. Resets in 115h0m0s. (out of its allowance: not asked again before 18:20)";
    assert.equal(
      rewrite({ errorMessage: agyMsg, status: 429 }),
      "agy bridge: Antigravity quota reached: Individual quota reached. resets in 6h. (out of its allowance: not asked again before 18:20) (quota exceeded)",
    );
  });

  it("parses Gemini structured details[] and inline Google text fields", () => {
    const stamp = new Date(BASE_NOW_MS + 90 * 60_000).toISOString();
    assert.deepEqual(
      resolveResetDelay({
        errorMessage: "quota exceeded",
        errorObject: {
          status: "RESOURCE_EXHAUSTED",
          details: [
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "226800s" },
            { metadata: { quotaResetDelay: "1h30m" } },
            { metadata: { quotaResetTimeStamp: stamp } },
          ],
        },
        nowMs: BASE_NOW_MS,
      }),
      { delayMs: 90 * 60_000, source: "google-reset" },
    );

    const textMsg = "RESOURCE_EXHAUSTED [quotaResetDelay:2h30m]";
    assert.equal(
      rewrite({ errorMessage: textMsg, status: 429 }),
      `${textMsg} (resets in 2h 30m)`,
    );
  });

  it("reconciles Server requested retry delay text against heldClock", () => {
    const msg =
      "Server requested 60s retry delay (max: 60s). codex-pooler-hermes: upstream quota is exhausted (out of its allowance: not asked again before Dec 21 23:00 UTC+0)";
    assert.equal(resolveResetDelay({ errorMessage: msg, nowMs: BASE_NOW_MS })?.source, "held-clock");
    assert.equal(
      rewrite({ errorMessage: msg, status: 429 }),
      `${msg} (quota exceeded; resets in 6h)`,
    );

    const nearNow = Date.parse("2026-12-21T22:55:12Z");
    const nearMsg =
      "Server requested 288s retry delay (max: 60s). codex-pooler-hermes: upstream quota is exhausted (out of its allowance: not asked again before Dec 21 23:00 UTC+0)";
    assert.deepEqual(resolveResetDelay({ errorMessage: nearMsg, nowMs: nearNow }), {
      delayMs: 288_000,
      source: "retry-after",
    });
  });

  it("falls back to 6h when a balance diagnostic has no reset time", () => {
    const msg = "upstream quota exhausted";
    const rewritten = rewrite({ errorMessage: msg, status: 429 });
    assert.equal(rewritten, `${msg} (resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, BASE_NOW_MS), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(rewritten, BASE_NOW_MS), false);

    assert.equal(
      rewrite({ errorMessage: "upstream quota service unavailable", status: 500 }),
      "upstream quota service unavailable (resets in 6h)",
    );
    assert.equal(
      rewrite({ errorMessage: "Insufficient credits", status: 402 }),
      "Insufficient credits (resets in 6h)",
    );
  });
});

describe("safety isolation and preservation rules", () => {
  it("keeps short transient 429 rate limits retryable", () => {
    const msg = "rate limit exceeded";
    const rewritten = rewrite({
      errorMessage: `${msg} (out of its allowance: not asked again before 08:02 UTC+0)`,
      status: 429,
    });
    assert.equal(
      rewritten,
      `${msg} (out of its allowance: not asked again before 08:02 UTC+0) (resets in 2m)`,
    );
    assert.equal(isPiRetryable(`429: ${rewritten}`), true);
  });

  it("leaves 5xx restart/overload and non-quota 4xx errors unchanged", () => {
    const untouched = [
      { status: 500, errorMessage: "internal server error" },
      { status: 502, errorMessage: "bad gateway" },
      { status: 503, errorMessage: "service unavailable" },
      {
        status: 503,
        errorMessage: "codex-pooler-hermes: upstream request failed (HTTP 503, quota_exhausted, request id GPD_km6tDE6amC4Bco4B)",
      },
      {
        status: 529,
        errorMessage: "upstream request failed (overloaded: not asked again before 13:15 UTC+0)",
        errorObject: { type: "overloaded_error" },
      },
      { status: 400, errorMessage: "bad argument", errorObject: { code: "invalid_request" } },
      { status: 400, errorMessage: "context too long", errorObject: { code: "context_length_exceeded" } },
      { status: 401, errorMessage: "invalid api key" },
      { status: 403, errorMessage: "forbidden" },
      { status: 404, errorMessage: "model not found" },
    ];
    for (const tc of untouched) {
      assert.equal(rewrite(tc), tc.errorMessage);
    }
  });
});
