import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CoverageGap,
  collectUntilOverlap,
  type FeedPage,
} from "../src/process/continuity.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function makePages(
  items: Array<{ id: string }>,
  rng: () => number,
  options: { truncate?: boolean; injectDupAcrossPages?: boolean } = {},
): Array<FeedPage<{ id: string }>> {
  const pages: Array<FeedPage<{ id: string }>> = [];
  let idx = 0;
  let pageNum = 0;
  while (idx < items.length) {
    const size = randInt(rng, 1, 7);
    const slice = items.slice(idx, idx + size);
    if (options.injectDupAcrossPages && pages.length > 0 && rng() < 0.4) {
      const prevPage = pages[pages.length - 1];
      const dup = prevPage.tweets[prevPage.tweets.length - 1];
      if (dup) slice.unshift(dup);
    }
    idx += size;
    pageNum += 1;
    const isLast = idx >= items.length;
    pages.push(
      isLast
        ? options.truncate
          ? { tweets: slice, nextCursor: `c-${pageNum}` }
          : { tweets: slice, end: true }
        : { tweets: slice, nextCursor: `c-${pageNum}` },
    );
  }
  return pages;
}

test("property: collectUntilOverlap recovers every new item when >= min(8, len) consecutive anchors survive", async () => {
  const SEEDS = 150;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rng = mulberry32(seed * 7919);
    const prevLen = randInt(rng, 1, 20);
    const previous = Array.from({ length: prevLen }, (_, i) => String(10000 - i));
    const enough = Math.min(8, prevLen);

    // Pick a surviving contiguous block of at least `enough` items inside `previous`
    const startSurvive = randInt(rng, 0, prevLen - enough);
    const surviveLen = randInt(rng, enough, prevLen - startSurvive);
    const survivingAnchors = previous.slice(startSurvive, startSurvive + surviveLen);

    // Optionally keep a few scattered older/newer items from `previous` and prepend new saves
    const newCount = randInt(rng, 0, 18);
    const newItems = Array.from({ length: newCount }, (_, i) => ({
      id: String(20000 + newCount - i),
    }));
    const olderTail = Array.from({ length: randInt(rng, 0, 10) }, (_, i) => ({
      id: String(5000 - i),
    }));

    const fullFeed = [
      ...newItems,
      ...survivingAnchors.map((id) => ({ id })),
      ...olderTail,
    ];
    const pages = makePages(fullFeed, rng, { injectDupAcrossPages: true });

    let calls = 0;
    const result = await collectUntilOverlap(previous, Math.min(50, pages.length + 2), async () => {
      const page = pages[calls++];
      assert.ok(page, `seed=${seed}: unexpected page request ${calls}`);
      return page;
    });

    assert.equal(result.reason, "overlap", `seed=${seed}: expected overlap`);
    const returnedIds = result.tweets.map((t) => t.id);
    const expectedFeedIds = fullFeed.map((t) => t.id);
    assert.equal(
      new Set(returnedIds).size,
      returnedIds.length,
      `seed=${seed}: duplicate tweet ids returned`,
    );
    assert.deepEqual(
      returnedIds,
      expectedFeedIds.slice(0, returnedIds.length),
      `seed=${seed}: returned tweets must preserve exact feed prefix order`,
    );
    for (const item of newItems) {
      assert.ok(
        returnedIds.includes(item.id),
        `seed=${seed}: dropped new item ${item.id}`,
      );
    }
    const expectedAnchors = expectedFeedIds.slice(0, Math.min(20, returnedIds.length));
    assert.deepEqual(
      result.anchors,
      expectedAnchors,
      `seed=${seed}: anchors must mirror newest items from the source feed in exact order`,
    );
  }
});

test("property: collectUntilOverlap throws CoverageGap when overlap is destroyed and feed does not end", async () => {
  const SEEDS = 100;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rng = mulberry32(seed * 104729);
    const prevLen = randInt(rng, 14, 20);
    const previous = Array.from({ length: prevLen }, (_, i) => String(10000 - i));

    // Include >= 8 total known IDs (including explicit 7-consecutive + unknown + 7-consecutive
    // blocks on even seeds) so neither non-consecutive counting nor threshold < 8 can pass.
    const feed: Array<{ id: string }> = [];
    let nextNew = 30000;
    if (seed % 2 === 0) {
      for (let i = 0; i < randInt(rng, 1, 5); i++) feed.push({ id: String(nextNew++) });
      for (let i = 0; i < 7; i++) feed.push({ id: previous[i] });
      feed.push({ id: String(nextNew++) });
      for (let i = 7; i < 14; i++) feed.push({ id: previous[i] });
      feed.push({ id: String(nextNew++) });
    } else {
      let knownUsed = 0;
      while (knownUsed < 10) {
        const runLen = Math.min(randInt(rng, 1, 7), 10 - knownUsed);
        for (let r = 0; r < runLen; r++) {
          feed.push({ id: previous[knownUsed++] });
        }
        feed.push({ id: String(nextNew++) });
      }
    }
    const pages = makePages(feed, rng, { truncate: true });
    let idx = 0;
    await assert.rejects(
      () =>
        collectUntilOverlap(previous, Math.min(50, pages.length), async () => {
          return pages[idx++];
        }),
      CoverageGap,
      `seed=${seed}: expected CoverageGap on broken overlap`,
    );
  }
});

test("property: repeated, whitespace, or end-conflicting cursors always throw CoverageGap", async () => {
  const previous = ["100", "99", "98"];
  const badPages: Array<Array<FeedPage<{ id: string }>>> = [
    [
      { tweets: [{ id: "200" }], nextCursor: "dup-cursor" },
      { tweets: [{ id: "199" }], nextCursor: "dup-cursor" },
    ],
    [{ tweets: [{ id: "200" }], nextCursor: "   " }],
    [{ tweets: [{ id: "200" }], nextCursor: "c1", end: true }],
    [{ tweets: [], end: true }],
  ];
  for (const [idx, pages] of badPages.entries()) {
    let i = 0;
    await assert.rejects(
      () => collectUntilOverlap(previous, 5, async () => pages[i++]),
      CoverageGap,
      `badPages[${idx}] must throw CoverageGap`,
    );
  }
});

test("contract: REVIEW.md and change_risk classifier match repository policy format", () => {
  const root = resolve(import.meta.dirname, "..");
  const review = readFileSync(resolve(root, "REVIEW.md"), "utf8");
  for (const heading of [
    "## What Important means here",
    "## High-risk boundaries",
    "## Concrete checks",
    "## Skip rules (do not flag)",
  ]) {
    assert.ok(review.includes(heading), `missing heading: ${heading}`);
  }
  assert.equal(/[\u2013\u2014]/.test(review), false, "REVIEW.md must not contain em/en dashes");

  const classifier = readFileSync(
    resolve(root, ".claude/classifiers/change_risk/def.yml"),
    "utf8",
  );
  assert.match(classifier, /^version:\s*1$/m);
  assert.match(classifier, /^model:\s*opus$/m);
  assert.match(classifier, /values:\s*\[low,\s*medium,\s*high\]/);
  assert.equal(/[\u2013\u2014]/.test(classifier), false, "classifier must not contain em/en dashes");
});
