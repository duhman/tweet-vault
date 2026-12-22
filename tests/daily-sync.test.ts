import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTweetText } from "@steipete/bird/dist/lib/twitter-client-utils.js";
import { postText } from "../shared/timeline.js";
import { accountKey, collectUntilOverlap, loadContinuity } from "../src/process/continuity.js";
import { memoryDb, runFunction } from "./support/edge-function.js";
import { readTables, runCli } from "./support/run-continuous-cli.js";

const ENV = {
  SUPABASE_URL: "https://db.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "SECRET-service-role",
  TWITTER_AUTH_TOKEN: "SECRET-auth-token",
  TWITTER_CT0: "SECRET-ct0",
  OPENROUTER_API_KEY: "SECRET-openrouter",
};
const VECTOR = Array(1536).fill(0.5);
const DATE = "2026-01-01T00:00:00.000Z";

const sequence = (n: number, offset = 1) => Array.from({ length: n }, (_, i) => String(i + offset));

function post(id: string, legacy: Record<string, unknown> = {}): any {
  return {
    __typename: "Tweet",
    rest_id: id,
    legacy: { full_text: "text " + id, created_at: "Thu Jan 01 00:00:00 +0000 2026", ...legacy },
    core: { user_results: { result: { legacy: { screen_name: "user", name: "Name" } } } },
  };
}
const item = (result: any) => ({
  itemContent: { __typename: "TimelineTweet", tweet_results: { result } },
});
const entry = (result: any) => ({ content: item(result) });
const cursor = { content: { cursorType: "Bottom", value: "next" } };
const timeline = (instructions: any[], extra = {}) => ({
  data: { bookmark_timeline_v2: { timeline: { instructions } } },
  ...extra,
});
const feed = (...results: any[]) =>
  timeline([{ type: "TimelineAddEntries", entries: [...results.map(entry), cursor] }]);

type Reply = () => Response | Promise<Response>;
const embedded: Reply = () => Response.json({ data: [{ index: 0, embedding: VECTOR }] });

function sync(
  db: ReturnType<typeof memoryDb>,
  x: unknown,
  { env = ENV as Record<string, string>, embeddings = embedded, body = {} as unknown } = {},
) {
  return runFunction("tweet-vault-sync", {
    db,
    env,
    body,
    fetch: (url) => {
      if (url.hostname !== "x.com" && url.hostname !== "twitter.com") return embeddings();
      return typeof x === "function" ? x() : Response.json(x);
    },
  });
}

const bookmarks = (db: ReturnType<typeof memoryDb>) =>
  db.tables.tweet_interactions
    .filter((row) => row.interaction_type === "bookmark")
    .map((row) => row.tweet_id)
    .sort();

test("records one bookmark for each post, new or already stored", async () => {
  const db = memoryDb({
    tweets: [{ id: 1, tweet_id: "1", author_name: "Stored", content: "longer stored text", embedding: VECTOR }],
  });
  const { status, reply, state } = await sync(db, feed(post("1"), post("2"), post("2")));
  assert.equal(status, 200);
  assert.deepEqual(bookmarks(db), ["1", "2"]);
  const { id, synced_at, ...row } = db.tables.tweet_interactions[0];
  assert.ok(id && Date.parse(synced_at));
  assert.deepEqual(row, {
    tweet_id: "1",
    interaction_type: "bookmark",
    interaction_at: DATE,
    source: "tweet-vault-sync/bookmarks",
    metadata: { cursor: null },
  });
  assert.equal(db.tables.tweets.length, 2);
  assert.equal(db.tables.tweets[0].author_name, "Stored");
  assert.equal(db.tables.tweets[0].content, "longer stored text");
  assert.equal(reply.error_message, null);
  assert.equal(state.error_message, null);
  assert.equal(state.tweets_added, 1);
  assert.equal(state.metadata.interactions_added, 2);
  assert.equal(state.metadata.function_name, "tweet-vault-sync");
});

test("a rerun adds nothing and leaves stored rows as they are", async () => {
  const link = { url: "https://t.co/a", expanded_url: "https://example.com/a", display_url: "a" };
  const db = memoryDb({
    tweets: [{ id: 1, tweet_id: "1", author_name: "Stored", content: "stored", embedding: VECTOR }],
    tweet_interactions: [
      {
        id: 1,
        tweet_id: "1",
        interaction_type: "bookmark",
        interaction_at: "2025-05-05T00:00:00Z",
        source: "bird/bookmarks",
        synced_at: "2025-05-05T00:00:00Z",
      },
    ],
  });
  await sync(db, feed(post("1"), post("2", { entities: { urls: [link] } })));
  assert.equal(db.tables.links.length, 1);
  assert.equal(db.tables.links[0].domain, "example.com");
  assert.deepEqual(bookmarks(db), ["1", "2"]);
  const before = structuredClone(db.tables);

  // The second read lacks the date, the name and the link.
  const poorer = ["1", "2"].map((id) => {
    const p = post(id, { created_at: undefined, full_text: "x" });
    delete p.core.user_results.result.legacy.name;
    return p;
  });
  const { status, state } = await sync(db, feed(...poorer));
  assert.equal(status, 200);
  assert.equal(state.tweets_added, 0);
  assert.equal(state.metadata.interactions_added, 0);
  for (const table of ["tweets", "links", "tweet_interactions"])
    assert.deepEqual(db.tables[table], before[table], table);
});

// Passes on main too, which writes no bookmark and so cannot overwrite one.
test("keeps the post and bookmark another run stores after the lookup", async () => {
  const db = memoryDb();
  db.fail = (table, op) => {
    if (table === "tweets" && op !== "update" && !db.tables.tweets.length) {
      db.tables.tweets.push({ id: 1, tweet_id: "1", content: "other run", embedding: VECTOR });
      db.tables.tweet_interactions.push({ tweet_id: "1", interaction_type: "bookmark", source: "bird/bookmarks" });
    }
    return null;
  };
  const { status } = await sync(db, feed(post("1")));
  assert.equal(status, 200);
  assert.equal(db.tables.tweets[0].content, "other run");
  assert.deepEqual(db.tables.tweet_interactions, [
    { tweet_id: "1", interaction_type: "bookmark", source: "bird/bookmarks" },
  ]);
});

