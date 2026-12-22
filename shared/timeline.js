// Finds posts in an X timeline response. Used by the local sync and by the
// tweet-vault-sync Edge Function, so both agree on what counts as a post.

// True for null, "" and containers that hold nothing else. 0 and false are values.
export function isEmptyValue(value) {
  return (
    value == null ||
    value === "" ||
    (typeof value === "object" && Object.values(value).every(isEmptyValue))
  );
}

// The feed items in one entry content or module item. A part with content in
// another position is returned whole, so it is not missed.
function partItems(part) {
  const items = [part, part?.item, part?.content]
    .map((slot) => slot?.itemContent)
    .filter(Boolean);
  const structural =
    isEmptyValue(part) || part.cursorType || Array.isArray(part.items);
  return items.length || structural ? items : [part];
}

function entryItems(entry) {
  return [entry?.content, ...(entry?.content?.items ?? [])].flatMap(partItems);
}

// Every item in the entry lists of all instructions.
export function feedItems(instructions) {
  if (!Array.isArray(instructions)) return [];
  return instructions.flatMap((instruction) =>
    (instruction.entries ?? []).flatMap(entryItems),
  );
}

// Items of a replaced or pinned entry, and items added to a module.
export function updateItems(instructions) {
  return instructions.flatMap((instruction) => [
    ...entryItems(instruction.entry),
    ...(instruction.moduleItems ?? []).flatMap(partItems),
  ]);
}

// Post results in any position that the two functions above do not cover.
export function strayItems(instructions) {
  const seen = new Set([
    ...feedItems(instructions),
    ...updateItems(instructions),
  ]);
  const stray = [];
  const visit = (node) => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    if ("tweet_results" in node) stray.push(node);
    else Object.values(node).forEach(visit);
  };
  visit(instructions);
  return stray;
}

const UNAVAILABLE_TYPES = new Set(["TweetTombstone", "TweetUnavailable"]);
const OTHER_ITEM_TYPES = new Set([
  "TimelineTimelineCursor",
  "TimelineMessagePrompt",
  "TimelineLabel",
  "TimelineUser",
  "TimelineTrend",
]);

// Feed items that are not posts.
export function isOtherItem(item) {
  return !("tweet_results" in item) && OTHER_ITEM_TYPES.has(item.__typename);
}

// Only a result that is known to hold no post is unavailable. Everything
// else that is populated must be mapped or reported as unparsed.
export function isUnavailable(item) {
  if (!("tweet_results" in item)) return item.__typename === "TimelineTombstone";
  const { result, ...rest } = item.tweet_results ?? {};
  if (!isEmptyValue(rest)) return false;
  return (
    isEmptyValue(result) ||
    (UNAVAILABLE_TYPES.has(result.__typename) &&
      !result.rest_id &&
      !result.legacy)
  );
}

// X wraps a post with limited actions (such as restricted replies) in
// TweetWithVisibilityResults, with the ID on the inner post.
export function unwrapPost(result) {
  return isEmptyValue(result?.tweet) ? result : result.tweet;
}

// The full text of a long post, from the positions that Bird reads for the
// local sync.
export function noteText(post) {
  const note = post?.note_tweet?.note_tweet_results?.result;
  return firstText(
    note?.text,
    note?.richtext?.text,
    note?.rich_text?.text,
    note?.content?.text,
    note?.content?.richtext?.text,
    note?.content?.rich_text?.text,
  );
}

// `legacy.full_text` holds only a preview of a long post.
export function postText(post) {
  return noteText(post) ?? firstText(post?.legacy?.full_text);
}

// The first value that is a string with content, trimmed.
export function firstText(...values) {
  return values
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .find(Boolean);
}

// The link entries of a post as X sent them, from the full text of a long post
// and from its preview. Empty entries are kept, so that they can be reported. A
// list in an unknown format counts as one entry.
export function postLinks(post) {
  const note = post?.note_tweet?.note_tweet_results?.result;
  return [note?.entity_set?.urls, post?.legacy?.entities?.urls]
    .filter((links) => Array.isArray(links) || !isEmptyValue(links))
    .flat();
}
