import {
  isPlainObject,
  parseOptions,
} from "./options.mjs";
import {
  RESET_DELAY_UNIT,
  clampResetDelayMs,
  formatResetDuration,
  isOpenBotBalanceDiagnostic,
  parseDurationTextMs,
  parseOpenBotNamedResetDelayMs,
  parseOpenBotResetDelayMs,
  resolveResetDelay,
} from "./reset-delay.mjs";

const FAR_QUOTA_THRESHOLD_MS = 5 * 60 * 1000;

const QUOTA_OR_RATE_LIMIT =
  /\b(?:rate[_ -]?limit(?:ed|ing|_error|_exceeded)?|too many requests|usage[_ -]?limit|quota[_ -]?exhausted|insufficient[_ -]?quota|resource[_ -]?exhausted|out of its allowance|usage cap reached|spend cap reached|budget reached|budget unknown)\b/iu;

const FAR_QUOTA_EXHAUSTION_TEXT =
  /\b(?:quota[_ -]?exhausted|usage[_ -]?limit[_ -]?reached|out of its allowance|usage[_ -]?cap[_ -]?reached|spend[_ -]?cap[_ -]?reached|budget[_ -]?reached|quota[_ -]?reached|limit[_ -]?exhausted)\b/iu;

const NON_RETRYABLE_LIMIT_MARKER =
  /\b(?:insufficient_quota|quota exceeded|out of budget|billing|GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded)\b|"code"\s*:\s*"?1308(?![0-9])/iu;

const RESET_DELAY_REPLACE = new RegExp(
  `\\bresets? (?:in|after) (\\d+(?:\\.\\d+)?\\s*${RESET_DELAY_UNIT}(?:(?:,?\\s*(?:and\\s+)?)\\d+(?:\\.\\d+)?\\s*${RESET_DELAY_UNIT})*)`,
  "giu",
);

const STREAM_RATE_LIMIT_MARKERS = new Set([
  "rate_limit_error",
  "usage_limit_reached",
  "rate_limit_exceeded",
  "quota_exhausted",
  "insufficient_quota",
  "resource_exhausted",
]);

const STREAM_OVERLOADED_MARKERS = new Set([
  "overloaded_error",
  "server_is_overloaded",
]);

const STREAM_SERVER_ERROR_MARKERS = new Set([
  "api_error",
  "server_error",
]);

function safeJsonStringify(value) {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function buildDiagnosticText(errorMessage, errorObject) {
  const parts = [errorMessage];
  if (isPlainObject(errorObject)) {
    for (const key of ["code", "type", "status"]) {
      const value = errorObject[key];
      if (typeof value === "string" && value.trim().length > 0) {
        parts.push(value);
      }
    }
  }
  return parts.join(" ");
}

function clampNamedResetDelays(errorMessage, maxResetDelayMs) {
  const replacement = `resets in ${formatResetDuration(maxResetDelayMs)}`;
  return errorMessage.replace(RESET_DELAY_REPLACE, (fullMatch, durationText) => {
    const parsedMs = parseDurationTextMs(durationText);
    return parsedMs > maxResetDelayMs ? replacement : fullMatch;
  });
}

function shouldSuppressClientRetry(
  diagnosticText,
  serializedError,
  status,
  rawDelayMs,
) {
  if (status !== 429) return false;
  if (rawDelayMs <= FAR_QUOTA_THRESHOLD_MS) return false;
  if (
    NON_RETRYABLE_LIMIT_MARKER.test(diagnosticText) ||
    NON_RETRYABLE_LIMIT_MARKER.test(serializedError)
  ) {
    return false;
  }
  return FAR_QUOTA_EXHAUSTION_TEXT.test(diagnosticText);
}

function formatNormalizedMessage(errorMessage, delayMs, maxResetDelayMs, suppressRetry) {
  const clampedMs = clampResetDelayMs(delayMs, maxResetDelayMs);
  const duration = formatResetDuration(clampedMs);
  const detail = suppressRetry ? `quota exceeded; resets in ${duration}` : `resets in ${duration}`;
  return `${errorMessage} (${detail})`;
}

export function rewriteErrorMessage({
  errorMessage,
  status,
  errorObject,
  rootObject,
  options,
  nowMs = Date.now(),
}) {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) {
    return errorMessage;
  }

  const diagnosticText = buildDiagnosticText(errorMessage, errorObject);
  const serializedError = safeJsonStringify(errorObject);
  const hasBalanceWord = isOpenBotBalanceDiagnostic(diagnosticText);
  if (status !== undefined && status >= 500 && !hasBalanceWord) {
    return errorMessage;
  }

  const isQuotaOrRateLimit = status === 429 || QUOTA_OR_RATE_LIMIT.test(diagnosticText);

  const existingNamedDelayMs = parseOpenBotNamedResetDelayMs(errorMessage);
  const existingOpenBotDelayMs = parseOpenBotResetDelayMs(errorMessage, nowMs);
  const extracted = resolveResetDelay({ errorMessage, errorObject, rootObject, nowMs });

  if (existingNamedDelayMs !== null) {
    const clampedMessage = clampNamedResetDelays(errorMessage, options.maxResetDelayMs);
    if (
      shouldSuppressClientRetry(
        diagnosticText,
        serializedError,
        status,
        existingNamedDelayMs,
      )
    ) {
      return `${clampedMessage} (quota exceeded)`;
    }
    return clampedMessage;
  }

  if (
    extracted !== null &&
    (isQuotaOrRateLimit ||
      hasBalanceWord ||
      (existingOpenBotDelayMs !== null && existingOpenBotDelayMs > options.maxResetDelayMs))
  ) {
    const suppressRetry = shouldSuppressClientRetry(
      diagnosticText,
      serializedError,
      status,
      extracted.delayMs,
    );
    return formatNormalizedMessage(
      errorMessage,
      extracted.delayMs,
      options.maxResetDelayMs,
      suppressRetry,
    );
  }

  if (hasBalanceWord && existingOpenBotDelayMs === null) {
    return formatNormalizedMessage(
      errorMessage,
      options.maxResetDelayMs,
      options.maxResetDelayMs,
      false,
    );
  }

  return errorMessage;
}