test("adds the bookmark when another run stores the post after the lookup", async () => {
  const db = memoryDb();
  db.fail = (table, op) => {
    if (table === "tweets" && op !== "update" && !db.tables.tweets.length)
      db.tables.tweets.push({ id: 1, tweet_id: "1", content: "other run", embedding: VECTOR });
    return null;
  };
  const { status, state } = await sync(db, feed(post("1")));
  assert.equal(status, 200);
  assert.deepEqual(db.tables.tweets.map((t) => t.content), ["other run"]);
  assert.deepEqual(bookmarks(db), ["1"]);
  assert.equal(state.tweets_added, 0);
  assert.equal(state.metadata.interactions_added, 1);
});

test("reads wrapped posts and every timeline instruction", async () => {
  const newUser = post("7");
  newUser.core.user_results.result = {
    core: { screen_name: "user7", name: "Seven" },
    avatar: { image_url: "https://img.invalid/7" },
  };
  const db = memoryDb();
  const { status, state } = await sync(
    db,
    timeline([
      { type: "TimelineClearCache" },
      { type: "TimelinePinEntry", entry: entry(post("1")) },
      {
        type: "TimelineAddEntries",
        entries: [
          entry(post("2")),
          entry({ __typename: "TweetWithVisibilityResults", tweet: post("3") }),
          { content: { items: [{ item: item(post("4")) }] } },
          entry(newUser),
          entry({ __typename: "TweetTombstone" }),
          cursor,
        ],
      },
      { type: "TimelineReplaceEntry", entry: entry(post("5")) },
      { type: "TimelineAddToModule", moduleItems: [{ item: item(post("6")) }] },
    ]),
  );
  assert.equal(status, 200, JSON.stringify(state));
  assert.deepEqual(bookmarks(db), sequence(7));
  assert.equal(state.metadata.unavailable_count, 1);
  const seven = db.tables.tweets.find((t) => t.tweet_id === "7")!;
  assert.equal(seven.author_username, "user7");
  assert.equal(seven.author_name, "Seven");
  assert.equal(seven.author_profile_image, "https://img.invalid/7");
});

test("counts posts it cannot parse and still saves the others", async () => {
  const db = memoryDb();
  const data: any = feed(post("1"), post("2", { full_text: "", note: "SECRET" }));
  data.data.bookmark_timeline_v2.timeline.instructions.push({
    type: "TimelineFuture",
    nested: [{ slot: item(post("3")) }],
  });
  const { status, state } = await sync(db, data);
  assert.equal(status, 500);
  assert.deepEqual(bookmarks(db), ["1"]);
  assert.equal(state.error_message, "post_unparsed x2");
  assert.equal(state.metadata.unparsed_count, 2);
  assert.equal(state.metadata.fetched_count, 3);
});

for (const [table, label] of [
  ["tweets", "tweet_insert_57014"],
  ["tweet_interactions", "interaction_insert_57014"],
  ["links", "link_insert_57014"],
]) {
  test("reports a failed write to " + table, async () => {
    const db = memoryDb();
    db.fail = (t, op, row) =>
      t === table && op !== "update" && row.tweet_id === "1"
        ? { code: "57014", message: "SECRET row value" }
        : null;
    const urls = [{ url: "https://t.co/a", expanded_url: "https://example.com" }];
    const { status, state } = await sync(
      db,
      feed(post("1", { entities: { urls } }), post("2", { entities: { urls } })),
    );
    assert.equal(status, 500);
    assert.equal(state.error_message, label);
    assert.equal(state.metadata.errors_count, 1);
    assert.deepEqual(bookmarks(db), table === "links" ? ["1", "2"] : ["2"]);
  });
}

test("reports a sync_state row that could not be written", async () => {
  const db = memoryDb();
  db.fail = (table) => (table === "sync_state" ? { message: "SECRET body" } : null);
  const { status, reply } = await sync(db, feed(post("1")));
  assert.equal(status, 500);
  assert.equal(reply.error_message, "sync_state_insert");
});

const failures: Array<[string, unknown, string]> = [
  ["no timeline", { data: { SECRET: {} } }, "timeline_not_recognised"],
  ["an empty timeline", feed(), "timeline_empty"],
  ["an HTTP error", () => new Response("SECRET", { status: 403 }), "x_http_403"],
  ["a reply that is not JSON", () => new Response("SECRET"), "x_invalid_response"],
  [
    "a network error",
    () => Promise.reject(new Error("SECRET-auth-token in request")),
    "x_request_failed",
  ],
];
for (const [name, x, label] of failures) {
  test("records " + name + " as a failed run", async () => {
    const db = memoryDb();
    const { status, state } = await sync(db, x);
    assert.equal(status, 500);
    assert.equal(state.error_message, label);
    assert.deepEqual(db.tables.tweet_interactions, []);
  });
}

test("saves the posts of a partial response and reports it", async () => {
  const db = memoryDb();
  for (const errors of [[{ message: "SECRET" }], { message: "SECRET" }]) {
    const { state } = await sync(db, { ...feed(post("1")), errors });
    assert.deepEqual(bookmarks(db), ["1"]);
    assert.equal(state.error_message, "timeline_partial");
  }
});

test("records missing X credentials", async () => {
  const { TWITTER_CT0: _, ...env } = ENV;
  const { status, state } = await sync(memoryDb(), feed(post("1")), { env });
  assert.equal(status, 500);
  assert.equal(state.error_message, "x_credentials_missing");
});

