import { rewriteResponseBody, rewriteStreamEvent } from "./src/rewrite.mjs";

export const events = ["error", "response.failed"];

export function onResponse(body, ctx) {
  return rewriteResponseBody(body, ctx);
}

export function onEvent(ev, ctx) {
  return rewriteStreamEvent(ev, ctx);
}
