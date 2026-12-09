export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_BASE_DELAY_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 15_000;

export const RETRYABLE_STATUS_CODES = new Set([
  408, 429, 502, 503, 504, 520, 521, 522, 523, 524,
]);

const IDEMPOTENT_METHODS = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
  "PATCH",
]);

const NULL_BODY_STATUS_CODES = new Set([204, 205, 304]);

const SAFE_LOG_PATH_PATTERN = /^\/rest\/v1\/(?:rpc\/)?[a-zA-Z0-9_]+$/;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ResilientFetchOptions {
  label?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  safePostPaths?: ReadonlySet<string>;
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
  /\bhttp\s+(408|429|50[234]|52[0-4])\b/i;

const NON_RETRYABLE_HTTP_MESSAGE_PATTERN =
  /\bhttp\s+(?:400|401|402|403|404|405|409|410|422|500)\b/i;

const PERMANENT_AUTH_SUBSTRINGS = [
  "could not authenticate with twitter",
  "both authtoken and ct0 cookies are required",
];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultLogger(message: string): void {
  console.warn(message);
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted", "AbortError");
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

function getErrorMessage(item: unknown): string {
  if (item instanceof Error) return item.message;
  if (typeof item === "string") return item;
  if (
    typeof item === "object" &&
    item !== null &&
    "message" in item &&
    typeof (item as { message?: unknown }).message === "string"
  ) {
    return (item as { message: string }).message;
  }
  return "";
}

export function isTransientNetworkError(error: unknown): boolean {
  const chain = extractErrorChain(error);

  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeCode = (item as { code?: unknown }).code;
      if (typeof maybeCode === "string" && TRANSIENT_ERROR_CODES.has(maybeCode)) {
        return true;
      }
    }
  }

  for (const item of chain) {
    const message = getErrorMessage(item);
    if (!message) continue;
    const lower = message.toLowerCase();
    if (
      NON_RETRYABLE_HTTP_MESSAGE_PATTERN.test(message) ||
      PERMANENT_AUTH_SUBSTRINGS.some((substring) => lower.includes(substring))
    ) {
      return false;
    }
  }

  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeName = (item as { name?: unknown }).name;
      if (maybeName === "TimeoutError" || maybeName === "AbortError") {
        return true;
      }
    }

    const message = getErrorMessage(item);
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

function extractRawPathname(input: string | URL | Request): string {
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

function describeSafeTarget(input: string | URL | Request): string {
  const pathname = extractRawPathname(input);
  return SAFE_LOG_PATH_PATTERN.test(pathname) ? pathname : "[path redacted]";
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

function isIdempotentRequest(
  input: string | URL | Request,
  init: RequestInit | undefined,
  safePostPaths: ReadonlySet<string> | undefined,
): boolean {
  const method = extractMethod(input, init);
  if (IDEMPOTENT_METHODS.has(method)) {
    return true;
  }

  if (method !== "POST") {
    return false;
  }

  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const prefer = headers.get("prefer")?.toLowerCase() ?? "";
  if (
    prefer.includes("resolution=merge-duplicates") ||
    prefer.includes("resolution=ignore-duplicates")
  ) {
    return true;
  }

  const pathname = extractRawPathname(input);
  return Boolean(safePostPaths?.has(pathname));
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

function classifyErrorReason(error: unknown, timedOut: boolean): string {
  if (timedOut) return "request timeout";

  const chain = extractErrorChain(error);
  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeCode = (item as { code?: unknown }).code;
      if (typeof maybeCode === "string" && TRANSIENT_ERROR_CODES.has(maybeCode)) {
        return maybeCode;
      }
    }
  }

  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeName = (item as { name?: unknown }).name;
      if (maybeName === "TimeoutError") return "timeout";
      if (maybeName === "AbortError") return "aborted";
    }
  }

  for (const item of chain) {
    const message = getErrorMessage(item);
    if (!message) continue;
    const httpMatch = TRANSIENT_HTTP_MESSAGE_PATTERN.exec(message);
    if (httpMatch) return `HTTP ${httpMatch[1]}`;

    const lower = message.toLowerCase();
    if (lower.includes("socket connection was closed") || lower.includes("connection closed")) {
      return "socket closed";
    }
    if (lower.includes("econnreset") || lower.includes("connection reset")) {
      return "ECONNRESET";
    }
    if (lower.includes("enotfound")) return "ENOTFOUND";
    if (lower.includes("eai_again")) return "EAI_AGAIN";
    if (lower.includes("etimedout")) return "ETIMEDOUT";
    if (lower.includes("econnrefused")) return "ECONNREFUSED";
    if (lower.includes("epipe")) return "EPIPE";
    if (lower.includes("enetunreach")) return "ENETUNREACH";
    if (lower.includes("ehostunreach")) return "EHOSTUNREACH";
    if (lower.includes("econnaborted")) return "ECONNABORTED";
    if (lower.includes("timed out") || lower.includes("timeout")) return "timeout";
    if (lower.includes("the operation was aborted")) return "aborted";
    if (
      lower.includes("fetch failed") ||
      lower.includes("network error") ||
      lower.includes("failed to fetch") ||
      lower.includes("unable to connect")
    ) {
      return "network error";
    }
  }

  return "transient error";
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

function resolveCallerSignals(
  input: string | URL | Request,
  init?: RequestInit,
): AbortSignal[] {
  const signals: AbortSignal[] = [];
  if (input instanceof Request && input.signal) {
    signals.push(input.signal);
  }
  if (init?.signal && !signals.includes(init.signal)) {
    signals.push(init.signal);
  }
  return signals;
}

