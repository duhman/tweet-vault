# Twitter Bookmark Extraction Guide

The normal way to save bookmarks and likes to Tweet Vault is the sync:

```bash
cd ~/projects/tweet-vault
bun run sync
```

See "Import From Twitter" in the [README](../README.md) for its options. This
guide also covers a read-only preview (Method 1) and two ways to export
bookmarks to a file for import (Methods 2 and 3).

---

## Method 1: Playwright preview (read-only)

To look at the bookmarks shown in a browser, use the
[preview in .claude/skills/extract-bookmarks.md](../.claude/skills/extract-bookmarks.md).
It saves nothing, and its output must not be fed into `bun run import`.

---

## Method 2: Twitter Web Exporter (Browser Extension)

A browser extension that intercepts Twitter's GraphQL API.

### Setup

1. Install [twitter-web-exporter](https://github.com/prinsss/twitter-web-exporter):
   - Chrome: Install from releases or load unpacked
   - Firefox: Install from releases

2. Go to https://x.com/i/bookmarks

3. Open the extension popup

4. Scroll through ALL your bookmarks (the extension captures as you scroll)

5. Click "Export" → JSON format

6. Save the file

### Export Format

The extension exports in this format:

```json
[
  {
    "id": "1234567890",
    "user": {
      "screen_name": "username",
      "name": "Display Name"
    },
    "full_text": "Tweet content...",
    "created_at": "2024-01-15T10:30:00Z",
    "entities": {
      "urls": [...]
    }
  }
]
```

---

## Method 3: GraphQL Intercept (Manual DevTools)

For power users who want full control.

### Steps

1. Open https://x.com/i/bookmarks

2. Open DevTools (F12) → Network tab

3. Filter by "Bookmarks" in the search

4. Scroll through your bookmarks

5. For each `Bookmarks` GraphQL request:
   - Right-click → Copy → Copy response
   - Save to a file

6. Combine all responses into a single JSON array

### Processing GraphQL Responses

The GraphQL response structure:

```json
{
  "data": {
    "bookmark_timeline_v2": {
      "timeline": {
        "instructions": [
          {
            "entries": [
              {
                "content": {
                  "itemContent": {
                    "tweet_results": {
                      "result": {
                        "rest_id": "...",
                        "core": { "user_results": {...} },
                        "legacy": { "full_text": "..." }
                      }
                    }
                  }
                }
              }
            ]
          }
        ]
      }
    }
  }
}
```

---

## Getting Saved Tweets into the Obsidian Brain

Bookmarks and likes synced into Tweet Vault (via `bun run sync`, cron, or import
below) reach the Obsidian vault through the vault's own `/bookmark <url>`
skill — manually (paste a URL to Claude/Codex/Hermes), or automatically via
the `bookmark-supabase-sync` Hermes cron job if registered, which reads new
Tweet Vault rows and calls `/bookmark` for each. There is no standalone
export path that bypasses this; the `export:obsidian` script that used to
do this was retired (it was never actually used — the destination folder
never existed on disk).

## Importing to Tweet Vault

After extraction, import your bookmarks into the canonical Supabase-backed store:

```bash
cd ~/projects/tweet-vault
bun run import path/to/bookmarks.json
```

Importing a tweet already in the vault overwrites its stored author username and
text, and every other field the file has a value for (`raw` is replaced as a
whole). Import only tweets that are missing or captured in full.

The import script handles multiple formats:

- Twitter Web Exporter JSON
- GraphQL intercept responses
- Custom exports with `id`, `author`, `text` fields

### What Happens During Import

1. **Parse**: Validates and normalizes tweet data
2. **Upsert**: Adds new tweets. For a tweet already stored, the columns the file has a value for are overwritten (raw data as a whole). Existing links and bookmark interactions are kept
3. **Extract Links**: Finds URLs in tweet content
4. **Fetch Metadata**: Gets title/description for each link
5. **Generate Embeddings**: Creates 1536d vectors via OpenAI
6. **Store**: Saves to Supabase with pgvector indexes

---

## Troubleshooting

### "No tweets found"

- Make sure the JSON file is valid
- Check if the format matches one of the supported types
- Try wrapping single tweets in an array: `[{...}]`

### Rate Limiting

- Link metadata + embeddings run via Edge Function (daily) or CLI
- Adjust batch sizes via `fetchAllLinkMetadata(batchSize)` and `processAllEmbeddings(concurrency)`

### Twitter Login Required

- Playwright can't bypass login
- Log in manually when the browser opens
- Consider using the browser extension method for easier auth
