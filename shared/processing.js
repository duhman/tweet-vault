export const EMBEDDING_PROVIDER_OPENAI = "openai";
export const EMBEDDING_PROVIDER_OPENROUTER = "openrouter";
export const EMBEDDING_PROVIDER_GEMINI = "gemini";
export const EMBEDDING_MODEL = "text-embedding-3-small";
export const OPENROUTER_EMBEDDING_MODEL = "openai/text-embedding-3-small";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
export const EMBEDDING_DIMENSIONS = 1536;
export const DEFAULT_MAX_INPUT_CHARS = 8000;
export const DEFAULT_METADATA_RETRY_COOLDOWN_HOURS = 24;
export const DEFAULT_EMBEDDING_RETRIES = 4;
export const SKIP_LINK_DOMAINS = new Set([
  "t.co",
  "pic.twitter.com",
  "twitter.com",
  "x.com",
  "pbs.twimg.com",
]);

export function extractDomain(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function shouldSkipLinkDomain(domain) {
  return Boolean(domain && SKIP_LINK_DOMAINS.has(domain));
}

export function normalizeMetaTagValue(value, maxLength = 2000) {
  if (!value) return undefined;
  const normalized = value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .trim()
    .replace(/\s+/g, " ");

  return normalized ? normalized.slice(0, maxLength) : undefined;
}

function findMetaContent(html, matchers) {
  for (const matcher of matchers) {
    const match = html.match(matcher);
    const value = match?.[1];
    if (value) return value;
  }
  return undefined;
}

export function extractMetadataFromHtml(html) {
  const title = findMetaContent(html, [
    /<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["'][^>]*>/i,
    /<meta[^>]*name=["']twitter:title["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*name=["']twitter:title["'][^>]*>/i,
    /<title[^>]*>([^<]+)<\/title>/i,
  ]);

  const description = findMetaContent(html, [
    /<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:description["'][^>]*>/i,
    /<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*name=["']description["'][^>]*>/i,
    /<meta[^>]*name=["']twitter:description["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*name=["']twitter:description["'][^>]*>/i,
  ]);

  const ogImage = findMetaContent(html, [
    /<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["'][^>]*>/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["'][^>]*>/i,
  ]);

  return {
    title: normalizeMetaTagValue(title, 500),
    description: normalizeMetaTagValue(description, 2000),
    og_image: normalizeMetaTagValue(ogImage, 2000),
  };
}

export function classifyMetadataFailure(error) {
  const message = error instanceof Error ? error.message : "unknown-error";
  if (message.toLowerCase().includes("abort")) {
    return { errorType: "timeout", errorMessage: "timeout" };
  }

  return {
    errorType: "network",
    errorMessage: message.slice(0, 180),
  };
}

export async function fetchLinkMetadataWithStrategy(fetchFn, url, options = {}) {
  const domain = extractDomain(url) ?? undefined;
  if (!domain) {
    return {
      ok: false,
      errorType: "invalid_url",
      errorMessage: "invalid-url",
    };
  }

  if (shouldSkipLinkDomain(domain)) {
    return { ok: true, domain };
  }

  const timeoutMs = options.timeoutMs ?? 10_000;
  const userAgent =
    options.userAgent ??
    "Mozilla/5.0 (compatible; TweetVault/1.0; +https://github.com/duhman/tweet-vault)";
  const acceptHeader =
    options.acceptHeader ??
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      signal: controller.signal,
      method: "GET",
      headers: {
        "User-Agent": userAgent,
        Accept: acceptHeader,
      },
    });

    if (!response.ok) {
      return {
        ok: false,
        domain,
        errorType: "http",
        errorMessage: `http-${response.status}`,
      };
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("text/html")) {
      return {
        ok: false,
        domain,
        errorType: "non_html",
        errorMessage: "content-not-html",
      };
    }

    const html = await response.text();
    return {
      ok: true,
      domain,
      ...extractMetadataFromHtml(html),
    };
  } catch (error) {
    const classified = classifyMetadataFailure(error);
    return {
      ok: false,
      domain,
      ...classified,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function clampEmbeddingInput(text, maxInputChars = DEFAULT_MAX_INPUT_CHARS) {
  if (text.length <= maxInputChars) return text;
  return text.slice(0, maxInputChars);
}

const EMBEDDING_PROVIDER_NAMES = new Set([
  EMBEDDING_PROVIDER_OPENAI,
  EMBEDDING_PROVIDER_OPENROUTER,
  EMBEDDING_PROVIDER_GEMINI,
]);

function hasValue(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function getConfiguredEmbeddingProviderName(env = {}) {
  const configuredProvider = env.EMBEDDING_PROVIDER?.trim().toLowerCase();
  if (configuredProvider) {
    if (!EMBEDDING_PROVIDER_NAMES.has(configuredProvider)) {
      throw new Error(
        "Unsupported EMBEDDING_PROVIDER. Use openrouter, openai, or gemini.",
      );
    }
    return configuredProvider;
  }

  // OpenRouter is the default route for the OpenAI model using OpenRouter credits.
  // Direct OpenAI remains a deliberate fallback when no OpenRouter key exists.
  if (hasValue(env.OPENROUTER_API_KEY)) return EMBEDDING_PROVIDER_OPENROUTER;
  if (hasValue(env.OPENAI_API_KEY)) return EMBEDDING_PROVIDER_OPENAI;
  return undefined;
}

export function getEmbeddingProviderConfig(env = {}) {
  const provider = getConfiguredEmbeddingProviderName(env);
  if (!provider) {
    throw new Error(
      "OPENROUTER_API_KEY or OPENAI_API_KEY must be configured (set EMBEDDING_PROVIDER=gemini to opt into Gemini explicitly)",
    );
  }

  if (provider === EMBEDDING_PROVIDER_OPENROUTER) {
    if (!hasValue(env.OPENROUTER_API_KEY)) {
      throw new Error("OPENROUTER_API_KEY is missing or empty");
    }
    return {
      name: EMBEDDING_PROVIDER_OPENROUTER,
      model: OPENROUTER_EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      apiKey: env.OPENROUTER_API_KEY,
      baseUrl: env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL,
    };
  }

  if (provider === EMBEDDING_PROVIDER_OPENAI) {
    if (!hasValue(env.OPENAI_API_KEY)) {
      throw new Error("OPENAI_API_KEY is missing or empty");
    }
    return {
      name: EMBEDDING_PROVIDER_OPENAI,
      model: EMBEDDING_MODEL,
      dimensions: EMBEDDING_DIMENSIONS,
      apiKey: env.OPENAI_API_KEY,
      baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    };
  }

  const apiKey = env.GOOGLE_API_KEY || env.GEMINI_API_KEY;
  if (!hasValue(apiKey)) {
    throw new Error("GOOGLE_API_KEY or GEMINI_API_KEY is missing or empty");
  }
  return {
    name: EMBEDDING_PROVIDER_GEMINI,
    model: GEMINI_EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    apiKey,
  };
}

const EMBEDDING_TIMEOUT_MS = 15_000;

// Errors from here end up in logs, sync_state and HTTP replies. They name the
// provider and status only: a response body can echo the request, and a network
// error can contain the full request URL.
export class EmbeddingError extends Error {}

export function embeddingErrorLabel(error) {
  return error instanceof EmbeddingError ? error.message : "embedding_failed";
}

function isEmbedding(value, dimensions) {
  return (
    Array.isArray(value) &&
    value.length === dimensions &&
    value.every(Number.isFinite)
  );
}

async function postForEmbeddings(provider, url, headers, payload) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
    });
  } catch {
    throw new EmbeddingError(`${provider} embedding request failed`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new EmbeddingError(`${provider} embedding API error: ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new EmbeddingError(`${provider} embedding API returned invalid JSON`);
  }
}

export async function requestOpenAICompatibleEmbeddings(input, config) {
  const inputs = Array.isArray(input) ? input : [input];
  const baseUrl = String(config.baseUrl || "").replace(/\/$/, "");
  const body = await postForEmbeddings(
    config.name,
    `${baseUrl}/embeddings`,
    { Authorization: `Bearer ${config.apiKey}` },
    { model: config.model, input: inputs, dimensions: config.dimensions },
  );

  const embeddings = Array.isArray(body?.data)
    ? body.data
        .slice()
        .sort((left, right) => (left?.index ?? 0) - (right?.index ?? 0))
        .map((item) => item?.embedding)
    : [];
  if (
    embeddings.length !== inputs.length ||
    embeddings.some(
      (embedding) =>
        !isEmbedding(embedding, config.dimensions),
    )
  ) {
    throw new EmbeddingError(
      `${config.name} returned an unexpected embedding shape for ${inputs.length} input(s)`,
    );
  }

  return embeddings;
}

// One embedding from the configured provider, for the Edge Functions.
export async function requestEmbedding(text, config) {
  const input = clampEmbeddingInput(text);
  if (config.name !== EMBEDDING_PROVIDER_GEMINI) {
    return (await requestOpenAICompatibleEmbeddings(input, config))[0];
  }
  const body = await postForEmbeddings(
    config.name,
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBEDDING_MODEL}:embedContent`,
    { "x-goog-api-key": config.apiKey },
    {
      content: { parts: [{ text: input }] },
      outputDimensionality: EMBEDDING_DIMENSIONS,
    },
  );
  const embedding = body?.embedding?.values;
  if (!isEmbedding(embedding, EMBEDDING_DIMENSIONS)) {
    throw new EmbeddingError(`${config.name} returned an unexpected embedding shape`);
  }
  return embedding;
}

export function getEmbeddingProviderMetadata(provider = EMBEDDING_PROVIDER_OPENROUTER) {
  const normalizedProvider = EMBEDDING_PROVIDER_NAMES.has(provider)
    ? provider
    : EMBEDDING_PROVIDER_OPENROUTER;

  return {
    provider: normalizedProvider,
    model:
      normalizedProvider === EMBEDDING_PROVIDER_OPENROUTER
        ? OPENROUTER_EMBEDDING_MODEL
        : normalizedProvider === EMBEDDING_PROVIDER_GEMINI
          ? GEMINI_EMBEDDING_MODEL
          : EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    max_input_chars: DEFAULT_MAX_INPUT_CHARS,
    retries: DEFAULT_EMBEDDING_RETRIES,
  };
}

export function createTweetEmbeddingText(tweet) {
  const parts = [tweet.content];
  if (tweet.author_name) {
    parts.push(`Author: ${tweet.author_name} (@${tweet.author_username})`);
  } else {
    parts.push(`Author: @${tweet.author_username}`);
  }
  return parts.join("\n");
}

export function createLinkEmbeddingText(link) {
  const parts = [];
  if (link.title) parts.push(link.title);
  if (link.description) parts.push(link.description);
  if (link.domain) parts.push(`Domain: ${link.domain}`);
  return parts.join("\n") || link.url;
}

export function isLinkReadyForEmbedding(link) {
  return Boolean(link && !link.embedding && link.title);
}

export function shouldRetryMetadataFetch(link, retryCooldownHours = DEFAULT_METADATA_RETRY_COOLDOWN_HOURS, now = new Date()) {
  if (!link || link.title) return false;
  if (!link.fetch_error) return true;
  if (!link.fetched_at) return true;

  const fetchedAt = new Date(link.fetched_at);
  if (Number.isNaN(fetchedAt.getTime())) return true;

  const cutoffMs = now.getTime() - retryCooldownHours * 60 * 60 * 1000;
  return fetchedAt.getTime() < cutoffMs;
}

export function selectLinksForMetadataProcessing(links, limit, retryCooldownHours = DEFAULT_METADATA_RETRY_COOLDOWN_HOURS, now = new Date()) {
  const selected = [];
  const seen = new Set();

  for (const link of links) {
    if (selected.length >= limit) break;
    if (!link?.id || seen.has(link.id)) continue;
    if (!shouldRetryMetadataFetch(link, retryCooldownHours, now)) continue;
    seen.add(link.id);
    selected.push(link);
  }

  return selected;
}
