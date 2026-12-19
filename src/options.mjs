export const DEFAULT_MAX_RESET_DELAY_SECONDS = 6 * 60 * 60;
export const MAX_CONFIGURABLE_DELAY_SECONDS = 90 * 24 * 60 * 60;

const SECOND_MS = 1000;

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseOptions(raw) {
  if (raw == null) {
    return {
      maxResetDelayMs: DEFAULT_MAX_RESET_DELAY_SECONDS * SECOND_MS,
    };
  }
  if (!isPlainObject(raw)) return null;

  const maxResetDelaySeconds = Object.hasOwn(raw, "maxResetDelaySeconds")
    ? raw.maxResetDelaySeconds
    : DEFAULT_MAX_RESET_DELAY_SECONDS;
  if (
    typeof maxResetDelaySeconds !== "number" ||
    !Number.isFinite(maxResetDelaySeconds) ||
    maxResetDelaySeconds < 1 ||
    maxResetDelaySeconds > MAX_CONFIGURABLE_DELAY_SECONDS
  ) {
    return null;
  }

  return {
    maxResetDelayMs: maxResetDelaySeconds * SECOND_MS,
  };
}
