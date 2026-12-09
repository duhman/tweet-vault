export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 15_000;

export const RETRYABLE_STATUS_CODES = new Set([
  408, 429, 502, 503, 504, 520, 521, 522, 523, 524,
]);

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ResilientFetchOptions {
  label?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  baseFetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  logger?: (message: string) => void;
}

export interface RetryOptions {
  label?: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: (message: string) => void;
  isRetryable?: (error: unknown) => boolean;
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "FailedToOpenSocket",
  "ConnectionRefused",
]);

const TRANSIENT_MESSAGE_SUBSTRINGS = [
  "socket connection was closed",
  "econnreset",
  "etimedout",
  "enotfound",
  "eai_again",
  "econnrefused",
  "epipe",
  "enetunreach",
  "ehostunreach",
  "econnaborted",
  "fetch failed",
  "network error",
  "failed to fetch",
  "unable to connect",
  "connection reset",
  "connection closed",
  "the operation timed out",
  "request timed out",
  "the operation was aborted",
  "timed out",
];

const TRANSIENT_HTTP_MESSAGE_PATTERN =
  /\bhttp\s+(?:408|429|50[234]|52[0-4])\b/i;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultLogger(message: string): void {
  console.warn(message);
}

function extractErrorChain(error: unknown, maxDepth = 5): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current != null && chain.length < maxDepth && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }

  return chain;
}

export function isTransientNetworkError(error: unknown): boolean {
  for (const item of extractErrorChain(error)) {
    if (typeof item === "object" && item !== null) {
      const maybeCode = (item as { code?: unknown }).code;
      if (typeof maybeCode === "string" && TRANSIENT_ERROR_CODES.has(maybeCode)) {
        return true;
      }

      const maybeName = (item as { name?: unknown }).name;
      if (maybeName === "TimeoutError" || maybeName === "AbortError") {
        return true;
      }
    }

    const message =
      item instanceof Error
        ? item.message
        : typeof item === "string"
          ? item
          : typeof item === "object" &&
              item !== null &&
              "message" in item &&
              typeof (item as { message?: unknown }).message === "string"
            ? (item as { message: string }).message
            : "";

    if (!message) continue;

    const lower = message.toLowerCase();
    if (
      TRANSIENT_MESSAGE_SUBSTRINGS.some((substring) => lower.includes(substring))
    ) {
      return true;
    }

    if (TRANSIENT_HTTP_MESSAGE_PATTERN.test(message)) {
      return true;
    }
  }

  return false;
}

function redactUrlPathname(input: string | URL | Request): string {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return parsed.pathname || "/";
  } catch {
    return rawUrl.split(/[?#]/)[0] || "/";
  }
}

function extractMethod(
  input: string | URL | Request,
  init?: RequestInit,
): string {
  if (init?.method) return init.method.toUpperCase();
  if (input instanceof Request && input.method) {
    return input.method.toUpperCase();
  }
  return "GET";
}

function isNonReplayableBody(
  input: string | URL | Request,
  init?: RequestInit,
): boolean {
  if (init?.body instanceof ReadableStream) return true;
  if (input instanceof Request && input.body !== null) return true;
  return false;
}

function parseRetryAfterMs(
  headerValue: string | null,
  fallbackMs: number,
): number {
  if (!headerValue) return fallbackMs;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = Math.max(0, timestamp - Date.now());
    return Math.min(MAX_RETRY_AFTER_MS, delta);
  }
  return fallbackMs;
}

function formatShortError(error: unknown, timedOut: boolean): string {
  if (timedOut) return "request timeout";
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const raw =
      typeof code === "string" && code.length > 0
        ? `${code}: ${error.message}`
        : error.message || error.name;
    const sanitized = raw
      .replace(/https?:\/\/[^\s?#]+\?[^\s]*/gi, "[url]")
      .split("\n")[0]
      .trim();
    return sanitized.slice(0, 140) || error.name;
  }
  return String(error).split("\n")[0].slice(0, 140);
}

function withConnectionClose(
  input: string | URL | Request,
  init?: RequestInit,
): RequestInit {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("connection", "close");
  return {
    ...init,
    headers,
  };
}

export function createResilientFetch(
  options: ResilientFetchOptions = {},
): FetchLike {
  const label = options.label ?? "fetch";
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const configuredMaxAttempts = Math.max(
    1,
    options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  );
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const baseFetch =
    options.baseFetch ??
    ((input, init) => fetch(input as Parameters<typeof fetch>[0], init));
  const sleep = options.sleep ?? defaultSleep;
  const logger = options.logger ?? defaultLogger;

  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const maxAttempts = isNonReplayableBody(input, init)
      ? 1
      : configuredMaxAttempts;
    const method = extractMethod(input, init);
    const safePathname = redactUrlPathname(input);
    const callerSignal = init?.signal;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const baseAttemptInit =
        attempt > 1 ? withConnectionClose(input, init) : init;

      const controller = new AbortController();
      let timedOut = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let onCallerAbort: (() => void) | undefined;

      if (callerSignal?.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        if (timeoutMs > 0) {
          timeoutId = setTimeout(() => {
            timedOut = true;
            controller.abort(
              new DOMException("Request timed out", "TimeoutError"),
            );
          }, timeoutMs);
        }
        if (callerSignal) {
          onCallerAbort = () => {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            controller.abort(callerSignal.reason);
          };
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }

      let response: Response;
      try {
        response = await baseFetch(input, {
          ...baseAttemptInit,
          signal: controller.signal,
        });
      } catch (error) {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (callerSignal && onCallerAbort) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }

        if (callerSignal?.aborted) {
          throw error;
        }

        const shouldRetry =
          attempt < maxAttempts &&
          (timedOut || isTransientNetworkError(error));
        if (!shouldRetry) {
          throw error;
        }

        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        logger(
          `  ⚠️  ${label}: ${method} ${safePathname} failed (${formatShortError(error, timedOut)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleep(delayMs);
        continue;
      }

      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }

      if (
        attempt < maxAttempts &&
        RETRYABLE_STATUS_CODES.has(response.status) &&
        !callerSignal?.aborted
      ) {
        const delayMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          baseDelayMs * 2 ** (attempt - 1),
        );
        await response.body?.cancel().catch(() => undefined);
        logger(
          `  ⚠️  ${label}: ${method} ${safePathname} returned HTTP ${response.status}, retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleep(delayMs);
        continue;
      }

      return response;
    }

    throw new Error(`${label}: exhausted ${maxAttempts} attempts`);
  };
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const label = options.label ?? "operation";
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const sleep = options.sleep ?? defaultSleep;
  const logger = options.logger ?? defaultLogger;
  const isRetryable = options.isRetryable ?? isTransientNetworkError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryable(error)) {
        throw error;
      }

      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      logger(
        `  ⚠️  ${label}: transient failure (${formatShortError(error, false)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(`${label}: exhausted ${maxAttempts} attempts`);
}
