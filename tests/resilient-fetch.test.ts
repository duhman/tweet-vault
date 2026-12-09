import test from "node:test";
import assert from "node:assert/strict";
import { access, constants, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient } from "@supabase/supabase-js";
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

test("createResilientFetch enforces timeoutMs and caller abort after response headers arrive", async () => {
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
  } finally {
    for (const res of openResponses) {
      res.end();
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

test("createResilientFetch enforces idempotent-only POST retries (skips plain INSERT, retries upsert and safePostPaths)", async () => {
  const seenSyncStateConn: Array<string | null> = [];
  let plainPostCalls = 0;

  const resilientFetch = createResilientFetch({
    label: "supabase",
    safePostPaths: new Set(["/rest/v1/rpc/vault_stats"]),
    baseFetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.includes("/rest/v1/sync_state")) {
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

test("createResilientFetch uses allowlisted logs and redacts tokens in error text, URL paths, queries, and headers", async () => {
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
    baseFetch,
    maxAttempts: 2,
    baseDelayMs: 10,
    sleep: async () => {},
    logger: (message) => warnings.push(message),
  });

  await resilientFetch(
    "https://example.supabase.co/v1/tok_secret_in_path/items?apikey=tok_secret_in_query&select=*",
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

  // Known PostgREST paths are logged cleanly without query parameters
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

test("isTransientNetworkError classifies socket, DNS, timeout, and 5xx errors and ignores auth/4xx errors even with timeout wording", () => {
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

  assert.equal(
    isTransientNetworkError(new Error("Could not authenticate with Twitter")),
    false,
  );
  assert.equal(
    isTransientNetworkError(new Error("Both authToken and ct0 cookies are required")),
    false,
  );
  assert.equal(
    isTransientNetworkError(new Error("HTTP 401: request timed out")),
    false,
  );
  assert.equal(isTransientNetworkError(new Error("HTTP 401: Unauthorized")), false);
  assert.equal(isTransientNetworkError(new Error("HTTP 403: Forbidden")), false);
  assert.equal(isTransientNetworkError(new Error("HTTP 404: Not Found")), false);
  assert.equal(isTransientNetworkError(new Error("HTTP 500: Internal Server Error")), false);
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

test("scheduled-sync.sh contract: kernel lockf, deadline probe, allowlisted HC summary, umask 077, secret-free", async () => {
  const scriptPath = join(root, "scripts", "scheduled-sync.sh");
  await access(scriptPath, constants.F_OK);
  const info = await stat(scriptPath);
  assert.notEqual(info.mode & 0o111, 0, "scheduled-sync.sh must be executable");

  const content = await readFile(scriptPath, "utf8");
  assert.doesNotMatch(content, /hc-ping\.com/);
  assert.doesNotMatch(content, /eyJ[A-Za-z0-9_-]{10,}/);
  assert.match(content, /^umask 077/m);
  assert.match(content, /\$HOME\/\.config\/agent-infra\/tweet-vault-hc\.env/);
  assert.match(content, /lockf -s -t 0 9/);
  assert.doesNotMatch(content, /rm -rf.*LOCK/);
  assert.match(content, /deadline=\$\(\( start_s \+ max_wait \)\)/);
  assert.match(content, /grep -v 'retrying \(/);
  assert.match(content, /_build_hc_summary/);
  assert.doesNotMatch(content, /tail -c 8192 "\$RUN_LOG"/);
});
