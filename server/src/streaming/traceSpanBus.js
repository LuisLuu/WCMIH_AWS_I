import { AsyncLocalStorage } from "node:async_hooks";

const traceSpanStorage = new AsyncLocalStorage();

export function withTraceSpanHandler(handler, fn) {
  return traceSpanStorage.run(handler, fn);
}

export function emitTraceSpan(span) {
  const handler = traceSpanStorage.getStore();
  if (typeof handler === "function") {
    try {
      handler(span);
    } catch {
      // Never interrupt model execution because of telemetry emission
    }
  }
}
