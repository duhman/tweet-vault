import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  chmod,
  constants,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { TwitterClient } from "@steipete/bird";
import { getStats, upsertTweets } from "../src/utils/supabase.js";
import { getVaultHealth } from "../src/utils/health.js";
import {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_RETRY_AFTER_MS,
  createResilientFetch,
  isTransientNetworkError,
  withTransientRetry,
  type FetchLike,
} from "../src/utils/resilient-fetch.js";
import {
  attachBodySafeFetchTimeout,
  classifySyncFailure,
  fetchTimeline,
  resolveCurrentUser,
} from "../scripts/sync-from-bird.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("exports expected default transport policy constants", () => {
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 25_000);
  assert.equal(DEFAULT_MAX_ATTEMPTS, 4);
  assert.equal(DEFAULT_BASE_DELAY_MS, 1_000);
  assert.equal(MAX_RETRY_AFTER_MS, 15_000);
});

test("createResilientFetch retries transient socket errors with backoff and connection: close", async () => {
  const seenConnections: Array<string | null> = [];
  const sleepDelays: number[] = [];
  const warnings: string[] = [];
  let calls = 0;

  const baseFetch: FetchLike = async (_input, init) => {
    calls += 1;
    const headers = new Headers(init?.headers);
    seenConnections.push(headers.get("connection"));
    if (calls < 3) {
      throw new TypeError(
        "ECONNRESET: The socket connection was closed unexpectedly.",
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const resilientFetch = createResilientFetch({
    label: "supabase",
    baseFetch,
    maxAttempts: 4,
    baseDelayMs: 500,
    allowedLogPaths: new Set(["/rest/v1/tweets"]),
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: (message) => warnings.push(message),
  });

  const res = await resilientFetch(
    "https://example.supabase.co/rest/v1/tweets?on_conflict=tweet_id",
    {
      method: "POST",
      headers: { "x-custom": "1", Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify([{ tweet_id: "1" }]),
    },
  );

  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(seenConnections, [null, "close", "close"]);
  assert.deepEqual(sleepDelays, [500, 1000]);
  assert.equal(warnings.length, 2);
});

test("createResilientFetch aborts a hung request after timeoutMs and recovers on retry", async () => {
  const sleepDelays: number[] = [];
  let calls = 0;

  const baseFetch: FetchLike = async (_input, init) => {
    calls += 1;
    if (calls === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted", "AbortError")),
          { once: true },
        );
      });
    }
    return new Response("recovered", { status: 200 });
  };

  const resilientFetch = createResilientFetch({
    label: "supabase",
    baseFetch,
    timeoutMs: 25,
    maxAttempts: 3,
    baseDelayMs: 10,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: () => {},
  });

  const res = await resilientFetch("https://example.supabase.co/rest/v1/tweets", {
    method: "GET",
  });

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "recovered");
  assert.equal(calls, 2);
  assert.deepEqual(sleepDelays, [10]);
});

test("createResilientFetch and attachBodySafeFetchTimeout enforce timeoutMs and caller abort after headers arrive", async () => {
  const openResponses: Array<{ end: () => void }> = [];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("partial-");
    openResponses.push(res);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const serverUrl = `http://127.0.0.1:${address.port}/stream`;

  try {
    const timedFetch = createResilientFetch({
      label: "supabase",
      timeoutMs: 40,
      maxAttempts: 1,
      logger: () => {},
    });

    const resTimeout = await timedFetch(serverUrl);
    await assert.rejects(resTimeout.text(), { name: "TimeoutError" });

    const callerController = new AbortController();
    const abortableFetch = createResilientFetch({
      label: "supabase",
      timeoutMs: 5_000,
      maxAttempts: 1,
      logger: () => {},
    });

    const resAbort = await abortableFetch(serverUrl, {
      signal: callerController.signal,
    });
    const textPromise = resAbort.text();
    setTimeout(() => callerController.abort(), 15);
    await assert.rejects(textPromise, { name: "AbortError" });

    // Bird wrapper uses attachBodySafeFetchTimeout to enforce header+body deadline too
    const fakeBirdClient: {
      fetchWithTimeout?: (url: string, init?: RequestInit) => Promise<Response>;
    } = {};
    attachBodySafeFetchTimeout(fakeBirdClient, 40);
    const birdRes = await fakeBirdClient.fetchWithTimeout!(serverUrl);
    await assert.rejects(birdRes.text(), { name: "TimeoutError" });
  } finally {
    for (const res of openResponses) {
      res.end();
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("createResilientFetch does not block timeout or retry when stream cancel() never settles", async () => {
  // 1. Timed-out body read whose cancel() never resolves still rejects promptly
  const stalledCancelBody = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return new Promise(() => {});
    },
  });

  const timedFetch = createResilientFetch({
    baseFetch: async () => new Response(stalledCancelBody, { status: 200 }),
    timeoutMs: 20,
    maxAttempts: 1,
    logger: () => {},
  });

  const startBody = Date.now();
  const res = await timedFetch("https://example.supabase.co/rest/v1/tweets");
  await assert.rejects(res.text(), { name: "TimeoutError" });
  assert.ok(
    Date.now() - startBody < 150,
    "hanging cancel() must not delay body timeout rejection",
  );

  // 2. Retryable 503 response whose cancel() never resolves still retries promptly
  let calls = 0;
  const retryFetch = createResilientFetch({
    baseFetch: async () => {
      calls += 1;
      if (calls === 1) {
        const unclosable = new ReadableStream({
          cancel() {
            return new Promise(() => {});
          },
        });
        return new Response(unclosable, { status: 503 });
      }
      return new Response("ok", { status: 200 });
    },
    timeoutMs: 20,
    maxAttempts: 2,
    baseDelayMs: 5,
    sleep: async () => {},
    logger: () => {},
  });

  const startRetry = Date.now();
  const recovered = await retryFetch("https://example.supabase.co/rest/v1/tweets");
  assert.equal(recovered.status, 200);
  assert.equal(calls, 2);
  assert.ok(
    Date.now() - startRetry < 150,
    "hanging cancel() must not delay 503 retry",
  );
});

test("createResilientFetch passes through 204 No Content without failing on null body", async () => {
  const baseFetch: FetchLike = async () => new Response(null, { status: 204 });
  const resilientFetch = createResilientFetch({
    baseFetch,
    logger: () => {},
  });

  const res = await resilientFetch("https://example.supabase.co/rest/v1/tweets", {
    method: "HEAD",
  });
  assert.equal(res.status, 204);
  assert.equal(res.body, null);
});

test("createResilientFetch follows Fetch Standard signal precedence (live init.signal overrides aborted Request.signal)", async () => {
  const abortedReqController = new AbortController();
  abortedReqController.abort(new DOMException("Stale request signal", "AbortError"));
  const liveInitController = new AbortController();

  let seenAbortedOnTransport: boolean | undefined;
  const baseFetch: FetchLike = async (_input, init) => {
    seenAbortedOnTransport = init?.signal?.aborted;
    return new Response("ok", { status: 200 });
  };

  const resilientFetch = createResilientFetch({
    baseFetch,
    maxAttempts: 2,
    logger: () => {},
  });

  const req = new Request("https://example.supabase.co/rest/v1/tweets", {
    signal: abortedReqController.signal,
  });

  const res = await resilientFetch(req, { signal: liveInitController.signal });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
  assert.equal(seenAbortedOnTransport, false);
});

test("createResilientFetch does not retry when caller signal (init or Request) aborts, including during Retry-After backoff", async () => {
  const callerController = new AbortController();
  const sleepDelays: number[] = [];
  let calls = 0;

  const baseFetch: FetchLike = async (_input, init) => {
    calls += 1;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted by caller", "AbortError")),
        { once: true },
      );
      queueMicrotask(() => callerController.abort());
    });
  };

  const resilientFetch = createResilientFetch({
    baseFetch,
    timeoutMs: 5_000,
    maxAttempts: 4,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: () => {},
  });

  await assert.rejects(
    resilientFetch("https://example.supabase.co/rest/v1/tweets", {
      signal: callerController.signal,
    }),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleepDelays, []);

  // Signal carried on Request instance
  const reqController = new AbortController();
  let reqCalls = 0;
  const reqFetch = createResilientFetch({
    baseFetch: async (_input, init) => {
      reqCalls += 1;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted via Request.signal", "AbortError")),
          { once: true },
        );
        queueMicrotask(() => reqController.abort());
      });
    },
    timeoutMs: 5_000,
    maxAttempts: 4,
    logger: () => {},
  });

  await assert.rejects(
    reqFetch(
      new Request("https://example.supabase.co/rest/v1/tweets", {
        signal: reqController.signal,
      }),
    ),
    { name: "AbortError" },
  );
  assert.equal(reqCalls, 1);

  // Caller aborts during Retry-After backoff: exits immediately without waiting full delay or retrying
  const backoffController = new AbortController();
  let backoffCalls = 0;
  const backoffFetch = createResilientFetch({
    baseFetch: async () => {
      backoffCalls += 1;
      return new Response("busy", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    },
    maxAttempts: 4,
    logger: () => {},
  });

  const startedAt = Date.now();
  setTimeout(() => backoffController.abort(), 20);
  await assert.rejects(
    backoffFetch("https://example.supabase.co/rest/v1/tweets", {
      signal: backoffController.signal,
    }),
    { name: "AbortError" },
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(backoffCalls, 1);
  assert.ok(elapsedMs < 1_000, `expected early abort during backoff, took ${elapsedMs}ms`);
});

