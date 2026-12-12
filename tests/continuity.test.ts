import test from "node:test";
import assert from "node:assert/strict";
import { TwitterClient } from "@steipete/bird";
import {
  attachBodySafeFetchTimeout,
  fetchContinuousPage,
  parseOptions,
} from "../scripts/sync-from-bird.js";
import {
  collectUntilOverlap,
  loadContinuity,
  saveInteractions,
  accountKey,
  type FeedPage,
} from "../src/process/continuity.js";

const ids = (n: number, offset = 1) =>
  Array.from({ length: n }, (_, i) => String(offset + i));
const prior = ids(20, 1000);
const asItems = (values: string[]) => values.map((id) => ({ id }));
const pages =
  (values: string[], width = 20) =>
  async (cursor?: string) => {
    const pos = Number(cursor ?? "0");
    return {
      tweets: asItems(values.slice(pos, pos + width)),
      nextCursor: pos + width < values.length ? String(pos + width) : undefined,
    };
  };

test("manual flags cannot accidentally move the scheduled checkpoint", () => {
  assert.equal(parseOptions([]).continuous, false);
  assert.equal(parseOptions(["--count=80"]).count, 80);
  assert.equal(parseOptions(["--continuous"]).maxPages, 16);
  assert.equal(parseOptions(["--check-coverage"]).checkOnly, true);
  assert.equal(parseOptions(["--check-coverage"]).continuous, true);
  for (const flag of [
    "--likes-only",
    "--bookmarks-only",
    "--all",
    "--cursor=f",
    "--count=50",
    "--max-pages=0",
    "--max-pages=10000",
    "--max-pages=false",
    "--max-pages=2.2",
  ]) {
    assert.throws(() => parseOptions(["--continuous", flag]));
  }
});

for (const n of [0, 1, 49, 50, 51, 120, 293]) {
  test(
    "finds the previous feed after " +
      n +
      " new items without replaying older history",
    async () => {
      const next = ids(n);
      const result = await collectUntilOverlap(
        prior,
        16,
        pages([...next, ...prior, ...ids(200, 2000)]),
      );
      assert.deepEqual(
        result.tweets.slice(0, n).map((t) => t.id),
        next,
      );
      assert.deepEqual(result.anchors, [...next, ...prior].slice(0, 20));
      assert.equal(result.pages, Math.ceil((n + 8) / 20));
      assert.ok(result.tweets.length <= n + prior.length);
    },
  );
}

test("a re-save, a duplicate boundary and a removed head cannot end a scan early", async () => {
  const early = [prior[5], ...ids(19), "19"];
  const values = [...early, ...ids(80, 20), ...prior.slice(2)];
  const result = await collectUntilOverlap(prior, 16, pages(values));
  assert.deepEqual(
    result.tweets.slice(0, 100).map((t) => t.id),
    [prior[5], ...ids(99)],
  );
  assert.equal(
    new Set(result.tweets.map((t) => t.id)).size,
    result.tweets.length,
  );
});

test("after a page failure retry starts at the head and includes saves during the gap", async () => {
  const original = [...prior];
  const flaky = async (cursor?: string) => {
    if (cursor)
      throw Object.assign(new Error("rate limited"), { httpStatus: 429 });
    return pages(ids(51))(cursor);
  };
  await assert.rejects(collectUntilOverlap(prior, 16, flaky), {
    httpStatus: 429,
  });
  assert.deepEqual(prior, original);
  const resumed = await collectUntilOverlap(
    prior,
    16,
    pages([...ids(120), ...prior]),
  );
  assert.deepEqual(resumed.tweets.slice(0, 120), asItems(ids(120)));
});

test("a missing overlap, empty page, cycle, no progress or page cap cannot look successful", async () => {
  await assert.rejects(
    collectUntilOverlap(prior, 2, pages([...ids(51), ...prior])),
    /page limit/,
  );
  await assert.rejects(
    collectUntilOverlap(prior, 16, pages(ids(60))),
    /overlap/,
  );
  await assert.rejects(collectUntilOverlap(prior, 16, pages([])), /empty/);
  await assert.rejects(collectUntilOverlap([], 16, pages(ids(10))), /anchor/);
  await assert.rejects(
    collectUntilOverlap(prior, 16, pages(["", ...prior])),
    /item/,
  );
  await assert.rejects(
    collectUntilOverlap(prior, 16, async (cursor) => ({
      tweets: asItems(ids(20)),
      nextCursor: cursor ? "2" : "1",
    })),
    /progress/,
  );
  const cycle = ["private-cursor-a", "private-cursor-b", "private-cursor-a"];
  let i = 0;
  await assert.rejects(
    collectUntilOverlap(prior, 16, async () => ({
      tweets: asItems(ids(20, 20 * i + 1)),
      nextCursor: cycle[i++],
    })),
    (error) =>
      /cursor/.test(String(error)) && !String(error).includes("private-"),
  );
});