test("saves bookmarks when no embedding provider is configured", async () => {
  const { OPENROUTER_API_KEY: _, ...rest } = ENV;
  for (const env of [rest, { ...rest, EMBEDDING_PROVIDER: "SECRET-pasted-key" }]) {
    const db = memoryDb();
    const { state } = await sync(db, feed(post("1")), { env });
    assert.deepEqual(bookmarks(db), ["1"]);
    assert.equal(state.error_message, "embedding_not_configured");
  }
});

const GEMINI = { EMBEDDING_PROVIDER: "gemini", GOOGLE_API_KEY: "SECRET-google" };
for (const name of ["tweet-vault-sync", "process-tweets"]) {
  for (const [provider, extra] of [["openrouter", {}], ["gemini", GEMINI]] as const) {
    test(`${name} keeps ${provider} errors and keys out of its records`, async () => {
      const urls: string[] = [];
      const run = async (respond: Reply) => {
        const db = memoryDb({ tweets: [{ id: 1, tweet_id: "1", content: "text" }] });
        const result = await runFunction(name, {
          db,
          env: { ...ENV, ...extra },
          fetch: (url) => {
            if (url.hostname === "x.com" || url.hostname === "twitter.com") return Response.json(feed(post("1")));
            urls.push(url.href);
            return respond();
          },
        });
        return { ...result, vector: db.tables.tweets[0].embedding };
      };
      const denied = await run(() => new Response("SECRET echo", { status: 401 }));
      assert.match(denied.state.metadata.errors[0], new RegExp(provider + " embedding API error: 401$"));
      const broken = await run(() => Promise.reject(new Error("SECRET " + urls[0])));
      assert.match(broken.state.metadata.errors[0], new RegExp(provider + " embedding request failed$"));
      const good = await run(() =>
        Response.json({ data: [{ index: 0, embedding: VECTOR }], embedding: { values: VECTOR } }),
      );
      assert.equal(good.status, 200);
      assert.deepEqual(good.vector, VECTOR);
      assert.doesNotMatch(urls.join(), /SECRET/);
    });
  }
}

test("process-tweets keeps database messages out of its records", async () => {
  const db = memoryDb({ tweets: [{ id: 1, tweet_id: "1", content: "text" }] });
  db.fail = (table) => (table === "tweets" ? { code: "57014", message: "SECRET" } : null);
  const { reply } = await runFunction("process-tweets", { db, env: ENV, fetch: embedded });
  assert.deepEqual(reply.errors, ["tweet_embedding_update_57014"]);
});

test("process-tweets does not repeat a wrong provider setting", async () => {
  const env = { ...ENV, EMBEDDING_PROVIDER: "SECRET-pasted-key" };
  const { status, reply } = await runFunction("process-tweets", { db: memoryDb(), env, fetch: embedded });
  assert.equal(status, 500);
  assert.deepEqual(reply, { error: "embedding_not_configured" });
});

// The next tests send the requests of the pinned Supabase client to a stub, as
// that client reports an empty 404 as success.
type Answer = (table: string, method: string, url: URL, body: any) => Response | undefined;
async function overHttp(name: string, answer: Answer, x: unknown = feed(post("1")), body = {}) {
  const requests: Array<{ table: string; method: string; url: URL; body: any }> = [];
  const result = await runFunction(name, {
    env: ENV,
    body,
    fetch: (url, init) => {
      if (url.hostname === "x.com") return Response.json(x);
      if (url.hostname !== "db.invalid") return embedded();
      const table = url.pathname.split("/").pop()!;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      assert.ok(init?.signal, "a database request has no time limit");
      requests.push({ table, method, url, body });
      return answer(table, method, url, body) ?? Response.json(method === "GET" ? [] : [{ id: 1, tweet_id: "1" }]);
    },
  });
  return { ...result, requests };
}
const lost: Array<[string, string, () => Response]> = [
  ["an empty 404", "HTTP404", () => new Response(null, { status: 404 })],
  ["a 404 with an empty list", "HTTP404", () => Response.json([], { status: 404 })],
  ["a 404 with rows", "HTTP404", () => Response.json([{ code: "SECRET" }], { status: 404 })],
  ["a 404 page", "HTTP404", () => new Response("SECRET", { status: 404 })],
  ["a database error", "57014", () => Response.json({ code: "57014", message: "SECRET" }, { status: 500 })],
  ["an unknown code", "HTTP502", () => Response.json({ code: "SECRET" }, { status: 502 })],
  ["a 204", "unconfirmed", () => new Response(null, { status: 204 })],
];

test("a run through the pinned client records its state", async () => {
  const { status, reply, requests } = await overHttp("tweet-vault-sync", () => undefined);
  assert.equal(status, 200, JSON.stringify(reply));
  const state = requests.find((r) => r.table === "sync_state")!;
  assert.equal(state.body.error_message, null);
  assert.equal(state.body.metadata.interactions_added, 1);
});

test("an ignored conflict is not a failure", async () => {
  const { status, reply } = await overHttp("tweet-vault-sync", (table, method) =>
    method === "POST" && table !== "sync_state" ? Response.json([]) : undefined,
  );
  assert.equal(status, 200);
  assert.equal(reply.interactions_added, 0);
});

const linked = (id: string, n: number) =>
  post(id, {
    entities: {
      urls: sequence(n).map((k) => ({
        url: `https://t.co/${id}-${k}`,
        expanded_url: `https://example.com/${id}/${k}`,
      })),
    },
  });

for (const [table, step] of [
  ["tweets", "tweet_insert"],
  ["tweet_interactions", "interaction_insert"],
  ["links", "link_insert"],
  ["sync_state", "sync_state_insert"],
]) {
  for (const [name, code, response] of lost) {
    test(`${name} for ${table} is a failed write`, async () => {
      const { status, reply, requests } = await overHttp(
        "tweet-vault-sync",
        (t, method) => (t === table && method === "POST" ? response() : undefined),
        feed(linked("1", 1)),
      );
      const label = `${step}_${code}`;
      assert.equal(status, 500);
      assert.equal(reply.error_message, label);
      const state = requests.find((r) => r.table === "sync_state")!;
      assert.equal(state.body.error_message, table === "sync_state" ? null : label);
    });
  }
}