test("createResilientFetch retries transient HTTP statuses, honors capped Retry-After, and cancels retry body", async () => {
  const transientStatuses = [408, 429, 502, 503, 504, 520, 522, 524];

  for (const status of transientStatuses) {
    const sleepDelays: number[] = [];
    let cancelled = 0;
    let calls = 0;

    const baseFetch: FetchLike = async () => {
      calls += 1;
      if (calls === 1) {
        const body = new ReadableStream({
          cancel() {
            cancelled += 1;
          },
        });
        return new Response(body, {
          status,
          headers: status === 429 ? { "Retry-After": "999" } : undefined,
        });
      }
      return new Response("ok", { status: 200 });
    };

    const resilientFetch = createResilientFetch({
      baseFetch,
      maxAttempts: 2,
      baseDelayMs: 250,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      logger: () => {},
    });

    const res = await resilientFetch("https://example.supabase.co/rest/v1/tweets");
    assert.equal(res.status, 200, `status ${status} should recover on retry`);
    assert.equal(calls, 2);
    assert.equal(cancelled, 1, `status ${status} response body should cancel before retry`);
    assert.deepEqual(sleepDelays, [
      status === 429 ? MAX_RETRY_AFTER_MS : 250,
    ]);
  }
});

test("createResilientFetch enforces exact Prefer tokens and idempotent-only POST retries", async () => {
  const seenSyncStateConn: Array<string | null> = [];
  let plainPostCalls = 0;

  const resilientFetch = createResilientFetch({
    label: "supabase",
    safePostPaths: new Set(["/rest/v1/rpc/vault_stats"]),
    baseFetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.includes("/rest/v1/sync_state") || url.includes("/rest/v1/partial_prefer")) {
        plainPostCalls += 1;
        seenSyncStateConn.push(headers.get("connection"));
        throw new TypeError("ECONNRESET: The socket connection was closed unexpectedly.");
      }
      if (url.includes("/rest/v1/tweets") || url.includes("/rest/v1/rpc/vault_stats")) {
        if (headers.get("connection") !== "close") {
          throw new TypeError("ECONNRESET: The socket connection was closed unexpectedly.");
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    },
    maxAttempts: 3,
    baseDelayMs: 1,
    sleep: async () => {},
    logger: () => {},
  });

  const sb = createClient("https://example.supabase.co", "stub-key", {
    db: { schema: "tweet_vault" },
    global: { fetch: resilientFetch as typeof fetch },
  });

  // Plain INSERT on sync_state MUST NOT retry (only 1 call) and uses connection: close
  const insertRes = await sb.from("sync_state").insert({ sync_type: "bird" });
  assert.equal(plainPostCalls, 1);
  assert.deepEqual(seenSyncStateConn, ["close"]);
  assert.ok(insertRes.error, "plain insert should surface error without retrying");

  // Partial or semicolon-parameterized Prefer tokens MUST NOT mark ordinary POSTs retryable
  for (const badPrefer of [
    "x-resolution=merge-duplicates",
    "resolution=merge-duplicates-extra",
    "foo=bar; resolution=merge-duplicates",
  ]) {
    plainPostCalls = 0;
    await assert.rejects(
      resilientFetch("https://example.supabase.co/rest/v1/partial_prefer", {
        method: "POST",
        headers: { Prefer: badPrefer },
        body: "{}",
      }),
      /ECONNRESET/,
    );
    assert.equal(plainPostCalls, 1, `Prefer=${badPrefer} must not retry`);
  }

  // Comma-separated Prefer values containing exact resolution=merge-duplicates DO retry
  const commaRes = await resilientFetch(
    "https://example.supabase.co/rest/v1/tweets",
    {
      method: "POST",
      headers: { Prefer: "return=representation, resolution=merge-duplicates" },
      body: "[]",
    },
  );
  assert.equal(commaRes.status, 200);

  // Upsert on tweets sends Prefer: resolution=merge-duplicates and DOES retry
  const upsertRes = await sb
    .from("tweets")
    .upsert([{ tweet_id: "1", author_username: "a", content: "hi" }], {
      onConflict: "tweet_id",
    });
  assert.equal(upsertRes.error, null);

  // Explicit safePostPaths RPC DOES retry
  const rpcRes = await sb.rpc("vault_stats");
  assert.equal(rpcRes.error, null);
  assert.deepEqual(rpcRes.data, { ok: true });
});

test("createResilientFetch does not retry HTTP 500 or 4xx responses (preserves SQLSTATE 57014)", async () => {
  for (const status of [400, 401, 403, 404, 500]) {
    let calls = 0;
    const sleepDelays: number[] = [];

    const baseFetch: FetchLike = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ code: status === 500 ? "57014" : "ERR" }),
        { status },
      );
    };

    const resilientFetch = createResilientFetch({
      baseFetch,
      maxAttempts: 4,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      logger: () => {},
    });

    const res = await resilientFetch("https://example.supabase.co/rest/v1/tweets", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: "[]",
    });

    assert.equal(res.status, status);
    assert.equal(calls, 1, `status ${status} must not be retried`);
    assert.deepEqual(sleepDelays, []);
  }
});

test("createResilientFetch does not retry non-replayable ReadableStream bodies", async () => {
  let calls = 0;
  const sleepDelays: number[] = [];

  const baseFetch: FetchLike = async () => {
    calls += 1;
    throw new TypeError("ECONNRESET: The socket connection was closed unexpectedly.");
  };

  const resilientFetch = createResilientFetch({
    baseFetch,
    maxAttempts: 4,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: () => {},
  });

  const streamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
    },
  });

  await assert.rejects(
    resilientFetch("https://example.supabase.co/rest/v1/tweets", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: streamBody,
    }),
    /ECONNRESET/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleepDelays, []);

  calls = 0;
  const requestWithStream = new Request("https://example.supabase.co/rest/v1/tweets", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    }),
  });

  await assert.rejects(resilientFetch(requestWithStream), /ECONNRESET/);
  assert.equal(calls, 1);
});

test("createResilientFetch throws final error or returns final retryable response when maxAttempts exhausted", async () => {
  const sleepDelays: number[] = [];
  let calls = 0;

  const baseFetchError: FetchLike = async () => {
    calls += 1;
    throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
  };

  const resilientErrorFetch = createResilientFetch({
    baseFetch: baseFetchError,
    maxAttempts: 3,
    baseDelayMs: 100,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: () => {},
  });

  await assert.rejects(
    resilientErrorFetch("https://example.supabase.co/rest/v1/tweets"),
    /ETIMEDOUT/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleepDelays, [100, 200]);

  calls = 0;
  sleepDelays.length = 0;
  const baseFetch503: FetchLike = async () => {
    calls += 1;
    return new Response("down", { status: 503 });
  };

  const resilient503Fetch = createResilientFetch({
    baseFetch: baseFetch503,
    maxAttempts: 3,
    baseDelayMs: 100,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    logger: () => {},
  });

  const finalRes = await resilient503Fetch("https://example.supabase.co/rest/v1/tweets");
  assert.equal(finalRes.status, 503);
  assert.equal(calls, 3);
  assert.deepEqual(sleepDelays, [100, 200]);
});

test("createResilientFetch uses strict allowedLogPaths and redacts arbitrary /rest/v1/ paths and tokens", async () => {
  const warnings: string[] = [];
  let calls = 0;

  const baseFetch: FetchLike = async () => {
    calls += 1;
    if (calls === 1) {
      throw new TypeError(
        "ECONNRESET while sending Bearer tok_secret_in_error_msg",
      );
    }
    return new Response("ok", { status: 200 });
  };

  const resilientFetch = createResilientFetch({
    label: "supabase",
    allowedLogPaths: new Set(["/rest/v1/tweets"]),
    baseFetch,
    maxAttempts: 2,
    baseDelayMs: 10,
    sleep: async () => {},
    logger: (message) => warnings.push(message),
  });

  // Unlisted /rest/v1/<secret> path MUST be redacted
  await resilientFetch(
    "https://example.supabase.co/rest/v1/tok_secret_in_path?apikey=tok_secret_in_query&select=*",
    {
      method: "GET",
      headers: {
        Authorization: "Bearer tok_secret_in_header",
        apikey: "tok_secret_apikey_header",
      },
    },
  );

  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /supabase: GET \[path redacted\] failed \(ECONNRESET\), retrying \(2\/2\) in 10ms/,
  );
  assert.doesNotMatch(warnings[0], /tok_secret_in_error_msg/);
  assert.doesNotMatch(warnings[0], /tok_secret_in_path/);
  assert.doesNotMatch(warnings[0], /tok_secret_in_query/);
  assert.doesNotMatch(warnings[0], /tok_secret_in_header/);
  assert.doesNotMatch(warnings[0], /tok_secret_apikey_header/);

  // Explicitly allowlisted path is logged cleanly without query parameters
  warnings.length = 0;
  calls = 0;
  await resilientFetch(
    "https://example.supabase.co/rest/v1/tweets?apikey=tok_secret_query2",
    { method: "GET" },
  );
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /supabase: GET \/rest\/v1\/tweets failed \(ECONNRESET\)/,
  );
  assert.doesNotMatch(warnings[0], /tok_secret_query2/);
});

test("isTransientNetworkError uses allowlisted HTTP statuses and rejects 4xx/500 even with timeout wording", () => {
  assert.equal(
    isTransientNetworkError(
      new TypeError("ECONNRESET: The socket connection was closed unexpectedly."),
    ),
    true,
  );
  assert.equal(
    isTransientNetworkError(new Error("getaddrinfo ENOTFOUND x.com")),
    true,
  );
  assert.equal(
    isTransientNetworkError(new Error("HTTP 408: Request Timeout")),
    true,
  );
  assert.equal(
    isTransientNetworkError(new Error("HTTP 503: Service Unavailable")),
    true,
  );
  assert.equal(
    isTransientNetworkError(
      new Error("wrapper", {
        cause: Object.assign(new Error("failed"), { code: "UND_ERR_SOCKET" }),
      }),
    ),
    true,
  );
  assert.equal(
    isTransientNetworkError(new DOMException("The operation timed out.", "TimeoutError")),
    true,
  );

  for (const nonRetryable of [
    "Could not authenticate with Twitter",
    "Both authToken and ct0 cookies are required",
    "HTTP 401: Unauthorized",
    "HTTP 401: request timed out",
    "HTTP 403: Forbidden",
    "HTTP 404: Not Found",
    "HTTP 412: timed out",
    "HTTP 418: request timed out",
    "HTTP 500: Internal Server Error",
  ]) {
    assert.equal(
      isTransientNetworkError(new Error(nonRetryable)),
      false,
      `expected non-transient for: ${nonRetryable}`,
    );
  }
});

