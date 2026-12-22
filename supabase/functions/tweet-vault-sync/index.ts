/**
 * Tweet Vault Sync Edge Function
 *
 * Daily backup of the local sync. Reads the newest page of X bookmarks, stores
 * posts, links and bookmark interactions that are missing, and leaves stored
 * rows as they are. Likes are not read.
 * Triggered by pg_cron daily at 6 AM UTC.
 *
 * Anything that could not be saved is counted in sync_state, with error_message
 * set and a 500 reply. Errors are fixed labels, never provider or database text.
 *
 * Required env vars:
 * - TWITTER_AUTH_TOKEN: Twitter auth_token cookie
 * - TWITTER_CT0: Twitter ct0 cookie (CSRF token)
 * - OPENROUTER_API_KEY (preferred) or OPENAI_API_KEY: embedding provider key
 * - EMBEDDING_PROVIDER=gemini plus GOOGLE_API_KEY/GEMINI_API_KEY: explicit Gemini opt-in
 * - SUPABASE_URL: Auto-provided
 * - SUPABASE_SERVICE_ROLE_KEY: Auto-provided
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";
import {
  databaseFetch,
  queryRows,
  recordRun,
  saveTweetEmbedding,
} from "../../../shared/edge.js";
import {
  createTweetEmbeddingText,
  embeddingErrorLabel,
  extractDomain,
  getEmbeddingProviderConfig,
  getEmbeddingProviderMetadata,
  requestEmbedding,
  shouldSkipLinkDomain,
} from "../../../shared/processing.js";
import {
  feedItems,
  firstText,
  isEmptyValue,
  isOtherItem,
  isUnavailable,
  noteText,
  postLinks,
  postText,
  strayItems,
  unwrapPost,
  updateItems,
} from "../../../shared/timeline.js";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface Link {
  url: string;
  expanded_url?: string;
  display_url?: string;
}

interface ParsedTweet {
  tweet_id: string;
  author_username: string;
  author_name?: string;
  author_profile_image?: string;
  content: string;
  created_at?: string;
  metrics: Record<string, number>;
  raw_data: unknown;
  links: Link[];
}

interface SyncResult {
  tweets_fetched: number;
  tweets_unparsed: number;
  tweets_unavailable: number;
  tweets_added: number;
  interactions_added: number;
  links_extracted: number;
  links_unsaved: number;
  embeddings_generated: number;
  embedding_provider: string;
  errors: string[];
}

const X_TIMEOUT_MS = 30_000;
// Embedding stops here, so that the run is recorded before the platform ends
// it. process-tweets picks up what is left.
const EMBEDDING_BUDGET_MS = 60_000;
const LOOKUP_CHUNK_SIZE = 100;
// Smaller, because a reply holds at most 1000 rows and a post can have many links.
const LINK_LOOKUP_CHUNK_SIZE = 20;
const LINK_BATCH_SIZE = 100;
// For splitting rejected batches. Isolating one link of 100 takes up to 14
// requests, and a batch in which every link is bad takes 198.
const MAX_EXTRA_LINK_REQUESTS = 200;
// The database refused a row: bad data (22), a constraint (23), a size limit
// such as a url too long for the index (54), or a trigger (P0001).
const REJECTED_LINK = /^link_insert_(2[23]|54|P0001)/;

// The message is a fixed label that is safe to log and store.
class SyncError extends Error {}

// Twitter GraphQL API constants
const TWITTER_GRAPHQL_URL = "https://x.com/i/api/graphql";
const BOOKMARKS_QUERY_ID = "RV1g3b8n_SGOHwkqKYSCFw";

// Fetch bookmarks from Twitter GraphQL API
async function fetchBookmarks(
  authToken: string,
  ct0: string,
  count: number = 100,
): Promise<any> {
  const variables = {
    count,
    includePromotedContent: false,
    withDownvotePerspective: false,
    withReactionsMetadata: false,
    withReactionsPerspective: false,
  };

  // Full bookmarks features from Bird library
  const features = {
    rweb_video_screen_enabled: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_exclude_directive_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: false,
    responsive_web_grok_annotations_enabled: false,
    responsive_web_jetfuel_frame: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    responsive_web_grok_show_grok_translated_post: false,
    responsive_web_grok_analysis_button_from_backend: true,
    creator_subscriptions_quote_tweet_preview_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: false,
    articles_preview_enabled: true,
    responsive_web_enhance_cards_enabled: false,
    blue_business_profile_image_shape_enabled: true,
    responsive_web_text_conversations_enabled: false,
    tweetypie_unmention_optimization_enabled: true,
    vibe_api_enabled: true,
    responsive_web_twitter_blue_verified_badge_is_enabled: true,
    interactive_text_enabled: true,
    longform_notetweets_richtext_consumption_enabled: true,
    responsive_web_media_download_video_enabled: false,
    graphql_timeline_v2_bookmark_timeline: true,
  };

  const url = new URL(`${TWITTER_GRAPHQL_URL}/${BOOKMARKS_QUERY_ID}/Bookmarks`);
  url.searchParams.set("variables", JSON.stringify(variables));
  url.searchParams.set("features", JSON.stringify(features));

  const response = await fetch(url.toString(), {
    signal: AbortSignal.timeout(X_TIMEOUT_MS),
    headers: {
      Authorization:
        "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
      Cookie: `auth_token=${authToken}; ct0=${ct0}`,
      "x-csrf-token": ct0,
      "Content-Type": "application/json",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      "x-twitter-active-user": "yes",
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-client-language": "en",
    },
  }).catch(() => {
    throw new SyncError("x_request_failed");
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncError(`x_http_${response.status}`);
  }
  return response.json().catch(() => {
    throw new SyncError("x_invalid_response");
  });
}

// Scheme, site name or IPv6 address, optional port, and the rest.
const HTTP_URL =
  /^https?:\/\/(\[[\da-f:.]+\]|[^\s/?#@:[\]]+)(?::\d+)?(?:[/?#]\S*)?$/i;

// The value when it is an absolute http or https URL with a site name. Anything
// else counts as absent. The URL parser repairs many malformed addresses, for
// example "https:///a" to the site "a", so the text itself must be right too.
function httpUrl(value: unknown): string | undefined {
  const url = firstText(value);
  const site = url?.match(HTTP_URL)?.[1];
  if (!url || !site || /[\\\p{Cc}]/u.test(url) || !URL.canParse(url)) {
    return undefined;
  }
  if (site.startsWith("[")) return url;
  const { hostname } = new URL(url);
  // An ASCII name must come out unchanged. A name in another script is
  // translated, but not to a number.
  const kept = /^[!-~]+$/.test(site)
    ? hostname === site.toLowerCase()
    : !/^[\d.]+$/.test(hostname);
  return kept && !/^\.|\.\./.test(hostname) ? url : undefined;
}

// The links of all copies of a post. A link without a usable url is reported.
function readLinks(posts: any[], errors: string[]): Link[] {
  const links = new Map<string, Link>();
  for (const link of posts.flatMap(postLinks)) {
    const url = httpUrl(link?.url);
    if (!url) {
      errors.push("link_unparsed");
      continue;
    }
    const known = links.get(url);
    links.set(url, {
      url,
      expanded_url: known?.expanded_url ?? httpUrl(link.expanded_url),
      display_url: known?.display_url ?? firstText(link.display_url),
    });
  }
  return [...links.values()];
}

// Parse a post into database format. A response can hold several copies of one
// post, for example as a pinned entry. Each field comes from the first copy
// that has it, and the text from the longest, where a full text beats a preview.
function parseTweet(
  id: string,
  posts: any[],
  errors: string[],
): ParsedTweet | null {
  const first = <T>(read: (post: any, user: any) => T | undefined) =>
    posts
      .map((post) => read(post, post.core?.user_results?.result))
      .find((value) => value !== undefined);
  const longest = (texts: Array<string | undefined>) =>
    texts
      .filter((text) => text !== undefined)
      .sort((a, b) => b.length - a.length)[0];
  const count = (name: string) =>
    first(({ legacy }) =>
      typeof legacy?.[name] === "number" ? legacy[name] : undefined,
    ) ?? 0;

  const note = longest(posts.map(noteText));
  const content = note ?? longest(posts.map(postText));
  const username = first((_, user) =>
    firstText(user?.legacy?.screen_name, user?.core?.screen_name),
  );
  if (!username || !content) return null;
  if (!note && posts.some((post) => !isEmptyValue(post.note_tweet))) {
    errors.push("full_text_unparsed");
  }

  return {
    tweet_id: id,
    author_username: username,
    author_name: first((_, user) =>
      firstText(user?.legacy?.name, user?.core?.name),
    ),
    author_profile_image: first((_, user) =>
      firstText(user?.legacy?.profile_image_url_https, user?.avatar?.image_url),
    ),
    content,
    created_at: first(({ legacy }) => {
      const time = Date.parse(legacy?.created_at);
      return Number.isNaN(time) ? undefined : new Date(time).toISOString();
    }),
    metrics: {
      likes: count("favorite_count"),
      retweets: count("retweet_count"),
      replies: count("reply_count"),
    },
    raw_data: posts.find((post) => postText(post) === content),
    links: readLinks(posts, errors),
  };
}

// Reads the posts from every timeline instruction and counts the rest.
function readBookmarks(data: any, result: SyncResult): ParsedTweet[] {
  const instructions =
    data?.data?.bookmark_timeline_v2?.timeline?.instructions;
  if (!Array.isArray(instructions)) {
    result.errors.push("timeline_not_recognised");
    return [];
  }
  if (!isEmptyValue(data.errors)) result.errors.push("timeline_partial");

  const copies = new Map<string, any[]>();
  const unparsed = () => {
    result.tweets_unparsed++;
    result.errors.push("post_unparsed");
  };
  const read = (item: any, known: boolean) => {
    if (isOtherItem(item)) return;
    if (isUnavailable(item)) {
      result.tweets_unavailable++;
      return;
    }
    result.tweets_fetched++;
    // A post in an unknown position may not be a bookmark, so do not store it.
    const post = known ? unwrapPost(item.tweet_results?.result) : null;
    const id = post?.rest_id;
    if (typeof id === "string" && /^\d{1,24}$/.test(id)) {
      copies.set(id, [...(copies.get(id) ?? []), post]);
    } else {
      unparsed();
    }
  };
  try {
    for (const item of feedItems(instructions)) read(item, true);
    for (const item of updateItems(instructions)) read(item, true);
    for (const item of strayItems(instructions)) read(item, false);
  } catch {
    result.errors.push("timeline_unreadable");
  }
  // The account has bookmarks, so a timeline without any post is a failure.
  if (result.tweets_fetched === 0) result.errors.push("timeline_empty");
  const tweets: ParsedTweet[] = [];
  for (const [id, posts] of copies) {
    const tweet = parseTweet(id, posts, result.errors);
    if (tweet) tweets.push(tweet);
    else unparsed();
  }
  return tweets;
}

// "post_unparsed x2, tweet_insert_23505"
function summarizeErrors(errors: string[]): string | null {
  const counts = new Map<string, number>();
  for (const error of errors) counts.set(error, (counts.get(error) ?? 0) + 1);
  return (
    [...counts].map(([error, n]) => (n > 1 ? `${error} x${n}` : error)).join(", ") ||
    null
  );
}

// The stored rows of the posts. A failed lookup is not reported: it only costs
// extra writes, since every write below leaves a stored row as it is.
async function storedRows(
  tweetIds: string[],
  query: (ids: string[]) => PromiseLike<unknown>,
  size = LOOKUP_CHUNK_SIZE,
): Promise<any[]> {
  const stored: any[] = [];
  for (let i = 0; i < tweetIds.length; i += size) {
    const chunk = tweetIds.slice(i, i + size);
    stored.push(...((await queryRows("lookup", query(chunk), [])) ?? []));
  }
  return stored;
}

async function saveBookmarks(
  supabase: any,
  tweets: ParsedTweet[],
  result: SyncResult,
): Promise<void> {
  const ids = tweets.map((tweet) => tweet.tweet_id);
  const storedTweets = new Set(
    (
      await storedRows(ids, (chunk) =>
        supabase.from("tweets").select("tweet_id").in("tweet_id", chunk),
      )
    ).map((row) => row.tweet_id),
  );
  const storedBookmarks = new Set(
    (
      await storedRows(ids, (chunk) =>
        supabase
          .from("tweet_interactions")
          .select("tweet_id")
          .eq("interaction_type", "bookmark")
          .in("tweet_id", chunk),
      )
    ).map((row) => row.tweet_id),
  );
  // Inserts the row unless one exists, and returns the number of rows added,
  // or null when the write failed. Posts and bookmarks are written one by one,
  // so that a rejected row does not take the others with it.
  const insertMissing = async (
    step: string,
    table: string,
    onConflict: string,
    row: Record<string, unknown>,
  ): Promise<number | null> => {
    const query = supabase
      .from(table)
      .upsert(row, { onConflict, ignoreDuplicates: true })
      .select("tweet_id");
    return (await queryRows(step, query, result.errors))?.length ?? null;
  };

  const saved: ParsedTweet[] = [];
  for (const parsed of tweets) {
    const { links: _, ...tweet } = parsed;
    if (!storedTweets.has(tweet.tweet_id)) {
      const added = await insertMissing("tweet_insert", "tweets", "tweet_id", {
        ...tweet,
        fetched_at: new Date().toISOString(),
      });
      // The other rows reference the post.
      if (added === null) continue;
      result.tweets_added += added;
    }
    saved.push(parsed);

    if (!storedBookmarks.has(tweet.tweet_id)) {
      // Same columns as the local sync. The source differs on purpose: the
      // local sync can seed its first checkpoint from "bird/bookmarks" rows,
      // and must not take these for its own.
      const added = await insertMissing(
        "interaction_insert",
        "tweet_interactions",
        "tweet_id,interaction_type",
        {
          tweet_id: tweet.tweet_id,
          interaction_type: "bookmark",
          interaction_at: tweet.created_at,
          source: "tweet-vault-sync/bookmarks",
          metadata: { cursor: null },
          synced_at: new Date().toISOString(),
        },
      );
      result.interactions_added += added ?? 0;
    }
  }
  await saveLinks(supabase, saved, result);
}

// Adds the missing links of all posts, also of stored ones, whose links an
// earlier run may have missed. Runs after the bookmarks, so that links cannot
// hold them back. A rejected batch is split until the bad link is alone.
async function saveLinks(
  supabase: any,
  tweets: ParsedTweet[],
  result: SyncResult,
): Promise<void> {
  // As in the local sync, a link is stored when a row of the post has its url
  // or its target.
  const linkKeys = (link: any): string[] =>
    [link.url, link.expanded_url]
      .map(httpUrl)
      .filter(Boolean)
      .map((url) => `${link.tweet_id} ${url}`);
  const lookup = await storedRows(
    tweets.filter((tweet) => tweet.links.length).map((tweet) => tweet.tweet_id),
    (chunk) =>
      supabase
        .from("links")
        .select("tweet_id, url, expanded_url")
        .in("tweet_id", chunk),
    LINK_LOOKUP_CHUNK_SIZE,
  );
  const known = new Set(lookup.flatMap(linkKeys));

  const missing: Array<Record<string, unknown>> = [];
  for (const { tweet_id, links } of tweets) {
    for (const { url, expanded_url, display_url } of links) {
      const domain = extractDomain(expanded_url ?? url);
      // A short link without a target can lead anywhere, so it is kept.
      if (domain !== "t.co" && shouldSkipLinkDomain(domain)) continue;
      const link = {
        tweet_id,
        url,
        expanded_url: expanded_url ?? null,
        display_url: display_url ?? null,
        domain,
      };
      const keys = linkKeys(link);
      if (keys.some((key) => known.has(key))) continue;
      for (const key of keys) known.add(key);
      missing.push(link);
    }
  }

  const queue: Array<typeof missing> = [];
  for (let i = 0; i < missing.length; i += LINK_BATCH_SIZE) {
    queue.push(missing.slice(i, i + LINK_BATCH_SIZE));
  }
  result.links_unsaved = missing.length;
  let requestsLeft = queue.length + MAX_EXTRA_LINK_REQUESTS;
  // Parts of a rejected batch go to the end, so every full batch is tried first.
  for (let batch = queue.shift(); batch; batch = queue.shift()) {
    if (requestsLeft-- === 0) {
      result.errors.push("links_not_attempted");
      return;
    }
    const query = supabase
      .from("links")
      .upsert(batch, { onConflict: "tweet_id,url", ignoreDuplicates: true })
      .select("tweet_id");
    const problems: string[] = [];
    const added = await queryRows("link_insert", query, problems);
    if (added) {
      result.links_extracted += added.length;
      result.links_unsaved -= batch.length;
    } else if (REJECTED_LINK.test(problems[0]) && batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      queue.push(batch.slice(0, half), batch.slice(half));
    } else {
      result.errors.push(...problems);
      // Any other problem is not about one link, so more requests cannot help.
      if (!REJECTED_LINK.test(problems[0])) return;
    }
  }
}

function readEmbeddingConfig() {
  return getEmbeddingProviderConfig({
    EMBEDDING_PROVIDER: Deno.env.get("EMBEDDING_PROVIDER") || undefined,
    OPENROUTER_API_KEY: Deno.env.get("OPENROUTER_API_KEY") || undefined,
    OPENROUTER_BASE_URL: Deno.env.get("OPENROUTER_BASE_URL") || undefined,
    OPENAI_API_KEY: Deno.env.get("OPENAI_API_KEY") || undefined,
    OPENAI_BASE_URL: Deno.env.get("OPENAI_BASE_URL") || undefined,
    GOOGLE_API_KEY: Deno.env.get("GOOGLE_API_KEY") || undefined,
    GEMINI_API_KEY: Deno.env.get("GEMINI_API_KEY") || undefined,
  });
}

async function embedPending(
  supabase: any,
  config: ReturnType<typeof getEmbeddingProviderConfig>,
  limit: number,
  result: SyncResult,
): Promise<void> {
  const query = supabase
    .from("tweets")
    .select("tweet_id, content, author_username, author_name")
    .is("embedding", null)
    .limit(limit);
  const tweets = await queryRows("embedding_lookup", query, result.errors);

  const deadline = Date.now() + EMBEDDING_BUDGET_MS;
  for (const tweet of tweets ?? []) {
    if (Date.now() > deadline) break;
    try {
      const embedding = await requestEmbedding(
        createTweetEmbeddingText(tweet),
        config,
      );
      result.embeddings_generated += await saveTweetEmbedding(
        supabase,
        tweet.tweet_id,
        embedding,
        result.errors,
      );
    } catch (error) {
      result.errors.push(embeddingErrorLabel(error));
    }
  }
}

function reply(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !supabaseKey) {
    console.error("Sync failed: supabase_credentials_missing");
    return reply({ error_message: "supabase_credentials_missing" }, 500);
  }

  // Parse options
  let options = {
    count: 100,
    embeddingLimit: 20,
    syncType: "cron",
  };
  if (req.method === "POST") {
    try {
      const body = await req.json();
      options = { ...options, ...body };
    } catch {
      // Use defaults
    }
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    db: { schema: "tweet_vault" },
    global: { fetch: databaseFetch },
  });
  const result: SyncResult = {
    tweets_fetched: 0,
    tweets_unparsed: 0,
    tweets_unavailable: 0,
    tweets_added: 0,
    interactions_added: 0,
    links_extracted: 0,
    links_unsaved: 0,
    embeddings_generated: 0,
    embedding_provider: "not-configured",
    errors: [],
  };

  // Step 1: Fetch and save bookmarks
  try {
    const authToken = Deno.env.get("TWITTER_AUTH_TOKEN");
    const ct0 = Deno.env.get("TWITTER_CT0");
    if (!authToken || !ct0) throw new SyncError("x_credentials_missing");
    const data = await fetchBookmarks(authToken, ct0, options.count);
    await saveBookmarks(supabase, readBookmarks(data, result), result);
  } catch (error) {
    result.errors.push(
      error instanceof SyncError ? error.message : "bookmark_sync_failed",
    );
  }

  // Step 2: Generate embeddings for tweets without them. A problem here must
  // not stop the run from being recorded.
  let embeddingMetadata = null;
  try {
    const config = readEmbeddingConfig();
    result.embedding_provider = config.name;
    embeddingMetadata = getEmbeddingProviderMetadata(config.name);
    if (options.embeddingLimit > 0) {
      await embedPending(supabase, config, options.embeddingLimit, result);
    }
  } catch {
    result.errors.push(
      embeddingMetadata ? "embedding_failed" : "embedding_not_configured",
    );
  }

  // Step 3: Record sync state
  const run = {
    last_sync_at: new Date().toISOString(),
    tweets_added: result.tweets_added,
    links_processed: result.links_extracted,
    embeddings_generated: result.embeddings_generated,
    sync_type: options.syncType,
    error_message: summarizeErrors(result.errors),
    metadata: {
      function_name: "tweet-vault-sync",
      schema: "tweet_vault",
      embedding: embeddingMetadata,
      provider: result.embedding_provider,
      fetched_count: result.tweets_fetched,
      unparsed_count: result.tweets_unparsed,
      unavailable_count: result.tweets_unavailable,
      tweets_added: result.tweets_added,
      interactions_added: result.interactions_added,
      tweets_embedded: result.embeddings_generated,
      links_metadata_fetched: 0,
      links_embedded: 0,
      links_processed: result.links_extracted,
      links_unsaved: result.links_unsaved,
      embeddings_generated: result.embeddings_generated,
      errors_count: result.errors.length,
      errors: result.errors.slice(0, 20),
    },
  };
  await recordRun(supabase, run, result.errors);

  const errorMessage = summarizeErrors(result.errors);
  console.log("Sync finished:", JSON.stringify(result));
  return reply(
    { ...result, error_message: errorMessage },
    errorMessage ? 500 : 200,
  );
});
