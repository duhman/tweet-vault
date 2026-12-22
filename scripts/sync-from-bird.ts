/**
 * Sync bookmarks and likes from Bird CLI to Tweet Vault.
 *
 * Usage:
 *   bun run scripts/sync-from-bird.ts
 *   bun run scripts/sync-from-bird.ts --check-coverage
 *   bun run scripts/sync-from-bird.ts --continuous
 *   bun run scripts/sync-from-bird.ts --all --max-pages=10
 *   bun run scripts/sync-from-bird.ts --likes-only --count=100
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "dotenv";
import {
  TwitterClient,
  resolveCredentials,
  runtimeQueryIds,
  type TweetData,
  type SearchResult,
} from "@steipete/bird";
import { createRuntimeQueryIdStore } from "@steipete/bird/dist/lib/runtime-query-ids.js";
import {
  extractCursorFromInstructions, unwrapTweetResult,
} from "@steipete/bird/dist/lib/twitter-client-utils.js";
import {
  accountKey, collectUntilOverlap, CoverageGap, DEFAULT_PAGES, loadContinuity,
  PAGE_LIMIT, saveInteractions, verifyInteractions,
} from "../src/process/continuity.js";
import { parseExportedTweet, processTweets } from "../src/process/tweets.js";
import {
  extractLinksFromTweets,
  fetchAllLinkMetadata,
} from "../src/process/links.js";
import { processAllEmbeddings } from "../src/process/embeddings.js";
import { getEmbeddingProvider } from "../shared/embedding-provider.js";
import {
  isEmptyValue,
  mergePresent,
  recordSync,
  upsertTweetInteractions,
  type InteractionType,
} from "../src/utils/supabase.js";
import { getEmbeddingProviderMetadata } from "../shared/processing.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RETRYABLE_STATUS_CODES,
  classifyErrorReason,
  createResilientFetch,
  isTransientNetworkError,
  parseRetryAfterMs,
  withTransientRetry,
  type FetchLike,
} from "../src/utils/resilient-fetch.js";
import { fileURLToPath } from "url";

// override: true ensures project .env wins over stale shell exports
config({ override: true });

export interface CliOptions {
  continuous: boolean;
  checkOnly: boolean;
  fromEnd: boolean;
  fetchAll: boolean;
  count: number;
  maxPages?: number;
  cursor?: string;
  bookmarksOnly: boolean;
  likesOnly: boolean;
  skipMetadata: boolean;
  skipEmbeddings: boolean;
  embedRounds: number;
}

export interface TimelineFetchResult {
  kind: InteractionType;
  tweets: TweetData[];
  nextCursor?: string;
  end?: boolean;
  unavailable?: number;
}

export function parseOptions(args: string[]): CliOptions {
  const checkOnly = args.includes("--check-coverage");
  const continuous = checkOnly || args.includes("--continuous");
  const fromEnd = args.includes("--bootstrap-from-end");
  if (fromEnd && !continuous) {
    throw new CoverageGap("Recovery requires --check-coverage or --continuous");
  }
  const fetchAll = args.includes("--all");
  const bookmarksOnly = args.includes("--bookmarks-only");
  const likesOnly = args.includes("--likes-only");

  if (bookmarksOnly && likesOnly) {
    throw new Error("Use only one of --bookmarks-only or --likes-only.");
  }

  const countArg = args.find((arg) => arg.startsWith("--count="));
  const maxPagesArg = args.find((arg) => arg.startsWith("--max-pages="));
  const cursorArg = args.find((arg) => arg.startsWith("--cursor="));
  const embedRoundsArg = args.find((arg) => arg.startsWith("--embed-rounds="));

  const count = countArg ? parseInt(countArg.split("=")[1], 10) : 50;
  const maxPages = maxPagesArg ? parseInt(maxPagesArg.split("=")[1], 10) : undefined;
  const cursor = cursorArg ? cursorArg.split("=")[1] : undefined;
  const embedRounds = embedRoundsArg
    ? parseInt(embedRoundsArg.split("=")[1], 10)
    : 5;

  if (continuous && (fetchAll || bookmarksOnly || likesOnly || cursorArg || countArg ||
      (maxPagesArg && (!/^--max-pages=\d+$/.test(maxPagesArg) || !maxPages ||
        maxPages > PAGE_LIMIT)))) {
    throw new CoverageGap("Continuous sync requires both feeds from the head and a valid page limit");
  }
  return {
    continuous,
    checkOnly,
    fromEnd,
    fetchAll,
    count,
    maxPages: Number.isFinite(maxPages) ? maxPages : continuous ? DEFAULT_PAGES : undefined,
    cursor,
    bookmarksOnly,
    likesOnly,
    skipMetadata: args.includes("--skip-metadata"),
    skipEmbeddings: args.includes("--skip-embeddings"),
    embedRounds: Number.isFinite(embedRounds) ? embedRounds : 5,
  };
}

async function tryKeychain(): Promise<{ authToken: string; ct0: string } | null> {
  // Pull X/Twitter session cookies from macOS Keychain. These are the same
  // cookies that the /Users/workboi/bin/bird wrapper uses; storing them only
  // in Keychain (not in .env) keeps the secrets out of the dotfiles repo,
  // the redaction layer, and the cron secret scanner.
  //
  // Keychain service names follow the bird wrapper convention:
  //   last30days-AUTH_TOKEN
  //   last30days-CT0
  const user = process.env.USER || process.env.LOGNAME || "";
  if (!user || process.platform !== "darwin") return null;

  const { execFile } = await import("node:child_process");
  const read = (service: string): Promise<string | null> =>
    new Promise((resolve) => {
      execFile(
        "security",
        ["find-generic-password", "-a", user, "-s", service, "-w"],
        { timeout: 5_000, encoding: "utf8" },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const v = stdout.trim();
          resolve(v.length > 0 ? v : null);
        },
      );
    });

  const [authToken, ct0] = await Promise.all([
    read("last30days-AUTH_TOKEN"),
    read("last30days-CT0"),
  ]);
  if (authToken && ct0) return { authToken, ct0 };
  return null;
}

function extractTimelinePageKey(
  input: string | URL | Request,
): string | undefined {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const op = segments[segments.length - 1];
  if (
    op !== "Bookmarks" &&
    op !== "Likes" &&
    op !== "BookmarkFolderTimeline"
  ) {
    return undefined;
  }
  const rawVars = parsed.searchParams.get("variables");
  let cursor = "";
  if (rawVars) {
    try {
      const vars = JSON.parse(rawVars) as { cursor?: unknown };
      if (typeof vars?.cursor === "string") {
        cursor = vars.cursor;
      }
    } catch {
      cursor = "";
    }
  }
  return `${op}:${cursor}`;
}

export function attachBodySafeFetchTimeout<T extends object>(
  client: T,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  baseFetch?: FetchLike,
): T {
  const target = client as {
    fetchWithTimeout?: FetchLike;
    fetchWithRetry?: FetchLike;
    refreshQueryIds?: () => Promise<void>;
    getBookmarks?: (...args: unknown[]) => Promise<unknown>;
    getAllBookmarks?: (...args: unknown[]) => Promise<unknown>;
    getLikes?: (...args: unknown[]) => Promise<unknown>;
    getAllLikes?: (...args: unknown[]) => Promise<unknown>;
    getCurrentUser?: (...args: unknown[]) => Promise<unknown>;
  };

  type RecordedStatus = {
    status: number;
    retryable: boolean;
    retryAfterMs?: number;
  };
  type OperationContext = {
    controller?: AbortController;
    timerId?: ReturnType<typeof setTimeout>;
    signal?: AbortSignal;
    latchTimelineStatus: boolean;
    terminalStatus?: RecordedStatus;
    retryableFailure?: RecordedStatus;
    transientTransportError?: unknown;
    currentPageKey?: string;
    lastPageSucceeded?: boolean;
  };
  const operationContextStorage = new AsyncLocalStorage<OperationContext>();
  const responseContexts = new WeakMap<Response, OperationContext>();
  const discoverySingleRequestFetch = createResilientFetch({
    label: "twitter-http",
    timeoutMs,
    maxAttempts: 1,
    baseFetch,
  });
  const onResponseHeaders = (response: Response): void => {
    const opContext = operationContextStorage.getStore();
    if (!opContext) {
      return;
    }
    responseContexts.set(response, opContext);
    if (response.ok) {
      return;
    }
    if (response.status >= 400 && response.status !== 404) {
      if (RETRYABLE_STATUS_CODES.has(response.status)) {
        const parsedRetryAfter = parseRetryAfterMs(
          response.headers.get("retry-after"),
          -1,
        );
        const recorded: RecordedStatus = {
          status: response.status,
          retryable: true,
          ...(parsedRetryAfter >= 0 ? { retryAfterMs: parsedRetryAfter } : {}),
        };
        if (opContext.latchTimelineStatus) {
          opContext.terminalStatus = recorded;
        } else if (
          !opContext.retryableFailure ||
          (parsedRetryAfter >= 0 &&
            (opContext.retryableFailure.retryAfterMs === undefined ||
              parsedRetryAfter > opContext.retryableFailure.retryAfterMs))
        ) {
          opContext.retryableFailure = recorded;
        }
      } else if (opContext.latchTimelineStatus) {
        opContext.terminalStatus = {
          status: response.status,
          retryable: false,
        };
      }
    }
  };
  const onBodyError = (error: unknown, response: Response): void => {
    const opContext =
      responseContexts.get(response) ?? operationContextStorage.getStore();
    if (!opContext) {
      return;
    }
    if (opContext.latchTimelineStatus) {
      opContext.lastPageSucceeded = false;
    }
    if (
      opContext.terminalStatus === undefined &&
      opContext.transientTransportError === undefined &&
      isTransientNetworkError(error)
    ) {
      opContext.transientTransportError = error;
    }
  };
  const clientSingleRequestFetch = createResilientFetch({
    label: "twitter-http",
    timeoutMs,
    maxAttempts: 1,
    baseFetch,
    onResponseHeaders,
    onBodyError,
  });

  const startOperationBudget = (opContext: OperationContext): void => {
    if (opContext.timerId !== undefined) {
      clearTimeout(opContext.timerId);
      opContext.timerId = undefined;
    }
    if (timeoutMs > 0) {
      const controller = new AbortController();
      const timerId = setTimeout(() => {
        controller.abort(
          new DOMException("Request timed out", "TimeoutError"),
        );
      }, timeoutMs);
      (timerId as { unref?: () => void }).unref?.();
      opContext.controller = controller;
      opContext.signal = controller.signal;
      opContext.timerId = timerId;
    } else {
      opContext.controller = undefined;
      opContext.signal = undefined;
    }
  };

  const runWithDeadlineSignal = async (
    fetcher: FetchLike,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const opContext = operationContextStorage.getStore();
    if (!opContext) {
      return fetcher(input, init);
    }
    const opSignal = opContext.signal;
    if (opSignal?.aborted) {
      throw opSignal.reason instanceof Error
        ? opSignal.reason
        : new DOMException("Request timed out", "TimeoutError");
    }
    const signal = opSignal
      ? init?.signal && init.signal !== opSignal
        ? AbortSignal.any([opSignal, init.signal])
        : opSignal
      : init?.signal;
    return fetcher(input, { ...init, signal });
  };

  const discoveryFetch: FetchLike = (input, init) =>
    runWithDeadlineSignal(discoverySingleRequestFetch, input, init);

  const timelineFetch: FetchLike = async (input, init) => {
    const opContext = operationContextStorage.getStore();
    if (
      opContext?.latchTimelineStatus &&
      opContext.terminalStatus !== undefined
    ) {
      throw Object.assign(new Error(`HTTP ${opContext.terminalStatus.status}`), {
        httpStatus: opContext.terminalStatus.status,
        ...(opContext.terminalStatus.retryAfterMs !== undefined
          ? { retryAfterMs: opContext.terminalStatus.retryAfterMs }
          : {}),
      });
    }
    const pageKey = opContext?.latchTimelineStatus
      ? extractTimelinePageKey(input)
      : undefined;
    if (opContext?.latchTimelineStatus && pageKey !== undefined) {
      if (opContext.currentPageKey === undefined) {
        opContext.currentPageKey = pageKey;
        opContext.lastPageSucceeded = false;
      } else if (
        pageKey !== opContext.currentPageKey &&
        opContext.lastPageSucceeded &&
        !opContext.signal?.aborted &&
        opContext.terminalStatus === undefined
      ) {
        opContext.currentPageKey = pageKey;
        opContext.lastPageSucceeded = false;
        opContext.transientTransportError = undefined;
        startOperationBudget(opContext);
      }
    }
    let response: Response;
    try {
      response = await runWithDeadlineSignal(
        clientSingleRequestFetch,
        input,
        init,
      );
    } catch (error) {
      if (
        opContext &&
        opContext.terminalStatus === undefined &&
        opContext.transientTransportError === undefined &&
        isTransientNetworkError(error)
      ) {
        opContext.transientTransportError = error;
      }
      throw error;
    }
    if (
      opContext?.latchTimelineStatus &&
      pageKey !== undefined &&
      response.ok
    ) {
      opContext.lastPageSucceeded = true;
      observePage(response, pageKey);
    }
    return response;
  };

  target.fetchWithTimeout = timelineFetch;
  if (typeof target.fetchWithRetry === "function") {
    target.fetchWithRetry = timelineFetch;
  }

  const queryIdStore = createRuntimeQueryIdStore({
    fetchImpl: discoveryFetch as typeof fetch,
  });

  target.refreshQueryIds = async () => {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    const existingContext = operationContextStorage.getStore();
    if (existingContext?.terminalStatus !== undefined) {
      return;
    }
    try {
      if (existingContext) {
        await queryIdStore.refresh(["Bookmarks", "Likes"], { force: true });
      } else if (timeoutMs > 0) {
        const controller = new AbortController();
        const timerId = setTimeout(() => {
          controller.abort(
            new DOMException("Request timed out", "TimeoutError"),
          );
        }, timeoutMs);
        (timerId as { unref?: () => void }).unref?.();
        try {
          await operationContextStorage.run(
            { signal: controller.signal, latchTimelineStatus: false },
            () => queryIdStore.refresh(["Bookmarks", "Likes"], { force: true }),
          );
        } finally {
          clearTimeout(timerId);
        }
      } else {
        await queryIdStore.refresh(["Bookmarks", "Likes"], { force: true });
      }
      runtimeQueryIds.clearMemory();
    } catch {
      // ignore refresh failures; callers fall back to baked-in IDs
    }
  };

  const applyRecordedFailure = <R>(
    result: R,
    recorded: RecordedStatus,
  ): R => {
    if (
      typeof result !== "object" ||
      result === null ||
      (result as { success?: unknown }).success !== false
    ) {
      return result;
    }
    const errStr = String((result as { error?: unknown }).error ?? "");
    const expectedPrefix = `HTTP ${recorded.status}`;
    return {
      ...result,
      error: errStr.startsWith(expectedPrefix) ? errStr : expectedPrefix,
      httpStatus: recorded.status,
      ...(recorded.retryAfterMs !== undefined
        ? { retryAfterMs: recorded.retryAfterMs }
        : {}),
    };
  };

  const applyTransientTransportError = <R>(
    result: R,
    transportError: unknown,
  ): R => {
    if (
      typeof result !== "object" ||
      result === null ||
      (result as { success?: unknown }).success !== false
    ) {
      return result;
    }
    const errorMessage =
      transportError instanceof Error
        ? transportError.message || transportError.name
        : String(transportError);
    return {
      ...result,
      error: errorMessage,
      transportError,
    };
  };

  const wrapWithOperationDeadline = <A extends unknown[], R>(
    fn: (...args: A) => Promise<R>,
    latchTimelineStatus: boolean,
  ): ((...args: A) => Promise<R>) => {
    return async (...args: A): Promise<R> => {
      const existingContext = operationContextStorage.getStore();
      if (existingContext) {
        if (existingContext.latchTimelineStatus === latchTimelineStatus) {
          return fn(...args);
        }
        const nestedContext: OperationContext = {
          signal: existingContext.signal,
          latchTimelineStatus,
        };
        const nestedResult = await operationContextStorage.run(
          nestedContext,
          () => fn(...args),
        );
        if (
          !latchTimelineStatus &&
          existingContext.latchTimelineStatus &&
          !existingContext.signal?.aborted &&
          typeof nestedResult === "object" &&
          nestedResult !== null &&
          (nestedResult as { success?: unknown }).success === true
        ) {
          startOperationBudget(existingContext);
        } else if (nestedContext.retryableFailure !== undefined) {
          existingContext.terminalStatus = nestedContext.retryableFailure;
          return applyRecordedFailure(
            nestedResult,
            nestedContext.retryableFailure,
          );
        } else if (nestedContext.transientTransportError !== undefined) {
          if (existingContext.transientTransportError === undefined) {
            existingContext.transientTransportError =
              nestedContext.transientTransportError;
          }
          return applyTransientTransportError(
            nestedResult,
            nestedContext.transientTransportError,
          );
        }
        return nestedResult;
      }
      const opContext: OperationContext = {
        latchTimelineStatus,
      };
      startOperationBudget(opContext);
      try {
        const result = await operationContextStorage.run(opContext, () =>
          fn(...args),
        );
        const recorded =
          opContext.terminalStatus ?? opContext.retryableFailure;
        if (recorded !== undefined) {
          return applyRecordedFailure(result, recorded);
        }
        if (opContext.transientTransportError !== undefined) {
          return applyTransientTransportError(
            result,
            opContext.transientTransportError,
          );
        }
        return result;
      } finally {
        if (opContext.timerId !== undefined) {
          clearTimeout(opContext.timerId);
          opContext.timerId = undefined;
        }
      }
    };
  };

  for (const methodName of [
    "getBookmarks",
    "getAllBookmarks",
    "getLikes",
    "getAllLikes",
  ] as const) {
    const fn = target[methodName];
    if (typeof fn === "function") {
      target[methodName] = wrapWithOperationDeadline(fn.bind(client), true);
    }
  }
  if (typeof target.getCurrentUser === "function") {
    target.getCurrentUser = wrapWithOperationDeadline(
      target.getCurrentUser.bind(client),
      false,
    );
  }

  return client;
}

async function getClient(): Promise<TwitterClient> {
  let authToken = process.env.AUTH_TOKEN || process.env.TWITTER_AUTH_TOKEN;
  let ct0 = process.env.CT0 || process.env.TWITTER_CT0;

  if (!authToken || !ct0) {
    const fromKeychain = await tryKeychain();
    if (fromKeychain) {
      authToken = fromKeychain.authToken;
      ct0 = fromKeychain.ct0;
      // Mirror into env so any downstream tooling (Bird CLI calls, error
      // messages, child processes) sees the same values.
      process.env.AUTH_TOKEN = authToken;
      process.env.CT0 = ct0;
    }
  }

  if (authToken && ct0) {
    return attachBodySafeFetchTimeout(
      new TwitterClient({
        cookies: { authToken, ct0 },
        timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      }),
    );
  }

  console.log("  Extracting cookies from Safari...");
  const { cookies } = await resolveCredentials({ cookieSource: "safari" });
  return attachBodySafeFetchTimeout(
    new TwitterClient({
      cookies,
      timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    }),
  );
}

type CurrentUserResult = {
  success: boolean;
  user?: { id: string; username: string; name: string };
  error?: string;
};

export function userIdFromSetCookie(setCookies: string[]): string | null {
  for (const cookie of setCookies) {
    const match = /^\s*twid="?u(?:%3D|=)(\d+)/.exec(cookie);
    if (match) return match[1];
  }
  return null;
}

// X answers an authenticated page request with a `twid=u=<user id>` cookie;
// a request without a valid session gets no such cookie.
async function userIdFromSession(client: TwitterClient): Promise<string | null> {
  const c = client as any;
  const response = await c.fetchWithTimeout("https://x.com/home", {
    headers: { cookie: c.cookieHeader, "user-agent": c.userAgent },
  });
  if (RETRYABLE_STATUS_CODES.has(response.status)) {
    const parsedRetryAfter = parseRetryAfterMs(
      response.headers.get("retry-after"),
      -1,
    );
    await response.body?.cancel().catch(() => undefined);
    const err = new Error(`HTTP ${response.status} from x.com/home`);
    (err as { httpStatus?: number }).httpStatus = response.status;
    if (parsedRetryAfter >= 0) {
      (err as { retryAfterMs?: number }).retryAfterMs = parsedRetryAfter;
    }
    throw err;
  }
  const userId = userIdFromSetCookie(response.headers.getSetCookie?.() ?? []);
  await response.body?.cancel().catch(() => undefined);
  return userId;
}

// From 2026-11-17 every account endpoint the bird library's getCurrentUser
// tries returns 404, although the session still fetches bookmarks. The
// library's likes fetch calls getCurrentUser for the user id, so when the
// lookup fails, take the id from the session cookie and serve it from then on.
export async function resolveCurrentUser(
  client: { getCurrentUser: () => Promise<CurrentUserResult> },
  sessionUserId: () => Promise<string | null>,
): Promise<CurrentUserResult> {
  const result = await client.getCurrentUser();
  if (result.success && result.user) return result;
  const rawPriorDelay = (result as { retryAfterMs?: unknown }).retryAfterMs;
  const priorDelayMs =
    typeof rawPriorDelay === "number" && Number.isFinite(rawPriorDelay)
      ? rawPriorDelay
      : undefined;
  let id: string | null;
  try {
    id = await sessionUserId();
  } catch (error) {
    if (
      priorDelayMs !== undefined &&
      typeof error === "object" &&
      error !== null
    ) {
      const errDelay = (error as { retryAfterMs?: unknown }).retryAfterMs;
      if (
        typeof errDelay !== "number" ||
        !Number.isFinite(errDelay) ||
        errDelay < priorDelayMs
      ) {
        (error as { retryAfterMs?: number }).retryAfterMs = priorDelayMs;
      }
    }
    throw error;
  }
  if (!id) return result;
  const fallback = {
    success: true,
    user: { id, username: `id:${id}`, name: `id:${id}` },
  };
  client.getCurrentUser = async () => fallback;
  return fallback;
}

function toExportedTweet(tweet: TweetData): object {
  return {
    id: tweet.id,
    text: tweet.text,
    author: {
      username: tweet.author.username,
      name: tweet.author.name,
    },
    created_at: tweet.createdAt,
    media: tweet.media?.map((item) => item.url).filter(Boolean),
    metrics: {
      likes: tweet.likeCount,
      retweets: tweet.retweetCount,
      replies: tweet.replyCount,
    },
    raw: tweet._raw,
  };
}

// Bird fills in the username when X sends no display name. Read the name from
// the raw post, and leave it empty when there is none, so that a stored name
// is kept. The raw post is used for this only and is not stored.
function withSourceName({ _raw, ...tweet }: TweetData): TweetData {
  if (!_raw) return tweet;
  const user = (_raw as any).core?.user_results?.result;
  const name = user?.legacy?.name || user?.core?.name || "";
  return { ...tweet, author: { ...tweet.author, name } };
}

export async function fetchTimeline(
  client: TwitterClient,
  kind: InteractionType,
  options: Pick<CliOptions, "fetchAll" | "count" | "maxPages" | "cursor">,
): Promise<TimelineFetchResult> {
  const timelineClient = client as any;
  let result: SearchResult & {
    httpStatus?: unknown;
    retryAfterMs?: unknown;
    transportError?: unknown;
  };

  if (kind === "bookmark") {
    result = options.fetchAll
      ? await timelineClient.getAllBookmarks({
          maxPages: options.maxPages,
          cursor: options.cursor,
          includeRaw: true,
        })
      : await timelineClient.getBookmarks(options.count, { includeRaw: true });
  } else {
    result = options.fetchAll
      ? await timelineClient.getAllLikes({
          maxPages: options.maxPages,
          cursor: options.cursor,
          includeRaw: true,
        })
      : await timelineClient.getLikes(options.count, { includeRaw: true });
  }

  if (!result.success) {
    if (result.transportError !== undefined) {
      throw result.transportError instanceof Error
        ? result.transportError
        : new Error(result.error || `Failed to fetch ${kind} timeline`, {
            cause: result.transportError,
          });
    }
    const err = new Error(result.error || `Failed to fetch ${kind} timeline`);
    if (
      typeof result.httpStatus === "number" &&
      Number.isInteger(result.httpStatus)
    ) {
      (err as { httpStatus?: number }).httpStatus = result.httpStatus;
    }
    if (
      typeof result.retryAfterMs === "number" &&
      Number.isFinite(result.retryAfterMs)
    ) {
      (err as { retryAfterMs?: number }).retryAfterMs = result.retryAfterMs;
    }
    throw err;
  }

  return {
    kind,
    tweets: result.tweets.map(withSourceName),
    nextCursor: result.nextCursor,
  };
}

// Bird intentionally flattens GraphQL errors and repeated cursors. Observe
// only the JSON Bird is already consuming, inside this one-page operation.
// Manual reads, retries, discovery and unrelated fetches keep their behavior.
type PageObservation = {
  key: string;
  kind: InteractionType;
  payload?: any;
};
const observedPage = new AsyncLocalStorage<PageObservation>();

function feedInstructions(payload: any, kind: InteractionType): any {
  return kind === "bookmark"
    ? payload?.data?.bookmark_timeline_v2?.timeline?.instructions
    : payload?.data?.user?.result?.timeline?.timeline?.instructions;
}

// The feed items in one entry content or module item. A part with content in
// another position is returned whole, so it is not missed.
function partItems(part: any): any[] {
  const items = [part, part?.item, part?.content].map(slot => slot?.itemContent).filter(Boolean);
  const structural = isEmptyValue(part) || part.cursorType || Array.isArray(part.items);
  return items.length || structural ? items : [part];
}

function entryItems(entry: any): any[] {
  return [entry?.content, ...(entry?.content?.items ?? [])].flatMap(partItems);
}

// Every position where Bird looks for a post in a timeline response.
function feedItems(instructions: any): any[] {
  if (!Array.isArray(instructions)) return [];
  return instructions.flatMap(instruction => (instruction.entries ?? []).flatMap(entryItems));
}

// Items that Bird never reads: a replaced or pinned entry, items added to a
// module, and a post result anywhere else in any instruction.
function unreadItems(instructions: any[]): any[] {
  const unread = instructions.flatMap(instruction => [
    ...entryItems(instruction.entry),
    ...(instruction.moduleItems ?? []).flatMap(partItems),
  ]);
  const seen = new Set([...feedItems(instructions), ...unread]);
  const visit = (node: any): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    if ("tweet_results" in node) unread.push(node);
    else Object.values(node).forEach(visit);
  };
  visit(instructions);
  return unread;
}

function observePage(response: Response, key: string) {
  const page = observedPage.getStore();
  if (!page || key !== page.key) return;
  const read = response.json.bind(response);
  Object.defineProperty(response, "json", {
    configurable: true,
    value: async () => {
      page.payload = await read();
      // X wraps a post with limited actions (such as restricted replies) in
      // TweetWithVisibilityResults, with the ID on the inner post. Bird skips
      // results without a top-level ID, so unwrap in place before it maps them.
      // This keeps feed order, which the overlap check depends on.
      for (const item of feedItems(feedInstructions(page.payload, page.kind))) {
        if (!isEmptyValue(item.tweet_results?.result?.tweet)) {
          item.tweet_results.result = unwrapTweetResult(item.tweet_results.result);
        }
      }
      return page.payload;
    },
  });
}

// Carries the readable rest of the page, so the caller can save it while it
// holds the checkpoint. There is no page when its cursor cannot be followed.
// Reasons are fixed labels, never response content.
export class UnparsedItems extends CoverageGap {
  constructor(readonly reasons: string[], readonly page?: TimelineFetchResult) {
    super("Unparsed feed item");
  }
}

const UNAVAILABLE_TYPES = new Set(["TweetTombstone", "TweetUnavailable"]);
// Feed items that are not posts.
const OTHER_ITEM_TYPES = new Set([
  "TimelineTimelineCursor", "TimelineMessagePrompt", "TimelineLabel", "TimelineUser", "TimelineTrend",
]);

// Only a result that is known to hold no post is unavailable. Everything
// else that is populated must be mapped or reported as unparsed.
function isUnavailable(item: any): boolean {
  if (!("tweet_results" in item)) return item.__typename === "TimelineTombstone";
  const { result, ...rest } = item.tweet_results ?? {};
  if (!isEmptyValue(rest)) return false;
  return isEmptyValue(result) ||
    (UNAVAILABLE_TYPES.has(result.__typename) && !result.rest_id && !result.legacy);
}

function unparsedReason(result: any): string {
  if (isEmptyValue(result)) return "unknown_format";
  if (!result.rest_id) return result.__typename === "Tweet" ? "missing_id" : "unknown_type";
  const user = result.core?.user_results?.result;
  if (!(user?.legacy?.screen_name ?? user?.core?.screen_name)) return "missing_author";
  return "missing_text";
}

export async function fetchContinuousPage(
  client: TwitterClient, kind: InteractionType, cursor?: string,
): Promise<TimelineFetchResult> {
  const key = (kind === "bookmark" ? "Bookmarks:" : "Likes:") + (cursor ?? "");
  const observation: PageObservation = { key, kind };
  const page = await observedPage.run(observation, () => fetchTimeline(client, kind, {
    fetchAll: true, maxPages: 1, count: 20, cursor,
  }));
  const payload = observation.payload;
  const instructions = feedInstructions(payload, kind);
  if (!Array.isArray(instructions) || payload.errors?.length) {
    throw new CoverageGap("Missing or partial feed response");
  }
  const mapped = new Set(page.tweets.map(t => t.id));
  const reasons: string[] = [];
  let unavailable = 0;
  const isOther = (item: any) => !("tweet_results" in item) && OTHER_ITEM_TYPES.has(item.__typename);
  for (const item of feedItems(instructions)) {
    if (isOther(item)) continue;
    const result = item.tweet_results?.result;
    if (isUnavailable(item)) {
      unavailable++;
    } else if (!mapped.has(result?.rest_id)) {
      reasons.push(unparsedReason(result));
    }
  }
  for (const item of unreadItems(instructions)) {
    if (isOther(item)) continue;
    if (isUnavailable(item)) unavailable++;
    else reasons.push("unread_position");
  }
  // Storage validates again. Find a rejected item here, so that one bad item
  // cannot stop the interactions of all others from being written.
  const tweets = page.tweets.filter(t => parseExportedTweet(toExportedTweet(t)));
  reasons.push(...Array(page.tweets.length - tweets.length).fill("invalid_fields"));
  // Bird drops the cursor of a page on which it maps nothing. Report the items
  // first, so that such a page is not mistaken for a cursor problem.
  const bottom = extractCursorFromInstructions(instructions);
  if (bottom !== page.nextCursor || (bottom && bottom === cursor)) {
    if (reasons.length) throw new UnparsedItems(reasons);
    throw new CoverageGap("Missing or repeated cursor");
  }
  const end = instructions.some(instruction =>
    instruction.type === "TimelineTerminateTimeline" && instruction.direction === "Bottom");
  const result = { ...page, tweets, end, unavailable };
  if (reasons.length) throw new UnparsedItems(reasons, result);
  return result;
}

export type SyncStage =
  | "twitter_auth"
  | "load_checkpoint"
  | "twitter_bookmarks"
  | "twitter_likes"
  | "upsert_tweets"
  | "upsert_interactions"
  | "extract_links"
  | "fetch_metadata"
  | "embeddings"
  | "record_sync";

export function classifySyncFailure(
  stage: SyncStage,
  error: unknown,
): { failureClass: string; retryable: boolean } {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "57014"
  ) {
    return { failureClass: "pg_statement_timeout", retryable: false };
  }

  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  if (
    message.includes("could not authenticate with twitter") ||
    message.includes("both authtoken and ct0 cookies are required")
  ) {
    return { failureClass: "twitter_auth", retryable: false };
  }

  if (isTransientNetworkError(error)) {
    const rawReason = classifyErrorReason(error, false);
    const failureClass =
      rawReason
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "") || "transient_error";
    return {
      failureClass,
      retryable: stage !== "record_sync",
    };
  }

  if (typeof error === "object" && error !== null) {
    for (const key of ["httpStatus", "status"] as const) {
      const maybeStatus = (error as Record<string, unknown>)[key];
      if (
        typeof maybeStatus === "number" &&
        Number.isInteger(maybeStatus) &&
        maybeStatus >= 100 &&
        maybeStatus <= 599
      ) {
        return { failureClass: `http_${maybeStatus}`, retryable: false };
      }
    }
  }

  const httpMatch = /\bhttp\s+([1-5]\d{2})\b/i.exec(message);
  if (httpMatch) {
    return { failureClass: `http_${httpMatch[1]}`, retryable: false };
  }

  return { failureClass: "other", retryable: false };
}

function gapReason(stage: SyncStage, error: unknown): string {
  return error instanceof CoverageGap
    ? error.message.replaceAll(" ", "_")
    : classifySyncFailure(stage, error).failureClass;
}

export async function main() {
  const options = parseOptions(process.argv.slice(2));

  console.log("🐦 Tweet Vault - Sync from Bird\n");

  console.log("Step 0: Connecting to Twitter...");
  let client: TwitterClient;
  let userId: string;
  try {
    client = await getClient();
    const sessionClient = client;
    const user = await withTransientRetry(
      async () => {
        const resolved = await resolveCurrentUser(client as any, () =>
          userIdFromSession(sessionClient),
        );
        if (
          !resolved.success &&
          (resolved.error ||
            (resolved as { transportError?: unknown }).transportError !==
              undefined)
        ) {
          const rawTransportError = (resolved as { transportError?: unknown })
            .transportError;
          const err =
            rawTransportError instanceof Error
              ? rawTransportError
              : new Error(
                  resolved.error || "Twitter authentication failed",
                  rawTransportError !== undefined
                    ? { cause: rawTransportError }
                    : undefined,
                );
          const rawHttpStatus = (resolved as { httpStatus?: unknown })
            .httpStatus;
          if (
            typeof rawHttpStatus === "number" &&
            Number.isInteger(rawHttpStatus)
          ) {
            (err as { httpStatus?: number }).httpStatus = rawHttpStatus;
          }
          const rawRetryAfter = (resolved as { retryAfterMs?: unknown })
            .retryAfterMs;
          if (
            typeof rawRetryAfter === "number" &&
            Number.isFinite(rawRetryAfter)
          ) {
            (err as { retryAfterMs?: number }).retryAfterMs = rawRetryAfter;
          }
          if (isTransientNetworkError(err)) {
            throw err;
          }
        }
        return resolved;
      },
      { label: "twitter-auth" },
    );
    if (!user.success || !user.user) {
      throw new Error("Could not authenticate with Twitter");
    }
    userId = user.user.id;
    if (options.continuous) {
      // The one-page Likes helper otherwise repeats identity discovery on every request.
      const bound = user.user;
      client.getCurrentUser = async () => ({ success: true, user: bound });
    }
    console.log("  ✅ Authenticated");
  } catch (error) {
    console.error("  ❌ Failed to connect to Twitter");
    console.error("     Make sure you're logged into Twitter in Safari,");
    console.error("     or set AUTH_TOKEN and CT0 environment variables.");
    if (!options.continuous && error instanceof Error) {
      console.error(`\n     Error: ${error.message}`);
    }
    const { failureClass, retryable } = classifySyncFailure(
      "twitter_auth",
      error,
    );
    console.log(
      `SYNC_RESULT status=failed stage=twitter_auth class=${failureClass} retryable=${retryable}`,
    );
    process.exit(1);
  }

  const includeBookmarks = !options.likesOnly;
  const includeLikes = !options.bookmarksOnly;

  const timelineResults: TimelineFetchResult[] = [];
  let currentStage: SyncStage = "load_checkpoint";

  try {
    console.log("Step 1/5: Fetching timelines from Twitter...");
    const state = options.continuous ? await loadContinuity(userId, undefined, options.fromEnd) : undefined;
    const continuity = state && { ...state.previous };
    const pages = { bookmark: 0, like: 0 };
    const coverage: Partial<Record<InteractionType, "overlap" | "end">> = {};
    // The first problem that leaves a feed incomplete. What was read is still
    // saved, then the run fails without moving the checkpoint.
    let incomplete: { stage: SyncStage; error: unknown } | undefined;
    const readFeed = async (kind: InteractionType): Promise<TimelineFetchResult> => {
      const retry = { label: "twitter-" + kind + "s" };
      if (!continuity) {
        return withTransientRetry(() => fetchTimeline(client, kind, options), retry);
      }
      const stage = currentStage;
      const unparsed: string[] = [];
      let unavailable = 0;
      const readPage = async (cursor?: string): Promise<TimelineFetchResult> => {
        let page: TimelineFetchResult;
        try {
          page = await withTransientRetry(() => fetchContinuousPage(client, kind, cursor), retry);
        } catch (error) {
          if (!(error instanceof UnparsedItems)) throw error;
          unparsed.push(...error.reasons);
          incomplete ??= { stage, error };
          if (!error.page) throw error;
          page = error.page;
        }
        unavailable += page.unavailable ?? 0;
        return page;
      };
      let result: Awaited<ReturnType<typeof collectUntilOverlap<TweetData>>>;
      try {
        result = await collectUntilOverlap(continuity[kind], options.maxPages ?? DEFAULT_PAGES,
          readPage, options.fromEnd);
      } finally {
        if (unavailable) console.log("FEED_UNAVAILABLE feed=" + kind + " count=" + unavailable);
        if (unparsed.length) {
          console.log("FEED_UNPARSED feed=" + kind + " count=" + unparsed.length +
            " reasons=" + [...new Set(unparsed)].sort().join(","));
        }
      }
      continuity[kind] = result.anchors;
      pages[kind] = result.pages;
      coverage[kind] = result.reason;
      console.log("FEED_COVERAGE feed=" + kind + " pages=" + result.pages +
        " items=" + result.tweets.length + " " + result.reason + "=confirmed");
      return { kind, tweets: result.tweets };
    };
    if (includeBookmarks) {
      currentStage = "twitter_bookmarks";
      const bookmarkResult = await readFeed("bookmark");
      timelineResults.push(bookmarkResult);
      console.log(
        `  ✅ Bookmarks fetched: ${bookmarkResult.tweets.length}${bookmarkResult.nextCursor ? " (next cursor available)" : ""}`,
      );
    }
    if (includeLikes) {
      currentStage = "twitter_likes";
      try {
        const likesResult = await readFeed("like");
        timelineResults.push(likesResult);
        console.log(
          `  ✅ Likes fetched: ${likesResult.tweets.length}${likesResult.nextCursor ? " (next cursor available)" : ""}`,
        );
      } catch (error) {
        if (!continuity) throw error;
        // A feed that could not be read at all outranks skipped items.
        incomplete = { stage: "twitter_likes", error };
        console.log("  ❌ Likes not fetched: " + gapReason("twitter_likes", error));
      }
    }
    console.log();
    if (incomplete && (options.checkOnly || options.fromEnd)) {
      currentStage = incomplete.stage;
      throw incomplete.error;
    }

    if (options.fromEnd) {
      // This operation can only confirm a fully stored history. It never
      // backfills, refreshes or enriches a single interaction.
      if (!continuity || coverage.bookmark !== "end" || coverage.like !== "end") {
        throw new CoverageGap("Missing complete feed proof");
      }
      currentStage = "load_checkpoint";
      await verifyInteractions(timelineResults.flatMap(({ kind, tweets }) =>
        tweets.map(t => ({ tweet_id: t.id, interaction_type: kind }))));
      if (!options.checkOnly) {
        currentStage = "record_sync";
        await recordSync({
          last_sync_at: new Date().toISOString(), sync_type: "bird",
          tweets_added: 0, links_processed: 0, embeddings_generated: 0,
          metadata: { fetch_mode: "continuous", recovery: true, coverage, pages, continuity },
        });
        console.log("COVERAGE_RESULT status=ok bootstrap=true writes=1");
        return;
      }
    }
    if (options.checkOnly) {
      console.log("COVERAGE_RESULT status=ok bootstrap=" + state?.bootstrap + " writes=0");
      return;
    }
    const allTweets = timelineResults.flatMap((result) => result.tweets);
    if (allTweets.length === 0) {
      console.log("No tweets found from selected timelines. Exiting.");
      console.log(
        "SYNC_RESULT status=ok tweets_added=0 interactions=0 links_inserted=0 metadata_fetched=0 metadata_failed=0 tweets_embedded=0 links_embedded=0 embedding_failures=0",
      );
      return;
    }

    const byId = new Map<string, TweetData>();
    for (const tweet of allTweets) {
      // A post in both feeds is one row. One copy can lack fields or carry
      // only the start of a long text, so keep the fuller value.
      const earlier = byId.get(tweet.id);
      byId.set(tweet.id, earlier ? {
        ...mergePresent(earlier, tweet),
        author: mergePresent(earlier.author, tweet.author),
        text: tweet.text.length < earlier.text.length ? earlier.text : tweet.text,
      } : tweet);
    }

    const transformed = [...byId.values()].map(toExportedTweet);

    console.log("Step 2/5: Upserting canonical tweets + interactions...");
    currentStage = "upsert_tweets";
    const { tweets, added, skipped } = await processTweets(transformed);
    if (state && tweets.length !== transformed.length) {
      throw new CoverageGap("Incomplete tweet parsing");
    }

    const bookmarks = timelineResults.find(
      (result) => result.kind === "bookmark",
    );
    const likes = timelineResults.find((result) => result.kind === "like");

    const bookmarkInteractions = (bookmarks?.tweets ?? []).map((tweet) => ({
      tweet_id: tweet.id,
      interaction_type: "bookmark" as const,
      interaction_at: byId.get(tweet.id)?.createdAt,
      source: "bird/bookmarks",
      metadata: { cursor: bookmarks?.nextCursor ?? null },
    }));

    const likeInteractions = (likes?.tweets ?? []).map((tweet) => ({
      tweet_id: tweet.id,
      interaction_type: "like" as const,
      interaction_at: byId.get(tweet.id)?.createdAt,
      source: "bird/likes",
      metadata: { cursor: likes?.nextCursor ?? null },
    }));

    currentStage = "upsert_interactions";
    const interactions = [...bookmarkInteractions, ...likeInteractions];
    const seedManual = !state && !options.fetchAll && options.count === 50 &&
      !!bookmarks?.tweets.length && !!likes?.tweets.length && tweets.length === transformed.length;
    const interactionResult = state || seedManual
      ? await saveInteractions(interactions, !!state?.bootstrap)
      : await upsertTweetInteractions(interactions);
    const seed = seedManual ? {
      account: accountKey(userId),
      bookmark: bookmarks!.tweets.map(t => t.id),
      like: likes!.tweets.map(t => t.id),
    } : undefined;

    console.log(`  ✅ Canonical tweets added: ${added}`);
    console.log(`  ⏭️  Tweets updated/skipped: ${skipped}`);
    console.log(
      `  ✅ Interactions inserted: ${interactionResult.inserted}, updated: ${interactionResult.updated}\n`,
    );

    console.log("Step 3/5: Extracting links not stored yet...");
    currentStage = "extract_links";
    const linkResult = await extractLinksFromTweets(tweets);
    console.log(`  ✅ Links inserted: ${linkResult.inserted}`);
    console.log(`  ⏭️  Links skipped: ${linkResult.skipped}\n`);

    let metadataResult = { processed: 0, failed: 0 };
    if (!options.skipMetadata) {
      console.log("Step 4/5: Fetching link metadata...");
      currentStage = "fetch_metadata";
      metadataResult = await fetchAllLinkMetadata(5, 50);
      console.log(`  ✅ Metadata fetched: ${metadataResult.processed}`);
      console.log(`  ❌ Metadata failed: ${metadataResult.failed}\n`);
    } else {
      console.log("Step 4/5: Skipped metadata fetching (--skip-metadata)\n");
    }

    let embeddingResult = {
      tweets: { processed: 0, failed: 0 },
      links: { processed: 0, failed: 0 },
    };
    const embeddingProvider = options.skipEmbeddings
      ? null
      : getEmbeddingProvider();
    if (!options.skipEmbeddings) {
      console.log("Step 5/5: Generating embeddings...");
      currentStage = "embeddings";
      embeddingResult = await processAllEmbeddings({
        concurrency: 3,
        maxRounds: options.embedRounds,
        embedBatchSize: 15,
        batchSize: 60,
      });
      console.log(`  ✅ Tweets embedded: ${embeddingResult.tweets.processed}`);
      console.log(`  ✅ Links embedded: ${embeddingResult.links.processed}`);
      if (embeddingResult.tweets.failed || embeddingResult.links.failed) {
        console.log(
          `  ❌ Embedding failures: ${embeddingResult.tweets.failed} tweets, ${embeddingResult.links.failed} links`,
        );
      }
    } else {
      console.log("Step 5/5: Skipped embeddings (--skip-embeddings)");
    }

    if (incomplete) {
      console.log("PARTIAL_SAVE bookmarks=" + bookmarkInteractions.length +
        " likes=" + likeInteractions.length + " checkpoint=held");
      currentStage = incomplete.stage;
      throw incomplete.error;
    }
    currentStage = "record_sync";
    await recordSync({
      last_sync_at: new Date().toISOString(),
      tweets_added: added,
      links_processed: linkResult.inserted,
      embeddings_generated:
        embeddingResult.tweets.processed + embeddingResult.links.processed,
      sync_type: "bird",
      metadata: {
        function_name: "sync-from-bird",
        schema: process.env.SUPABASE_SCHEMA || "tweet_vault",
        embedding: embeddingProvider
          ? getEmbeddingProviderMetadata(embeddingProvider.name)
          : null,
        provider: embeddingProvider?.name ?? "not-run",
        fetched_count: allTweets.length,
        fetched_total: allTweets.length,
        fetched_bookmarks: bookmarks?.tweets.length ?? 0,
        fetched_likes: likes?.tweets.length ?? 0,
        next_bookmark_cursor: bookmarks?.nextCursor ?? null,
        next_likes_cursor: likes?.nextCursor ?? null,
        ...(seed ? { coverage_seed: seed } : {}),
        ...(continuity ? { continuity, pages, coverage, bootstrap: state?.bootstrap } : {}),
        fetch_mode: continuity ? "continuous" : options.fetchAll ? "all" : `count:${options.count}`,
        max_pages: options.maxPages ?? null,
        interactions_inserted: interactionResult.inserted,
        interactions_updated: interactionResult.updated,
        metadata_processed: metadataResult.processed,
        metadata_failed: metadataResult.failed,
        tweets_embedded: embeddingResult.tweets.processed,
        links_embedded: embeddingResult.links.processed,
        errors_count:
          metadataResult.failed +
          embeddingResult.tweets.failed +
          embeddingResult.links.failed,
      },
    });

    const totalInteractions =
      bookmarkInteractions.length + likeInteractions.length;
    console.log("\n🎉 Sync complete!");
    console.log(
      `   Added ${added} tweets, processed ${totalInteractions} interactions`,
    );
    console.log(
      `SYNC_RESULT status=ok tweets_added=${added} interactions=${totalInteractions} links_inserted=${linkResult.inserted} metadata_fetched=${metadataResult.processed} metadata_failed=${metadataResult.failed} tweets_embedded=${embeddingResult.tweets.processed} links_embedded=${embeddingResult.links.processed} embedding_failures=${embeddingResult.tweets.failed + embeddingResult.links.failed}`,
    );
  } catch (error) {
    const { failureClass, retryable } = classifySyncFailure(
      currentStage,
      error,
    );
    if (options.continuous) {
      console.error("FEED_GAP stage=" + currentStage + " reason=" + gapReason(currentStage, error));
    } else {
      console.error("Fatal error:", error);
    }
    console.log(
      `SYNC_RESULT status=failed stage=${currentStage} class=${failureClass} retryable=${retryable}`,
    );
    process.exit(1);
  }
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    const { failureClass, retryable } = classifySyncFailure(
      "twitter_auth",
      error,
    );
    console.error("Fatal error:", error);
    console.log(
      `SYNC_RESULT status=failed stage=init class=${failureClass} retryable=${retryable}`,
    );
    process.exit(1);
  });
}
