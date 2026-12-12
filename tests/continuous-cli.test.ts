import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));

for (const mode of ["success", "preview", "page", "lost"]) {
  test("continuous CLI through Bird and Supabase: " + mode, () => {
    const cwd = mkdtempSync(join(tmpdir(), "feed-cli-"));
    try {
      const run = spawnSync(
        process.execPath,
        [
          "--preload",
          path("./support/continuous-cli.ts"),
          path("../scripts/sync-from-bird.ts"),
          mode === "preview" ? "--check-coverage" : "--continuous",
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
      if (mode !== "success") assert.doesNotMatch(output, /WRITE sync_state/);
      if (mode === "preview" || mode === "page")
        assert.doesNotMatch(output, /WRITE/);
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
