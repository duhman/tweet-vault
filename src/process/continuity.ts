import { createHash } from "node:crypto";
import {
  extractSupabaseError,
  getSupabaseClient,
  insertMissingTweetInteractions,
  upsertTweetInteractions,
  type InteractionType,
  type TweetInteraction,
  type WriteClient,
} from "../utils/supabase.js";

const WINDOW = 20;
const OVERLAP = 8;
export const DEFAULT_PAGES = 16;
export const PAGE_LIMIT = 50;

type Checkpoint = { account: string } & Record<InteractionType, string[]>;
export type FeedPage<T> = { tweets: T[]; nextCursor?: string; end?: boolean };

export class CoverageGap extends Error {}

export function accountKey(userId: string): string {
  if (!/^\d+$/.test(userId)) throw new CoverageGap("Invalid account");
  return createHash("sha256")
    .update("bird:" + userId)
    .digest("hex");
}

function validIds(ids: unknown, limit: number): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= limit &&
    ids.every((id) => typeof id === "string" && /^\d{1,24}$/.test(id)) &&
    new Set(ids).size === ids.length
  );
}

// The anchor is an ordered window from a completed run, never a post creation
// date, saved cursor, or a match in the other feed. Keep the old window intact
// on every failure, including when a page limit coincides with a gap.
export async function collectUntilOverlap<T extends { id: string }>(
  previous: string[],
  maxPages: number,
  fetch: (cursor?: string) => Promise<FeedPage<T>>,
  fromEnd = false,
): Promise<{
  tweets: T[];
  pages: number;
  anchors: string[];
  reason: "overlap" | "end";
}> {
  if (fromEnd ? previous.length !== 0 : !validIds(previous, 50)) {
    throw new CoverageGap("Missing or incompatible feed anchors");
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > PAGE_LIMIT) {
    throw new CoverageGap("Invalid page limit");
  }
  const known = new Set(previous);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const tweets: T[] = [];
  let cursor: string | undefined;
  let consecutive = 0;
  const enough = fromEnd
    ? Number.POSITIVE_INFINITY
    : Math.min(OVERLAP, known.size);
  const covered = (pages: number, reason: "overlap" | "end") => ({
    tweets,
    pages,
    reason,
    anchors: tweets.slice(0, WINDOW).map((t) => t.id),
  });
  for (let pages = 1; pages <= maxPages; pages++) {
    const page = await fetch(cursor);
    if (!page.tweets.length) {
      // An exact page boundary can carry the end marker on its own page.
      // An empty head cannot establish a checkpoint.
      if (tweets.length && page.end === true && page.nextCursor === undefined) {
        return covered(pages, "end");
      }
      throw new CoverageGap("Unexpected empty feed page");
    }
    if (page.nextCursor !== undefined) {
      if (page.end || !page.nextCursor.trim() || cursors.has(page.nextCursor)) {
        throw new CoverageGap("Repeated or invalid cursor");
      }
      cursors.add(page.nextCursor);
    }
    const before = seen.size;
    for (const tweet of page.tweets) {
      if (typeof tweet.id !== "string" || !/^\d{1,24}$/.test(tweet.id)) {
        throw new CoverageGap("Invalid feed item");
      }
      if (seen.has(tweet.id)) continue;
      // Extend the window only with known items once overlap is proven.
      // An older row just beyond a partly deleted window is not a new save.
      if (
        consecutive >= enough &&
        (!known.has(tweet.id) || tweets.length >= WINDOW)
      ) {
        return covered(pages, "overlap");
      }
      seen.add(tweet.id);
      tweets.push(tweet);
      consecutive = known.has(tweet.id) ? consecutive + 1 : 0;
    }
    if (consecutive >= enough) return covered(pages, "overlap");
    if (page.end === true) return covered(pages, "end");
    if (seen.size === before) throw new CoverageGap("No feed progress");
    if (!page.nextCursor)
      throw new CoverageGap("Ended before checkpoint overlap");
    cursor = page.nextCursor;
  }
  throw new CoverageGap("Reached page limit before checkpoint overlap");
}

function readRows(result: {
  error: unknown;
  data?: unknown;
  status?: number;
}): any[] {
  const err = extractSupabaseError(result);
  if (err) throw err;
  if (!Array.isArray(result.data))
    throw new CoverageGap("Missing checkpoint data");
  return result.data;
}

