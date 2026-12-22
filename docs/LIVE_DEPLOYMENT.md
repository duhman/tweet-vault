# Live Deployment Notes

Last verified: 2026-06-26

Tweet Vault is live in Supabase project `brawengrbiuvnmsyqhoe` (`Privatebase`) with schema `tweet_vault`.

## Provider migration note (2026-09-21)

The repository now targets OpenRouter's OpenAI-compatible
`openai/text-embedding-3-small` route by default (`OPENROUTER_API_KEY`), with
the existing 1536-dimensional schema unchanged. The deployment snapshots and
Gemini results below are historical; this change has not been deployed from
this session. Existing vectors must be re-embedded before mixing them with the
new provider's vectors.

The repository provides the explicit local migration command
`bun run process -- --reembed-all`; run it with the OpenRouter key configured,
verify the backlog is clear, and only then switch the deployed query and
processing paths.

## Deployed Functions

| Function           | Status | Verified version |
| ------------------ | ------ | ---------------- |
| `tweet-vault-sync` | ACTIVE | 10               |
| `process-tweets`   | ACTIVE | 7                |

`tweet-vault-sync` is the acquisition function and a backup for the local sync. It reads one page of the newest X bookmarks (100 by default) and adds what is missing: the post, its links, and one `bookmark` row in `tweet_interactions`. Links and bookmark rows are also added for posts that were already stored. A long post is stored with its full text. Its embedding uses at most the first 8,000 UTF-16 code units of the text and author line together. Posts and bookmarks are saved first, then links in batches of up to 100. When the database rejects a batch because of a bad link, the batch is split until that link is alone, so the good links are saved. This uses at most 200 extra requests per run. `links_not_attempted` means that the maximum was reached, and `links_unsaved` in `metadata` counts the links that are still missing after the writes. Any other failure, such as a timeout or refused access, ends the link writes for that run and is reported once. It never changes a stored post, link or interaction, apart from filling in missing post embeddings (20 per run by default). It does not read likes, and it does not follow older pages.

Its interactions carry `source = 'tweet-vault-sync/bookmarks'`. The local sync keeps its own checkpoints, so these rows do not make it stop early. When the local sync later reads the same bookmark, a regular run sets the source to `bird/bookmarks`.

Each run writes one `sync_state` row, also when X refuses the request. `error_message` is null only when everything was saved. Otherwise it lists fixed labels such as `post_unparsed x2`, `tweet_insert_57014`, `interaction_insert_HTTP404` (the database request failed with that status), `link_unparsed`, `timeline_not_recognised` or `x_http_403`, and the HTTP reply is 500. Labels never contain provider replies, database messages or credentials. `metadata` holds the counts (`fetched_count`, `unparsed_count`, `unavailable_count`, `tweets_added`, `interactions_added`, `errors_count`). pg_cron only reports that the request was sent, so check `sync_state`:

```sql
select last_sync_at, error_message, metadata
from tweet_vault.sync_state
where metadata->>'function_name' = 'tweet-vault-sync'
order by id desc
limit 1;
```

A run can reply 200 although something in the feed was not stored:

- Bookmarks older than the first page are not read.
- Posts that X marks as unavailable or sends empty only raise `unavailable_count`.
- Links to X itself (`x.com`, `twitter.com`, `pic.twitter.com`, `pbs.twimg.com`) are skipped, and so is a second link of a post with the same target.
- Links outside the post's link lists, such as those in media, cards or articles, are not read.
- An item in a format that holds no recognisable post at all cannot be noticed.
- A stored post, link or bookmark is never updated.

When a run reaches the maximum of extra link requests, a good link can stay missing until a later run.

A failed post, link or interaction is tried again on the next run while the bookmark is still on the first page.

This describes the code in the repository. The version in the table above predates it: it stores posts and links only and ignores failed writes. Redeploy both functions to get this behaviour.

`process-tweets` is the enrichment function. It fetches link metadata and drains pending tweet/link embeddings. It only writes an embedding where none is stored, and replies 500 when it could not record its `sync_state` row. The live function verified Gemini fallback on 2026-06-26.

## Cron Jobs