test("saves 100 posts and bookmarks before their 1300 links, in few requests", async () => {
  const { reply, requests } = await overHttp(
    "tweet-vault-sync",
    (table, method, _url, body) =>
      table === "links" && method === "POST" ? Response.json(body) : undefined,
    feed(...sequence(100).map((id) => linked(id, 13))),
    { embeddingLimit: 0 },
  );
  assert.equal(reply.error_message, null);
  assert.equal(reply.links_extracted, 1300);
  const tables = requests.map((r) => r.table);
  assert.ok(tables.lastIndexOf("tweet_interactions") < tables.indexOf("links"));
  // 2 lookups, 100 posts, 100 bookmarks, 5 link lookups, 13 link batches and
  // the sync_state row.
  assert.equal(requests.length, 221);
  for (const { table, method, url, body } of requests) {
    if (table !== "links" || method !== "POST") continue;
    assert.equal(body.length, 100);
    assert.equal(url.searchParams.get("on_conflict"), "tweet_id,url");
  }
});

const rejects = (db: ReturnType<typeof memoryDb>, bad: string[]) => {
  db.fail = (table, _op, row) =>
    table === "links" && bad.includes(row.url) ? { code: "22001", message: "SECRET" } : null;
};

for (const [name, bad, total] of [
  ["one bad link", ["1-37"], 100],
  ["several bad links", ["1-1", "1-2", "1-50", "1-100"], 100],
  ["bad links in several batches", ["1-1", "1-150", "1-250"], 250],
] as const) {
  test(name + " leaves out only itself", async () => {
    const db = memoryDb();
    rejects(db, bad.map((id) => "https://t.co/" + id));
    const data = feed(linked("1", total), post("2"));
    const good = total - bad.length;
    for (const added of [good, 0]) {
      const { status, state } = await sync(db, data);
      assert.equal(status, 500);
      assert.equal(state.error_message, "link_insert_22001" + (bad.length > 1 ? ` x${bad.length}` : ""));
      assert.equal(state.links_processed, added);
      assert.equal(state.metadata.links_unsaved, bad.length);
      assert.equal(db.tables.links.length, good);
      assert.deepEqual(bookmarks(db), ["1", "2"]);
    }
    db.fail = () => null;
    const { status, state } = await sync(db, data);
    assert.equal(status, 200);
    assert.equal(state.metadata.links_unsaved, 0);
    assert.equal(new Set(db.tables.links.map((l) => l.url)).size, total);
    assert.equal(db.tables.links.length, total);
  });
}

const linkRun = async (count: number, respond: (urls: string[]) => Response) => {
  const run = await overHttp(
    "tweet-vault-sync",
    (table, method, _url, body) =>
      table === "links" && method === "POST" ? respond(body.map((l: any) => l.url)) : undefined,
    feed(linked("1", count)),
    { embeddingLimit: 0 },
  );
  const writes = run.requests.filter((r) => r.table === "links" && r.method === "POST");
  const state = run.requests.find((r) => r.table === "sync_state")!.body;
  assert.ok(run.requests.some((r) => r.table === "tweet_interactions" && r.method === "POST"));
  return { ...run, state, writes: writes.length };
};
const rejected = () => Response.json({ code: "22001", message: "SECRET" }, { status: 400 });

test("isolating one of 100 links takes at most 14 extra requests", async () => {
  for (const k of [1, 50, 51, 100]) {
    const { writes, state } = await linkRun(100, (urls) =>
      urls.includes("https://t.co/1-" + k) ? rejected() : Response.json(urls),
    );
    assert.ok(writes <= 15, String(writes));
    assert.equal(state.links_processed, 99);
  }
});

test("only bad links stay within the maximum of extra requests", async () => {
  const one = await linkRun(100, rejected);
  assert.equal(one.writes, 1 + 198);
  assert.equal(one.state.error_message, "link_insert_22001 x100");

  const many = await linkRun(1300, rejected);
  assert.equal(many.status, 500);
  assert.equal(many.writes, 13 + 200);
  assert.equal(many.state.error_message, "links_not_attempted");
  assert.equal(many.state.metadata.links_unsaved, 1300);
});

test("tries every full batch before it splits a rejected one", async () => {
  const sizes: number[] = [];
  const { state } = await linkRun(1300, (urls) => {
    sizes.push(urls.length);
    return Number(urls[0].split("-")[1]) <= 1200 ? rejected() : Response.json(urls);
  });
  assert.deepEqual(sizes.slice(0, 14), [...Array(13).fill(100), 50]);
  assert.equal(state.links_processed, 100);
  assert.equal(state.metadata.links_unsaved, 1200);
});

for (const [name, label, respond] of [
  [
    "an unreachable database",
    "link_insert",
    () => {
      throw new TypeError("SECRET");
    },
  ],
  ["a request timeout", "link_insert", () => { throw new DOMException("SECRET", "TimeoutError"); }],
  ["a statement timeout", "link_insert_57014", () => Response.json({ code: "57014" }, { status: 500 })],
  ["refused access", "link_insert_42501", () => Response.json({ code: "42501" }, { status: 403 })],
  ["a refused key", "link_insert_HTTP401", () => new Response("SECRET", { status: 401 })],
  ["a gateway error", "link_insert_HTTP503", () => new Response("SECRET", { status: 503 })],
] as Array<[string, string, () => Response]>) {
  test(name + " ends the link writes without splitting", async () => {
    const { status, state, writes } = await linkRun(250, respond);
    assert.equal(status, 500);
    assert.equal(writes, 1);
    assert.equal(state.error_message, label);
    assert.equal(state.metadata.links_unsaved, 250);
  });
}

