// Edge Function: Process pending metadata + embeddings in tweet_vault schema.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.0";
import {
  DEFAULT_METADATA_RETRY_COOLDOWN_HOURS,
  createLinkEmbeddingText,
  createTweetEmbeddingText,
  fetchLinkMetadataWithStrategy,
  getEmbeddingProviderConfig,
  getEmbeddingProviderMetadata,
  isLinkReadyForEmbedding,
  requestEmbedding,
  selectLinksForMetadataProcessing,
} from "../../../shared/processing.js";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const SCHEMA = Deno.env.get("SUPABASE_SCHEMA") || "tweet_vault";

// Goes to sync_state and the HTTP reply. Holds database error codes and the
// fixed messages of requestEmbedding, never database or provider text.
interface ProcessResult {
  tweets_embedded: number;
  links_metadata_fetched: number;
  links_embedded: number;
  embedding_provider: string;
  errors: string[];
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let attempt = 0;
  let lastError: unknown;

  while (attempt < retries) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      attempt += 1;
      if (attempt >= retries) break;
      await sleep(Math.min(4000, 200 * 2 ** attempt));
    }
  }

  throw lastError;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  let configured = false;
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const embeddingConfig = getEmbeddingProviderConfig({
      EMBEDDING_PROVIDER: Deno.env.get("EMBEDDING_PROVIDER") || undefined,
      OPENROUTER_API_KEY: Deno.env.get("OPENROUTER_API_KEY") || undefined,
      OPENROUTER_BASE_URL: Deno.env.get("OPENROUTER_BASE_URL") || undefined,
      OPENAI_API_KEY: Deno.env.get("OPENAI_API_KEY") || undefined,
      OPENAI_BASE_URL: Deno.env.get("OPENAI_BASE_URL") || undefined,
      GOOGLE_API_KEY: Deno.env.get("GOOGLE_API_KEY") || undefined,
      GEMINI_API_KEY: Deno.env.get("GEMINI_API_KEY") || undefined,
    });
    configured = true;
    const embeddingProvider = embeddingConfig.name;
    const embeddingMetadata = getEmbeddingProviderMetadata(embeddingProvider);

    if (!supabaseUrl || !supabaseKey) {
      return new Response(
        JSON.stringify({
          error:
            "SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and an embedding provider key must all be configured",
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey, {
      db: { schema: SCHEMA },
    });

    const result: ProcessResult = {
      tweets_embedded: 0,
      links_metadata_fetched: 0,
      links_embedded: 0,
      embedding_provider: embeddingProvider,
      errors: [],
    };

    const { data: tweetsToEmbed, error: tweetsError } = await supabase
      .from("tweets")
      .select("id, tweet_id, content, author_username, author_name")
      .is("embedding", null)
      .limit(20);

    if (tweetsError) {
      result.errors.push(`Failed to fetch tweets: ${tweetsError.code || "unknown"}`);
    } else {
      for (const tweet of tweetsToEmbed ?? []) {
        try {
          const text = createTweetEmbeddingText(tweet);
          const embedding = await withRetry(() => requestEmbedding(text, embeddingConfig));

          const { error: updateError } = await supabase
            .from("tweets")
            .update({ embedding, processed_at: new Date().toISOString() })
            .eq("tweet_id", tweet.tweet_id);

          if (updateError) {
            result.errors.push(
              `Failed to update tweet ${tweet.tweet_id}: ${updateError.code || "unknown"}`,
            );
          } else {
            result.tweets_embedded += 1;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "unknown";
          result.errors.push(`Failed to embed tweet ${tweet.tweet_id}: ${message}`);
        }
      }
    }

    const { data: linkCandidates, error: linksError } = await supabase
      .from("links")
      .select("id, url, expanded_url, title, fetch_error, fetched_at")
      .is("title", null)
      .order("id", { ascending: true })
      .limit(80);

    if (linksError) {
      result.errors.push(`Failed to fetch links: ${linksError.code || "unknown"}`);
    } else {
      const linksToFetch = selectLinksForMetadataProcessing(
        linkCandidates ?? [],
        10,
        DEFAULT_METADATA_RETRY_COOLDOWN_HOURS,
      );

      for (const link of linksToFetch) {
        const metadata = await fetchLinkMetadataWithStrategy(
          fetch,
          link.expanded_url || link.url,
        ) as {
          ok: boolean;
          title?: string;
          description?: string;
          og_image?: string;
          domain?: string;
          errorType?: string;
          errorMessage?: string;
        };
        const updates: Record<string, unknown> = {
          fetched_at: new Date().toISOString(),
          domain: metadata.domain ?? null,
        };

        if (!metadata.ok) {
          updates.fetch_error = `${metadata.errorType ?? "unknown"}:${metadata.errorMessage ?? "metadata-fetch-failed"}`;
        } else {
          updates.title = metadata.title ?? null;
          updates.description = metadata.description ?? null;
          updates.og_image = metadata.og_image ?? null;
          updates.fetch_error = null;
        }

        const { error: updateError } = await supabase
          .from("links")
          .update(updates)
          .eq("id", link.id);

        if (updateError) {
          result.errors.push(
            `Failed to update link ${link.id}: ${updateError.code || "unknown"}`,
          );
        } else if (metadata.ok) {
          result.links_metadata_fetched += 1;
        }
      }
    }

    const { data: linkEmbeddingCandidates, error: embedLinksError } = await supabase
      .from("links")
      .select("id, url, title, description, domain, embedding")
      .limit(60);

    if (embedLinksError) {
      result.errors.push(
        `Failed to fetch links for embedding: ${embedLinksError.code || "unknown"}`,
      );
    } else {
      for (const link of (linkEmbeddingCandidates ?? []).filter(isLinkReadyForEmbedding).slice(0, 10)) {
        try {
          const text = createLinkEmbeddingText(link);
          const embedding = await withRetry(() => requestEmbedding(text, embeddingConfig));

          const { error: updateError } = await supabase
            .from("links")
            .update({ embedding })
            .eq("id", link.id);

          if (updateError) {
            result.errors.push(
              `Failed to update link embedding ${link.id}: ${updateError.code || "unknown"}`,
            );
          } else {
            result.links_embedded += 1;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "unknown";
          result.errors.push(`Failed to embed link ${link.id}: ${message}`);
        }
      }
    }

    await supabase.from("sync_state").insert({
      last_sync_at: new Date().toISOString(),
      tweets_added: 0,
      links_processed: result.links_metadata_fetched,
      embeddings_generated: result.tweets_embedded + result.links_embedded,
      sync_type: "cron",
      metadata: {
        function_name: "process-tweets",
        schema: SCHEMA,
        embedding: embeddingMetadata,
        provider: embeddingProvider,
        fetched_count: 0,
        tweets_added: 0,
        tweets_embedded: result.tweets_embedded,
        links_metadata_fetched: result.links_metadata_fetched,
        links_embedded: result.links_embedded,
        links_processed: result.links_metadata_fetched,
        embeddings_generated: result.tweets_embedded + result.links_embedded,
        errors_count: result.errors.length,
        errors: result.errors.slice(0, 20),
      },
    });

    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch {
    const error = configured ? "processing_failed" : "embedding_not_configured";
    return new Response(JSON.stringify({ error }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
