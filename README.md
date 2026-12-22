# 🐦 Tweet Vault

**Twitter Bookmark + Likes Intelligence System** — Capture your saved tweets, extract links, generate embeddings, and search semantically via Claude MCP.

Tweet Vault makes your Twitter/X bookmarks and likes searchable with natural language queries like _"that thread about system design"_ or _"AI tools someone recommended"_.

## Features

- 🔍 **Semantic Search** — Find tweets and links by meaning, not just keywords
- 🔗 **Link Extraction** — Automatically extracts and indexes URLs with metadata
- 🤖 **Claude MCP Integration** — Query bookmarks + likes directly from Claude
- 🐦 **Bird CLI Integration** — Sync bookmarks and likes automatically from Twitter
- ⏰ **Daily Processing** — Syncs new tweets and drains enrichment backlog via Supabase pg_cron or local backlog commands
- 🧠 **Smart Embeddings** — OpenRouter `openai/text-embedding-3-small` (1536 dimensions), with direct OpenAI fallback
- ⚡ **Fast Vector Search** — pgvector with HNSW indexes

## Architecture

```
┌────────────────────────────────────────────────────────────────┐
│  Data Ingestion (CLI)                                          │
│  bun run sync ─► Bird CLI ─► Twitter GraphQL ─► Supabase       │
│                                                                │
│  Processing                                                     │
│  ├─ tweet-vault-sync: scheduled acquisition from X/Twitter      │
│  ├─ process-tweets: metadata + embedding backlog processor      │
│  └─ bun run process:backlog: local manual backlog drain         │
│                                                                │
│  Supabase Database (tweet_vault schema)                        │
│  ├─ tweets (canonical tweet storage, 1536d embeddings)         │
│  ├─ tweet_interactions (bookmark/like interaction model)       │
│  ├─ links (1536d embeddings, HNSW vector index)                │
│  └─ sync_state (checkpoint tracking)                           │
│                                                                │
│  MCP Server ─► Claude                                          │
│  └─ 9 tools: search_tweets, vault_health, search_links, etc.    │
└────────────────────────────────────────────────────────────────┘
```

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) 1.2+
- [Supabase](https://supabase.com) project with pgvector extension
- OpenRouter API key for `openai/text-embedding-3-small` (or direct OpenAI as fallback)
- Twitter/X account with bookmarks/likes

### Installation

```bash
# Clone the repository
git clone https://github.com/duhman/tweet-vault.git
cd tweet-vault

# Install dependencies
bun install

# Configure environment
cp .env.example .env
# Edit .env with your credentials
```

### Database Setup (Supabase)

1. Create a Supabase project
2. Run migrations from `supabase/migrations/` in order
3. Deploy the Edge Functions:

```bash
supabase functions deploy tweet-vault-sync --project-ref <your-project-ref>
supabase functions deploy process-tweets --project-ref <your-project-ref>
supabase secrets set OPENROUTER_API_KEY="<your-key>" --project-ref <your-project-ref>
```

Cron schedules contain project-specific function URLs and invocation headers. Do not commit rendered schedules; apply them from `supabase/templates/tweet-vault-cron.sql` with private deployment credentials.

### Import From Twitter

**Option 1: Bird CLI (Recommended)**

```bash
# Sync bookmarks + likes (latest window, requires Safari login or cookies)
bun run sync

# Sync all available pages for both timelines
bun run sync:all

# Sync likes only
bun run sync --likes-only

# Sync bookmarks only
bun run sync --bookmarks-only
```

**Option 2: Manual JSON Export**

```bash
# Export bookmarks using twitter-web-exporter browser extension
# Then import the JSON file
bun run import path/to/bookmarks.json
```

## MCP Server Setup

Add to your Claude MCP configuration (`~/.claude.json` or Claude Desktop settings):

```json
{
  "mcpServers": {
    "tweet-vault": {
      "command": "bun",
      "args": ["run", "/path/to/tweet-vault/mcp-server/index.ts"],
      "env": {
        "SUPABASE_URL": "https://your-project.supabase.co",
        "SUPABASE_SERVICE_ROLE_KEY": "your-service-role-key",
        "OPENROUTER_API_KEY": "your-openrouter-key"
      }
    }
  }
}
```

### Available MCP Tools

| Tool                   | Description                                           |
| ---------------------- | ----------------------------------------------------- |
| `search_tweets`        | Semantic search over saved tweets (bookmarks + likes) |
| `search_likes`         | Semantic search over liked tweets only                |
| `search_links`         | Semantic search over extracted links                  |
| `get_tweet`            | Get specific tweet by ID                              |
| `list_links_by_domain` | Browse links by domain (e.g., github.com)             |
| `find_related`         | Find tweets and links for a topic                     |
| `vault_stats`          | Show vault statistics                                 |
| `vault_health`         | Show backlog, recent sync, cron, and warning status   |
| `list_authors`         | List tweets from specific author                      |

### Codex / Bookmark Enrichment

For Codex, the canonical MCP entry is managed from
`/Users/workboi/agents/mcp/servers/tweet-vault/server.yaml` and launches with:

```toml
[mcp_servers.tweet-vault]
command = "bun"
args = ["run", "--cwd", "/Users/workboi/projects/tweet-vault", "mcp"]
env = { "SUPABASE_SCHEMA" = "tweet_vault" }
```

The `--cwd` is intentional: it lets the MCP server load this project's `.env`
without copying secrets into Codex config. During bookmark ingestion, use
`get_tweet` for exact X/Twitter URLs and `find_related` / `search_links` for
nearby saved context before falling back to public oEmbed extraction.

### Example Queries

Once configured, ask Claude things like:

- _"Search my saved tweets for TypeScript best practices"_
- _"Search my likes for tweets about pgvector"_
- _"Find GitHub links I've bookmarked about testing"_
- _"What did @swyx tweet that I saved?"_
- _"Show me bookmarks related to AI agents"_

## Commands

| Command                   | Description                                   |
| ------------------------- | --------------------------------------------- |
| `bun run sync`            | Sync bookmarks + likes from Twitter via Bird  |
| `bun run sync:all`        | Sync all available pages (bookmarks + likes)  |
| `bun run import <file>`   | Import tweets from JSON export                |
| `bun run health`          | Show read-only backlog, sync, and cron health |
| `bun run process:backlog` | Drain more pending embeddings locally         |
| `bun run process -- --reembed-all` | Rewrite existing embeddings with the configured provider |
| `bun run mcp`             | Run MCP server standalone                     |
| `bun run smoke:mcp`       | Validate MCP startup and env wiring           |
| `bun run typecheck`       | TypeScript type checking                      |
| `bun run test`            | Run regression tests                          |
| `bun run verify`          | Run typecheck, build, and tests               |

## Environment Variables

### Local CLI (.env)

| Variable                            | Required  | Description                                                    |
| ----------------------------------- | --------- | -------------------------------------------------------------- |
| `SUPABASE_URL`                      | Yes       | Supabase project URL                                           |
| `SUPABASE_SERVICE_ROLE_KEY`         | Yes       | Supabase service role key                                      |
| `OPENROUTER_API_KEY`                | Preferred | OpenRouter key for `openai/text-embedding-3-small`             |
| `OPENAI_API_KEY`                    | Fallback  | Direct OpenAI embedding API key                                |
| `EMBEDDING_PROVIDER`                | No        | Explicit provider: `openrouter`, `openai`, or `gemini`         |
| `SUPABASE_SCHEMA`                   | No        | Schema name (default: `tweet_vault`)                           |

### Edge Function (Supabase Dashboard)

| Variable                            | Description                                             |
| ----------------------------------- | ------------------------------------------------------- |
| `OPENROUTER_API_KEY`                | OpenRouter key for `openai/text-embedding-3-small`      |
| `OPENAI_API_KEY`                    | Direct OpenAI fallback                                   |
| `EMBEDDING_PROVIDER`                | Optional explicit provider                              |

## Database Schema

### Tables (tweet_vault schema)

| Table                | Purpose                                             |
| -------------------- | --------------------------------------------------- |
| `tweets`             | Canonical saved tweets with metadata and embeddings |
| `tweet_interactions` | Per-tweet interactions (`bookmark` / `like`)        |
| `links`              | Extracted URLs with og:tags and embeddings          |
| `sync_state`         | Sync history and statistics                         |

### RPC Functions

- `search_tweets` — Interaction-aware semantic tweet search via pgvector
- `vault_stats` — Aggregate stats including likes/bookmarks counts
- `search_links` — Semantic link search via pgvector

## Processing Pipeline

1. **Fetch** — Bird CLI fetches bookmarks and likes from Twitter GraphQL API
2. **Parse** — Validate with Zod schemas, transform to database format
3. **Deduplicate** — Check against existing tweet_ids
4. **Store** — Upsert to Supabase
5. **Extract Links** — Parse URLs from tweet content (Edge Function)
6. **Fetch Metadata** — GET each URL, extract og:title, og:description
7. **Generate Embeddings** — OpenRouter `openai/text-embedding-3-small` by default, direct OpenAI fallback, both 1536d

When changing embedding providers, run `bun run process -- --reembed-all`
against the vault before relying on semantic search. The command is explicit
because existing vectors are not provider-tagged and must not be mixed with
vectors from a different embedding space.

## Automated Processing

### Scheduled Mac sync

The launchd wrapper runs `bun run sync --continuous` for both attempts. Preview the same two feeds with `bun run sync --check-coverage`. The preview authenticates, reads the last completed state and follows the live feeds without writing tweets, interactions, links, embeddings or a new checkpoint.

The first run uses the last successful two-feed `count:50` run. New manual runs record each feed's IDs after checking stored pairs. A legacy run instead needs same-source rows from no later than its completion time. This assumes one existing account. Check the preview before rollout. Later runs bind both windows to that account, start at the head and follow up to 16 pages of 20 items per feed. They look for eight consecutive distinct members of the previous window (all members for a shorter window) or an explicit bottom termination signal in the response. A missing cursor alone proves nothing. An empty feed cannot establish a new window. Overlap assumes newest-first delivery. Arbitrary reshuffling, items that disappeared between runs and gaps before the baseline remain unobservable.

Both windows move in one `sync_state` record only after both scans, tweet parsing, interaction read-back and the usual processing stages finish. If the likes scan fails, the run still stores the bookmarks but no likes, not even those from earlier likes pages. If single items in either feed cannot be parsed, it stores the other items of both feeds. In both cases it then logs `PARTIAL_SAVE ... checkpoint=held`, exits 1 and reports `status=failed` to the health check. Neither window moves, so the next good run reads the same range again. `FEED_UNPARSED` gives the count and fixed reason labels of skipped items. `FEED_UNAVAILABLE` counts known tombstones, unavailable posts and empty results. Those do not hold the checkpoint. Any other populated item in an unknown format does, and so does a post in a position the client library does not read, such as a replaced or pinned entry. If no item on a page can be mapped, that feed's scan fails. A failed bookmark scan stores nothing. A field that a new read lacks keeps its stored value. Metadata and embedding backlog counts remain separate from capture. The first run preserves old interaction timestamps so an interrupted bootstrap can retry. Manual sync modes never replace an established continuous checkpoint. Do not run competing continuous writers outside the wrapper lock.

A `FEED_GAP` failure in the local log and a failed sync summary mean coverage was not confirmed. Resolve identity, rate-limit or parsing errors first. For a missed wake, preview with `--check-coverage --max-pages=32` (maximum 50). A larger catch-up write needs explicit authorization. Never reset a missing checkpoint just to clear an alert. Reverting the wrapper to `bun run sync` restores the old fixed window while preserving past checkpoints.

If a later manual refresh erased legacy timestamps, `bun run sync --check-coverage --bootstrap-from-end` previews recovery without writes. This requires an existing two-feed legacy baseline, two explicit feed ends within the page limit, and every live pair already in storage. With authorization, `--continuous --bootstrap-from-end` repeats those checks and writes only the first checkpoint. It cannot replace an established checkpoint or an immutable seed. Missing pairs or uncertain termination require investigation. This recovery is never scheduled.

### Supabase functions

The optional remote jobs cover two processing surfaces:

- `tweet-vault-sync`: daily backup of the local sync. It reads the newest page of X/Twitter bookmarks, adds missing posts, links and bookmark interactions, and sets `sync_state.error_message` when something was not saved. It does not read likes.
- `process-tweets`: enrichment job that fetches link metadata and generates pending embeddings.

The safe cron template is `supabase/templates/tweet-vault-cron.sql`. It schedules acquisition first and a separate enrichment/backlog pass afterward.

Local backlog drain:

```bash
bun run process:backlog
```

Manual trigger:

```bash
curl -X POST "https://your-project.supabase.co/functions/v1/process-tweets" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{}'
```

## Obsidian Brain Integration

Supabase Tweet Vault is the cloud enrichment/search layer. The Obsidian bookmark vault remains the durable markdown/canon layer. Bookmarks reach Obsidian through the vault's `/bookmark <url>` skill (manual, or via the `bookmark-supabase-sync` Hermes cron job if registered), which enriches from Tweet Vault (`get_tweet`/`find_related`) and writes v1.1 frontmatter so downstream bookmark validators and promotion workflows can connect notes back to Tweet Vault.

## Verification

See [docs/VERIFICATION.md](docs/VERIFICATION.md) for the full checklist. The short version is:

```bash
bun run typecheck
bun run build
bun run test
bun run smoke:mcp
```

For the current live deployment state, cron topology, and security-hardening verification, see [docs/LIVE_DEPLOYMENT.md](docs/LIVE_DEPLOYMENT.md).

## Tech Stack

- **Runtime**: [Bun](https://bun.sh) 1.2+
- **Language**: TypeScript 5.7
- **Database**: [Supabase](https://supabase.com) (PostgreSQL + pgvector)
- **Processing**: Supabase Edge Functions (Deno) + pg_cron
- **Embeddings**: OpenRouter `openai/text-embedding-3-small` by default; direct OpenAI fallback; both 1536d
- **Vector Index**: pgvector HNSW
- **Validation**: [Zod](https://zod.dev)
- **MCP**: [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/sdk)
- **Twitter Sync**: [Bird CLI](https://github.com/steipete/bird)

## Related Projects

- [Star Vault](https://github.com/duhman/star-vault) — Same concept for GitHub stars
- [Bird CLI](https://github.com/steipete/bird) — Twitter/X CLI tool used for sync

## License

MIT
