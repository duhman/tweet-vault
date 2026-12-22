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
  createTweetEmbeddingText,
  getEmbeddingProviderConfig,
  getEmbeddingProviderMetadata,
  requestEmbedding,
} from "../../../shared/processing.js";
import {
  feedItems,
  isOtherItem,
  isUnavailable,
  strayItems,
  unwrapPost,
  updateItems,
} from "../../../shared/timeline.js";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface ParsedTweet {
  tweet_id: string;
  author_username: string;
  author_name?: string;
  author_profile_image?: string;
  content: string;
  created_at?: string;
  metrics: Record<string, number>;
  raw_data: unknown;
}

interface SyncResult {
  tweets_fetched: number;
  tweets_unparsed: number;
  tweets_unavailable: number;
  tweets_added: number;
  interactions_added: number;
  links_extracted: number;
  embeddings_generated: number;
  embedding_provider: string;
  errors: string[];
}

const X_TIMEOUT_MS = 30_000;
// Embedding stops here, so that the run is recorded before the platform ends
// it. process-tweets picks up what is left.
const EMBEDDING_BUDGET_MS = 60_000;
const LOOKUP_CHUNK_SIZE = 100;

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

// Parse a post into database format
function parseTweet(tweet: any): ParsedTweet | null {
  try {
    const user = tweet.core?.user_results?.result;
    const legacy = tweet.legacy;
    const username = user?.legacy?.screen_name || user?.core?.screen_name;
    if (!/^\d{1,24}$/.test(tweet.rest_id) || !username || !legacy?.full_text) {
      return null;
    }

    return {
      tweet_id: tweet.rest_id,
      author_username: username,
      author_name: user.legacy?.name || user.core?.name || undefined,
      author_profile_image:
        user.legacy?.profile_image_url_https ||
        user.avatar?.image_url ||
        undefined,
      content: legacy.full_text,
      created_at: legacy.created_at
        ? new Date(legacy.created_at).toISOString()
        : undefined,
      metrics: {
        likes: legacy.favorite_count ?? 0,
        retweets: legacy.retweet_count ?? 0,
        replies: legacy.reply_count ?? 0,
      },
      raw_data: tweet,
    };
  } catch {
    return null;
  }
}

