import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));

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
  "lost",
  "manual",
  "recover",
  "recover-preview",
  "recover-missing",
]) {
  test("continuous CLI through Bird and Supabase: " + mode, () => {
    const cwd = mkdtempSync(join(tmpdir(), "feed-cli-"));
    try {
      const run = spawnSync(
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
        return;
      }
      if (mode === "tombstone") {
        assert.equal(run.status, 0, output);
        assert.match(output, /FEED_UNAVAILABLE feed=like count=1\n/);
        assert.match(output, /SYNC_RESULT status=ok/);
        return;
      }
      if (mode !== "success") assert.doesNotMatch(output, /WRITE sync_state/);
      if (mode === "preview" || mode === "unparsed-preview")
        assert.doesNotMatch(output, /WRITE/);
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