test("withTransientRetry retries transient errors and fails fast on permanent auth/4xx errors", async () => {
  const sleepDelays: number[] = [];
  let calls = 0;

  const value = await withTransientRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error("getaddrinfo ENOTFOUND x.com");
      if (calls === 2) throw new Error("HTTP 503: Service Unavailable");
      return "ok";
    },
    {
      label: "twitter-likes",
      maxAttempts: 4,
      baseDelayMs: 200,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      logger: () => {},
    },
  );

  assert.equal(value, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(sleepDelays, [200, 400]);

  for (const permanentMsg of [
    "Could not authenticate with Twitter",
    "Both authToken and ct0 cookies are required",
    "HTTP 401: Unauthorized",
    "HTTP 401: request timed out",
    "HTTP 412: timed out",
    "HTTP 418: request timed out",
    "HTTP 403: Forbidden",
    "HTTP 404: Not Found",
  ]) {
    let permCalls = 0;
    const permSleeps: number[] = [];

    await assert.rejects(
      withTransientRetry(
        async () => {
          permCalls += 1;
          throw new Error(permanentMsg);
        },
        {
          maxAttempts: 4,
          sleep: async (ms) => {
            permSleeps.push(ms);
          },
          logger: () => {},
        },
      ),
      { message: permanentMsg },
    );
    assert.equal(permCalls, 1, `should fail fast on: ${permanentMsg}`);
    assert.deepEqual(permSleeps, []);
  }
});

test("classifySyncFailure marks record_sync non-retryable and classifies terminal sync failures", () => {
  const econnreset = new TypeError(
    "ECONNRESET: The socket connection was closed unexpectedly.",
  );
  assert.deepEqual(classifySyncFailure("record_sync", econnreset), {
    failureClass: "econnreset",
    retryable: false,
  });
  assert.deepEqual(classifySyncFailure("upsert_tweets", econnreset), {
    failureClass: "econnreset",
    retryable: true,
  });
  assert.deepEqual(
    classifySyncFailure("twitter_bookmarks", new Error("HTTP 408: Request Timeout")),
    { failureClass: "http_408", retryable: true },
  );
  assert.deepEqual(
    classifySyncFailure(
      "twitter_auth",
      new Error("Could not authenticate with Twitter"),
    ),
    { failureClass: "twitter_auth", retryable: false },
  );
  assert.deepEqual(
    classifySyncFailure("upsert_tweets", { code: "57014", message: "timeout" }),
    { failureClass: "pg_statement_timeout", retryable: false },
  );
});

test("attachBodySafeFetchTimeout aborts stalled Bird query-ID discovery sockets and bounds multi-ID fallbacks", async () => {
  const savedNodeEnv = process.env.NODE_ENV;
  const savedGlobalFetch = globalThis.fetch;
  delete process.env.NODE_ENV;

  let discoveryClosed = false;
  const openSockets = new Set<import("node:net").Socket>();
  const server = createServer((req, res) => {
    openSockets.add(req.socket);
    req.on("close", () => {
      openSockets.delete(req.socket);
      if (!req.url?.includes("/Bookmarks")) {
        discoveryClosed = true;
      }
    });
    if (req.url?.includes("/Bookmarks")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.write("<html><body>stalled");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const rewritten = raw.replace(/^https:\/\/x\.com/, baseUrl);
    return savedGlobalFetch(rewritten, init);
  }) as typeof fetch;

  try {
    const client = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 35,
    });
    attachBodySafeFetchTimeout(client, 35);

    const startedAt = Date.now();
    const res = await client.getBookmarks(1);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.success, false);
    assert.ok(
      elapsedMs < 150,
      `expected getBookmarks with stalled discovery to settle quickly, took ${elapsedMs}ms`,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      discoveryClosed,
      true,
      "expected aborted query-ID discovery socket to close",
    );

    // Slow fallback query IDs on getBookmarks, getAllBookmarks, getLikes, and getAllLikes must obey the single operation deadline
    for (const op of [
      "bookmarks",
      "allBookmarks",
      "likes",
      "allLikes",
    ] as const) {
      const slowClient = new TwitterClient({
        cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
        timeoutMs: 30,
      });
      (slowClient as any).getCurrentUser = async () => ({
        success: true,
        user: { id: "12345", username: "test", name: "Test" },
      });
      attachBodySafeFetchTimeout(slowClient, 30, async (_input, init) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 20);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
        return new Response(JSON.stringify({ errors: [{ message: "fail" }] }), {
          status: 404,
        });
      });

      const opStart = Date.now();
      const opRes =
        op === "bookmarks"
          ? await slowClient.getBookmarks(1)
          : op === "allBookmarks"
            ? await slowClient.getAllBookmarks()
            : op === "likes"
              ? await slowClient.getLikes(1)
              : await slowClient.getAllLikes();
      const opElapsed = Date.now() - opStart;
      assert.equal(opRes.success, false);
      assert.ok(
        opElapsed < 80,
        `expected slow ${op} fallbacks to obey 30ms operation deadline, took ${opElapsed}ms`,
      );
    }

    // Bird 404 followed by HTTP 500 must skip discovery, stop before a second 500, and classify as non-retryable http_500
    let qidCalls = 0;
    let mixed500Calls = 0;
    const client404Then500 = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 40,
    });
    attachBodySafeFetchTimeout(client404Then500, 40, async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/Bookmarks")) {
        qidCalls += 1;
        if (qidCalls === 1) {
          return new Response("not found", { status: 404 });
        }
        mixed500Calls += 1;
        return new Response("internal error", { status: 500 });
      }
      return new Response("unexpected", { status: 500 });
    });
    const res404Then500 = await client404Then500.getBookmarks(1);
    assert.equal(res404Then500.success, false);
    assert.equal(mixed500Calls, 1);
    assert.deepEqual(
      classifySyncFailure("twitter_bookmarks", new Error(res404Then500.error)),
      { failureClass: "http_500", retryable: false },
    );

    // Bird HTTP 500 must make a single request (no internal 3x retry) and stay non-retryable
    let bookmark500Calls = 0;
    const client500 = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    attachBodySafeFetchTimeout(client500, 100, async () => {
      bookmark500Calls += 1;
      return new Response("internal error", { status: 500 });
    });
    const res500 = await client500.getBookmarks(1);
    assert.equal(res500.success, false);
    assert.equal(bookmark500Calls, 1);
    assert.deepEqual(
      classifySyncFailure("twitter_bookmarks", new Error(res500.error)),
      { failureClass: "http_500", retryable: false },
    );

    // Discovery HTTP 403 must not set nonRetryableStatus or block fallback timeline recovery
    let sawDiscovery = false;
    let discovery403Calls = 0;
    let timelineAfterDiscoveryCalls = 0;
    const clientDiscovery403 = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    attachBodySafeFetchTimeout(clientDiscovery403, 100, async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/Bookmarks")) {
        if (!sawDiscovery) {
          return new Response("not found", { status: 404 });
        }
        timelineAfterDiscoveryCalls += 1;
        return new Response(
          JSON.stringify({
            data: {
              bookmark_timeline_v2: {
                timeline: { instructions: [] },
              },
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      sawDiscovery = true;
      discovery403Calls += 1;
      return new Response("forbidden", { status: 403 });
    });
    const resDiscovery403 = await clientDiscovery403.getBookmarks(1);
    assert.equal(resDiscovery403.success, true);
    assert.ok(discovery403Calls >= 1);
    assert.equal(timelineAfterDiscoveryCalls, 1);
  } finally {
    globalThis.fetch = savedGlobalFetch;
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
    for (const sock of openSockets) sock.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("upsertTweets preserves authoritative httpStatus even when response body spoofs status, code, or primitive string", async () => {
  for (const [status, body] of [
    [412, { message: "request timed out" }],
    [412, "HTTP 503"],
    [418, { message: "request timed out" }],
    [500, { message: "request timed out" }],
    [500, { message: "request timed out", status: "error" }],
    [500, { message: "request timed out", status: 503 }],
    [500, { code: "ECONNRESET", message: "socket reset" }],
  ] as const) {
    const sb = createClient("https://example.supabase.co", "stub-key", {
      db: { schema: "tweet_vault" },
      global: {
        fetch: createResilientFetch({
          label: "supabase",
          maxAttempts: 2,
          baseDelayMs: 1,
          sleep: async () => {},
          logger: () => {},
          baseFetch: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if ((init?.method ?? "GET").toUpperCase() === "GET" && url.includes("select=tweet_id")) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            });
          },
        }) as typeof fetch,
      },
    });

    let caught: unknown;
    try {
      await upsertTweets(
        [{ tweet_id: "1", author_username: "alice", content: "hello" }],
        sb as any,
      );
    } catch (error) {
      caught = error;
    }

    assert.ok(caught, `expected HTTP ${status} to throw`);
    assert.equal((caught as { httpStatus?: number }).httpStatus, status);
    assert.deepEqual(classifySyncFailure("upsert_tweets", caught), {
      failureClass: `http_${status}`,
      retryable: false,
    });
  }
});