test("combines the copies of one post in either order", async () => {
  const full = longPost("1");
  delete full.core.user_results.result.legacy.name;
  delete full.legacy.created_at;
  const poor = post("1", { full_text: "short", favorite_count: 7, entities: { urls: [
    { url: "https://t.co/b", expanded_url: "" },
    { url: "https://t.co/d", expanded_url: "https://example.com/d" },
  ] } });
  poor.note_tweet = { note_tweet_results: { result: { text: " ", entity_set: { urls: [] } } } };
  // A copy that cannot be saved alone.
  const bare = { rest_id: "1", legacy: {} };
  for (const [a, b, c] of [[full, poor, bare], [bare, poor, full], [poor, bare, full]]) {
    const db = memoryDb();
    const { status, state } = await sync(
      db,
      timeline([
        { type: "TimelinePinEntry", entry: entry(a) },
        { type: "TimelineAddEntries", entries: [entry(b), cursor] },
        { type: "TimelineReplaceEntry", entry: entry(c) },
      ]),
    );
    assert.equal(status, 200, state.error_message);
    assert.equal(db.tables.tweets.length, 1);
    const [stored] = db.tables.tweets;
    assert.equal(stored.content, "the full text of a long post");
    assert.equal(stored.author_name, "Name");
    assert.equal(stored.created_at, DATE);
    assert.equal(stored.metrics.likes, 7);
    assert.equal(stored.raw_data.note_tweet.note_tweet_results.result.text, stored.content);
    assert.deepEqual(bookmarks(db), ["1"]);
    assert.equal(db.tables.tweet_interactions[0].interaction_at, DATE);
    assert.deepEqual(
      db.tables.links.map((l) => [l.url.slice(-1), l.expanded_url.slice(-1)]).sort(),
      [["a", "a"], ["b", "b"], ["c", "c"], ["d", "d"]],
    );
  }
});

test("keeps links with an empty or malformed target apart", async () => {
  const urls = ["", " ", null, 5, {}, ["x"], undefined, "not a url"].map((expanded_url, i) => ({
    url: "https://t.co/" + i,
    expanded_url,
  }));
  const db = memoryDb();
  const { status, state } = await sync(db, feed(post("1", { entities: { urls } }), post("2")));
  assert.equal(status, 200, state.error_message);
  assert.deepEqual(db.tables.links.map((l) => l.url), urls.map((l) => l.url));
  assert.deepEqual(db.tables.links.map((l) => l.expanded_url), Array(8).fill(null));
  assert.deepEqual(bookmarks(db), ["1", "2"]);
  assert.equal((await sync(db, feed(post("1", { entities: { urls } })))).state.links_processed, 0);
});

test("reports links without a usable url and saves the rest", async () => {
  const good = { url: "https://t.co/a", expanded_url: "https://example.com/a" };
  const bad = [null, "SECRET", {}, { url: "", expanded_url: "https://example.com/SECRET" }, { url: 5 }];
  const db = memoryDb();
  const { status, state } = await sync(
    db,
    feed(
      post("1", { entities: { urls: [...bad, good] } }),
      post("2", { entities: { urls: { SECRET: good } } }),
      post("3"),
    ),
  );
  assert.equal(status, 500);
  assert.equal(state.error_message, "link_unparsed x6");
  assert.deepEqual(db.tables.links.map((l) => l.url), ["https://t.co/a"]);
  assert.deepEqual(bookmarks(db), ["1", "2", "3"]);
});

const badUrls = [
  "not a url", "/path", "//example.com/a", "https:", "https://", "https:example.com", "https://a b.com",
  "http//example.com", "ftp://example.com/a", "javascript:alert(1)", "mailto:a@example.com", "", " ", 5, null,
  // Addresses that the URL parser repairs. No site name, or extra or missing slashes.
  "https:///redirect", "https:////redirect", "https:///", "http:/example.com", "https:/redirect",
  // Backslashes, which the parser reads as slashes.
  "https:\\\\\\redirect", "https://\\redirect", "https:\\\\example.com", "https:/\\example.com",
  "https://example.com\\@other.com", "https://example.com/a\\b",
  // Tabs, newlines and control characters, which the parser removes or escapes.
  "https://\t/redirect", "https:/\n/example.com", "ht\ntps://example.com", "https://exam\rple.com",
  "https://example.com/a\nb", "\u0001https://example.com", "https://example.com\u0001", "https://example.com/\u0000",
  // User info, a port without a site name, and an empty or invalid port.
  "https://@redirect", "https://:@redirect", "https://user@", "https://user:pass@example.com", "https://@/redirect",
  "https://:443", "https://:443/redirect", "https://example.com:", "https://example.com:x", "https://example.com:99999",
  // Only a query, a fragment or dots, and empty parts of a name.
  "https://?redirect", "https://#redirect", "https://.", "https://../redirect", "https://.example.com",
  "https://example..com", "https://\u3002/redirect",
  // Numbers and escapes that the parser rewrites to another site name.
  "https://123/redirect", "https://0x7f.1", "https://127.1", "https://\uff11\uff12\uff13", "https://%65xample.com",
  "https://[::1", "https://[redirect]",
];
const goodUrls = [
  "https://example.com", "http://example.com/", "HTTPS://Example.COM/Path", "HtTp://example.com",
  "https://example.com:8443/a/b?c=d&e=http://other.com/@x#f:g", "https://example.com?a=b", "https://example.com#a",
  "https://sub.example.co.uk/a//b/../c", "https://example.com./a", "https://my_site.example.com/~a",
  "https://example.com/caf\u00e9?q=%20%5C", "https://b\u00fccher.example/a", "https://\u4f8b\u3048.jp:8080/a",
  "https://xn--bcher-kva.example", "http://localhost:3000/a", "http://192.168.0.1:80/a", "http://[2001:db8::1]:8080/a",
];

test("accepts normal http and https addresses", async () => {
  for (const address of goodUrls) {
    for (const link of [{ url: "https://t.co/a", expanded_url: address }, { url: address }]) {
      const db = memoryDb();
      const data = feed(post("1", { entities: { urls: [link] } }));
      const { status, state } = await sync(db, data);
      assert.equal(status, 200, address + " " + state.error_message);
      assert.deepEqual(db.tables.links.map((l) => l.expanded_url ?? l.url), [address]);
      assert.ok(db.tables.links[0].domain, address);
      assert.equal((await sync(db, data)).state.links_processed, 0);
    }
  }
});

