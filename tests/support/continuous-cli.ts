// Preloaded in a separate Bun process only. No live credentials or requests.
import { TwitterClient } from "@steipete/bird";
import { accountKey } from "../../src/process/continuity.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import wrappedLike from "../fixtures/visibility-wrapped-like.json" with { type: "json" };

const mode = process.env.TEST_CONTINUITY;
if (!mode || process.env.SUPABASE_URL !== "https://db.invalid")
  throw new Error("Fixture only");
const recover = mode.startsWith("recover");
const sequence = (n: number, offset = 1) =>
  Array.from({ length: n }, (_, i) => String(i + offset));
const previous = {
  account: accountKey("42"),
  bookmark: sequence(20, 2000),
  like: sequence(20, 3000),
};
// Rows carry over between two runs in one directory, for the retry tests.
const table: Record<string, any[]> = existsSync("tables.json")
  ? JSON.parse(readFileSync("tables.json", "utf8"))
  : { tweets: [], tweet_interactions: [] };
if (mode.startsWith("rich") || mode === "wrapped")
  process.on("exit", () =>
    writeFileSync("tables.json", JSON.stringify(table)),
  );
const tableKey = (row: any) => row.tweet_id + ":" + row.interaction_type;
TwitterClient.prototype.getCurrentUser = async () => ({
  success: true,
  user: { id: "42", name: "test", username: "test" },
});
globalThis.fetch = (async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const name = url.pathname.split("/").pop()!;
  if (name === "Bookmarks" || name === "Likes") {
    const likes = name === "Likes";
    const cursor = Number(
      JSON.parse(url.searchParams.get("variables")!).cursor ?? 0,
    );
    if ((mode === "page" || mode === "rich-partial") && likes && cursor)
      return new Response("sensitive", { status: 403 });
    const data = likes
      ? [...sequence(120), ...previous.like]
      : [...sequence(51), ...previous.bookmark];
    const entries: any[] = data.slice(cursor, cursor + 20).map((rest_id) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id,
              legacy: { full_text: "test" },
              core: {
                user_results: {
                  result: { rest_id: "1", legacy: { screen_name: "test" } },
                },
              },
            },
          },
        },
      },
    }));
    const tenth = cursor === 0 ? entries[9].content.itemContent : undefined;
    if (tenth && likes && mode === "wrapped")
      tenth.tweet_results.result = structuredClone(wrappedLike);
    if (
      tenth &&
      mode.startsWith("unparsed") &&
      likes !== (mode === "unparsed-bookmark")
    ) {
      tenth.tweet_results.result.legacy = {};
      tenth.tweet_results.result.source = "sensitive";
    }
    if (tenth && likes && mode === "tombstone")
      tenth.tweet_results.result = {
        __typename: "TweetTombstone",
        tombstone: { text: { text: "sensitive" } },
      };
    if (mode.startsWith("rich")) {
      // Post 5 is in both feeds. Only the bookmark has a date and a metric.
      const post = entries.find(
        (e) => e.content.itemContent.tweet_results.result.rest_id === "5",
      )?.content.itemContent.tweet_results;
      if (post && likes)
        post.result = {
          __typename: "TweetWithVisibilityResults",
          tweet: post.result,
        };
      else if (post) {
        post.result.core.user_results.result.legacy.name = "Real Name";
        Object.assign(post.result.legacy, {
          full_text: "longer test",
          created_at: "Thu Jan 01 00:00:00 +0000 2026",
          favorite_count: 9,
        });
      }
      // For post 7, X itself sends a name that equals the username.
      const named = entries.find(
        (e) => e.content.itemContent.tweet_results.result.rest_id === "7",
      )?.content.itemContent.tweet_results.result;
      if (named) named.core.user_results.result.legacy.name = "test";
    }
    // The post sits in tweet_results itself, without a nested result.
    const pageCursor = { first: 0, middle: 60, final: 120 }[mode.split("-")[1]];
    if (
      mode.startsWith("envelope") &&
      likes !== mode.endsWith("bookmark") &&
      cursor === pageCursor
    )
      entries.unshift({
        content: {
          itemContent: {
            __typename: "TimelineTweet",
            tweet_results: {
              rest_id: "42000",
              legacy: { full_text: "sensitive" },
            },
          },
        },
      });
    if (mode === "unmapped-page" && likes && cursor === 60)
      for (const entry of entries)
        entry.content.itemContent.tweet_results.result.legacy = {};
    entries.push({
      content: { cursorType: "Bottom", value: String(cursor + 20) },
    });
    const timeline: { instructions: any[] } = { instructions: [{ entries }] };
    // Instructions other than an entry list, which Bird does not read.
    const itemContent = {
      __typename: "TimelineTweet",
      tweet_results: {
        result: {
          __typename: "Tweet",
          rest_id: "42000",
          legacy: { full_text: "sensitive" },
        },
      },
    };
    const cursorItem = {
      __typename: "TimelineTimelineCursor",
      cursorType: "Top",
      value: "sensitive",
    };
    const unread: Record<string, any> = {
      replace: { type: "TimelineReplaceEntry", entry: { content: { itemContent } } },
      pin: { type: "TimelinePinEntry", entry: { content: { itemContent } } },
      // A post in a format that has no tweet_results at all.
      odd: {
        type: "TimelineReplaceEntry",
        entry: { content: { tweet: { rest_id: "42000" } } },
      },
      module: {
        type: "TimelineAddToModule",
        moduleItems: [{ item: { itemContent } }],
      },
      future: { type: "TimelineFuture", nested: [{ slot: { itemContent } }] },
      cursors: [
        { type: "TimelineReplaceEntry", entry: { content: cursorItem } },
        {
          type: "TimelineReplaceEntry",
          entry: { content: { itemContent: cursorItem } },
        },
        {
          type: "TimelineAddToModule",
          moduleItems: [{ item: { itemContent: cursorItem } }],
        },
        { type: "TimelineClearCache" },
      ],
    };
    if (
      mode.startsWith("unread") &&
      likes !== mode.endsWith("bookmark") &&
      (mode.includes("cursors") || cursor === pageCursor)
    )
      timeline.instructions.push(...[unread[mode.split("-")[2]]].flat());
    if (recover) {
      table.tweet_interactions.push(
        ...data.slice(cursor, cursor + 20).map((tweet_id) => ({
          tweet_id,
          interaction_type: likes ? "like" : "bookmark",
        })),
      );
      if (cursor + 20 >= data.length) {
        entries.pop();
        if (mode === "recover-missing" && likes) table.tweet_interactions.pop();
        timeline.instructions.push({
          type: "TimelineTerminateTimeline",
          direction: "Bottom",
        });
      }
    }
    return Response.json({
      data: likes
        ? { user: { result: { timeline: { timeline } } } }
        : { bookmark_timeline_v2: { timeline } },
    });
  }
  if (url.host !== "db.invalid") throw new Error("Unexpected request");
  if (init?.method === "POST") {
    console.log("WRITE " + name);
    const body = JSON.parse(String(init.body));
    if (name === "sync_state") {
      const m = body.metadata;
      if (mode === "manual") {
        console.log(
          "SEED",
          m.coverage_seed.bookmark.length,
          m.coverage_seed.like.length,
          m.coverage_seed.account === accountKey("42"),
          m.fetch_mode,
        );
        return new Response(null, { status: 201 });
      }
      console.log(
        "COMMIT",
        m.fetch_mode,
        m.pages.bookmark,
        m.pages.like,
        m.continuity.bookmark.join(",") === sequence(20).join(","),
        m.continuity.like.join(",") === sequence(20).join(","),
        table.tweets.length,
        table.tweet_interactions.length,
      );
    } else {
      if (mode === "lost" && name === "tweet_interactions") body.pop();
      // As PostgREST does: write the columns of the statement, null where a
      // row lacks one, and leave other columns of a stored row alone.
      const columns = [...new Set<string>(body.flatMap(Object.keys))];
      for (const row of body) {
        const values = Object.fromEntries(
          columns.map((c) => [c, row[c] ?? null]),
        );
        const stored = table[name].find((r) => tableKey(r) === tableKey(row));
        if (stored) Object.assign(stored, values);
        else table[name].push(values);
      }
      if (name === "tweet_interactions")
        console.log(
          "SAVED",
          ...["bookmark", "like"].map(
            (kind) => body.filter((r: any) => r.interaction_type === kind).length,
          ),
        );
    }
    return new Response(null, { status: 201 });
  }
  if (name === "sync_state") {
    if (mode === "checkpoint")
      return Response.json({ message: "sensitive" }, { status: 403 });
    if (recover) {
      if (url.searchParams.get("metadata->>fetch_mode") === "eq.continuous")
        return Response.json([]);
      if (
        url.searchParams.get("metadata->fetched_likes") !== "gt.0" ||
        url.searchParams.get("metadata->fetched_bookmarks") !== "gt.0"
      )
        throw new Error("Missing feed checks");
      return Response.json([
        {
          last_sync_at: "2026-03-01T10:00:00Z",
          metadata: { fetched_bookmarks: 50, fetched_likes: 50 },
        },
      ]);
    }
    if (url.searchParams.get("metadata->>fetch_mode") !== "eq.continuous")
      throw new Error("Wrong checkpoint filter");
    return Response.json([{ metadata: { continuity: previous } }]);
  }
  const inIds = url.searchParams.get("tweet_id")!.slice(4, -1).split(",");
  return Response.json(
    table[name].filter((row) => inIds.includes(row.tweet_id)),
  );
}) as typeof fetch;