| Job                                  | Schedule     | Purpose                                                        |
| ------------------------------------ | ------------ | -------------------------------------------------------------- |
| `tweet-vault-daily-sync`             | `0 6 * * *`  | Scheduled acquisition via `tweet-vault-sync`                   |
| `tweet-vault-process-tweets-backlog` | `30 6 * * *` | Scheduled metadata/embedding backlog pass via `process-tweets` |

Cron SQL is rendered from `supabase/templates/tweet-vault-cron.sql` with private credentials and applied from a temp file. Never commit rendered cron SQL, JWTs, or service-role keys.

## Security Posture

Migration `0015_tweet_vault_security_hardening.sql` has been applied and marked as applied in Supabase migration history.

Live verification on 2026-06-26 returned zero `anon` / `authenticated` table privileges for `tweet_vault`.

## Health Snapshot

After a manual `process-tweets` invocation on 2026-06-26:

| Metric                                  | Value |
| --------------------------------------- | ----- |
| Tweets                                  | 3,030 |
| Links                                   | 586   |
| Tweet embeddings                        | 2,300 |
| Link embeddings                         | 151   |
| Pending tweet embeddings                | 730   |
| Pending link metadata                   | 298   |
| Pending link embeddings                 | 435   |
| Metadata-ready links missing embeddings | 137   |
| Link fetch errors                       | 16    |

Manual invocation result:

```json
{
  "tweets_embedded": 20,
  "links_metadata_fetched": 0,
  "links_embedded": 1,
  "embedding_provider": "gemini",
  "errors": []
}
```

## Operational Commands

```bash
bun run health
bun run mcp -- --healthcheck
bun run process:backlog
```

`bun run process:backlog` is local and uses the configured local embedding provider. Use it only when intentionally draining backlog outside the scheduled Supabase function.

## Migration History Caveat

The remote Supabase migration history includes remote-only versions `0016` through `0023` that are not present in this checkout. They were not modified during the reliability hardening deployment. Reconcile those separately before relying on `supabase db push` for full-history drift management.

## Update: 2026-07-29

- **Health snapshot** (`bun run health`): 3,391 tweets (100% embedded), 652 links, 1,060 bookmarks / 51 likes. Remaining backlog is link-only: 321 missing metadata, 501 missing embeddings, 17 permanent fetch errors — tweet embedding is fully caught up.
- **Embedding provider confirmed 100% Gemini**, verified two ways: (a) direct query of `star_vault.repos.embedding_provider` (tweet_vault has no equivalent tracking column — see caveat below) returned zero `openai` rows; (b) both projects' `OPENAI_API_KEY` returned HTTP 401 (invalid, not just quota-limited) when tested directly against OpenAI's API this date.
- **Gemini API key rotated** across all five live locations (local `.env` for both projects, `hermes-vps` `.env` for both projects, Supabase Edge secrets `GEMINI_API_KEY`+`GOOGLE_API_KEY`) after the prior key accrued unexpected spend. Verified end-to-end by manually invoking the deployed `sync-embeddings` function post-rotation (200 real embeddings generated, `embedding_provider: gemini`). The old key still needs manual revocation in the Google console (operator action, not done from this session).
- **Known gap, not yet fixed**: unlike `star_vault.repos`, `tweet_vault.tweets`/`links` have no `embedding_provider` column, so mixed-provider vectors (if any predate the 2026-06-30 Gemini-preference switch) can't be filtered or detected the way `star_vault.search_repos` does. Flagged, out of scope for this update.
- **`export:obsidian` retired.** The Supabase-bypassing direct-to-Obsidian export (`scripts/export-to-obsidian.ts`, `bun run export:obsidian`) was removed — it wrote to `00-Inbox/feeds/twitter`, which never existed on disk, meaning it had never actually been used. Bookmarks now reach Obsidian exclusively through the vault's `/bookmark <url>` skill (manual, or via the `bookmark-supabase-sync` Hermes cron job once registered — see `~/projects/obsidian-memory/03-Resources/bookmarks/wiki/bookmark-automation-health-dashboard.md` for current status), which already enriches from this project via `get_tweet`/`find_related`.