test("upsertTweets throws and classifies by HTTP status even when error JSON body is falsy", async () => {
  for (const [status, retryable] of [
    [503, true],
    [412, false],
  ] as const) {
    for (const body of [null, false, 0, ""] as const) {
      for (const failOn of ["POST", "GET"] as const) {
        const sb = createClient("https://example.supabase.co", "stub-key", {
          db: { schema: "tweet_vault" },
          global: {
            fetch: createResilientFetch({
              label: "supabase",
              maxAttempts: 2,
              baseDelayMs: 1,
              sleep: async () => {},
              logger: () => {},
              baseFetch: async (input, init) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                const method = (init?.method ?? "GET").toUpperCase();
                if (method === "GET" && url.includes("select=tweet_id")) {
                  if (failOn === "GET") {
                    return new Response(JSON.stringify(body), {
                      status,
                      headers: { "content-type": "application/json" },
                    });
                  }
                  return new Response(JSON.stringify([]), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  });
                }
                return new Response(JSON.stringify(body), {
                  status,
                  headers: { "content-type": "application/json" },
                });
              },
            }) as typeof fetch,
          },
        });

        let caught: unknown;
        try {
          await upsertTweets(
            [{ tweet_id: "1", author_username: "alice", content: "hello" }],
            sb as any,
          );
        } catch (error) {
          caught = error;
        }

        assert.ok(
          caught,
          `expected ${failOn} HTTP ${status} with JSON ${JSON.stringify(body)} to throw`,
        );
        assert.equal((caught as { httpStatus?: number }).httpStatus, status);
        assert.deepEqual(classifySyncFailure("upsert_tweets", caught), {
          failureClass: `http_${status}`,
          retryable,
        });
      }
    }
  }
});

test("attachBodySafeFetchTimeout lets getCurrentUser recover past 403 while sharing the operation deadline", async () => {
  // Direct getCurrentUser(): endpoint #1 403 -> endpoint #2 200
  const directUrls: string[] = [];
  const directClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(directClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    directUrls.push(url);
    if (url.includes("x.com/i/api/account/settings.json")) {
      return new Response("forbidden", { status: 403 });
    }
    if (url.includes("api.twitter.com/1.1/account/settings.json")) {
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
  const directUser = await (directClient as unknown as {
    getCurrentUser: () => Promise<{
      success: boolean;
      user?: { id: string; username: string; name: string };
      error?: string;
    }>;
  }).getCurrentUser();
  assert.equal(directUser.success, true);
  assert.equal(directUser.user?.username, "alice");
  assert.equal(directUser.user?.id, "42");
  assert.equal(directUrls.length, 2);

  // Nested getLikes(): inner getCurrentUser() hits 403 then 200, outer /Likes hits 200
  const likesUrls: string[] = [];
  const likesClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(likesClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    likesUrls.push(url);
    if (url.includes("x.com/i/api/account/settings.json")) {
      return new Response("forbidden", { status: 403 });
    }
    if (url.includes("api.twitter.com/1.1/account/settings.json")) {
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/Likes")) {
      return new Response(
        JSON.stringify({
          data: {
            user: {
              result: {
                timeline: {
                  timeline: { instructions: [] },
                },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
  const likesRes = await likesClient.getLikes(1);
  assert.equal(likesRes.success, true);
  assert.deepEqual(likesRes.tweets, []);
  assert.ok(likesUrls.some((u) => u.includes("/Likes")));

  // Stalling getCurrentUser() still respects the operation deadline
  const stalledClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 40,
  });
  attachBodySafeFetchTimeout(stalledClient, 40, (_input, init) => {
    return new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });
  });
  const startedAt = Date.now();
  const stalledUser = await (stalledClient as unknown as {
    getCurrentUser: () => Promise<{ success: boolean; error?: string }>;
  }).getCurrentUser();
  const elapsedMs = Date.now() - startedAt;
  assert.equal(stalledUser.success, false);
  assert.ok(elapsedMs < 150, `expected stalled getCurrentUser to abort within deadline, took ${elapsedMs}ms`);
});

test("getVaultHealth records a warning when get_recent_cron_runs fails with falsy error JSON bodies", async () => {
  for (const status of [503, 412] as const) {
    for (const body of [null, false, 0, ""] as const) {
      const supabaseClient = createClient("https://example.supabase.co", "stub-key", {
        db: { schema: "tweet_vault" },
        global: {
          fetch: createResilientFetch({
            label: "supabase",
            maxAttempts: 1,
            sleep: async () => {},
            logger: () => {},
            baseFetch: async (input) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              if (url.includes("/rest/v1/rpc/vault_stats")) {
                return new Response(
                  JSON.stringify({
                    total_tweets: 10,
                    total_links: 4,
                    tweets_with_embeddings: 8,
                    links_with_embeddings: 2,
                    likes_count: 3,
                    bookmarks_count: 7,
                    top_authors: [],
                    top_domains: [],
                    last_sync: null,
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              if (url.includes("/rest/v1/sync_state")) {
                return new Response(JSON.stringify([]), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              }
              return new Response(null, {
                status: 200,
                headers: {
                  "content-range": "*/0",
                  "content-type": "application/json",
                },
              });
            },
          }) as typeof fetch,
        },
      });

      const publicSupabaseClient = createClient("https://example.supabase.co", "stub-key", {
        db: { schema: "public" },
        global: {
          fetch: createResilientFetch({
            label: "supabase-public",
            maxAttempts: 1,
            sleep: async () => {},
            logger: () => {},
            baseFetch: async () =>
              new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              }),
          }) as typeof fetch,
        },
      });

      const health = await getVaultHealth({
        includeCron: true,
        supabaseClient,
        publicSupabaseClient,
      });

      assert.deepEqual(health.cron_jobs, []);
      assert.equal(health.warnings.length, 1);
      assert.match(health.warnings[0]!, /^cron_status_unavailable:\S/);
    }
  }
});

test("getStats throws rather than returning zero totals when RPC and fallback queries fail with falsy error bodies", async () => {
  for (const status of [503, 412] as const) {
    for (const body of [null, false, 0, ""] as const) {
      for (const failStage of ["all", "last_fallback_query"] as const) {
        const sb = createClient("https://example.supabase.co", "stub-key", {
          db: { schema: "tweet_vault" },
          global: {
            fetch: createResilientFetch({
              label: "supabase",
              maxAttempts: 1,
              sleep: async () => {},
              logger: () => {},
              baseFetch: async (input) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
                if (failStage === "last_fallback_query") {
                  if (url.includes("/rest/v1/rpc/vault_stats")) {
                    return new Response(
                      JSON.stringify({
                        code: "PGRST202",
                        message:
                          "Could not find the function tweet_vault.vault_stats in the schema cache",
                      }),
                      {
                        status: 404,
                        headers: { "content-type": "application/json" },
                      },
                    );
                  }
                  if (!url.includes("/rest/v1/sync_state")) {
                    return new Response(JSON.stringify([]), {
                      status: 200,
                      headers: {
                        "content-range": "*/0",
                        "content-type": "application/json",
                      },
                    });
                  }
                }
                return new Response(JSON.stringify(body), {
                  status,
                  headers: { "content-type": "application/json" },
                });
              },
            }) as typeof fetch,
          },
        });

        let caught: unknown;
        try {
          await getStats(sb);
        } catch (error) {
          caught = error;
        }

        assert.ok(
          caught,
          `expected getStats (${failStage}) HTTP ${status} with JSON ${JSON.stringify(body)} to throw`,
        );
        assert.equal((caught as { httpStatus?: number }).httpStatus, status);
      }
    }
  }
});

test("getStats propagates non-missing vault_stats RPC failures even when fallback table reads would succeed", async () => {
  const rpcFailureCases: Array<{ status: number; body: unknown }> = [
    ...([503, 412] as const).flatMap((status) =>
      ([null, false, 0, ""] as const).map((body) => ({ status, body })),
    ),
    { status: 500, body: { code: "PGRST500", message: "internal error" } },
    { status: 404, body: { message: "not found" } },
    {
      status: 404,
      body: {
        code: "42P01",
        message: 'relation "tweet_vault.tweet_interactions" does not exist',
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function tweet_vault.missing_helper() does not exist",
      },
    },
    {
      status: 404,
      body: {
        code: "42P01",
        message: 'relation "vault_stats" does not exist',
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function missing_helper(tweet_vault.vault_stats) does not exist",
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function public.vault_stats(integer) does not exist",
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function public.vault_stats() does not exist",
      },
    },
    {
      status: 404,
      body: {
        code: "PGRST202",
        message:
          "Could not find the function tweet_vault.vault_stats(integer) in the schema cache",
      },
    },
    {
      status: 404,
      body: {
        code: "PGRST202",
        message:
          "Could not find the function public.vault_stats without parameters in the schema cache",
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function tweet_vault.VAULT_STATS() does not exist",
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: 'function tweet_vault."VAULT_STATS"() does not exist',
      },
    },
    {
      status: 404,
      body: {
        code: "42883",
        message: "function TWEET_VAULT.vault_stats() does not exist",
      },
    },
  ];

  for (const { status, body } of rpcFailureCases) {
    let fallbackQueried = false;
    const sb = createClient("https://example.supabase.co", "stub-key", {
      db: { schema: "tweet_vault" },
      global: {
        fetch: createResilientFetch({
          label: "supabase",
          maxAttempts: 1,
          sleep: async () => {},
          logger: () => {},
          baseFetch: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.includes("/rest/v1/rpc/vault_stats")) {
              return new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
              });
            }
            fallbackQueried = true;
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: {
                "content-range": "*/0",
                "content-type": "application/json",
              },
            });
          },
        }) as typeof fetch,
      },
    });

    let caught: unknown;
    try {
      await getStats(sb);
    } catch (error) {
      caught = error;
    }

    assert.ok(caught, `expected vault_stats HTTP ${status} to throw`);
    assert.equal((caught as { httpStatus?: number }).httpStatus, status);
    assert.equal(fallbackQueried, false);
  }

  // Genuine missing vault_stats 42883 and PGRST202 without-parameters trigger fallback reads cleanly
  for (const rpcMissingBody of [
    {
      code: "42883",
      message: "function tweet_vault.vault_stats() does not exist",
    },
    {
      code: "PGRST202",
      message:
        "Could not find the function tweet_vault.vault_stats without parameters in the schema cache",
    },
  ] as const) {
    let fallbackUsedOnMissingVaultStats = false;
    const fallbackSb = createClient("https://example.supabase.co", "stub-key", {
      db: { schema: "tweet_vault" },
      global: {
        fetch: createResilientFetch({
          label: "supabase",
          maxAttempts: 1,
          sleep: async () => {},
          logger: () => {},
          baseFetch: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.includes("/rest/v1/rpc/vault_stats")) {
              return new Response(JSON.stringify(rpcMissingBody), {
                status: 404,
                headers: { "content-type": "application/json" },
              });
            }
            fallbackUsedOnMissingVaultStats = true;
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: {
                "content-range": "*/0",
                "content-type": "application/json",
              },
            });
          },
        }) as typeof fetch,
      },
    });
    const fallbackStats = await getStats(fallbackSb);
    assert.equal(fallbackUsedOnMissingVaultStats, true);
    assert.equal(fallbackStats.total_tweets, 0);
  }
});

