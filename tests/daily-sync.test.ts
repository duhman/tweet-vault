import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a row stored by another run after the lookup is kept", async () => {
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
  const { state } = await sync(db, { ...feed(post("1")), errors: [{ message: "SECRET" }] });
  assert.deepEqual(bookmarks(db), ["1"]);
  assert.equal(state.error_message, "timeline_partial");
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
  assert.deepEqual(reply.errors, ["Failed to update tweet 1: 57014"]);
});

test("process-tweets does not repeat a wrong provider setting", async () => {
  const env = { ...ENV, EMBEDDING_PROVIDER: "SECRET-pasted-key" };
  const { status, reply } = await runFunction("process-tweets", { db: memoryDb(), env, fetch: embedded });
  assert.equal(status, 500);
  assert.deepEqual(reply, { error: "embedding_not_configured" });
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
