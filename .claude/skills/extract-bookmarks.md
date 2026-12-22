---
description: Extract Twitter/X bookmarks using Playwright browser automation
---

# Extract Twitter Bookmarks

Use Playwright MCP to extract bookmarks from Twitter/X.

## Workflow

1. **Launch browser**: Navigate to `https://x.com/i/bookmarks`

2. **Wait for login**: If not authenticated, pause and let user log in manually

3. **Scroll and capture**: scroll slowly through the bookmarks page and run the
   script below on the visible posts. It collects the post id, author username,
   date, text and link targets. It does not collect the display name, profile
   image, media or engagement metrics. Emoji drawn as images may be missing from the text.

4. **Check the vault and export**: look up each id with the Tweet Vault MCP tool
   `get_tweet`. Drop posts that are already stored, unless you mean to overwrite
   their author, text and date with what the page shows. Put the ids that were
   not found in `NEW_IDS`, run the script again and save the logged array to
   `~/Downloads/tweet-vault-export.json`. Show the user every report line (posts
   left out, link targets and media not captured) before importing.

5. **Import to database**: Run the import command:
   ```bash
   cd ~/projects/tweet-vault
   bun run import ~/Downloads/tweet-vault-export.json
   ```

## Tweet Data Structure

```json
{
  "id": "1234567890123456789",
  "author": { "username": "username", "name": "Display Name" },
  "text": "Tweet text content...",
  "created_at": "2024-01-15T10:30:00Z",
  "media": ["https://..."],
  "metrics": {
    "likes": 42,
    "retweets": 10,
    "replies": 5
  },
  "raw": {
    "legacy": {
      "entities": {
        "urls": [
          {
            "url": "https://t.co/abc",
            "expanded_url": "https://example.com/article"
          }
        ]
      }
    }
  }
}
```

`id`, `author.username` and `text` are required; the importer skips tweets
without them. Links go under `raw.legacy.entities.urls`, and `t.co` links
without an `expanded_url` are skipped. Importing a tweet already in the vault
overwrites its stored author username and text, and every other field the
export has a value for (`raw` is replaced as a whole). Export only tweets that
are missing or captured in full.

## Extraction Script (for Playwright)

When extracting tweets from the page, use JavaScript like:

```javascript
// Ids you looked up and did not find in the vault. Only these get `raw`,
// because `raw` replaces the stored raw data of an existing row.
const NEW_IDS = new Set([]);
const tweets = [];
const report = [];
// Skip anything inside a quoted post's card.
const own = (root, selector) =>
  [...root.querySelectorAll(selector)].filter((el) => !el.closest('div[role="link"]'));

document.querySelectorAll('article[data-testid="tweet"]').forEach((article) => {
  // The post's own permalink is the status link around its one time element.
  const times = own(article, "time");
  const anchor = times.length === 1 && times[0].closest('a[href*="/status/"]');
  const permalink = anchor && new URL(anchor.getAttribute("href"), "https://x.com");
  const [, username, id] =
    permalink?.pathname?.match(/^\/(\w{1,15})\/status\/(\d+)\/?$/) ?? [];
  const texts = own(article, '[data-testid="tweetText"]');
  let text = texts.length === 1 ? texts[0].innerText : "";
  const cutOff = own(article, '[data-testid="tweet-text-show-more-link"]').length;
  const date = times[0]?.dateTime;

  if (!id || username === "i" || !text || cutOff || !date) {
    report.push(`left out: ${permalink?.href ?? article.innerText.replace(/\s+/g, " ").slice(0, 80)}`);
    return;
  }

  const links = [];
  const anchors = '[data-testid="tweetText"] a, [data-testid="card.wrapper"] a';
  for (const a of own(article, anchors)) {
    const href = new URL(a.getAttribute("href"), "https://x.com");
    // Mentions, hashtags and links to other posts.
    if (/(^|\.)(x|twitter)\.com$/.test(href.hostname)) continue;
    // Store t.co in the text, not the shortened display URL the page shows.
    if (href.hostname === "t.co" && a.innerText && a.closest('[data-testid="tweetText"]')) {
      text = text.replace(a.innerText, href.href);
    }
    if (links.some((link) => link.url === href.href)) continue;
    // For t.co, accept the target only when the page holds a whole URL.
    const shown = (a.getAttribute("title") || a.textContent).trim();
    let target = href.href;
    if (href.hostname === "t.co") {
      target = /^https?:\/\/[^\s…]+$/.test(shown) ? shown : null;
    }
    if (target) links.push({ url: href.href, expanded_url: target });
    else report.push(`${id}: link target not read (${href.href})`);
  }

  if (own(article, '[data-testid="tweetPhoto"], video').length) {
    report.push(`${id}: media not collected`);
  }

  const tweet = { id, author: { username }, text, created_at: date };
  if (links.length && NEW_IDS.has(id)) {
    tweet.raw = { legacy: { entities: { urls: links } } };
  } else {
    links.forEach((link) =>
      report.push(`${id}: link not in record: ${link.expanded_url}`),
    );
  }
  tweets.push(tweet);
});
console.log(JSON.stringify(tweets, null, 2));
console.warn(report.join("\n"));
```

## Notes

- Twitter requires authentication - can't bypass login
- Scroll slowly to allow tweets to load
- GraphQL intercept method captures more complete data
- For large bookmark collections, consider the browser extension method