test("attachBodySafeFetchTimeout gives each healthy paginated timeline page a fresh deadline", async () => {
  const makeTimelineInstructions = (tweetId: string, nextCursor?: string) => [
    {
      entries: [
        {
          content: {
            itemContent: {
              tweet_results: {
                result: {
                  rest_id: tweetId,
                  core: {
                    user_results: {
                      result: {
                        rest_id: "u1",
                        legacy: { screen_name: "alice", name: "Alice" },
                      },
                    },
                  },
                  legacy: { full_text: `Tweet ${tweetId}` },
                },
              },
            },
          },
        },
        ...(nextCursor
          ? [{ content: { cursorType: "Bottom", value: nextCursor } }]
          : []),
      ],
    },
  ];

  const waitPageDelay = async (ms: number, signal?: AbortSignal | null) => {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
    });
  };

  // getAllBookmarks: 3 pages x ~22ms = ~66ms total under a 45ms per-page timeout
  const bookmarksClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 45,
  });
  attachBodySafeFetchTimeout(bookmarksClient, 45, async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    await waitPageDelay(22, init?.signal);
    const varsParam = new URL(rawUrl).searchParams.get("variables");
    const cursor = varsParam ? (JSON.parse(varsParam) as { cursor?: string }).cursor : undefined;
    const instructions =
      !cursor
        ? makeTimelineInstructions("b1", "cursor-2")
        : cursor === "cursor-2"
          ? makeTimelineInstructions("b2", "cursor-3")
          : makeTimelineInstructions("b3");
    return new Response(
      JSON.stringify({
        data: { bookmark_timeline_v2: { timeline: { instructions } } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  const allBookmarks = await bookmarksClient.getAllBookmarks();
  assert.equal(allBookmarks.success, true);
  assert.deepEqual(
    allBookmarks.tweets.map((t) => t.id),
    ["b1", "b2", "b3"],
  );

  // getAllLikes: getCurrentUser (20ms + 403 fallback) + 3 pages x 22ms under 45ms per-page budget
  const likesClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 45,
  });
  attachBodySafeFetchTimeout(likesClient, 45, async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.includes("x.com/i/api/account/settings.json")) {
      return new Response("forbidden", { status: 403 });
    }
    if (rawUrl.includes("api.twitter.com/1.1/account/settings.json")) {
      await waitPageDelay(20, init?.signal);
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (rawUrl.includes("/Likes")) {
      await waitPageDelay(22, init?.signal);
      const varsParam = new URL(rawUrl).searchParams.get("variables");
      const cursor = varsParam ? (JSON.parse(varsParam) as { cursor?: string }).cursor : undefined;
      const instructions =
        !cursor
          ? makeTimelineInstructions("l1", "cursor-2")
          : cursor === "cursor-2"
            ? makeTimelineInstructions("l2", "cursor-3")
            : makeTimelineInstructions("l3");
      return new Response(
        JSON.stringify({
          data: { user: { result: { timeline: { timeline: { instructions } } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("unexpected", { status: 500 });
  });

  const allLikes = await likesClient.getAllLikes();
  assert.equal(allLikes.success, true);
  assert.deepEqual(
    allLikes.tweets.map((t) => t.id),
    ["l1", "l2", "l3"],
  );
});

test("createResilientFetch retries mid-body timeouts and stream stalls on replayable Supabase requests", async () => {
  const openResponses: Array<{ end: () => void }> = [];
  let attempt = 0;
  const server = createServer((_req, res) => {
    attempt += 1;
    res.writeHead(200, { "content-type": "application/json" });
    if (attempt === 1) {
      res.write('[{"tweet_id":"1"');
      openResponses.push(res);
      return;
    }
    res.end('[{"tweet_id":"1"}]');
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const serverUrl = `http://127.0.0.1:${address.port}`;

  try {
    const warnings: string[] = [];
    const sb = createClient("https://example.supabase.co", "stub-key", {
      db: { schema: "tweet_vault" },
      global: {
        fetch: createResilientFetch({
          label: "supabase",
          timeoutMs: 40,
          maxAttempts: 4,
          baseDelayMs: 5,
          sleep: async () => {},
          logger: (msg) => warnings.push(msg),
          baseFetch: (input, init) => {
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const parsed = new URL(rawUrl);
            const target = `${serverUrl}${parsed.pathname}${parsed.search}`;
            return fetch(target, init);
          },
        }) as typeof fetch,
      },
    });

    const { data, error } = await sb.from("tweets").select("tweet_id");
    assert.equal(error, null);
    assert.deepEqual(data, [{ tweet_id: "1" }]);
    assert.equal(attempt, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /failed \(request timeout\), retrying \(2\/4\)/);

    // Non-blocking mid-body stall on hanging cancel() stream also retries promptly
    let streamCalls = 0;
    const encoder = new TextEncoder();
    const streamRetryFetch = createResilientFetch({
      label: "supabase",
      timeoutMs: 25,
      maxAttempts: 2,
      baseDelayMs: 1,
      sleep: async () => {},
      logger: () => {},
      baseFetch: async () => {
        streamCalls += 1;
        if (streamCalls === 1) {
          let sentFirstChunk = false;
          const slowBody = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sentFirstChunk) {
                sentFirstChunk = true;
                controller.enqueue(encoder.encode('[{"tweet_id":"1"'));
                return;
              }
              return new Promise(() => {});
            },
            cancel() {
              return new Promise(() => {});
            },
          });
          return new Response(slowBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response('[{"tweet_id":"1"}]', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const startedAt = Date.now();
    const streamRes = await streamRetryFetch("https://example.supabase.co/rest/v1/tweets");
    const elapsedMs = Date.now() - startedAt;
    assert.equal(streamRes.status, 200);
    assert.equal(await streamRes.text(), '[{"tweet_id":"1"}]');
    assert.equal(streamCalls, 2);
    assert.ok(elapsedMs < 150, `expected body-stall retry to settle promptly, took ${elapsedMs}ms`);
  } finally {
    for (const res of openResponses) {
      res.end();
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("createResilientFetch does not replay stalled 412 or 500 error bodies on Supabase upserts", async () => {
  for (const status of [412, 500] as const) {
    const openResponses: Array<{ end: () => void }> = [];
    let postAttempts = 0;
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url?.includes("select=tweet_id")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
        return;
      }
      postAttempts += 1;
      if (postAttempts === 1) {
        res.writeHead(status, { "content-type": "application/json" });
        res.write('{"message":"rejected"');
        openResponses.push(res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${address.port}`;

    try {
      const sb = createClient("https://example.supabase.co", "stub-key", {
        db: { schema: "tweet_vault" },
        global: {
          fetch: createResilientFetch({
            label: "supabase",
            timeoutMs: 40,
            maxAttempts: 4,
            baseDelayMs: 5,
            sleep: async () => {},
            logger: () => {},
            baseFetch: (input, init) => {
              const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              const parsed = new URL(rawUrl);
              return fetch(`${serverUrl}${parsed.pathname}${parsed.search}`, init);
            },
          }) as typeof fetch,
        },
      });

      let caught: unknown;
      try {
        await upsertTweets(
          [{ tweet_id: "1", author_username: "alice", content: "hello" }],
          sb as any,
        );
      } catch (error) {
        caught = error;
      }

      assert.ok(caught, `expected stalled HTTP ${status} upsert to throw`);
      assert.equal(postAttempts, 1, `HTTP ${status} body stall must not replay POST`);
      assert.equal((caught as { httpStatus?: number }).httpStatus, status);
      assert.deepEqual(classifySyncFailure("upsert_tweets", caught), {
        failureClass: `http_${status}`,
        retryable: false,
      });
    } finally {
      for (const res of openResponses) {
        res.end();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("withTransientRetry honors Retry-After delays propagated through fetchTimeline on HTTP 429", async () => {
  for (const [retryAfterHeader, expectedDelay] of [
    ["2", 2_000],
    ["60", MAX_RETRY_AFTER_MS],
  ] as const) {
    let calls = 0;
    const delays: number[] = [];
    const client = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    attachBodySafeFetchTimeout(client, 100, async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": retryAfterHeader },
        });
      }
      return new Response(
        JSON.stringify({
          data: { bookmark_timeline_v2: { timeline: { instructions: [] } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const timeline = await withTransientRetry(
      () => fetchTimeline(client, "bookmark", { count: 1, fetchAll: false }),
      {
        label: "twitter-bookmarks",
        maxAttempts: 4,
        baseDelayMs: 1_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
        logger: () => {},
      },
    );

    assert.equal(calls, 2);
    assert.deepEqual(delays, [expectedDelay]);
    assert.deepEqual(timeline.tweets, []);
  }
});

test("createResilientFetch preserves wire HTTP 404 with null, empty, or [] bodies for PostgREST writers and stats", async () => {
  for (const responseFactory of [
    () => new Response(null, { status: 404 }),
    () => new Response("", { status: 404, headers: { "content-type": "text/plain" } }),
    () => new Response("[]", { status: 404, headers: { "content-type": "application/json" } }),
  ]) {
    let fallbackQueried = false;
    const sb = createClient("https://example.supabase.co", "stub-key", {
      db: { schema: "tweet_vault" },
      global: {
        fetch: createResilientFetch({
          label: "supabase",
          maxAttempts: 1,
          sleep: async () => {},
          logger: () => {},
          baseFetch: async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const method = (init?.method ?? "GET").toUpperCase();
            if (method === "GET" && url.includes("select=tweet_id")) {
              return new Response("[]", {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (url.includes("/rest/v1/rpc/vault_stats") || url.includes("/rest/v1/tweets")) {
              if (!url.includes("/rest/v1/rpc/vault_stats") && method === "GET") {
                fallbackQueried = true;
              }
              return responseFactory();
            }
            fallbackQueried = true;
            return new Response("[]", {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        }) as typeof fetch,
      },
    });

    let upsertErr: unknown;
    try {
      await upsertTweets(
        [{ tweet_id: "1", author_username: "alice", content: "hello" }],
        sb as any,
      );
    } catch (error) {
      upsertErr = error;
    }
    assert.ok(upsertErr, "expected wire HTTP 404 upsert to throw");
    assert.equal((upsertErr as { httpStatus?: number }).httpStatus, 404);
    assert.deepEqual(classifySyncFailure("upsert_tweets", upsertErr), {
      failureClass: "http_404",
      retryable: false,
    });

    let statsErr: unknown;
    try {
      await getStats(sb);
    } catch (error) {
      statsErr = error;
    }
    assert.ok(statsErr, "expected wire HTTP 404 getStats to throw");
    assert.equal((statsErr as { httpStatus?: number }).httpStatus, 404);
    assert.equal(fallbackQueried, false);
  }
});

test("Bird halts same-operation fallback on 404->429, preserves auth 429->404 status/delay, and never retries stalled 500", async () => {
  // 1. Bookmark QID #1 404 -> QID #2 429 (Retry-After: 2) must stop discovery/fallback, wait 2000ms, then recover
  let bookmarkCalls = 0;
  let discoveryCalls = 0;
  const bookmarkDelays: number[] = [];
  const savedNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    const bookmarkClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    attachBodySafeFetchTimeout(bookmarkClient, 100, async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/Bookmarks")) {
        discoveryCalls += 1;
        return new Response("unexpected discovery", { status: 500 });
      }
      bookmarkCalls += 1;
      if (bookmarkCalls === 1) {
        return new Response("not found", { status: 404 });
      }
      if (bookmarkCalls === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "2" },
        });
      }
      return new Response(
        JSON.stringify({
          data: { bookmark_timeline_v2: { timeline: { instructions: [] } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const recovered = await withTransientRetry(
      () => fetchTimeline(bookmarkClient, "bookmark", { count: 1, fetchAll: false }),
      {
        label: "twitter-bookmarks",
        maxAttempts: 4,
        baseDelayMs: 1_000,
        sleep: async (ms) => {
          bookmarkDelays.push(ms);
        },
        logger: () => {},
      },
    );
    assert.equal(discoveryCalls, 0);
    assert.equal(bookmarkCalls, 3);
    assert.deepEqual(bookmarkDelays, [2_000]);
    assert.deepEqual(recovered.tweets, []);
  } finally {
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
  }

  // 2. Auth endpoint #1 429 (Retry-After: 2) followed by 404s preserves httpStatus 429 + retryAfterMs across resolveCurrentUser
  let authAttempt = 0;
  const authDelays: number[] = [];
  const authClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(authClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("x.com/i/api/account/settings.json")) {
      authAttempt += 1;
      if (authAttempt === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "2" },
        });
      }
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });

  const resolvedUser = await withTransientRetry(
    async () => {
      const resolved = await resolveCurrentUser(authClient as any, async () => null);
      if (!resolved.success && resolved.error) {
        const err = new Error(resolved.error);
        const rawHttpStatus = (resolved as { httpStatus?: unknown }).httpStatus;
        if (typeof rawHttpStatus === "number" && Number.isInteger(rawHttpStatus)) {
          (err as { httpStatus?: number }).httpStatus = rawHttpStatus;
        }
        const rawRetryAfter = (resolved as { retryAfterMs?: unknown }).retryAfterMs;
        if (typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter)) {
          (err as { retryAfterMs?: number }).retryAfterMs = rawRetryAfter;
        }
        if (isTransientNetworkError(err)) {
          throw err;
        }
      }
      return resolved;
    },
    {
      label: "twitter-auth",
      maxAttempts: 4,
      baseDelayMs: 1_000,
      sleep: async (ms) => {
        authDelays.push(ms);
      },
      logger: () => {},
    },
  );
  assert.equal(authAttempt, 2);
  assert.deepEqual(authDelays, [2_000]);
  assert.equal(resolvedUser.success, true);
  assert.equal(resolvedUser.user?.username, "alice");

  // 2b. HTTP 200 non-identity HTML must not erase an earlier 429 rate-limit status/delay
  let htmlFallbackAttempt = 0;
  const htmlFallbackDelays: number[] = [];
  const htmlFallbackClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(htmlFallbackClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("x.com/i/api/account/settings.json")) {
      htmlFallbackAttempt += 1;
      if (htmlFallbackAttempt === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/settings/account")) {
      return new Response("<html><body>Sign in</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const recoveredAfterHtml = await withTransientRetry(
    async () => {
      const resolved = await resolveCurrentUser(
        htmlFallbackClient as any,
        async () => null,
      );
      if (!resolved.success && resolved.error) {
        const err = new Error(resolved.error);
        const rawHttpStatus = (resolved as { httpStatus?: unknown }).httpStatus;
        if (typeof rawHttpStatus === "number" && Number.isInteger(rawHttpStatus)) {
          (err as { httpStatus?: number }).httpStatus = rawHttpStatus;
        }
        const rawRetryAfter = (resolved as { retryAfterMs?: unknown }).retryAfterMs;
        if (typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter)) {
          (err as { retryAfterMs?: number }).retryAfterMs = rawRetryAfter;
        }
        if (isTransientNetworkError(err)) {
          throw err;
        }
      }
      return resolved;
    },
    {
      label: "twitter-auth",
      maxAttempts: 4,
      baseDelayMs: 1_000,
      sleep: async (ms) => {
        htmlFallbackDelays.push(ms);
      },
      logger: () => {},
    },
  );
  assert.equal(htmlFallbackAttempt, 2);
  assert.deepEqual(htmlFallbackDelays, [1_000]);
  assert.equal(recoveredAfterHtml.success, true);

  // 2c. A shorter Retry-After on /home must not shorten an earlier account-lookup rate-limit delay
  let sessionFailAttempt = 0;
  const longerDelayDelays: number[] = [];
  const homeShorterClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(homeShorterClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("x.com/i/api/account/settings.json")) {
      sessionFailAttempt += 1;
      if (sessionFailAttempt === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });

  const recoveredAfterHome502 = await withTransientRetry(
    () =>
      resolveCurrentUser(homeShorterClient as any, async () => {
        throw Object.assign(new Error("HTTP 502 from x.com/home"), {
          httpStatus: 502,
          retryAfterMs: 0,
        });
      }),
    {
      label: "twitter-auth",
      maxAttempts: 4,
      baseDelayMs: 1_000,
      sleep: async (ms) => {
        longerDelayDelays.push(ms);
      },
      logger: () => {},
    },
  );
  assert.equal(sessionFailAttempt, 2);
  assert.deepEqual(longerDelayDelays, [1_000]);
  assert.equal(recoveredAfterHome502.success, true);

  // 3. Stalled Bird HTTP 500 body must latch status 500 at headers and never retry
  const openResponses: Array<{ end: () => void }> = [];
  let stalled500Calls = 0;
  const server = createServer((_req, res) => {
    stalled500Calls += 1;
    res.writeHead(500, { "content-type": "text/plain" });
    res.write("partial-error");
    openResponses.push(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const serverUrl = `http://127.0.0.1:${address.port}`;

  try {
    const stalledClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 45,
    });
    attachBodySafeFetchTimeout(stalledClient, 45, (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      return fetch(`${serverUrl}${parsed.pathname}${parsed.search}`, init);
    });

    let caught500: unknown;
    try {
      await withTransientRetry(
        () => fetchTimeline(stalledClient, "bookmark", { count: 1, fetchAll: false }),
        {
          label: "twitter-bookmarks",
          maxAttempts: 4,
          baseDelayMs: 5,
          sleep: async () => {},
          logger: () => {},
        },
      );
    } catch (error) {
      caught500 = error;
    }

    assert.ok(caught500, "expected stalled HTTP 500 timeline to throw");
    assert.equal(stalled500Calls, 1);
    assert.equal((caught500 as { httpStatus?: number }).httpStatus, 500);
    assert.deepEqual(classifySyncFailure("twitter_bookmarks", caught500), {
      failureClass: "http_500",
      retryable: false,
    });
  } finally {
    for (const res of openResponses) {
      res.end();
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Bird preserves ECONNRESET across 404 fallbacks for auth and bookmarks while keeping HTTP status priority", async () => {
  // 1. Auth ECONNRESET on primary endpoint -> 404 on remaining endpoints + /home 404 -> retries and recovers
  let authPrimaryCalls = 0;
  const authDelays: number[] = [];
  const authClient = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(authClient, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("x.com/i/api/account/settings.json")) {
      authPrimaryCalls += 1;
      if (authPrimaryCalls === 1) {
        throw Object.assign(
          new TypeError("The socket connection was closed unexpectedly"),
          { code: "ECONNRESET" },
        );
      }
      return new Response(
        JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  });

  const runAuthAttempt = async () => {
    const resolved = await resolveCurrentUser(authClient as any, async () => null);
    if (
      !resolved.success &&
      (resolved.error ||
        (resolved as { transportError?: unknown }).transportError !== undefined)
    ) {
      const rawTransportError = (resolved as { transportError?: unknown }).transportError;
      const err =
        rawTransportError instanceof Error
          ? rawTransportError
          : new Error(
              resolved.error || "Twitter authentication failed",
              rawTransportError !== undefined ? { cause: rawTransportError } : undefined,
            );
      if (isTransientNetworkError(err)) {
        throw err;
      }
    }
    return resolved;
  };

  const authRecovered = await withTransientRetry(runAuthAttempt, {
    label: "twitter-auth",
    maxAttempts: 4,
    baseDelayMs: 1_000,
    sleep: async (ms) => {
      authDelays.push(ms);
    },
    logger: () => {},
  });
  assert.equal(authPrimaryCalls, 2);
  assert.equal(authDelays.length, 1);
  assert.equal(authRecovered.success, true);

  // Exhausted auth ECONNRESET -> 404 classifies as retryable econnreset (never twitter_auth retryable=false)
  const alwaysResetAuth = new TwitterClient({
    cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
    timeoutMs: 100,
  });
  attachBodySafeFetchTimeout(alwaysResetAuth, 100, async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("x.com/i/api/account/settings.json")) {
      throw Object.assign(
        new TypeError("The socket connection was closed unexpectedly"),
        { code: "ECONNRESET" },
      );
    }
    return new Response("not found", { status: 404 });
  });
  const resetAuthResolved = await resolveCurrentUser(alwaysResetAuth as any, async () => null);
  const terminalAuthErr = (resetAuthResolved as { transportError?: unknown }).transportError;
  assert.ok(terminalAuthErr);
  assert.deepEqual(classifySyncFailure("twitter_auth", terminalAuthErr), {
    failureClass: "econnreset",
    retryable: true,
  });

  // 2. Bookmarks ECONNRESET on QID #1 -> 404 on fallback (including through query-ID refresh) -> recovers on retry
  let bookmarkReqIndex = 0;
  const bookmarkDelays: number[] = [];
  const savedNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    const bmClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    let switchedToSecondAttempt = false;
    attachBodySafeFetchTimeout(bmClient, 100, async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/Bookmarks")) {
        return new Response("not found", { status: 404 });
      }
      bookmarkReqIndex += 1;
      if (!switchedToSecondAttempt) {
        if (bookmarkReqIndex % 2 === 1) {
          throw Object.assign(
            new TypeError("The socket connection was closed unexpectedly"),
            { code: "ECONNRESET" },
          );
        }
        return new Response("not found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          data: { bookmark_timeline_v2: { timeline: { instructions: [] } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const bmRecovered = await withTransientRetry(
      () => fetchTimeline(bmClient, "bookmark", { count: 1, fetchAll: false }),
      {
        label: "twitter-bookmarks",
        maxAttempts: 4,
        baseDelayMs: 5,
        sleep: async (ms) => {
          bookmarkDelays.push(ms);
          switchedToSecondAttempt = true;
        },
        logger: () => {},
      },
    );
    assert.equal(bookmarkDelays.length, 1);
    assert.deepEqual(bmRecovered.tweets, []);

    // 3. Priority: QID #1 ECONNRESET followed by QID #2 HTTP 500 keeps terminal 500 (non-retryable)
    let priorityIdx = 0;
    const priorityDelays: number[] = [];
    const priorityClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 100,
    });
    attachBodySafeFetchTimeout(priorityClient, 100, async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/Bookmarks")) {
        return new Response("unexpected discovery", { status: 500 });
      }
      priorityIdx += 1;
      if (priorityIdx === 1) {
        throw Object.assign(
          new TypeError("The socket connection was closed unexpectedly"),
          { code: "ECONNRESET" },
        );
      }
      return new Response("server error", { status: 500 });
    });

    let caughtPriority: unknown;
    try {
      await withTransientRetry(
        () => fetchTimeline(priorityClient, "bookmark", { count: 1, fetchAll: false }),
        {
          label: "twitter-bookmarks",
          maxAttempts: 4,
          baseDelayMs: 5,
          sleep: async (ms) => {
            priorityDelays.push(ms);
          },
          logger: () => {},
        },
      );
    } catch (error) {
      caughtPriority = error;
    }
    assert.ok(caughtPriority);
    assert.equal(priorityDelays.length, 0);
    assert.equal((caughtPriority as { httpStatus?: number }).httpStatus, 500);
    assert.deepEqual(classifySyncFailure("twitter_bookmarks", caughtPriority), {
      failureClass: "http_500",
      retryable: false,
    });
  } finally {
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
  }
});

test("Bird preserves mid-body ECONNRESET across 404 fallbacks on loopback for bookmarks and auth while keeping HTTP priority", async () => {
  let mode: "bookmarks-recover" | "bookmarks-exhaust" | "bookmarks-priority" | "auth-recover" = "bookmarks-recover";
  let retryAttempt = 0;
  let bookmarkReqOnAttempt = 0;
  let authReqOnAttempt = 0;

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (mode === "auth-recover") {
      if (url.includes("/i/api/account/settings.json")) {
        authReqOnAttempt += 1;
        if (retryAttempt === 0) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"screen_name":');
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ screen_name: "alice", user_id: "42", name: "Alice" }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }

    if (!url.includes("/Bookmarks")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }

    bookmarkReqOnAttempt += 1;
    if (mode === "bookmarks-recover") {
      if (retryAttempt === 0) {
        if (bookmarkReqOnAttempt === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"data":');
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: { bookmark_timeline_v2: { timeline: { instructions: [] } } },
        }),
      );
      return;
    }

    if (mode === "bookmarks-exhaust") {
      if (bookmarkReqOnAttempt % 2 === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":');
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }

    // bookmarks-priority: QID #1 mid-body reset, QID #2 HTTP 500
    if (bookmarkReqOnAttempt === 1) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":');
      setTimeout(() => res.socket?.destroy(), 10);
      return;
    }
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("server error");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const savedNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;

  try {
    const rewriteFetch: FetchLike = (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      return fetch(`${serverUrl}${parsed.pathname}${parsed.search}`, init);
    };

    // 1. Bookmarks mid-body ECONNRESET -> fallback 404 + discovery 404 -> retries and recovers
    mode = "bookmarks-recover";
    retryAttempt = 0;
    bookmarkReqOnAttempt = 0;
    const bmClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 250,
    });
    attachBodySafeFetchTimeout(bmClient, 250, rewriteFetch);
    const bmDelays: number[] = [];
    const bmRes = await withTransientRetry(
      () => fetchTimeline(bmClient, "bookmark", { count: 1, fetchAll: false }),
      {
        label: "twitter-bookmarks",
        maxAttempts: 4,
        baseDelayMs: 5,
        sleep: async (ms) => {
          bmDelays.push(ms);
          retryAttempt += 1;
          bookmarkReqOnAttempt = 0;
        },
        logger: () => {},
      },
    );
    assert.equal(bmDelays.length, 1);
    assert.deepEqual(bmRes.tweets, []);

    // 2. Exhausted mid-body ECONNRESET -> 404 classifies as econnreset retryable=true
    mode = "bookmarks-exhaust";
    retryAttempt = 0;
    bookmarkReqOnAttempt = 0;
    const exhaustClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 250,
    });
    attachBodySafeFetchTimeout(exhaustClient, 250, rewriteFetch);
    let caughtExhaust: unknown;
    try {
      await fetchTimeline(exhaustClient, "bookmark", { count: 1, fetchAll: false });
    } catch (error) {
      caughtExhaust = error;
    }
    assert.ok(caughtExhaust);
    assert.deepEqual(classifySyncFailure("twitter_bookmarks", caughtExhaust), {
      failureClass: "econnreset",
      retryable: true,
    });

    // 3. Auth mid-body ECONNRESET -> fallback 404s + /home 404 -> retries and recovers
    mode = "auth-recover";
    retryAttempt = 0;
    authReqOnAttempt = 0;
    const authClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 250,
    });
    attachBodySafeFetchTimeout(authClient, 250, rewriteFetch);
    const authDelays: number[] = [];
    const authRes = await withTransientRetry(
      async () => {
        const resolved = await resolveCurrentUser(authClient as any, async () => null);
        if (
          !resolved.success &&
          (resolved.error ||
            (resolved as { transportError?: unknown }).transportError !== undefined)
        ) {
          const rawTransportError = (resolved as { transportError?: unknown }).transportError;
          const err =
            rawTransportError instanceof Error
              ? rawTransportError
              : new Error(
                  resolved.error || "Twitter authentication failed",
                  rawTransportError !== undefined ? { cause: rawTransportError } : undefined,
                );
          if (isTransientNetworkError(err)) {
            throw err;
          }
        }
        return resolved;
      },
      {
        label: "twitter-auth",
        maxAttempts: 4,
        baseDelayMs: 5,
        sleep: async (ms) => {
          authDelays.push(ms);
          retryAttempt += 1;
          authReqOnAttempt = 0;
        },
        logger: () => {},
      },
    );
    assert.equal(authDelays.length, 1);
    assert.equal(authRes.success, true);
    assert.equal(authRes.user?.username, "alice");

    // 4. Priority: QID #1 mid-body ECONNRESET followed by QID #2 HTTP 500 stays non-retryable http_500
    mode = "bookmarks-priority";
    retryAttempt = 0;
    bookmarkReqOnAttempt = 0;
    const priorityClient = new TwitterClient({
      cookies: { authToken: "stub-auth", ct0: "stub-ct0" },
      timeoutMs: 250,
    });
    attachBodySafeFetchTimeout(priorityClient, 250, rewriteFetch);
    const priorityDelays: number[] = [];
    let caughtPriority: unknown;
    try {
      await withTransientRetry(
        () => fetchTimeline(priorityClient, "bookmark", { count: 1, fetchAll: false }),
        {
          label: "twitter-bookmarks",
          maxAttempts: 4,
          baseDelayMs: 5,
          sleep: async (ms) => {
            priorityDelays.push(ms);
          },
          logger: () => {},
        },
      );
    } catch (error) {
      caughtPriority = error;
    }
    assert.ok(caughtPriority);
    assert.equal(priorityDelays.length, 0);
    assert.equal((caughtPriority as { httpStatus?: number }).httpStatus, 500);
    assert.deepEqual(classifySyncFailure("twitter_bookmarks", caughtPriority), {
      failureClass: "http_500",
      retryable: false,
    });
  } finally {
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("scheduled-sync.sh contract: kernel lockf, float SECONDS probe, consistent SYNC_RESULT schema, umask 077, secret-free", async () => {
  const scriptPath = join(root, "scripts", "scheduled-sync.sh");
  await access(scriptPath, constants.F_OK);
  const info = await stat(scriptPath);
  assert.notEqual(info.mode & 0o111, 0, "scheduled-sync.sh must be executable");

  const content = await readFile(scriptPath, "utf8");
  assert.doesNotMatch(content, /hc-ping\.com/);
  assert.doesNotMatch(content, /eyJ[A-Za-z0-9_-]{10,}/);
  assert.match(content, /^umask 077/m);
  assert.match(content, /^typeset -F SECONDS/m);
  assert.equal(content.match(/bun run sync --continuous >/g)?.length, 2);
  assert.match(content, /\$HOME\/\.config\/agent-infra\/tweet-vault-hc\.env/);
  assert.match(content, /lockf -s -t 0 9/);
  assert.match(content, /flock -n -E 75 9/);
  assert.match(content, /_fail_init "flock_\$\{lock_rc\}"/);
  assert.doesNotMatch(content, /rm -rf.*LOCK/);
  assert.match(content, /LC_ALL=C printf '%\.3f'/);
  assert.match(content, /SYNC_OK_RE=/);
  assert.match(content, /SYNC_RETRYABLE_RE=/);
  assert.match(content, /_STAGES_NON_RECORD=.*\|load_checkpoint\|/);
  assert.match(content, /SYNC_NONRETRYABLE_RE=/);
  assert.match(content, /_build_hc_summary/);
  assert.match(content, /_alloc_temp/);
  assert.match(content, /_fail_init/);
  assert.match(content, /_hc_ping_url_line/);
  assert.match(content, /_hc_ping_body/);
  assert.match(content, /curl -fsS -m [0-9]+ -X POST -K -/);
  assert.doesNotMatch(content, /curl[^\n]*"\$url"/);
  assert.match(content, /SUMMARY_LOG=/);
  assert.match(content, /typeset -i rc=1/);
  assert.doesNotMatch(content, /\$\{RUN_LOG\}\.summary/);
  assert.doesNotMatch(content, /Authenticated as/);
  assert.doesNotMatch(content, /tail -c 8192 "\$RUN_LOG"/);
});

test("scheduled-sync.sh aborts cleanly, skips bun, cleans temp files, and pings /fail when mktemp fails", async () => {
  const zshCheck = spawnSync("zsh", ["--version"], { encoding: "utf8" });
  if (zshCheck.status !== 0) {
    return;
  }

  const scriptPath = join(root, "scripts", "scheduled-sync.sh");
  for (const failOnCall of [1, 2] as const) {
    const sandbox = await mkdtemp(join(tmpdir(), "tv-sched-mktemp-"));
    try {
      const fakeHome = join(sandbox, "home");
      const fakeBin = join(fakeHome, ".local", "bin");
      const hcDir = join(fakeHome, ".config", "agent-infra");
      const repoDir = join(fakeHome, "projects", "tweet-vault");
      const allocDir = join(sandbox, "allocs");
      const curlLog = join(sandbox, "curl.log");
      const bunCalls = join(sandbox, "bun.calls");
      const countFile = join(sandbox, "mktemp.count");

      await mkdir(fakeBin, { recursive: true });
      await mkdir(hcDir, { recursive: true });
      await mkdir(join(repoDir, "logs"), { recursive: true });
      await mkdir(allocDir, { recursive: true });

      await writeFile(
        join(hcDir, "tweet-vault-hc.env"),
        'HC_PING_TWEET_VAULT_SYNC="https://hc.example.invalid/ping-id"\n',
        "utf8",
      );

      const mktempStub = join(fakeBin, "mktemp");
      await writeFile(
        mktempStub,
        `#!/bin/sh
n=0
if [ -f "${countFile}" ]; then
  n=$(cat "${countFile}")
fi
n=$((n + 1))
printf '%s' "$n" > "${countFile}"
if [ "$n" -ge ${failOnCall} ]; then
  echo "mktemp: disk quota exceeded" >&2
  exit 1
fi
f="${allocDir}/tmp.$n"
: > "$f"
printf '%s\\n' "$f"
`,
        "utf8",
      );
      await chmod(mktempStub, 0o755);

      const curlStub = join(fakeBin, "curl");
      await writeFile(
        curlStub,
        `#!/bin/sh
{
  printf 'ARGS:%s\\n' "$*"
  cat
  printf '\\n---\\n'
} >> "${curlLog}"
exit 0
`,
        "utf8",
      );
      await chmod(curlStub, 0o755);

      const bunStub = join(fakeBin, "bun");
      await writeFile(
        bunStub,
        `#!/bin/sh
echo called >> "${bunCalls}"
exit 99
`,
        "utf8",
      );
      await chmod(bunStub, 0o755);

      const res = spawnSync("zsh", [scriptPath], {
        env: { ...process.env, HOME: fakeHome },
        encoding: "utf8",
      });

      assert.equal(res.status, 1, `expected exit 1 on mktemp failOnCall=${failOnCall}, stderr=${res.stderr}`);
      await assert.rejects(() => access(bunCalls, constants.F_OK));

      const curlRecorded = await readFile(curlLog, "utf8");
      assert.doesNotMatch(curlRecorded, /^ARGS:.*hc\.example\.invalid/m);
      assert.match(curlRecorded, /^ARGS:.*-K -/m);
      assert.doesNotMatch(curlRecorded, /\/start/);
      assert.match(curlRecorded, /^url = "https:\/\/hc\.example\.invalid\/ping-id\/fail"$/m);
      assert.match(
        curlRecorded,
        /SYNC_RESULT status=failed stage=init class=other retryable=false/,
      );

      const leftover = await readdir(allocDir);
      assert.deepEqual(leftover, []);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }

  // Verify Linux flock distinguishes non-75 errors from contention (75) when lockf is not present
  const hasLockf = spawnSync("which", ["lockf"], { encoding: "utf8" }).status === 0;
  if (!hasLockf) {
    for (const [flockExit, expectedExit, expectFailPing] of [
      [75, 0, false],
      [66, 1, true],
    ] as const) {
      const sandbox = await mkdtemp(join(tmpdir(), "tv-sched-flock-"));
      try {
        const fakeHome = join(sandbox, "home");
        const fakeBin = join(fakeHome, ".local", "bin");
        const hcDir = join(fakeHome, ".config", "agent-infra");
        const repoDir = join(fakeHome, "projects", "tweet-vault");
        const curlLog = join(sandbox, "curl.log");
        const bunCalls = join(sandbox, "bun.calls");

        await mkdir(fakeBin, { recursive: true });
        await mkdir(hcDir, { recursive: true });
        await mkdir(join(repoDir, "logs"), { recursive: true });

        await writeFile(
          join(hcDir, "tweet-vault-hc.env"),
          'HC_PING_TWEET_VAULT_SYNC="https://hc.example.invalid/ping-id"\n',
          "utf8",
        );

        const flockStub = join(fakeBin, "flock");
        await writeFile(
          flockStub,
          `#!/bin/sh
exit ${flockExit}
`,
          "utf8",
        );
        await chmod(flockStub, 0o755);

        const curlStub = join(fakeBin, "curl");
        await writeFile(
          curlStub,
          `#!/bin/sh
{
  printf 'ARGS:%s\\n' "$*"
  cat
  printf '\\n---\\n'
} >> "${curlLog}"
exit 0
`,
          "utf8",
        );
        await chmod(curlStub, 0o755);

        const bunStub = join(fakeBin, "bun");
        await writeFile(
          bunStub,
          `#!/bin/sh
echo called >> "${bunCalls}"
exit 99
`,
          "utf8",
        );
        await chmod(bunStub, 0o755);

        const res = spawnSync("zsh", [scriptPath], {
          env: { ...process.env, HOME: fakeHome },
          encoding: "utf8",
        });

        assert.equal(res.status, expectedExit);
        await assert.rejects(() => access(bunCalls, constants.F_OK));
        if (expectFailPing) {
          const curlRecorded = await readFile(curlLog, "utf8");
          assert.doesNotMatch(curlRecorded, /^ARGS:.*hc\.example\.invalid/m);
          assert.match(curlRecorded, /^ARGS:.*-K -/m);
          assert.doesNotMatch(curlRecorded, /\/start/);
          assert.match(curlRecorded, /^url = "https:\/\/hc\.example\.invalid\/ping-id\/fail"$/m);
          assert.match(curlRecorded, /SYNC_RESULT status=failed stage=init class=other retryable=false/);
        } else {
          await assert.rejects(() => access(curlLog, constants.F_OK));
        }
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    }
  }
});
