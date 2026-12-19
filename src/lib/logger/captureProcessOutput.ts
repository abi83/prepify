import { format } from "util"

import type { Logger } from "@/core/logger"

import { serializeError } from "./serialize"

const CONSOLE_LEVELS = { log: "info", info: "info", debug: "debug", warn: "warn", error: "error" } as const

/** Makes third-party `console.*` calls, Node warnings and uncaught errors structured entries (one per call, with severity) instead of per-line stderr text. */
export function captureProcessOutput(logger: Logger): void {
  for (const [ method, level ] of Object.entries(CONSOLE_LEVELS)) {
    console[method as keyof typeof CONSOLE_LEVELS] = (...args: unknown[]) => logger[level](format(...args))
  }
  // Catches output written straight to stderr (bypassing the patched `console`), e.g. Next's SSR errors; the logger writes to stdout, so no recursion.
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    logger.error(Buffer.from(chunk).toString().trimEnd())
    const callback = rest.find(arg => typeof arg === "function") as (() => void) | undefined
    callback?.()
    return true
  }) as typeof process.stderr.write
  // Drops Node's default stderr printer so warnings aren't logged twice.
  process.removeAllListeners("warning")
  process.on("warning", warning => logger.warn(warning.message, { error: serializeError(warning) }))
  process.on("unhandledRejection", reason => logger.error("Unhandled rejection", { error: serializeError(reason) }))
  process.on("uncaughtException", error => {
    logger.error("Uncaught exception", { error: serializeError(error) })
    process.exit(1)
  })
}