test("two links that share a bad target stay two links", async () => {
  for (const expanded_url of badUrls) {
    const urls = ["a", "b"].map((k) => ({ url: "https://t.co/" + k, expanded_url }));
    // The row of another run with the same bad target is not a match either.
    const db = memoryDb({
      tweets: [{ id: 1, tweet_id: "1", content: "text", embedding: VECTOR }],
      links: [{ id: 1, tweet_id: "1", url: "https://t.co/old", expanded_url }],
    });
    const { status, state } = await sync(db, feed(post("1", { entities: { urls } })));
    assert.equal(status, 200, state.error_message);
    assert.deepEqual(
      db.tables.links.slice(1).map((l) => [l.url, l.expanded_url]),
      [["https://t.co/a", null], ["https://t.co/b", null]],
    );
  }
});

test("a valid target beats an invalid one in either order", async () => {
  const url = "https://t.co/a";
  const good = { url, expanded_url: "HTTP://example.com/a?b=c#d" };
  for (const expanded_url of badUrls) {
    const bad = { url, expanded_url };
    for (const [a, b] of [[good, bad], [bad, good]]) {
      const inOneList = feed(post("1", { entities: { urls: [a, b] } }));
      const inTwoCopies = timeline([
        { type: "TimelinePinEntry", entry: entry(post("1", { entities: { urls: [a] } })) },
        { type: "TimelineAddEntries", entries: [entry(post("1", { entities: { urls: [b] } })), cursor] },
      ]);
      for (const data of [inOneList, inTwoCopies]) {
        const db = memoryDb();
        assert.equal((await sync(db, data)).status, 200);
        assert.deepEqual(db.tables.links.map((l) => [l.url, l.expanded_url]), [[url, good.expanded_url]]);
        assert.equal(db.tables.links[0].domain, "example.com");
      }
    }
  }
});

test("reports each entry of a list without any usable link", async () => {
  const lists = [[null], [{}], [""], [[]], [{ url: "" }], [{}, null, { url: " " }], badUrls.map((url) => ({ url }))];
  for (const urls of lists) {
    const inNote = longPost("1");
    inNote.legacy.entities = {};
    inNote.note_tweet.note_tweet_results.result.entity_set.urls = urls;
    for (const long of [inNote, post("1", { entities: { urls } })]) {
      const db = memoryDb();
      const { status, state } = await sync(db, feed(long, post("2")));
      assert.equal(status, 500);
      assert.equal(state.error_message, "link_unparsed" + (urls.length > 1 ? " x" + urls.length : ""));
      assert.deepEqual(db.tables.links, []);
      assert.deepEqual(bookmarks(db), ["1", "2"]);
    }
  }
  assert.equal((await sync(memoryDb(), feed(post("1", { entities: { urls: [] } })))).status, 200);
});

test("reports a bad primary url and saves the rest of the list", async () => {
  const good = ["a", "b"].map((k) => ({ url: "https://t.co/" + k, expanded_url: "https://example.com/" + k }));
  const bad = badUrls.map((url) => ({ url, expanded_url: "https://example.com/other" }));
  const db = memoryDb();
  const { status, state } = await sync(db, feed(post("1", { entities: { urls: [good[0], ...bad, {}, good[1]] } })));
  assert.equal(status, 500);
  assert.equal(state.error_message, "link_unparsed x" + (bad.length + 1));
  assert.deepEqual(db.tables.links.map((l) => l.url), good.map((l) => l.url));
  assert.deepEqual(bookmarks(db), ["1"]);
});

test("reports a full text it cannot read and saves the preview", async () => {
  const odd = longPost("1");
  odd.note_tweet.note_tweet_results.result = { SECRET: "text" };
  const db = memoryDb();
  const { status, state } = await sync(db, feed(odd));
  assert.equal(status, 500);
  assert.equal(state.error_message, "full_text_unparsed");
  assert.equal(db.tables.tweets[0].content, "short preview");
  assert.deepEqual(bookmarks(db), ["1"]);
});

test("stores a very long text in full and embeds its first 8000 code units", async () => {
  const long = longPost("1");
  const text = "x".repeat(7999) + "yz" + "x".repeat(4000);
  long.note_tweet.note_tweet_results.result.text = text;
  for (const [extra, read] of [
    [{}, (body: any) => body.input[0]],
    [GEMINI, (body: any) => body.content.parts[0].text],
  ] as const) {
    const db = memoryDb();
    const inputs: string[] = [];
    await runFunction("tweet-vault-sync", {
      db,
      env: { ...ENV, ...extra },
      fetch: (url, init) => {
        if (url.hostname === "x.com") return Response.json(feed(long));
        inputs.push(read(JSON.parse(String(init?.body))));
        return Response.json({ data: [{ index: 0, embedding: VECTOR }], embedding: { values: VECTOR } });
      },
    });
    assert.equal(db.tables.tweets[0].content, text);
    assert.deepEqual(inputs, [text.slice(0, 8000)]);
  }
});

