import { Logged } from "../logger";
import { getBrowserContext } from "./context";
import { DuplicateFilter, generateErrorFingerprint } from "../utils/fingerprint";
import { safeSerializeArgs } from "../utils/serialize";
import type { LogPayload, LogLevel } from "../types";

const CONSOLE_METHODS = ["log", "info", "warn", "error", "table"] as const;
type ConsoleMethod = typeof CONSOLE_METHODS[number];

const LEVEL_MAP: Record<ConsoleMethod, LogLevel> = {
  log: "log",
  info: "info",
  warn: "warn",
  error: "error",
  table: "info",
};

export function setupConsoleCapture(logger: Logged): () => void {
  if (typeof window === "undefined" || typeof console === "undefined") {
    return () => {};
  }

  const filter = new DuplicateFilter();
  const originalConsole: Record<ConsoleMethod, (...args: unknown[]) => void> = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    table: (console.table ?? console.log) as (...args: unknown[]) => void,
  };

  const handleCapture = (method: ConsoleMethod, args: unknown[]) => {
    try {
      if (args.length === 0) return;

      const firstArg = args[0];
      if (typeof firstArg === "string" && firstArg.startsWith("[Logged SDK]")) return;
      const serializedArgs = safeSerializeArgs(args);
      let message = "Console log";
      let stack: string | undefined;

      if (typeof firstArg === "string") {
        message = firstArg;
      } else if (firstArg instanceof Error) {
        message = firstArg.message;
        stack = firstArg.stack;
      } else if (method === "table") {
        message = "Console table";
      }

      const context = getBrowserContext();
      const level = LEVEL_MAP[method];
      const fingerprint = generateErrorFingerprint(
        `${level}:${message}`,
        stack,
        context.pathname,
      );
      if (filter.shouldFilter(fingerprint)) return;

      const metadata: Record<string, unknown> = {
        consoleArguments: serializedArgs,
      };
      if (method === "table") {
        const tableData = serializedArgs[0];
        if (tableData !== undefined) metadata.table = tableData;
        if (args[1] !== undefined) metadata.tableColumns = serializedArgs[1];
      }
      if (firstArg instanceof Error && firstArg.name) {
        metadata.errorName = firstArg.name;
      }

      const payload: LogPayload = {
        level,
        message,
        stack,
        ...context,
        metadata,
      };
      logger.logEvent(payload);
    } catch (error) {
      if (logger.debugEnabled) {
        originalConsole.error("[Logged SDK] Error capturing console event:", error);
      }
    }
  };

  CONSOLE_METHODS.forEach((method) => {
    console[method] = function (...args: unknown[]) {
      handleCapture(method, args);
      originalConsole[method].apply(console, args);
    };
  });

  return () => {
    CONSOLE_METHODS.forEach((method) => {
      console[method] = originalConsole[method];
    });
  };
}
