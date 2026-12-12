// Preloaded in a separate Bun process only. No live credentials or requests.
import { TwitterClient } from "@steipete/bird";
import { accountKey } from "../../src/process/continuity.js";

const mode = process.env.TEST_CONTINUITY;
if (!mode || process.env.SUPABASE_URL !== "https://db.invalid")
  throw new Error("Fixture only");
const sequence = (n: number, offset = 1) =>
  Array.from({ length: n }, (_, i) => String(i + offset));
const previous = {
  account: accountKey("42"),
  bookmark: sequence(20, 2000),
  like: sequence(20, 3000),
};
const table: Record<string, any[]> = { tweets: [], tweet_interactions: [] };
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
    if (mode === "page" && likes && cursor)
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
    entries.push({
      content: { cursorType: "Bottom", value: String(cursor + 20) },
    });
    const timeline = { instructions: [{ entries }] };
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
      table[name].push(...body);
    }
    return new Response(null, { status: 201 });
  }
  if (name === "sync_state") {
    if (url.searchParams.get("metadata->>fetch_mode") !== "eq.continuous")
      throw new Error("Wrong checkpoint filter");
    return Response.json([{ metadata: { continuity: previous } }]);
  }
  const inIds = url.searchParams.get("tweet_id")!.slice(4, -1).split(",");
  return Response.json(
    table[name].filter((row) => inIds.includes(row.tweet_id)),
  );
}) as typeof fetch;
