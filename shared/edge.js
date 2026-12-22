// Database steps shared by the Edge Functions. Every problem becomes a fixed
// label, because the errors end up in logs, sync_state and HTTP replies, and
// database messages can contain row values.

const DATABASE_CODE = /^(?=.*\d)[0-9A-Z]{5}$|^PGRST[0-9A-Z]{3}$|^HTTP\d{3}$/;
const DATABASE_TIMEOUT_MS = 20_000;

// The `fetch` of the Supabase client. The client turns some 404 replies into a
// success without rows, which looks like an ignored duplicate. So every reply
// that is not 2xx becomes a 500 here, with the database code or else the HTTP
// status, and without the rest of the body.
export async function databaseFetch(input, init) {
  const signal = init?.signal ?? AbortSignal.timeout(DATABASE_TIMEOUT_MS);
  const response = await fetch(input, { ...init, signal });
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  const code = DATABASE_CODE.test(body?.code)
    ? body.code
    : `HTTP${response.status}`;
  return Response.json({ code, message: "request failed" }, { status: 500 });
}

// Runs a query and returns its rows, or null after adding a label to `errors`.
// A write counts only when the database answers with a list of rows, so writes
// must end with `.select()`. The list is empty for an ignored duplicate.
export async function queryRows(step, query, errors) {
  try {
    const { data, error } = await query;
    if (!error && Array.isArray(data)) return data;
    const code = String(error?.code ?? "");
    if (!error) errors.push(`${step}_unconfirmed`);
    else errors.push(DATABASE_CODE.test(code) ? `${step}_${code}` : step);
  } catch {
    errors.push(step);
  }
  return null;
}

// Stores an embedding unless the post has one by now, and returns the number
// of posts changed. An existing processed_at is kept: the first update only
// matches a post without it, the second never writes it.
export async function saveTweetEmbedding(supabase, tweetId, embedding, errors) {
  const update = (values) =>
    supabase
      .from("tweets")
      .update({ embedding, ...values })
      .eq("tweet_id", tweetId)
      .is("embedding", null);
  const step = "tweet_embedding_update";
  const first = update({ processed_at: new Date().toISOString() })
    .is("processed_at", null)
    .select("tweet_id");
  const rows = await queryRows(step, first, errors);
  if (!rows || rows.length) return rows?.length ?? 0;
  const second = update({}).select("tweet_id");
  return (await queryRows(step, second, errors))?.length ?? 0;
}

// Records the run. False, with a label in `errors`, unless one row came back.
export async function recordRun(supabase, row, errors) {
  const query = supabase.from("sync_state").insert(row).select("id");
  const rows = await queryRows("sync_state_insert", query, errors);
  if (rows && rows.length !== 1) errors.push("sync_state_insert_unconfirmed");
  return rows?.length === 1;
}
