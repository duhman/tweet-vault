import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));

export function runCli(mode: string, cwd: string) {
  return spawnSync(
    process.execPath,
    [
      "--preload",
      path("./continuous-cli.ts"),
      path("../../scripts/sync-from-bird.ts"),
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

export function readTables(cwd: string): Record<string, any[]> {
  return JSON.parse(readFileSync(join(cwd, "tables.json"), "utf8"));
}
