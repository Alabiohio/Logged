import { Logged } from "../logger";
import { getBrowserContext } from "./context";
import { normalizeError } from "./normalize-error";
import { DuplicateFilter, generateErrorFingerprint } from "../utils/fingerprint";
import type { LogPayload } from "../types";

export function setupAutoCapture(logger: Logged): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const filter = new DuplicateFilter();

  const handleCapture = (error: unknown, fallbackMessage?: string) => {
    try {
      const normalized = normalizeError(error);
      const message = normalized.message || fallbackMessage || "Unknown error";
      const context = getBrowserContext();
      const fingerprint = generateErrorFingerprint(
        message,
        normalized.stack,
        context.pathname,
      );

      if (filter.shouldFilter(fingerprint)) return;

      const metadata: Record<string, unknown> = {};
      if (normalized.name) metadata.errorName = normalized.name;

      const payload: LogPayload = {
        level: "error",
        message,
        stack: normalized.stack,
        ...context,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      };
      logger.logEvent(payload);
    } catch (error) {
      if (logger.debugEnabled) {
        console.error("[Logged SDK] Error during auto capture:", error);
      }
    }
  };

  const onError = (event: ErrorEvent) => {
    handleCapture(event.error || event, event.message);
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    handleCapture(event.reason, "Unhandled Promise Rejection");
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);

  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}
