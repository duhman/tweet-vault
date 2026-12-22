import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));

function runCli(mode: string, cwd: string) {
  return spawnSync(
    process.execPath,
    [
      "--preload",
      path("./support/continuous-cli.ts"),
      path("../scripts/sync-from-bird.ts"),
      mode === "manual"
        ? "--count=50"
        : mode.endsWith("preview")
          ? "--check-coverage"
          : "--continuous",
      ...(mode.startsWith("recover") ? ["--bootstrap-from-end"] : []),
      "--skip-embeddings",
      "--skip-metadata",
    ],
    {
      env: {
        HOME: cwd,
        NODE_ENV: "test",
        TEST_CONTINUITY: mode,
        AUTH_TOKEN: "test",
        CT0: "test",
        SUPABASE_URL: "https://db.invalid",
        SUPABASE_SERVICE_ROLE_KEY: "test",
      },
      cwd,
      encoding: "utf8",
      timeout: 10000,
    },
  );
}

function readTables(cwd: string): Record<string, any[]> {
  return JSON.parse(readFileSync(join(cwd, "tables.json"), "utf8"));
}

for (const mode of [
  "success",
  "checkpoint",
  "preview",
  "page",
  "wrapped",
  "tombstone",
  "unparsed-like",
  "unparsed-bookmark",
  "unparsed-preview",
  "unmapped-page",
  "envelope-first",
  "envelope-middle",
  "envelope-final",
  "envelope-first-bookmark",
  "unread-first-replace",
  "unread-middle-replace",
  "unread-final-replace",
  "unread-first-replace-bookmark",
  "unread-middle-odd",
  "unread-first-pin",
  "unread-middle-module",
  "unread-final-future",
  "unread-all-cursors",
  "lost",
  "manual",
  "recover",
  "recover-preview",
  "recover-missing",
]) {
  test("continuous CLI through Bird and Supabase: " + mode, () => {
    const cwd = mkdtempSync(join(tmpdir(), "feed-cli-"));
    try {
      const run = runCli(mode, cwd);
      const output = run.stdout + run.stderr;
      assert.doesNotMatch(output, /sensitive/);
      if (mode === "checkpoint") {
        assert.equal(run.status, 1, output);
        assert.doesNotMatch(output, /WRITE/);
        assert.match(output, /FEED_GAP stage=load_checkpoint/);
        assert.match(output, /SYNC_RESULT status=failed stage=load_checkpoint/);
        return;
      }
      if (mode === "manual") {
        assert.equal(run.status, 0, output);
        assert.match(output, /SEED 50 50 true count:50/);
        return;
      }
      if (mode.startsWith("recover")) {
        assert.doesNotMatch(output, /WRITE (tweets|tweet_interactions|links)/);
        assert.equal(run.status, mode === "recover-missing" ? 1 : 0, output);
        if (mode === "recover") {
          assert.match(output, /COMMIT continuous 4 7 true true 0 211/);
        } else {
          assert.doesNotMatch(output, /WRITE/);
        }
        return;
      }
      if (mode === "wrapped") {
        // The 10th like is the wrapped post. It is stored and keeps its place
        // in the new checkpoint window, so both match a run without a wrapper.
        assert.equal(run.status, 0, output);
        assert.match(output, /COMMIT continuous 3 7 true true 136 187/);
        assert.doesNotMatch(output, /FEED_UNPARSED|FEED_GAP/);
        const stored = readTables(cwd);
        const { fetched_at, ...post } = stored.tweets.find(
          (row) => row.tweet_id === "10",
        );
        assert.ok(fetched_at);
        assert.deepEqual(post, {
          tweet_id: "10",
          author_username: "redacted",
          author_name: "Redacted",
          content: "REDACTED",
          created_at: "2026-01-01T00:00:00.000Z",
          metrics: { likes: 0, retweets: 0, replies: 0 },
        });
        const { synced_at, ...like } = stored.tweet_interactions.find(
          (row) => row.tweet_id === "10" && row.interaction_type === "like",
        );
        assert.ok(synced_at);
        assert.deepEqual(like, {
          tweet_id: "10",
          interaction_type: "like",
          interaction_at: "Thu Jan 01 00:00:00 +0000 2026",
          source: "bird/likes",
          metadata: { cursor: null },
        });
        return;
      }
      if (mode === "tombstone") {
        assert.equal(run.status, 0, output);
        assert.match(output, /FEED_UNAVAILABLE feed=like count=1\n/);
        assert.match(output, /SYNC_RESULT status=ok/);
        return;
      }
      if (mode !== "success" && mode !== "unread-all-cursors")
        assert.doesNotMatch(output, /WRITE sync_state/);
      if (mode === "preview" || mode === "unparsed-preview")
        assert.doesNotMatch(output, /WRITE/);
      if (mode === "unread-all-cursors") {
        assert.equal(run.status, 0, output);
        assert.match(output, /COMMIT continuous 3 7 true true 136 187/);
        assert.doesNotMatch(output, /FEED_UNPARSED|FEED_UNAVAILABLE/);
        return;
      }
      if (mode.startsWith("envelope") || mode.startsWith("unread")) {
        const feed = mode.endsWith("bookmark") ? "bookmark" : "like";
        assert.equal(run.status, 1, output);
        assert.ok(
          output.includes(
            `FEED_UNPARSED feed=${feed} count=1 reasons=${mode.startsWith("unread") ? "unread_position" : "unknown_format"}\n`,
          ),
          output,
        );
        assert.doesNotMatch(output, /FEED_UNAVAILABLE/);
        assert.match(output, /SAVED 59 128\n/);
        assert.match(output, /PARTIAL_SAVE .* checkpoint=held/);
        assert.ok(
          output.includes(`SYNC_RESULT status=failed stage=twitter_${feed}s`),
          output,
        );
        return;
      }
      if (mode === "unmapped-page") {
        assert.equal(run.status, 1, output);
        assert.match(
          output,
          /FEED_UNPARSED feed=like count=20 reasons=missing_text\n/,
        );
        assert.match(
          output,
          /FEED_GAP stage=twitter_likes reason=Unparsed_feed_item\n/,
        );
        // Likes from the three pages before it are not stored.
        assert.match(output, /SAVED 59 0\n/);
        return;
      }
      if (mode.startsWith("unparsed")) {
        const feed = mode === "unparsed-bookmark" ? "bookmark" : "like";
        assert.equal(run.status, 1, output);
        assert.ok(
          output.includes(
            `FEED_UNPARSED feed=${feed} count=1 reasons=missing_text\n`,
          ),
          output,
        );
        assert.ok(
          output.includes(
            `FEED_GAP stage=twitter_${feed}s reason=Unparsed_feed_item\n`,
          ),
          output,
        );
        assert.ok(
          output.includes(
            `SYNC_RESULT status=failed stage=twitter_${feed}s class=other retryable=false\n`,
          ),
          output,
        );
        if (mode === "unparsed-like") assert.match(output, /SAVED 59 127\n/);
        if (mode === "unparsed-bookmark")
          assert.match(output, /SAVED 58 128\n/);
        return;
      }
      if (mode === "page") {
        // Bookmarks that were already read are stored without the likes.
        assert.match(output, /SAVED 59 0\n/);
        assert.match(output, /PARTIAL_SAVE bookmarks=59 likes=0 checkpoint=held/);
      }
      if (mode === "page" || mode === "lost") {
        assert.equal(run.status, 1, output);
        assert.match(
          output,
          mode === "page"
            ? /FEED_GAP stage=twitter_likes/
            : /FEED_GAP stage=upsert_interactions/,
        );
        assert.match(output, /SYNC_RESULT status=failed/);
      } else {
        assert.equal(run.status, 0, output);
        if (mode === "success") {
          assert.equal(output.match(/WRITE sync_state/g)?.length, 1);
          assert.match(output, /COMMIT continuous 3 7 true true 136 187/);
          assert.match(output, /SYNC_RESULT status=ok/);
        } else {
          assert.match(
            output,
            /COVERAGE_RESULT status=ok bootstrap=false writes=0/,
          );
        }
      }
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

test("a partial save and its retry keep richer stored values and merge both copies", () => {
  const cwd = mkdtempSync(join(tmpdir(), "feed-cli-"));
  try {
    const rich = {
      tweet_id: "5",
      author_username: "test",
      author_name: "Stored Name",
      author_profile_image: "https://example.com/a.png",
      content: "old",
      created_at: "2025-01-01T00:00:00.000Z",
      media_urls: ["https://example.com/m.png"],
      metrics: { likes: 1, quotes: 7 },
      raw_data: { legacy: { note: "stored" } },
    };
    // Post 6 is read without a date from both feeds.
    const undated = { ...rich, tweet_id: "6" };
    const renamed = { ...rich, tweet_id: "7" };
    const interaction = {
      tweet_id: "6",
      interaction_type: "bookmark",
      interaction_at: "2025-01-01T00:00:00.000Z",
    };
    writeFileSync(
      join(cwd, "tables.json"),
      JSON.stringify({
        tweets: [rich, undated, renamed],
        tweet_interactions: [interaction],
      }),
    );
    for (const [mode, status] of [
      ["rich-partial", 1],
      ["rich-retry", 0],
    ] as const) {
      const run = runCli(mode, cwd);
      const output = run.stdout + run.stderr;
      assert.equal(run.status, status, output);
      assert.equal(/WRITE sync_state/.test(output), status === 0, output);
      const stored = readTables(cwd);
      const post = (id: string) => {
        const { fetched_at, ...row } = stored.tweets.find(
          (r) => r.tweet_id === id,
        );
        assert.ok(fetched_at);
        return row;
      };
      assert.deepEqual(
        post("5"),
        {
          ...rich,
          // Only the bookmark carries a name. The like must not replace it.
          author_name: "Real Name",
          content: "longer test",
          created_at: "2026-01-01T00:00:00.000Z",
          metrics: { likes: 9, quotes: 7 },
        },
        mode,
      );
      // X sends no name for post 6, so the stored name stays.
      assert.deepEqual(post("6"), { ...undated, content: "test" }, mode);
      assert.deepEqual(
        post("7"),
        { ...renamed, author_name: "test", content: "test" },
        mode,
      );
      assert.equal("author_name" in post("8"), false, mode);
      const at = (id: string, kind: string) =>
        stored.tweet_interactions.find(
          (r) => r.tweet_id === id && r.interaction_type === kind,
        )?.interaction_at;
      assert.equal(at("6", "bookmark"), interaction.interaction_at, mode);
      if (status === 0)
        assert.equal(at("5", "like"), "Thu Jan 01 00:00:00 +0000 2026");
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