// Reads the posts from every timeline instruction and counts the rest.
function readBookmarks(data: any, result: SyncResult): ParsedTweet[] {
  const instructions =
    data?.data?.bookmark_timeline_v2?.timeline?.instructions;
  if (!Array.isArray(instructions)) {
    result.errors.push("timeline_not_recognised");
    return [];
  }
  if (data.errors?.length) result.errors.push("timeline_partial");

  const tweets = new Map<string, ParsedTweet>();
  const read = (item: any, known: boolean) => {
    if (isOtherItem(item)) return;
    if (isUnavailable(item)) {
      result.tweets_unavailable++;
      return;
    }
    result.tweets_fetched++;
    // A post in an unknown position may not be a bookmark, so do not store it.
    const tweet = known
      ? parseTweet(unwrapPost(item.tweet_results?.result))
      : null;
    if (tweet) {
      tweets.set(tweet.tweet_id, tweet);
    } else {
      result.tweets_unparsed++;
      result.errors.push("post_unparsed");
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
  return [...tweets.values()];
}

// Database messages can contain row values. Keep only the error code.
function dbError(step: string, error: { code?: string }): string {
  return /^[A-Za-z0-9]{5,8}$/.test(error.code ?? "")
    ? `${step}_${error.code}`
    : step;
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

// Extract URLs from tweet
function extractUrls(
  tweet: any,
): Array<{ url: string; expanded_url?: string; display_url?: string }> {
  return tweet.legacy?.entities?.urls ?? [];
}

// Extract domain from URL
function extractDomain(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Domains to skip
const SKIP_DOMAINS = new Set([
  "t.co",
  "pic.twitter.com",
  "twitter.com",
  "x.com",
  "pbs.twimg.com",
]);

// IDs that already have a row. A failed lookup only costs extra writes, since
// every write below leaves a stored row as it is.
async function storedIds(
  tweetIds: string[],
  query: (ids: string[]) => PromiseLike<{ data: any; error: any }>,
): Promise<Set<string>> {
  const stored = new Set<string>();
  for (let i = 0; i < tweetIds.length; i += LOOKUP_CHUNK_SIZE) {
    const { data } = await query(tweetIds.slice(i, i + LOOKUP_CHUNK_SIZE));
    for (const row of data ?? []) stored.add(row.tweet_id);
  }
  return stored;
}

async function saveBookmarks(
  supabase: any,
  tweets: ParsedTweet[],
  result: SyncResult,
): Promise<void> {
  const ids = tweets.map((tweet) => tweet.tweet_id);
  const storedTweets = await storedIds(ids, (chunk) =>
    supabase.from("tweets").select("tweet_id").in("tweet_id", chunk),
  );
  const storedBookmarks = await storedIds(ids, (chunk) =>
    supabase
      .from("tweet_interactions")
      .select("tweet_id")
      .eq("interaction_type", "bookmark")
      .in("tweet_id", chunk),
  );

  // Inserts the row unless one exists. Rows are written one by one, so that a
  // rejected row does not take the others with it.
  const insertMissing = async (
    step: string,
    table: string,
    onConflict: string,
    row: Record<string, unknown>,
  ): Promise<{ ok: boolean; added: number }> => {
    const { data, error } = await supabase
      .from(table)
      .upsert(row, { onConflict, ignoreDuplicates: true })
      .select("tweet_id");
    if (error) result.errors.push(dbError(step, error));
    return { ok: !error, added: data?.length ?? 0 };
  };

  for (const tweet of tweets) {
    if (!storedTweets.has(tweet.tweet_id)) {
      const { ok, added } = await insertMissing(
        "tweet_insert",
        "tweets",
        "tweet_id",
        { ...tweet, fetched_at: new Date().toISOString() },
      );
      // The other rows reference the post.
      if (!ok) continue;
      result.tweets_added += added;
      if (added) {
        for (const url of extractUrls(tweet.raw_data)) {
          const domain = extractDomain(url.expanded_url ?? url.url);
          if (domain && SKIP_DOMAINS.has(domain)) continue;
          const link = await insertMissing(
            "link_insert",
            "links",
            "tweet_id,url",
            {
              tweet_id: tweet.tweet_id,
              url: url.url,
              expanded_url: url.expanded_url,
              display_url: url.display_url,
              domain,
            },
          );
          result.links_extracted += link.added;
        }
      }
    }

    if (!storedBookmarks.has(tweet.tweet_id)) {
      // Same columns as the local sync. The source differs on purpose: the
      // local sync can seed its first checkpoint from "bird/bookmarks" rows,
      // and must not take these for its own.
      const { added } = await insertMissing(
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
      result.interactions_added += added;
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
  const { data, error } = await supabase
    .from("tweets")
    .select("tweet_id, content, author_username, author_name")
    .is("embedding", null)
    .limit(limit);
  if (error) result.errors.push(dbError("embedding_lookup", error));

  const deadline = Date.now() + EMBEDDING_BUDGET_MS;
  for (const tweet of data ?? []) {
    if (Date.now() > deadline) break;
    try {
      const embedding = await requestEmbedding(
        createTweetEmbeddingText(tweet),
        config,
      );
      const { error: updateError } = await supabase
        .from("tweets")
        .update({ embedding, processed_at: new Date().toISOString() })
        .eq("tweet_id", tweet.tweet_id);
      if (updateError) {
        result.errors.push(dbError("embedding_update", updateError));
      } else {
        result.embeddings_generated++;
      }
    } catch (error) {
      // requestEmbedding throws provider name and status only.
      result.errors.push(
        error instanceof Error ? error.message : "embedding_failed",
      );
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
  });
  const result: SyncResult = {
    tweets_fetched: 0,
    tweets_unparsed: 0,
    tweets_unavailable: 0,
    tweets_added: 0,
    interactions_added: 0,
    links_extracted: 0,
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
  const { error: recordError } = await supabase.from("sync_state").insert({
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
      embeddings_generated: result.embeddings_generated,
      errors_count: result.errors.length,
      errors: result.errors.slice(0, 20),
    },
  });
  if (recordError) result.errors.push(dbError("sync_state_insert", recordError));

  const errorMessage = summarizeErrors(result.errors);
  console.log("Sync finished:", JSON.stringify(result));
  return reply(
    { ...result, error_message: errorMessage },
    errorMessage ? 500 : 200,
  );
});
