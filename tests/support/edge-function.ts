// Runs the real source of a Supabase Edge Function against stubs. Nothing here
// reaches the network, a database or a credential.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Row = Record<string, any>;
type DbError = { code?: string; message: string };
type Handler = (request: Request) => Promise<Response>;

const root = fileURLToPath(new URL("../../", import.meta.url));

const uniqueKeys: Record<string, string[]> = {
  tweets: ["tweet_id"],
  links: ["tweet_id", "url"],
  tweet_interactions: ["tweet_id", "interaction_type"],
};

// `metadata->>fetch_mode` and `metadata->fetched_likes` as PostgREST reads them.
function field(row: Row, column: string): any {
  const [name, key] = column.split(/->>?/);
  return key ? row[name]?.[key] : row[name];
}

// An in-memory stand-in for the Supabase client, with the unique keys and the
// reference to tweets that the real schema has. `fail` can reject a write.
export function memoryDb(tables: Record<string, Row[]> = {}) {
  const db = {
    tables: { tweets: [], links: [], tweet_interactions: [], sync_state: [], ...tables } as Record<string, Row[]>,
    fail: (_table: string, _op: string, _row: Row): DbError | null => null,
    client: { from: (table: string) => query(table) },
  };

  function write(table: string, op: string, input: Row, ignoreDuplicates = false) {
    // As over HTTP: undefined fields are not sent.
    const row = JSON.parse(JSON.stringify(input)) as Row;
    const error = db.fail(table, op, row);
    if (error) return { data: null, error };
    const rows = db.tables[table];
    const keys = uniqueKeys[table];
    const stored = keys && rows.find((r) => keys.every((k) => r[k] === row[k]));
    if (stored && op === "insert")
      return { data: null, error: { code: "23505", message: "SECRET duplicate" } };
    if (stored && ignoreDuplicates) return { data: [], error: null };
    if (stored) {
      Object.assign(stored, row);
      return { data: [stored], error: null };
    }
    if (table in uniqueKeys && table !== "tweets" && !db.tables.tweets.some((t) => t.tweet_id === row.tweet_id))
      return { data: null, error: { code: "23503", message: "SECRET missing tweet" } };
    const added = { id: rows.length + 1, ...row };
    rows.push(added);
    return { data: [added], error: null };
  }

  // One statement: when a row is rejected, none is written.
  function writeAll(table: string, rows: Row[], ignoreDuplicates?: boolean) {
    const before = structuredClone(db.tables[table]);
    const data: Row[] = [];
    for (const row of rows) {
      const result = write(table, "upsert", row, ignoreDuplicates);
      if (result.error) {
        db.tables[table].splice(0, Infinity, ...before);
        return result;
      }
      data.push(...result.data!);
    }
    return { data, error: null };
  }

  function query(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let run = (): { data: any; error: DbError | null } => ({ data: found(), error: null });
    let order: { column: string; ascending: boolean } | undefined;
    let count = Number.POSITIVE_INFINITY;
    let returning = false;
    let writes = false;
    const found = () => {
      const rows = db.tables[table].filter((row) => filters.every((f) => f(row)));
      if (order) {
        const { column, ascending } = order;
        rows.sort((a, b) => (field(a, column) > field(b, column) ? 1 : -1) * (ascending ? 1 : -1));
      }
      return rows.slice(0, count);
    };
    const filter = (test: (value: any) => boolean, column: string) => {
      filters.push((row) => test(field(row, column)));
      return builder;
    };
    const writer = (action: () => { data: any; error: DbError | null }) => {
      writes = true;
      run = action;
      return builder;
    };
    const execute = () => {
      const result = run();
      return writes && !returning ? { ...result, data: null } : structuredClone(result);
    };
    const builder: any = {
      select: () => ((returning = true), builder),
      eq: (column: string, value: any) => filter((v) => v === value, column),
      is: (column: string, value: any) => filter((v) => (v ?? null) === value, column),
      in: (column: string, values: any[]) => filter((v) => values.includes(v), column),
      gt: (column: string, value: any) => filter((v) => v > value, column),
      lte: (column: string, value: any) => filter((v) => v <= value, column),
      order: (column: string, options: { ascending?: boolean } = {}) => {
        order = { column, ascending: options.ascending !== false };
        return builder;
      },
      limit: (n: number) => ((count = n), builder),
      single: async () => {
        const { data, error } = execute();
        return data?.length === 1
          ? { data: data[0], error }
          : { data: null, error: error ?? { code: "PGRST116", message: "not one row" } };
      },
      insert: (row: Row) => writer(() => write(table, "insert", row)),
      upsert: (rows: Row | Row[], options: { ignoreDuplicates?: boolean } = {}) =>
        writer(() => writeAll(table, [rows].flat(), options.ignoreDuplicates)),
      update: (values: Row) =>
        writer(() => {
          const error = db.fail(table, "update", values);
          if (error) return { data: null, error };
          const rows = found();
          for (const row of rows) Object.assign(row, values);
          return { data: rows, error: null };
        }),
      then: (resolve: any, reject: any) =>
        Promise.resolve().then(execute).then(resolve, reject),
    };
    return builder;
  }
  return db;
}

