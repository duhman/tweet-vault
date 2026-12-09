import test from "node:test";
import assert from "node:assert/strict";
import { access, constants, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
      headers: { "x-custom": "1" },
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
    method: "POST",
    body: "{}",
  });

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "recovered");
  assert.equal(calls, 2);
  assert.deepEqual(sleepDelays, [10]);
});

test("createResilientFetch does not retry when the caller AbortSignal aborts", async () => {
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
      body: streamBody,
    }),
    /ECONNRESET/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleepDelays, []);

  calls = 0;
  const requestWithStream = new Request("https://example.supabase.co/rest/v1/tweets", {
    method: "POST",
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

test("createResilientFetch redacts query params, tokens, and headers in warning logs", async () => {
  const warnings: string[] = [];
  let calls = 0;

  const baseFetch: FetchLike = async () => {
    calls += 1;
    if (calls === 1) {
      throw new TypeError("fetch failed");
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
    "https://example.supabase.co/rest/v1/tweets?apikey=secret_api_key_value&select=*",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer super_secret_token",
        apikey: "super_secret_apikey",
      },
      body: "{}",
    },
  );

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /supabase: POST \/rest\/v1\/tweets failed/);
  assert.doesNotMatch(warnings[0], /secret_api_key_value/);
  assert.doesNotMatch(warnings[0], /super_secret_token/);
  assert.doesNotMatch(warnings[0], /super_secret_apikey/);
  assert.doesNotMatch(warnings[0], /\?apikey=/);
});

test("isTransientNetworkError classifies socket, DNS, timeout, and 5xx errors and ignores auth/4xx errors", () => {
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

test("scheduled-sync.sh contract: executable, secret-free, loads tweet-vault-hc.env", async () => {
  const scriptPath = join(root, "scripts", "scheduled-sync.sh");
  await access(scriptPath, constants.F_OK);
  const info = await stat(scriptPath);
  assert.notEqual(info.mode & 0o111, 0, "scheduled-sync.sh must be executable");

  const content = await readFile(scriptPath, "utf8");
  assert.doesNotMatch(content, /hc-ping\.com/);
  assert.doesNotMatch(content, /eyJ[A-Za-z0-9_-]{10,}/);
  assert.match(content, /\$HOME\/\.config\/agent-infra\/tweet-vault-hc\.env/);
  assert.match(content, /logs\/\.sync\.lock/);
});