async function sleepWithAbort(
  delayMs: number,
  callerSignals: AbortSignal[],
  customSleep: ((ms: number) => Promise<void>) | undefined,
): Promise<void> {
  const preAborted = callerSignals.find((signal) => signal.aborted);
  if (preAborted) {
    throw abortErrorFromSignal(preAborted);
  }
  if (delayMs <= 0) return;
  if (callerSignals.length === 0) {
    await (customSleep ?? defaultSleep)(delayMs);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const cleanups: Array<() => void> = [];

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timerId !== undefined) clearTimeout(timerId);
      for (const cleanup of cleanups) cleanup();
      fn();
    };

    for (const signal of callerSignals) {
      const onAbort = () => finish(() => reject(abortErrorFromSignal(signal)));
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }

    if (customSleep) {
      customSleep(delayMs).then(
        () => finish(resolve),
        (err) => finish(() => reject(err)),
      );
    } else {
      timerId = setTimeout(() => finish(resolve), delayMs);
    }
  });
}

function wrapResponseWithBodyLifecycle(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  cleanup: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let cleaned = false;

  const finish = () => {
    if (cleaned) return;
    cleaned = true;
    cleanup();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        const reason = abortErrorFromSignal(signal);
        await reader.cancel(reason).catch(() => undefined);
        finish();
        controller.error(reason);
        return;
      }

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortErrorFromSignal(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const readPromise = reader.read();
      readPromise.catch(() => undefined);

      try {
        const result = await Promise.race([readPromise, abortPromise]);
        if (onAbort) signal.removeEventListener("abort", onAbort);
        if (result.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (error) {
        if (onAbort) signal.removeEventListener("abort", onAbort);
        await reader.cancel(error).catch(() => undefined);
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason).catch(() => undefined);
      } finally {
        finish();
      }
    },
  });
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
  const safePostPaths = options.safePostPaths;
  const baseFetch =
    options.baseFetch ??
    ((input, init) => fetch(input as Parameters<typeof fetch>[0], init));
  const customSleep = options.sleep;
  const logger = options.logger ?? defaultLogger;

  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const idempotent = isIdempotentRequest(input, init, safePostPaths);
    const maxAttempts =
      !idempotent || isNonReplayableBody(input, init)
        ? 1
        : configuredMaxAttempts;
    const method = extractMethod(input, init);
    const safeTarget = describeSafeTarget(input);
    const callerSignals = resolveCallerSignals(input, init);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const shouldForceFreshSocket = attempt > 1 || !idempotent;
      const baseAttemptInit = shouldForceFreshSocket
        ? withConnectionClose(input, init)
        : init;

      const controller = new AbortController();
      let timedOut = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const listenerCleanups: Array<() => void> = [];

      const cleanup = () => {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        while (listenerCleanups.length > 0) {
          const remove = listenerCleanups.pop();
          remove?.();
        }
      };

      const preAborted = callerSignals.find((signal) => signal.aborted);
      if (preAborted) {
        controller.abort(abortErrorFromSignal(preAborted));
      } else {
        if (timeoutMs > 0) {
          timeoutId = setTimeout(() => {
            timedOut = true;
            timeoutId = undefined;
            while (listenerCleanups.length > 0) {
              const remove = listenerCleanups.pop();
              remove?.();
            }
            controller.abort(
              new DOMException("Request timed out", "TimeoutError"),
            );
          }, timeoutMs);
        }

        for (const signal of callerSignals) {
          const onCallerAbort = () => {
            cleanup();
            controller.abort(abortErrorFromSignal(signal));
          };
          signal.addEventListener("abort", onCallerAbort, { once: true });
          listenerCleanups.push(() =>
            signal.removeEventListener("abort", onCallerAbort),
          );
        }
      }

      let response: Response;
      try {
        response = await baseFetch(input, {
          ...baseAttemptInit,
          signal: controller.signal,
        });
      } catch (error) {
        cleanup();

        const abortedByCaller = callerSignals.find((signal) => signal.aborted);
        if (abortedByCaller) {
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
          `  ⚠️  ${label}: ${method} ${safeTarget} failed (${classifyErrorReason(error, timedOut)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleepWithAbort(delayMs, callerSignals, customSleep);
        continue;
      }

      const abortedByCaller = callerSignals.find((signal) => signal.aborted);
      if (
        attempt < maxAttempts &&
        RETRYABLE_STATUS_CODES.has(response.status) &&
        !abortedByCaller
      ) {
        const delayMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          baseDelayMs * 2 ** (attempt - 1),
        );
        await response.body?.cancel().catch(() => undefined);
        cleanup();
        logger(
          `  ⚠️  ${label}: ${method} ${safeTarget} returned HTTP ${response.status}, retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleepWithAbort(delayMs, callerSignals, customSleep);
        continue;
      }

      if (
        response.body === null ||
        NULL_BODY_STATUS_CODES.has(response.status)
      ) {
        cleanup();
        return response;
      }

      (timeoutId as { unref?: () => void } | undefined)?.unref?.();

      const wrappedBody = wrapResponseWithBodyLifecycle(
        response.body,
        controller.signal,
        cleanup,
      );

      return new Response(wrappedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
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
        `  ⚠️  ${label}: transient failure (${classifyErrorReason(error, false)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(`${label}: exhausted ${maxAttempts} attempts`);
}