for (const name of ["tweet-vault-sync", "process-tweets"]) {
  test(name + " needs one stored sync_state row", async () => {
    for (const [response, code] of [
      ...lost.map(([, code, response]) => [response, code] as const),
      [() => Response.json([]), "unconfirmed"],
      [() => Response.json([{ id: 1 }, { id: 2 }]), "unconfirmed"],
    ] as const) {
      const { status, reply } = await overHttp(name, (table) =>
        table === "sync_state" ? response() : undefined,
      );
      assert.equal(status, 500);
      assert.deepEqual(reply.errors, ["sync_state_insert_" + code]);
    }
  });

  test(name + " embeds through the pinned client only where none is stored", async () => {
    const { requests, reply } = await overHttp(name, (table, method, url) => {
      if (table !== "tweets") return undefined;
      if (method === "GET" && url.searchParams.get("embedding") === "is.null")
        return Response.json([{ id: 1, tweet_id: "1", content: "text" }]);
      // The post already has a processed_at.
      return method === "PATCH" && url.searchParams.has("processed_at") ? Response.json([]) : undefined;
    });
    assert.deepEqual(reply.errors, []);
    assert.equal(reply.embeddings_generated ?? reply.tweets_embedded, 1);
    const patches = requests.filter((r) => r.method === "PATCH");
    assert.equal(patches.length, 2);
    for (const { url } of patches) assert.equal(url.searchParams.get("embedding"), "is.null");
    assert.equal(patches[0].url.searchParams.get("processed_at"), "is.null");
    assert.ok(patches[0].body.processed_at);
    assert.deepEqual(Object.keys(patches[1].body), ["embedding"]);
  });
}

test("a failed link is added by the next healthy run, once", async () => {
  const urls = [
    { url: "https://t.co/a", expanded_url: "https://example.com/a" },
    { url: "https://t.co/b", expanded_url: "https://example.com/b" },
  ];
  const db = memoryDb();
  db.fail = (table, _op, row) =>
    table === "links" && row.url === "https://t.co/a" ? { code: "22001", message: "SECRET" } : null;
  const data = feed(post("1", { entities: { urls } }));
  const first = await sync(db, data);
  assert.equal(first.status, 500);
  assert.equal(first.state.error_message, "link_insert_22001");
  assert.equal(db.tables.links.length, 1);
  db.fail = () => null;
  const second = await sync(db, data);
  assert.equal(second.status, 200);
  assert.equal(second.state.links_processed, 1);
  assert.deepEqual(db.tables.links.map((l) => l.url).sort(), ["https://t.co/a", "https://t.co/b"]);
  const before = structuredClone(db.tables.links);
  const third = await sync(db, data);
  assert.equal(third.status, 200);
  assert.equal(third.state.links_processed, 0);
  assert.deepEqual(db.tables.links, before);
});

test("a link the local sync stored by its target is not added again", async () => {
  const urls = [{ url: "https://t.co/a", expanded_url: "https://example.com/a" }];
  const db = memoryDb({
    tweets: [{ id: 1, tweet_id: "1", content: "text", embedding: VECTOR }],
    links: [{ id: 1, tweet_id: "1", url: "https://example.com/a" }],
  });
  const { status } = await sync(db, feed(post("1", { entities: { urls } })));
  assert.equal(status, 200);
  assert.equal(db.tables.links.length, 1);
});

// A link that process-tweets embeds without fetching its page first.
const readyLink = () => ({
  id: 1,
  tweet_id: "1",
  url: "https://example.com",
  title: "Title",
  description: "Description",
  domain: "example.com",
  embedding: null as unknown,
});
const pendingDb = () =>
  memoryDb({
    tweets: [{ id: 1, tweet_id: "1", content: "text 1" }],
    links: [readyLink()],
  });
const embed = (name: string, db: ReturnType<typeof memoryDb>, respond: Reply, extra = {}) =>
  runFunction(name, {
    db,
    env: { ...ENV, ...extra },
    fetch: (url) => (url.hostname === "x.com" ? Response.json(feed(post("1"))) : respond()),
  });

for (const name of ["tweet-vault-sync", "process-tweets"]) {
  const count = name === "process-tweets" ? 2 : 1;

  test(name + " rejects a malformed embedding without repeating it", async () => {
    const words = Array(1536).fill("SECRET");
    for (const bad of ["SECRET", { length: "SECRET" }, words, [1, 2]]) {
      for (const [provider, extra] of [["openrouter", {}], ["gemini", GEMINI]] as const) {
        const db = pendingDb();
        const { reply } = await embed(
          name,
          db,
          () => Response.json({ data: [{ index: 0, embedding: bad }], embedding: { values: bad } }),
          extra,
        );
        assert.equal(reply.errors.length, count);
        for (const error of reply.errors)
          assert.match(error, new RegExp(`${provider} returned an unexpected embedding shape( for 1 input\\(s\\))?$`));
        assert.ok(!db.tables.tweets[0].embedding && !db.tables.links[0].embedding);
      }
    }
  });

  test(name + " does not repeat a thrown update error or an unknown code", async () => {
    const fails = [
      () => {
        throw new Error("SECRET row value");
      },
      () => ({ code: "SECRET", message: "SECRET" }),
    ];
    for (const fail of fails) {
      const db = pendingDb();
      db.fail = (_table, op) => (op === "update" ? fail() : null);
      const { reply, state } = await embed(name, db, embedded);
      const labels = ["tweet_embedding_update", "link_embedding_update"].slice(0, count);
      assert.deepEqual(reply.errors, labels);
      assert.deepEqual(state.metadata.errors, labels);
    }
  });

  test(name + " keeps an embedding that another run stored meanwhile", async () => {
    const db = pendingDb();
    const { reply } = await embed(name, db, () => {
      Object.assign(db.tables.tweets[0], { embedding: "newer", processed_at: DATE });
      db.tables.links[0].embedding = "newer";
      return embedded();
    });
    assert.equal(db.tables.tweets[0].embedding, "newer");
    assert.equal(db.tables.tweets[0].processed_at, DATE);
    assert.equal(db.tables.links[0].embedding, "newer");
    assert.equal(reply.embeddings_generated ?? reply.tweets_embedded + reply.links_embedded, 0);
    assert.deepEqual(reply.errors, []);
  });

  test(name + " keeps an existing processed_at", async () => {
    const db = pendingDb();
    db.tables.tweets[0].processed_at = DATE;
    await embed(name, db, embedded);
    assert.deepEqual(db.tables.tweets[0].embedding, VECTOR);
    assert.equal(db.tables.tweets[0].processed_at, DATE);
    const fresh = pendingDb();
    await embed(name, fresh, embedded);
    assert.ok(fresh.tables.tweets[0].processed_at);
  });
}

