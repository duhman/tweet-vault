# Review guide

This repository syncs saved X/Twitter bookmarks and likes into Supabase, extracts links, builds semantic embeddings, and serves search over MCP. Most regressions here silently skip older saves, advance a checkpoint on incomplete data, or stall a scheduled launchd sync. Review for those failure modes first.

## What Important means here

Mark a finding Important when the change can do one of these and you can name the triggering input or state:

- Advance a sync checkpoint or cursor before overlap with the prior window is confirmed or end-of-feed is reached.
- Silently drop tweets, interactions, or extracted links during partial failures, retries, or reruns.
- Leak credentials, cookies, or tokens into logs, git history, or database rows.
- Hang a scheduled sync by leaving a fetch or body read without a timeout or retry ceiling.
- Break Supabase statement sizing or idempotency so a rerun fails or duplicates data.

Everything else is a nit.

## High-risk boundaries

| Boundary | Where | What has to stay true |
|---|---|---|
| Feed continuity and anchors | `src/process/continuity.ts` | Anchors advance only after confirmed overlap or explicit end-of-feed; gaps throw `CoverageGap` and preserve the prior window. |
| Sync orchestration and transport | `scripts/sync-from-bird.ts`, `src/utils/resilient-fetch.ts` | Every network request and body read has a bounded timeout and retry cap; capture and persistence failures never mark a run complete (non-fatal link-metadata or embedding warnings stay separate from capture success). |
| Persistence and retries | `src/utils/supabase.ts`, `src/process/tweets.ts`, `src/process/links.ts` | Writes remain chunked and idempotent so rerunning after any mid-batch timeout produces the same final tables. |
| MCP server surface | `mcp-server/index.ts` | Read-only search tools expose no credentials or write mutations. |
| Scheduled launchd wrapper | `scripts/scheduled-sync.sh` | Non-zero exit codes propagate clearly and never silently swallow sync failures. |

## Concrete checks

1. **Overlap before checkpoint advance:** Confirm `collectUntilOverlap` still requires consecutive known IDs (or explicit `end: true`) and never treats a truncated page limit or repeated cursor as success.
2. **Idempotent reruns:** When a batch write fails mid-way (statement timeout or dropped connection), confirm a second run fills all missing tweets, interactions, and links without duplicating rows.
3. **Bounded network calls:** Confirm new `fetch` calls use `resilient-fetch.ts` or an explicit abort timeout that covers reading the response body, not just headers.
4. **Fail-closed validation:** Invalid tweet IDs, invalid account IDs, or corrupted checkpoint metadata must throw `CoverageGap` rather than falling back to empty anchors.
5. **No secrets in output:** Confirm cookies, bearer tokens, and Supabase service keys never appear in error messages, logs, or test fixtures.

## Skip rules (do not flag)

- Formatting or import style that `tsc --noEmit` accepts.
- `[skip ci]` in commit subjects or absence of hosted CI runs.
- Speculative abstractions, extra config flags, or refactors outside the diff.
- Pre-existing issues in untouched files unless the diff exposes them.
