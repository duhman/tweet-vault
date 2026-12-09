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
  allowedLogPaths?: ReadonlySet<string>;
  baseFetch?: FetchLike;
  onResponseHeaders?: (response: Response) => void;
  onBodyError?: (error: unknown, response: Response) => void;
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

const HTTP_STATUS_PATTERN = /\bhttp\s+([1-5]\d{2})\b/gi;
const TRANSIENT_HTTP_MESSAGE_PATTERN =
  /\bhttp\s+(408|429|50[234]|52[0-4])\b/i;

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

function extractAuthoritativeHttpStatus(item: unknown): number | null {
  if (typeof item !== "object" || item === null) return null;
  const value = (item as Record<string, unknown>).httpStatus;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return null;
}

function extractFallbackHttpStatus(item: unknown): number | null {
  if (typeof item !== "object" || item === null) return null;
  const value = (item as Record<string, unknown>).status;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return null;
}

export function isTransientNetworkError(error: unknown): boolean {
  const chain = extractErrorChain(error);

  for (const item of chain) {
    const authStatus = extractAuthoritativeHttpStatus(item);
    if (authStatus !== null) {
      return RETRYABLE_STATUS_CODES.has(authStatus);
    }
  }

  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeCode = (item as { code?: unknown }).code;
      if (typeof maybeCode === "string" && TRANSIENT_ERROR_CODES.has(maybeCode)) {
        return true;
      }
    }
  }

  for (const item of chain) {
    const fallbackStatus = extractFallbackHttpStatus(item);
    if (fallbackStatus !== null) {
      return RETRYABLE_STATUS_CODES.has(fallbackStatus);
    }
  }

  let sawRetryableHttpStatus = false;
  for (const item of chain) {
    const message = getErrorMessage(item);
    if (!message) continue;
    const lower = message.toLowerCase();
    if (
      PERMANENT_AUTH_SUBSTRINGS.some((substring) => lower.includes(substring))
    ) {
      return false;
    }

    for (const match of message.matchAll(HTTP_STATUS_PATTERN)) {
      const status = Number(match[1]);
      if (!RETRYABLE_STATUS_CODES.has(status)) {
        return false;
      }
      sawRetryableHttpStatus = true;
    }
  }

  if (sawRetryableHttpStatus) {
    return true;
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

function describeSafeTarget(
  input: string | URL | Request,
  allowedLogPaths: ReadonlySet<string> | undefined,
): string {
  const pathname = extractRawPathname(input);
  return allowedLogPaths?.has(pathname) ? pathname : "[path redacted]";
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
  const preferTokens = (headers.get("prefer") ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase());
  if (
    preferTokens.includes("resolution=merge-duplicates") ||
    preferTokens.includes("resolution=ignore-duplicates")
  ) {
    return true;
  }

  const pathname = extractRawPathname(input);
  return Boolean(safePostPaths?.has(pathname));
}

export function parseRetryAfterMs(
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

export function classifyErrorReason(error: unknown, timedOut = false): string {
  if (timedOut) return "request timeout";

  const chain = extractErrorChain(error);
  for (const item of chain) {
    const authStatus = extractAuthoritativeHttpStatus(item);
    if (authStatus !== null) {
      return `HTTP ${authStatus}`;
    }
  }

  for (const item of chain) {
    if (typeof item === "object" && item !== null) {
      const maybeCode = (item as { code?: unknown }).code;
      if (typeof maybeCode === "string" && TRANSIENT_ERROR_CODES.has(maybeCode)) {
        return maybeCode;
      }
    }
  }

  for (const item of chain) {
    const fallbackStatus = extractFallbackHttpStatus(item);
    if (fallbackStatus !== null) {
      return `HTTP ${fallbackStatus}`;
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
    if (lower.includes("econnreset") || lower.includes("connection reset")) {
      return "ECONNRESET";
    }
    if (
      lower.includes("socket connection was closed") ||
      lower.includes("connection closed")
    ) {
      return "socket closed";
    }
    if (lower.includes("enotfound")) return "ENOTFOUND";
    if (lower.includes("eai_again")) return "EAI_AGAIN";
    if (lower.includes("etimedout")) return "ETIMEDOUT";
    if (lower.includes("econnrefused")) return "ECONNREFUSED";
    if (lower.includes("epipe")) return "EPIPE";
    if (lower.includes("enetunreach")) return "ENETUNREACH";
    if (lower.includes("ehostunreach")) return "EHOSTUNREACH";
    if (lower.includes("econnaborted")) return "ECONNABORTED";
    if (lower.includes("timed out") || lower.includes("timeout")) {
      return "timeout";
    }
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

function resolveCallerSignal(
  input: string | URL | Request,
  init?: RequestInit,
): AbortSignal | undefined {
  if (init !== undefined && "signal" in init && init.signal !== undefined) {
    return init.signal ?? undefined;
  }
  if (input instanceof Request) {
    return input.signal ?? undefined;
  }
  return undefined;
}

async function sleepWithAbort(
  delayMs: number,
  callerSignal: AbortSignal | undefined,
  customSleep: ((ms: number) => Promise<void>) | undefined,
): Promise<void> {
  if (callerSignal?.aborted) {
    throw abortErrorFromSignal(callerSignal);
  }
  if (delayMs <= 0) return;
  if (!callerSignal) {
    await (customSleep ?? defaultSleep)(delayMs);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timerId !== undefined) clearTimeout(timerId);
      callerSignal.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () =>
      finish(() => reject(abortErrorFromSignal(callerSignal)));
    callerSignal.addEventListener("abort", onAbort, { once: true });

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
  onError?: (error: unknown) => void,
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
        finish();
        void reader.cancel(reason).catch(() => undefined);
        onError?.(reason);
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
        finish();
        void reader.cancel(error).catch(() => undefined);
        onError?.(error);
        controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      void reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function readResponseBodyWithSignal(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      if (signal.aborted) {
        const reason = abortErrorFromSignal(signal);
        void reader.cancel(reason).catch(() => undefined);
        throw reason;
      }

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortErrorFromSignal(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const readPromise = reader.read();
      readPromise.catch(() => undefined);

      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await Promise.race([readPromise, abortPromise]);
      } catch (error) {
        void reader.cancel(error).catch(() => undefined);
        throw error;
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }

      if (result.done) {
        break;
      }
      chunks.push(result.value);
      totalLength += result.value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released by cancellation or stream completion.
    }
  }

  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function isPostgrestSwallowed404Body(bytes: Uint8Array): boolean {
  const text = new TextDecoder().decode(bytes);
  if (text === "") {
    return true;
  }
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    return false;
  }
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
  const allowedLogPaths = options.allowedLogPaths;
  const baseFetch =
    options.baseFetch ??
    ((input, init) => fetch(input as Parameters<typeof fetch>[0], init));
  const onResponseHeaders = options.onResponseHeaders;
  const onBodyError = options.onBodyError;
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
    const safeTarget = describeSafeTarget(input, allowedLogPaths);
    const callerSignal = resolveCallerSignal(input, init);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const shouldForceFreshSocket = attempt > 1 || !idempotent;
      const baseAttemptInit = shouldForceFreshSocket
        ? withConnectionClose(input, init)
        : init;

      const controller = new AbortController();
      let timedOut = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let onCallerAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        if (callerSignal && onCallerAbort) {
          callerSignal.removeEventListener("abort", onCallerAbort);
          onCallerAbort = undefined;
        }
      };

      if (callerSignal?.aborted) {
        controller.abort(abortErrorFromSignal(callerSignal));
      } else {
        if (timeoutMs > 0) {
          timeoutId = setTimeout(() => {
            timedOut = true;
            timeoutId = undefined;
            if (callerSignal && onCallerAbort) {
              callerSignal.removeEventListener("abort", onCallerAbort);
              onCallerAbort = undefined;
            }
            controller.abort(
              new DOMException("Request timed out", "TimeoutError"),
            );
          }, timeoutMs);
        }

        if (callerSignal) {
          onCallerAbort = () => {
            cleanup();
            controller.abort(abortErrorFromSignal(callerSignal));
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
        cleanup();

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
          `  ⚠️  ${label}: ${method} ${safeTarget} failed (${classifyErrorReason(error, timedOut)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleepWithAbort(delayMs, callerSignal, customSleep);
        continue;
      }

      onResponseHeaders?.(response);

      if (
        attempt < maxAttempts &&
        RETRYABLE_STATUS_CODES.has(response.status) &&
        !callerSignal?.aborted
      ) {
        const delayMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          baseDelayMs * 2 ** (attempt - 1),
        );
        void response.body?.cancel().catch(() => undefined);
        cleanup();
        logger(
          `  ⚠️  ${label}: ${method} ${safeTarget} returned HTTP ${response.status}, retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
        );
        await sleepWithAbort(delayMs, callerSignal, customSleep);
        continue;
      }

      if (response.status === 404 && response.body === null) {
        cleanup();
        return new Response(JSON.stringify({ message: "HTTP 404" }), {
          status: 404,
          statusText: response.statusText,
          headers: { "content-type": "application/json" },
        });
      }

      if (
        response.body === null ||
        NULL_BODY_STATUS_CODES.has(response.status)
      ) {
        cleanup();
        return response;
      }

      const isNonRetryableErrorResponse =
        response.status >= 400 && !RETRYABLE_STATUS_CODES.has(response.status);
      if (isNonRetryableErrorResponse) {
        let buffered: Uint8Array<ArrayBuffer>;
        try {
          buffered = await readResponseBodyWithSignal(
            response.body,
            controller.signal,
          );
        } catch (error) {
          cleanup();

          if (callerSignal?.aborted) {
            throw error;
          }

          return new Response(
            JSON.stringify({
              message: `HTTP ${response.status} (${classifyErrorReason(error, timedOut)})`,
            }),
            {
              status: response.status,
              statusText: response.statusText,
              headers: { "content-type": "application/json" },
            },
          );
        }

        cleanup();
        if (response.status === 404 && isPostgrestSwallowed404Body(buffered)) {
          return new Response(JSON.stringify({ message: "HTTP 404" }), {
            status: 404,
            statusText: response.statusText,
            headers: { "content-type": "application/json" },
          });
        }
        const bufferedHeaders = new Headers(response.headers);
        bufferedHeaders.delete("content-encoding");
        bufferedHeaders.delete("content-length");
        return new Response(buffered, {
          status: response.status,
          statusText: response.statusText,
          headers: bufferedHeaders,
        });
      }

      if (attempt < maxAttempts && response.status < 400) {
        let buffered: Uint8Array<ArrayBuffer>;
        try {
          buffered = await readResponseBodyWithSignal(
            response.body,
            controller.signal,
          );
        } catch (error) {
          cleanup();

          if (callerSignal?.aborted) {
            throw error;
          }

          const shouldRetry = timedOut || isTransientNetworkError(error);
          if (!shouldRetry) {
            throw error;
          }

          const delayMs = baseDelayMs * 2 ** (attempt - 1);
          logger(
            `  ⚠️  ${label}: ${method} ${safeTarget} failed (${classifyErrorReason(error, timedOut)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
          );
          await sleepWithAbort(delayMs, callerSignal, customSleep);
          continue;
        }

        cleanup();
        const bufferedHeaders = new Headers(response.headers);
        bufferedHeaders.delete("content-encoding");
        bufferedHeaders.delete("content-length");
        return new Response(buffered, {
          status: response.status,
          statusText: response.statusText,
          headers: bufferedHeaders,
        });
      }

      (timeoutId as { unref?: () => void } | undefined)?.unref?.();

      const wrappedBody = wrapResponseWithBodyLifecycle(
        response.body,
        controller.signal,
        cleanup,
        onBodyError ? (error) => onBodyError(error, response) : undefined,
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

      const rawRetryAfter =
        typeof error === "object" && error !== null
          ? (error as { retryAfterMs?: unknown }).retryAfterMs
          : undefined;
      const retryAfterMs =
        typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(rawRetryAfter)))
          : undefined;
      const delayMs = retryAfterMs ?? baseDelayMs * 2 ** (attempt - 1);
      logger(
        `  ⚠️  ${label}: transient failure (${classifyErrorReason(error, false)}), retrying (${attempt + 1}/${maxAttempts}) in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(`${label}: exhausted ${maxAttempts} attempts`);
}