const handlers = new Map<string, Handler>();
let env: Record<string, string> = {};
let client: unknown;
let served: Handler | undefined;

const globals = {
  Deno: {
    env: { get: (key: string) => env[key] },
    serve: (handler: Handler) => void (served = handler),
  },
  stubCreateClient: (create: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    client ?? create(...args),
};

async function load(name: string): Promise<Handler> {
  const known = handlers.get(name);
  if (known) return known;
  const dir = mkdtempSync(join(tmpdir(), "edge-function-"));
  served = undefined;
  try {
    const source = readFileSync(join(root, "supabase/functions", name, "index.ts"), "utf8")
      // The dev dependency holds the same client version as the function.
      .replace(
        /import \{ createClient \} from "https:\/\/esm\.sh\/@supabase\/supabase-js@([\d.]+)";/,
        (_, version) =>
          `import { createClient as pinned } from "${import.meta.resolve("supabase-js-" + version)}";\n` +
          "const createClient = (...args) => globalThis.stubCreateClient(pinned, ...args);",
      )
      .replaceAll('"../../../shared/', `"${pathToFileURL(root).href}shared/`);
    assert.doesNotMatch(source, /from "https:/);
    const file = join(dir, "index.ts");
    writeFileSync(file, source);
    await import(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(served, "the function did not call Deno.serve");
  handlers.set(name, served);
  return served;
}

// Every credential, provider body and database message in these tests contains
// SECRET. No run may show it in a log, the reply or sync_state.
export async function runFunction(
  name: string,
  options: {
    // Without a db, the pinned Supabase client sends its requests to `fetch`.
    db?: ReturnType<typeof memoryDb>;
    env: Record<string, string>;
    fetch: (url: URL, init?: RequestInit) => Response | Promise<Response>;
    body?: unknown;
  },
): Promise<{ status: number; reply: any; state: any }> {
  Object.assign(globalThis, globals);
  env = options.env;
  client = options.db?.client;
  const original = { fetch: globalThis.fetch, setTimeout, log: console.log, error: console.error };
  const logs: string[] = [];
  const log = (...args: unknown[]) =>
    void logs.push(args.map((a) => (a instanceof Error ? String(a.stack) : String(a))).join(" "));
  console.log = log;
  console.error = log;
  // The pauses between retries need no real time.
  globalThis.setTimeout = ((run: () => void, ms = 0) =>
    original.setTimeout(run, ms <= 4000 ? 0 : ms)) as typeof setTimeout;
  globalThis.fetch = (async (input: any, init?: RequestInit) =>
    options.fetch(new URL(String(input)), init)) as typeof fetch;
  try {
    const handler = await load(name);
    const response = await handler(
      new Request("https://db.invalid/functions/v1/" + name, {
        method: "POST",
        headers: { Authorization: "Bearer SECRET-service-role" },
        body: JSON.stringify(options.body ?? {}),
      }),
    );
    const text = await response.text();
    const states = options.db?.tables.sync_state ?? [];
    assert.doesNotMatch(logs.join("\n") + text + JSON.stringify(states), /SECRET/);
    return { status: response.status, reply: JSON.parse(text), state: states.at(-1) };
  } finally {
    for (const key of Object.keys(globals)) delete (globalThis as any)[key];
    globalThis.fetch = original.fetch;
    globalThis.setTimeout = original.setTimeout;
    console.log = original.log;
    console.error = original.error;
  }
}
