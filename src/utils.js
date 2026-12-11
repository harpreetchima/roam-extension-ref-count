// Page metadata cache and Roam data access.
//
// One cache, keyed by page title. Metadata is fetched in batches with
// `data.pull_many`; a page's reference count is computed lazily with one
// scalar `data.q` per page entity. Removing counters from the DOM never
// touches the cache: it is cleared on navigation and on unload, cleared
// outright past CACHE_MAX_ENTRIES, and each entry expires after CACHE_TTL_MS.

export const CACHE_TTL_MS = 120000;
export const CACHE_MAX_ENTRIES = 10000;

const META_PATTERN = "[:db/id :node/title :block/uid :block/children]";
const STRING_PATTERN = "[:db/id :block/string]";
const COUNT_QUERY =
  "[:find (count ?b) . :in $ ?r :where [?b :block/refs ?r]]";

// title -> {
//   id:     page :db/id, or null when no page has this title
//   uid:    page :block/uid, or null when no page has this title
//   isVoid: true when the page has no content
//   count:  blocks referencing the page; undefined until ensureCount()
//   time:   performance.now() when the entry was fetched
// }
const cache = new Map();

export function clearCache() {
  cache.clear();
}

export function getFreshEntry(title) {
  const entry = cache.get(title);
  if (!entry) return null;
  if (performance.now() - entry.time >= CACHE_TTL_MS) {
    cache.delete(title);
    return null;
  }
  return entry;
}

// Removes a title from the cache so its next lookup is fetched again.
// Returns the removed entry if its count had been computed, i.e. if it may
// already be on screen.
export function takeEntry(title) {
  const entry = cache.get(title);
  cache.delete(title);
  return entry && entry.count !== undefined ? entry : null;
}

function pullMany(pattern, eids) {
  const data = window.roamAlphaAPI.data;
  if (typeof data.pull_many === "function") {
    return data.pull_many(pattern, eids) || [];
  }
  return eids.map((eid) => data.pull(pattern, eid));
}

function setEntry(title, id, uid, isVoid) {
  cache.set(title, {
    id,
    uid,
    isVoid,
    count: id == null ? 0 : undefined,
    time: performance.now(),
  });
}

// Fetches and caches metadata for the given titles in one batch. Titles
// without a page get a negative entry (count 0, uid null).
export function fetchPageMeta(titles) {
  if (!titles.length) return;
  if (cache.size + titles.length > CACHE_MAX_ENTRIES) cache.clear();

  let pages;
  try {
    pages = pullMany(
      META_PATTERN,
      titles.map((title) => [":node/title", title])
    );
  } catch (err) {
    // One bad lookup fails the whole batch: retry the titles one by one.
    if (titles.length > 1) {
      titles.forEach((title) => fetchPageMeta([title]));
      return;
    }
    console.warn("[ref-count] metadata pull failed", titles[0], err);
    return;
  }

  // pull_many keeps input order and returns null for missing pages, but
  // matching on :node/title does not depend on that.
  const found = new Set();
  const singleChild = []; // [title, :db/id of the only child]
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page) continue;
    const title = page[":node/title"];
    if (typeof title !== "string") continue;
    const children = page[":block/children"];
    found.add(title);
    setEntry(
      title,
      page[":db/id"],
      page[":block/uid"] || null,
      !children || children.length === 0
    );
    if (children && children.length === 1) {
      singleChild.push([title, children[0][":db/id"]]);
    }
  }

  // A page whose only child is blank counts as empty.
  if (singleChild.length) {
    try {
      const strings = new Map();
      const blocks = pullMany(
        STRING_PATTERN,
        singleChild.map(([, childId]) => childId)
      );
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (block) strings.set(block[":db/id"], block[":block/string"]);
      }
      for (const [title, childId] of singleChild) {
        const entry = cache.get(title);
        const text = strings.get(childId);
        if (entry) entry.isVoid = text == null || text.trim().length === 0;
      }
    } catch (err) {
      console.warn("[ref-count] child string pull failed", err);
    }
  }

  for (const title of titles) {
    if (!found.has(title)) setEntry(title, null, null, true);
  }
}

export function ensureCount(entry) {
  if (entry.count === undefined) {
    const result = window.roamAlphaAPI.data.q(COUNT_QUERY, entry.id);
    // A scalar find returns a bare number, or null when nothing matches.
    // Accept the tuple shapes too, in case the API wraps the result.
    const n = Array.isArray(result)
      ? Array.isArray(result[0])
        ? result[0][0]
        : result[0]
      : result;
    entry.count = typeof n === "number" ? n : 0;
  }
  return entry;
}

export function getUidByPageTitle(title) {
  if (typeof title !== "string" || !title) return null;
  const result = window.roamAlphaAPI.data.pull("[:block/uid]", [
    ":node/title",
    title,
  ]);
  return result ? result[":block/uid"] : null;
}

export function insertAfter(existingNode, newNode) {
  if (!existingNode?.parentNode) return;
  existingNode.parentNode.insertBefore(newNode, existingNode.nextSibling);
}