export async function loadContinuity(
  userId: string,
  client: WriteClient = getSupabaseClient(),
  fromEnd = false,
): Promise<{ previous: Checkpoint; bootstrap: boolean }> {
  const account = accountKey(userId);
  const last = async (mode: string) => {
    let query = client
      .from("sync_state")
      .select("last_sync_at,metadata,error_message")
      .eq("sync_type", "bird")
      .eq("metadata->>fetch_mode", mode);
    if (mode === "count:50") {
      // Filter before limiting so single-feed and failed runs cannot hide a valid seed.
      query = query
        .is("error_message", null)
        .gt("metadata->fetched_bookmarks", 0)
        .gt("metadata->fetched_likes", 0);
    }
    return readRows(await query.order("id", { ascending: false }).limit(1))[0];
  };
  const saved = await last("continuous");
  if (saved) {
    if (fromEnd)
      throw new CoverageGap("Cannot replace an established checkpoint");
    const previous = saved.metadata?.continuity;
    if (previous?.account !== account)
      throw new CoverageGap("Wrong checkpoint account");
    if (
      saved.error_message ||
      !validIds(previous.bookmark, WINDOW) ||
      !validIds(previous.like, WINDOW)
    ) {
      throw new CoverageGap("Invalid feed checkpoint");
    }
    return { previous, bootstrap: false };
  }

  // This is a single-account store. The old 50-item job had no account
  // column. Require an actual completed run and same-source rows from no
  // later than that run, then bind both feeds to the authenticated account.
  const baseline = await last("count:50");
  if (
    !baseline ||
    baseline.error_message ||
    !Number.isFinite(Date.parse(baseline.last_sync_at))
  ) {
    throw new CoverageGap("Missing completed baseline");
  }
  // New two-feed manual runs persist their own immutable membership. An
  // unrelated --all refresh of synced_at cannot erase those anchors.
  if ("coverage_seed" in (baseline.metadata ?? {})) {
    const previous = baseline.metadata.coverage_seed;
    if (previous?.account !== account)
      throw new CoverageGap("Wrong seed account");
    if (
      !validIds(previous.bookmark, 50) ||
      !validIds(previous.like, 50) ||
      previous.bookmark.length !== baseline.metadata.fetched_bookmarks ||
      previous.like.length !== baseline.metadata.fetched_likes
    ) {
      throw new CoverageGap("Invalid baseline seed");
    }
    if (fromEnd) throw new CoverageGap("Cannot replace an established seed");
    return { previous, bootstrap: true };
  }
  if (fromEnd) {
    // Recovery for legacy stores where even the last completed run's
    // timestamps were overwritten. The caller must scan and verify both full feeds.
    return { previous: { account, bookmark: [], like: [] }, bootstrap: true };
  }
  const seed = async (kind: InteractionType): Promise<string[]> => {
    const count = baseline.metadata?.["fetched_" + kind + "s"];
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new CoverageGap("Missing two-feed baseline");
    }
    const rows = readRows(
      await client
        .from("tweet_interactions")
        .select("tweet_id")
        .eq("interaction_type", kind)
        .eq("source", "bird/" + kind + "s")
        .lte("synced_at", baseline.last_sync_at)
        .order("synced_at", { ascending: false })
        .limit(count),
    );
    const ids = rows.map((row) => row.tweet_id);
    if (!validIds(ids, 50) || ids.length !== count)
      throw new CoverageGap("Incomplete baseline");
    return ids;
  };
  return {
    bootstrap: true,
    previous: {
      account,
      bookmark: await seed("bookmark"),
      like: await seed("like"),
    },
  };
}

export async function saveInteractions(
  rows: TweetInteraction[],
  bootstrap: boolean,
  client: WriteClient = getSupabaseClient(),
): Promise<{ inserted: number; updated: number }> {
  // A partial first run must not change the synced_at values used for seeding.
  const result = bootstrap
    ? { ...(await insertMissingTweetInteractions(rows, client)), updated: 0 }
    : await upsertTweetInteractions(rows, client);
  await verifyInteractions(rows, client);
  return result;
}

export async function verifyInteractions(
  rows: TweetInteraction[],
  client: WriteClient = getSupabaseClient(),
): Promise<void> {
  // Upsert skips absent parents. Verify the actual pairs before committing
  // either window, including a tweet that occurs in both feeds.
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const found = readRows(
      await client
        .from("tweet_interactions")
        .select("tweet_id,interaction_type")
        .in(
          "tweet_id",
          chunk.map((row) => row.tweet_id),
        ),
    );
    const pairs = new Set(
      found.map((row) => row.tweet_id + ":" + row.interaction_type),
    );
    if (
      chunk.some((row) => !pairs.has(row.tweet_id + ":" + row.interaction_type))
    ) {
      throw new CoverageGap("Feed write incomplete");
    }
  }
}
