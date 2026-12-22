import { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getSupabaseClient } from "../../src/utils/supabase.js";

export type StubError = { code: string; message: string };
type Table = "tweets" | "links" | "tweet_interactions";
type Row = Record<string, unknown>;
type UpsertOptions = { onConflict?: string; ignoreDuplicates?: boolean };

export const STATEMENT_TIMEOUT: StubError = {
  code: "57014",
  message: "canceling statement due to statement timeout",
};

const rowKey: Record<Table, (row: Row) => string> = {
  tweets: (row) => String(row.tweet_id),
  links: (row) => `${row.tweet_id}::${row.url}`,
  tweet_interactions: (row) => `${row.tweet_id}::${row.interaction_type}`,
};

// Bun loads .env from the working directory and scripts/sync-from-bird.ts
// loads it again on import, so a checkout with a real .env hands these tests
// the production credentials. Every test using the stub starts by removing
// them and proving that the code under test cannot build a real client.
export function blockRealSupabaseClient(): void {
  beforeEach(() => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.throws(() => getSupabaseClient(), /Missing SUPABASE_URL/);
  });
}

// Stands in for the Supabase client. It keeps the written rows per table,
// answers `.select().in()` from them, fails upserts with the errors queued for
// that table, in order, and records every call it receives, with the options
// of each upsert in `upserts`. A result queued in `staleSelects` is returned
// by the next select on that table instead of the stored rows, which is what a
// writer sees when another run stores a row after its lookup.
export function stubClient(
  upsertErrors: Partial<Record<Table, Array<StubError | null>>> = {},
  staleSelects: Partial<Record<Table, Row[][]>> = {},
) {
  const tables: Record<Table, Map<string, Row>> = {
    tweets: new Map(),
    links: new Map(),
    tweet_interactions: new Map(),
  };
  const calls: string[] = [];
  const upserts: Array<{ table: Table; options: UpsertOptions }> = [];

  const client = {
    from(table: Table) {
      return {
        select() {
          return {
            in: async (column: string, values: string[]) => {
              calls.push(`${table}.select`);
              const stale = staleSelects[table]?.shift();
              return {
                data:
                  stale ??
                  [...tables[table].values()].filter((row) =>
                    values.includes(row[column] as string),
                  ),
                error: null,
              };
            },
          };
        },
        upsert: async (payload: Row[], options: UpsertOptions = {}) => {
          calls.push(`${table}.upsert:${payload.length}`);
          upserts.push({ table, options });
          const error = upsertErrors[table]?.shift() ?? null;
          if (error) return { error };
          // As PostgREST does: a column that only some rows of the statement
          // have is null for the others. A column no row has is not written.
          const columns = [...new Set(payload.flatMap((row) => Object.keys(row)))];
          for (const row of payload) {
            const key = rowKey[table](row);
            if (options.ignoreDuplicates && tables[table].has(key)) continue;
            tables[table].set(key, {
              ...tables[table].get(key),
              ...Object.fromEntries(columns.map((c) => [c, row[c] ?? null])),
            });
          }
          return { error: null };
        },
      };
    },
  };

  return { client, tables, calls, upserts };
}
