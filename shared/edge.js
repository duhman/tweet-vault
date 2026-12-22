// Database steps shared by the Edge Functions. Every problem becomes a fixed
// label, because the errors end up in logs, sync_state and HTTP replies, and
// database messages can contain row values.

const DATABASE_CODE = /^(?=.*\d)[0-9A-Z]{5}$|^PGRST[0-9A-Z]{3}$/;

// Runs a query and returns its rows, or null after adding a label to `errors`.
// The client reports an empty 404 as success without data, so a write counts
// only when its rows came back. Writes must therefore end with `.select()`.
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