function clientWith(timeline: unknown, errors?: unknown[]) {
  const client = new TwitterClient({
    cookies: { authToken: "test", ct0: "test" },
  });
  client.getCurrentUser = async () => ({
    success: true,
    user: { id: "1", name: "test", username: "test" },
  });
  return attachBodySafeFetchTimeout(client, 3000, async () =>
    Response.json({
      data: {
        bookmark_timeline_v2: { timeline },
        user: { result: { timeline: { timeline } } },
      },
      errors,
    }),
  );
}
function instructions(id: string, bottom: string) {
  return {
    instructions: [
      {
        entries: [
          {
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    rest_id: id,
                    legacy: { full_text: "ok" },
                    core: {
                      user_results: {
                        result: {
                          rest_id: "1",
                          legacy: { screen_name: "test" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          { content: { cursorType: "Bottom", value: bottom } },
        ],
      },
    ],
  };
}

for (const kind of ["bookmark", "like"] as const) {
  test(
    "Bird " +
      kind +
      " rejects partial GraphQL, hidden stalled cursors and missing instructions",
    async () => {
      const ok = instructions("42", "next");
      const page: FeedPage<{ id: string }> = await fetchContinuousPage(
        clientWith(ok),
        kind,
      );
      assert.equal(page.tweets[0].id, "42");
      assert.equal(page.nextCursor, "next");
      await assert.rejects(
        fetchContinuousPage(clientWith(ok), kind, "next"),
        /cursor/,
      );
      await assert.rejects(
        fetchContinuousPage(clientWith(ok, [{ message: "private" }]), kind),
        /partial/,
      );
      await assert.rejects(
        fetchContinuousPage(clientWith({}), kind),
        /partial/,
      );
      const nested: any = instructions("42", "next");
      nested.instructions[0].entries.push({
        content: {
          itemContent: {
            tweet_results: {
              result: {
                __typename: "TweetWithVisibilityResults",
                tweet: { rest_id: "59" },
              },
            },
          },
        },
      });
      await assert.rejects(
        fetchContinuousPage(clientWith(nested), kind),
        /item/,
      );
      nested.instructions[0].entries.at(
        -1,
      ).content.itemContent.tweet_results.result.tweet = {
        __typename: "Tweet",
      };
      await assert.rejects(
        fetchContinuousPage(clientWith(nested), kind),
        /item/,
      );
      const withMissingItem = instructions("42", "next");
      withMissingItem.instructions[0].entries.push({
        content: {
          itemContent: {
            tweet_results: { result: { rest_id: "43", legacy: {} } },
          },
        },
      } as any);
      await assert.rejects(
        fetchContinuousPage(clientWith(withMissingItem), kind),
        /item/,
      );
    },
  );
}

import {
  blockRealSupabaseClient,
  stubClient,
} from "./support/stub-supabase.js";
blockRealSupabaseClient();

const cutoff = "2026-03-01T10:00:00Z";
type Row = Record<string, any>;
function savedRows(sync: Row[], interactions: Row[] = []) {
  return {
    from(table: string) {
      let rows = table === "sync_state" ? [...sync] : [...interactions];
      return {
        select() {
          return this;
        },
        eq(key: string, value: string) {
          rows = rows.filter(
            (r) => key.split("->>").reduce<any>((x, k) => x?.[k], r) === value,
          );
          return this;
        },
        is(key: string, value: null) {
          rows = rows.filter((r) => (r[key] ?? null) === value);
          return this;
        },
        gt(key: string, value: number) {
          rows = rows.filter(
            (r) => key.split("->").reduce<any>((x, k) => x?.[k], r) > value,
          );
          return this;
        },
        lte(key: string, value: string) {
          rows = rows.filter((r) => r[key] <= value);
          return this;
        },
        order(key: string, options: { ascending: boolean }) {
          rows.sort((a, b) =>
            a[key] === b[key]
              ? 0
              : (a[key] < b[key] ? -1 : 1) * (options.ascending ? 1 : -1),
          );
          return this;
        },
        limit(n: number) {
          return { data: rows.slice(0, n), error: null };
        },
      };
    },
  };
}

const legacy = {
  id: 1,
  sync_type: "bird",
  last_sync_at: cutoff,
  metadata: {
    fetch_mode: "count:50",
    fetched_bookmarks: 20,
    fetched_likes: 20,
  },
};
const checkpoint = {
  account: accountKey("42"),
  bookmark: prior,
  like: ids(20, 2000),
};
const completed = {
  id: 2,
  sync_type: "bird",
  metadata: { fetch_mode: "continuous", continuity: checkpoint },
};

test("only previously committed same-feed rows can seed the very first checkpoint", async () => {
  const rows = (["like", "bookmark"] as const).flatMap((kind) =>
    checkpoint[kind].map((tweet_id) => ({
      tweet_id,
      interaction_type: kind,
      source: "bird/" + kind + "s",
      synced_at: cutoff,
    })),
  );
  const partial = {
    ...rows[0],
    tweet_id: "999",
    synced_at: "2026-03-01T11:00:00Z",
  };
  const state = await loadContinuity(
    "42",
    savedRows(
      [
        legacy,
        {
          ...legacy,
          id: 2,
          metadata: { ...legacy.metadata, fetched_likes: 0 },
        },
        { ...legacy, id: 3, error_message: "failed" },
      ],
      [partial, ...rows],
    ),
  );
  assert.equal(state.bootstrap, true);
  assert.deepEqual(state.previous, checkpoint);
  await assert.rejects(
    loadContinuity("42", savedRows([legacy], [partial])),
    /baseline/,
  );
  await assert.rejects(loadContinuity("42", savedRows([])), /baseline/);
});

test("manual runs cannot shadow anchors, switch users or reset damaged state", async () => {
  const state = await loadContinuity(
    "42",
    savedRows([completed, { ...legacy, id: 3 }]),
  );
  assert.deepEqual(state, { bootstrap: false, previous: checkpoint });
  await assert.rejects(loadContinuity("43", savedRows([completed])), /account/);
  for (const corrupt of [
    {},
    { ...checkpoint, bookmark: [] },
    { ...checkpoint, like: ["1", "1"] },
  ]) {
    const row = {
      ...completed,
      metadata: { ...completed.metadata, continuity: corrupt },
    };
    await assert.rejects(
      loadContinuity("42", savedRows([legacy, row])),
      /checkpoint|account/,
    );
  }
  await assert.rejects(
    loadContinuity("42", {
      from() {
        throw new Error("offline");
      },
    }),
    /offline/,
  );
});

test("the first retry preserves the prior timestamps, and checks both interactions on one tweet", async () => {
  const stub = stubClient();
  const interactions = (["bookmark", "like"] as const).map(
    (interaction_type) => ({
      tweet_id: "42",
      interaction_type,
      source: "bird/" + interaction_type + "s",
    }),
  );
  stub.tables.tweets.set("42", { tweet_id: "42" });
  stub.tables.tweet_interactions.set("42::bookmark", {
    ...interactions[0],
    synced_at: cutoff,
  });
  assert.deepEqual(await saveInteractions(interactions, true, stub.client), {
    inserted: 1,
    updated: 0,
  });
  assert.equal(
    stub.tables.tweet_interactions.get("42::bookmark")?.synced_at,
    cutoff,
  );
  assert.deepEqual(await saveInteractions(interactions, true, stub.client), {
    inserted: 0,
    updated: 0,
  });
  assert.deepEqual(await saveInteractions(interactions, false, stub.client), {
    inserted: 0,
    updated: 2,
  });
  await assert.rejects(
    saveInteractions(interactions, true, stubClient().client),
    /incomplete/,
  );
  const stale = stubClient({}, { tweet_interactions: [[], [interactions[0]]] });
  stale.tables.tweets.set("42", { tweet_id: "42" });
  await assert.rejects(
    saveInteractions(interactions, false, stale.client),
    /incomplete/,
  );
});

test("a short page after removals retains a usable head and never imports older history", async () => {
  const values = [...prior.slice(3), ...ids(8, 2000)];
  const result = await collectUntilOverlap(prior, 16, pages(values));
  assert.deepEqual(result.anchors, prior.slice(3));
  assert.deepEqual(result.tweets, asItems(prior.slice(3)));
});

test("an explicit bottom termination is distinct from losing a cursor", async () => {
  const clip = { tweets: asItems(ids(3)) };
  await assert.rejects(
    collectUntilOverlap(prior, 16, async () => clip),
    /overlap/,
  );
  const end = { ...clip, end: true };
  const reachedEnd = await collectUntilOverlap(prior, 16, async () => end);
  assert.equal(reachedEnd.reason, "end");
  assert.deepEqual(reachedEnd.anchors, ids(3));
  const tail = await collectUntilOverlap(prior, 16, async (cursor) =>
    cursor
      ? { tweets: [], end: true }
      : { tweets: asItems(ids(20)), nextCursor: "tail" },
  );
  assert.equal(tail.reason, "end");
  assert.deepEqual(tail.anchors, ids(20));
  await assert.rejects(
    collectUntilOverlap(prior, 16, async () => ({ tweets: [], end: true })),
    /empty/,
  );
  await assert.rejects(
    collectUntilOverlap(prior, 16, async (cursor) =>
      cursor
        ? { tweets: [], end: true, nextCursor: "unexpected" }
        : { tweets: asItems(ids(20)), nextCursor: "tail" },
    ),
    /empty|cursor/,
  );
  await assert.rejects(
    collectUntilOverlap(prior, 16, async () => ({
      ...end,
      nextCursor: "loop",
    })),
    /cursor/,
  );
  const terminal: any = instructions("42", "old");
  terminal.instructions[0].entries.pop();
  terminal.instructions.push({
    type: "TimelineTerminateTimeline",
    direction: "Bottom",
  });
  assert.equal(
    (await fetchContinuousPage(clientWith(terminal), "bookmark")).end,
    true,
  );
  terminal.instructions[1].direction = "Top";
  assert.equal(
    (await fetchContinuousPage(clientWith(terminal), "bookmark")).end,
    false,
  );
});

test("late over-cap bursts never mutate either original anchor window", async () => {
  const old = structuredClone(checkpoint);
  const branch = { ...old };
  branch.bookmark = (
    await collectUntilOverlap(
      old.bookmark,
      16,
      pages([...ids(120), ...old.bookmark]),
    )
  ).anchors;
  await assert.rejects(
    collectUntilOverlap(old.like, 16, pages([...ids(333), ...old.like])),
    /page limit/,
  );
  assert.deepEqual(old, checkpoint);
  assert.notDeepEqual(branch.bookmark, old.bookmark);
});

test("a large missed wake verifies 600 unique interactions in bounded lookups", async () => {
  const stub = stubClient();
  const items = ids(600).map((tweet_id) => ({
    tweet_id,
    interaction_type: "like" as const,
  }));
  for (const row of items) stub.tables.tweets.set(row.tweet_id, row);
  assert.equal(
    (await saveInteractions(items, false, stub.client)).inserted,
    600,
  );
  assert.equal((await saveInteractions(items, false, stub.client)).inserted, 0);
  assert.equal(stub.tables.tweet_interactions.size, 600);
  assert.ok(stub.upserts.length >= 6);
});

test("stored two-feed membership survives a later manual refresh of every timestamp", async () => {
  const withIds = {
    ...legacy,
    metadata: { ...legacy.metadata, coverage_seed: checkpoint },
  };
  const full = {
    ...legacy,
    id: 2,
    metadata: { ...legacy.metadata, fetch_mode: "all" },
  };
  const latest = {
    ...legacy,
    id: 3,
    metadata: { ...legacy.metadata, fetched_likes: 0 },
  };
  const client = savedRows([withIds, full, latest]);
  assert.deepEqual(await loadContinuity("42", client), {
    previous: checkpoint,
    bootstrap: true,
  });
  await assert.rejects(loadContinuity("100", client), /account/);
  const damaged = {
    ...withIds,
    metadata: {
      ...withIds.metadata,
      coverage_seed: { ...checkpoint, bookmark: [] },
    },
  };
  await assert.rejects(loadContinuity("42", savedRows([damaged])), /seed/);
});

test("recovery requires an explicit end and can never replace an established checkpoint", async () => {
  assert.throws(() => parseOptions(["--bootstrap-from-end"]));
  assert.equal(
    parseOptions(["--check-coverage", "--bootstrap-from-end"]).fromEnd,
    true,
  );
  await assert.rejects(
    loadContinuity("42", savedRows([completed]), true),
    /established/,
  );
  const legacyOnly = await loadContinuity("42", savedRows([legacy]), true);
  assert.deepEqual(legacyOnly.previous.bookmark, []);
  await assert.rejects(
    collectUntilOverlap([], 16, pages(ids(20)), true),
    /overlap/,
  );
  const scan = await collectUntilOverlap(
    [],
    16,
    async (cursor) =>
      cursor
        ? { tweets: asItems(ids(4, 21)), end: true }
        : { tweets: asItems(ids(20)), nextCursor: "second" },
    true,
  );
  assert.equal(scan.reason, "end");
  assert.equal(scan.tweets.length, 24);
  assert.deepEqual(scan.anchors, ids(20));
});
