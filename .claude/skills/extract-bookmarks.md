---
description: Preview the Twitter/X bookmarks visible in a browser with Playwright. Read-only; it does not save or import posts.
---

# Preview Twitter Bookmarks

Use Playwright MCP to look at the bookmarks on X. The script below only shows
what is on the page. It saves nothing, and its output must not be fed into
`bun run import`. Saving is done by the normal sync:

```bash
cd ~/projects/tweet-vault
bun run sync
```

## Workflow

1. **Launch browser**: Navigate to `https://x.com/i/bookmarks`

2. **Wait for login**: If not authenticated, pause and let user log in manually

3. **Preview**: scroll to the posts you want to see and run the script below on
   the visible posts.

4. **Show the user** the `posts` and `leftOut` lists, including each post's
   `notes`. Stop there.

## Preview Script (for Playwright)

```javascript
const posts = [];
const leftOut = [];
const parseUrl = (value) => {
  try {
    return value ? new URL(value, "https://x.com") : null;
  } catch {
    return null;
  }
};
const onX = (url) => /^(www\.)?(x|twitter)\.com$/.test(url.hostname);
const external = (url) =>
  /^https?:$/.test(url?.protocol) && !onX(url) && url.hostname !== "t.co";

document.querySelectorAll('article[data-testid="tweet"]').forEach((article) => {
  if (article.parentElement?.closest('article[data-testid="tweet"]')) return;
  // A box inside the article with its own time or text is a quoted post.
  const quotes = [...article.querySelectorAll('div[role="link"]')].filter((box) =>
    box.querySelector('time, [data-testid="tweetText"]'),
  );
  const own = (selector) =>
    [...article.querySelectorAll(selector)].filter(
      (el) => !quotes.some((quote) => quote.contains(el)),
    );

  // The post's own permalink is the status link around its one time element.
  const times = own("time");
  const anchor = times.length === 1 && times[0].closest('a[href*="/status/"]');
  const permalink =
    anchor && article.contains(anchor) && parseUrl(anchor.getAttribute("href"));
  const [, username, postId] =
    (permalink?.protocol === "https:" &&
      onX(permalink) &&
      permalink.pathname.match(/^\/(\w{1,15})\/status\/(\d+)\/?$/)) ||
    [];
  const date = times[0]?.getAttribute("datetime");
  const texts = own('[data-testid="tweetText"]');
  const text = texts.length === 1 ? texts[0].innerText : "";
  const cutOff = own('[data-testid="tweet-text-show-more-link"]').length;

  if (!postId || username === "i" || !Date.parse(date) || !text?.trim() || cutOff) {
    const snippet = article.innerText.replace(/\s+/g, " ").slice(0, 100);
    leftOut.push(permalink ? `${permalink.href} ${snippet}` : snippet);
    return;
  }

  const notes = [];
  const targets = new Map();
  const anchors =
    '[data-testid="tweetText"] a, [data-testid="card.wrapper"] a, a[data-testid="card.wrapper"]';
  for (const a of own(anchors)) {
    const href = parseUrl(a.getAttribute("href"));
    if (!href) {
      notes.push("a link has no readable address");
      continue;
    }
    if (onX(href)) continue; // mentions, hashtags, other posts
    let target = href;
    if (href.hostname === "t.co") {
      // Only a whole URL shown on the page counts as the target.
      const shown = (a.getAttribute("title") || a.textContent).trim();
      target = /^https?:\/\/[^\s…]+$/.test(shown) ? parseUrl(shown) : null;
    }
    const found = external(target) ? target.href : null;
    targets.set(href.href, found ?? targets.get(href.href) ?? null);
  }
  for (const [address, target] of targets) {
    if (!target) notes.push(`link target not read: ${address}`);
  }
  for (const card of own('[data-testid="card.wrapper"]')) {
    const addresses = [card, ...card.querySelectorAll("a")].map((a) =>
      parseUrl(a.getAttribute("href")),
    );
    if (!addresses.some((url) => url && !onX(url))) {
      notes.push("a card has no link that could be read");
    }
  }
  for (const box of own('div[role="link"]')) {
    // Not a quoted post and not part of a link card.
    if (!box.closest('[data-testid="card.wrapper"]') && !box.querySelector('[data-testid="card.wrapper"]')) {
      notes.push("a card could not be classified");
    }
  }
  if (own('[data-testid="tweetPhoto"], video').length) {
    notes.push("has media, not shown here");
  }

  const links = [...targets.values()].filter(Boolean);
  posts.push({ postId, username, date, shownText: text, links, notes });
});
console.log(JSON.stringify({ posts, leftOut }, null, 2));
```

The preview leaves out quoted posts, the display name, profile image, media and
engagement metrics. Emoji drawn as images may be missing from `shownText`.

## Importing a prepared file

`bun run import` is for a JSON file that someone has prepared and checked
separately. Do not feed it the preview above.

```bash
cd ~/projects/tweet-vault
bun run import path/to/checked-file.json
```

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
file has a value for (`raw` is replaced as a whole). Import only tweets that
are missing or captured in full.

## Notes

- Twitter requires authentication - can't bypass login
- Scroll slowly to allow tweets to load