function inferStreamErrorStatus(target) {
  for (const key of ["status", "code"]) {
    const value = target[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
      return value;
    }
  }
  for (const key of ["type", "code", "status"]) {
    const value = target[key];
    if (typeof value !== "string") continue;
    const normalized = value.trim().toLowerCase();
    if (STREAM_RATE_LIMIT_MARKERS.has(normalized)) return 429;
    if (STREAM_OVERLOADED_MARKERS.has(normalized)) return 529;
    if (STREAM_SERVER_ERROR_MARKERS.has(normalized)) return 500;
  }
  return undefined;
}

export function rewriteResponseBody(body, ctx, nowMs = Date.now()) {
  if (!ctx || typeof ctx.status !== "number" || ctx.status < 400 || !isPlainObject(body)) {
    return undefined;
  }
  const options = parseOptions(ctx.options);
  if (!options) {
    return undefined;
  }

  let target;
  if (isPlainObject(body.error) && typeof body.error.message === "string") {
    target = body.error;
  } else if (typeof body.message === "string") {
    target = body;
  } else {
    return undefined;
  }

  const rewritten = rewriteErrorMessage({
    errorMessage: target.message,
    status: ctx.status,
    errorObject: target,
    rootObject: body,
    options,
    nowMs,
  });
  if (rewritten === target.message) return undefined;
  target.message = rewritten;
  return body;
}

export function rewriteStreamEvent(ev, ctx, nowMs = Date.now()) {
  if (!isPlainObject(ev)) return undefined;
  const options = parseOptions(ctx?.options);
  if (!options) {
    return undefined;
  }

  let target;
  let rootObject = ev;
  if (
    isPlainObject(ev.response) &&
    isPlainObject(ev.response.error) &&
    typeof ev.response.error.message === "string"
  ) {
    target = ev.response.error;
    rootObject = ev.response;
  } else if (isPlainObject(ev.error) && typeof ev.error.message === "string") {
    target = ev.error;
  } else if (ev.type === "error" && typeof ev.message === "string") {
    target = ev;
  } else {
    return undefined;
  }

  const status = inferStreamErrorStatus(target);
  const rewritten = rewriteErrorMessage({
    errorMessage: target.message,
    status,
    errorObject: target,
    rootObject,
    options,
    nowMs,
  });
  if (rewritten === target.message) return undefined;
  target.message = rewritten;
  return ev;
}