function longPost(id: string): any {
  const link = (name: string) => ({ url: "https://t.co/" + name, expanded_url: "https://example.com/" + name });
  return {
    ...post(id, { full_text: "short preview", entities: { urls: [link("a"), link("b")] } }),
    note_tweet: {
      note_tweet_results: {
        result: { text: "the full text of a long post", entity_set: { urls: [link("b"), link("c")] } },
      },
    },
  };
}

test("stores and embeds the full text and all links of a long post", async () => {
  const db = memoryDb({ tweets: [{ id: 1, tweet_id: "2", content: "short preview", embedding: VECTOR }] });
  const inputs: string[] = [];
  await runFunction("tweet-vault-sync", {
    db,
    env: ENV,
    fetch: (url, init) => {
      if (url.hostname === "x.com") return Response.json(feed(longPost("1"), longPost("2")));
      inputs.push(...JSON.parse(String(init?.body)).input);
      return embedded();
    },
  });
  const [stored, added] = db.tables.tweets;
  assert.equal(added.content, "the full text of a long post");
  assert.equal("links" in added, false);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /the full text of a long post/);
  assert.deepEqual(
    db.tables.links.filter((l) => l.tweet_id === "1").map((l) => l.url).sort(),
    ["https://t.co/a", "https://t.co/b", "https://t.co/c"],
  );
  // A stored post keeps its text.
  assert.equal(stored.content, "short preview");
});

test("reads the same post text as the local sync", () => {
  const note = (result: unknown) => ({ note_tweet: { note_tweet_results: { result } } });
  for (const extra of [
    {},
    note({}),
    note({ text: " " }),
    note({ text: " full " }),
    note({ richtext: { text: "rich" } }),
    note({ rich_text: { text: "rich" } }),
    note({ content: { text: "content" } }),
    note({ content: { richtext: { text: "rich content" } } }),
    note({ content: { rich_text: { text: "rich content" } } }),
  ]) {
    const result = { ...post("1"), ...extra };
    assert.equal(postText(result), extractTweetText(result));
  }
});

// The local sync finds known posts through the anchors in its own sync_state
// row. Only the first run of an old store reads tweet_interactions instead.
const account = accountKey("42");
const older = sequence(20, 1000);

async function scanAfterDaily(db: ReturnType<typeof memoryDb>, likeRows: string[]) {
  const saved = sequence(30);
  await sync(db, feed(...[...saved, ...older].map((id) => post(id))));
  assert.equal(bookmarks(db).length, 50);
  const { previous } = await loadContinuity("42", db.client as never);
  assert.deepEqual([...previous.bookmark].sort(), [...older].sort());
  assert.deepEqual([...previous.like].sort(), [...likeRows].sort());
  for (const kind of ["bookmark", "like"] as const) {
    const all = [...saved, ...previous[kind]];
    const { tweets } = await collectUntilOverlap(previous[kind], 16, async (at) => {
      const pos = Number(at ?? 0);
      return {
        tweets: all.slice(pos, pos + 20).map((id) => ({ id })),
        nextCursor: pos + 20 < all.length ? String(pos + 20) : undefined,
      };
    });
    assert.deepEqual(tweets.slice(0, 30).map((t) => t.id), saved, kind);
  }
}

test("daily rows do not move the checkpoint of the local sync", async () => {
  const likes = sequence(20, 3000);
  const db = memoryDb({
    sync_state: [
      {
        id: 1,
        sync_type: "bird",
        error_message: null,
        metadata: { fetch_mode: "continuous", continuity: { account, bookmark: older, like: likes } },
      },
    ],
  });
  await scanAfterDaily(db, likes);
});

test("daily rows are not taken for the first checkpoint of an old store", async () => {
  const likes = sequence(20, 3000);
  const rows = (ids: string[], kind: string) =>
    ids.map((tweet_id) => ({
      tweet_id,
      interaction_type: kind,
      source: `bird/${kind}s`,
      synced_at: "2026-01-01T00:00:00Z",
    }));
  const db = memoryDb({
    tweet_interactions: [...rows(older, "bookmark"), ...rows(likes, "like")],
    sync_state: [
      {
        id: 1,
        sync_type: "bird",
        error_message: null,
        // Later than the daily rows, so that only their source sets them apart.
        last_sync_at: "2099-01-01T00:00:00Z",
        metadata: { fetch_mode: "count:50", fetched_bookmarks: 20, fetched_likes: 20 },
      },
    ],
  });
  await scanAfterDaily(db, likes);
});

test("the local CLI skips nothing after a daily run stored its posts", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "daily-cli-"));
  try {
    // The bookmark feed of the CLI fixture. Its likes have the same post IDs.
    const db = memoryDb();
    await sync(db, feed(...[...sequence(51), ...sequence(20, 2000)].map((id) => post(id))));
    assert.equal(bookmarks(db).length, 71);
    writeFileSync(join(cwd, "tables.json"), JSON.stringify(db.tables));
    const run = runCli("wrapped", cwd);
    const output = run.stdout + run.stderr;
    assert.equal(run.status, 0, output);
    // Pages and anchors match a run without daily rows ("wrapped" in
    // continuous-cli.test.ts). Only the stored totals are larger.
    assert.match(output, /COMMIT continuous 3 7 true true 148 199/);
    const stored = readTables(cwd).tweet_interactions;
    const ids = (kind: string) =>
      new Set(
        stored
          .filter((r) => r.interaction_type === kind && r.source === `bird/${kind}s`)
          .map((r) => r.tweet_id),
      );
    assert.ok(sequence(51).every((id) => ids("bookmark").has(id)));
    assert.ok(sequence(120).every((id) => ids("like").has(id)));
    const first = stored.find((r) => r.tweet_id === "1" && r.interaction_type === "bookmark");
    assert.equal(first?.interaction_at, DATE);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
