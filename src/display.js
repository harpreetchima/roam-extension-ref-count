import {
  attributeCounter,
  countClass,
  countOpacity,
  countSize,
  displayPageStatus,
  isOn,
  referenceCounter,
  reversePageStatus,
  tagCounter,
} from ".";
import { discardOwnRecords } from "./observers";
import {
  ensureCount,
  fetchPageMeta,
  getFreshEntry,
  getUidByPageTitle,
  insertAfter,
  takeEntry,
} from "./utils";

// Counter markup. The <span><sup> structure and the sup classes are the
// same as in earlier versions, so extension.css and user CSS keep working:
//   <span class="rc-counter" data-rc-title="…" data-rc-uid="…">
//     <sup class="ref-count-visible|ref-count-hidden [opacity] [size] [status]">N</sup>
//   </span>
export const COUNTER_CLASS = "rc-counter";

const SLICE_BUDGET_MS = 8; // work per scan slice before yielding to Roam
const SCAN_DELAY_MS = 20; // delay before scanning subtrees that just changed
const META_BATCH = 32; // titles per pull_many
const LOOKAHEAD = 128; // elements inspected ahead to fill a batch
const MAX_PENDING_ROOTS = 64; // past this, one document-wide pass is cheaper

const REF_SEL =
  ".rm-page-ref--link:not(.parent-path-wrapper .rm-page-ref--link), .rm-page-ref--namespace";
const TITLE_SEL = ".rm-ref-page-view-title .rm-page__title";
const TAG_SEL = ".rm-page-ref--tag:not(.parent-path-wrapper .rm-page-ref--tag)";
const ATTR_SEL = ".rm-attr-ref:not(.parent-path-wrapper .rm-attr-ref)";
// Counters inserted by earlier versions had no wrapper class.
const LEGACY_COUNTER_SEL = "span > sup[class^='ref-count-']";

// Format tags that never get a counter: #.class, #c:…, #c-…, #blck:…,
// #blck-…, #blckborder…, and exactly #sup, #sub and #sticky.
const excludedTags = /^(?:\.|c:|c-|blck(?::|-|border))|^(?:sup|sub|sticky)$/;

// Scan scheduler state.
let active = false;
let epoch = 0; // bumped to cancel scheduled and running scans
let timer = 0;
let fullScanPending = false;
const pendingRoots = new Map(); // root element -> { force, sweep }
let work = []; // candidate elements, in document order
let cursor = 0;
let currentSel = "";
// Edit-exit freshness: titles whose cache entry was dropped to be fetched
// again, with the entry that may still be displayed elsewhere.
const forcedPrev = new Map();
// Fresh entries whose values differ from the counters already on screen.
const changed = new Map();

export function setActive(value) {
  active = value;
  if (!value) cancelScans();
}

export function cancelScans() {
  epoch++;
  if (timer) clearTimeout(timer);
  timer = 0;
  fullScanPending = false;
  pendingRoots.clear();
  work = [];
  cursor = 0;
  forcedPrev.clear();
  changed.clear();
}

export function requestFullScan(delayMs = 0) {
  if (!active || !isOn) return;
  fullScanPending = true;
  pendingRoots.clear();
  work = [];
  cursor = 0;
  if (timer) {
    clearTimeout(timer);
    timer = 0;
  }
  schedule(delayMs);
}

// Queues a changed subtree for scanning.
//   force: refetch the titles found in it and update their other counters
//   sweep: first remove counters in it whose reference is gone or renamed
export function requestScan(root, { force = false, sweep = false } = {}) {
  if (!active || !isOn) return;
  // A pending full scan covers plain roots, but not sweeps or refetches.
  if (fullScanPending && !force && !sweep) return;
  const prev = pendingRoots.get(root);
  pendingRoots.set(root, {
    force: force || (prev ? prev.force : false),
    sweep: sweep || (prev ? prev.sweep : false),
  });
  if (!fullScanPending && pendingRoots.size > MAX_PENDING_ROOTS) {
    for (const [pending, flags] of pendingRoots) {
      if (!flags.force && !flags.sweep) pendingRoots.delete(pending);
    }
    fullScanPending = true;
  }
  schedule(SCAN_DELAY_MS);
}

function schedule(delayMs) {
  if (timer || !active) return;
  const scanEpoch = epoch;
  timer = setTimeout(() => runSlice(scanEpoch), delayMs);
}

function selectorForEnabledTypes() {
  const parts = [];
  if (referenceCounter) parts.push(REF_SEL, TITLE_SEL);
  if (tagCounter) parts.push(TAG_SEL);
  if (attributeCounter) parts.push(ATTR_SEL);
  return parts.join(", ");
}

// Processes queued work for up to SLICE_BUDGET_MS, then yields.
function runSlice(scanEpoch) {
  timer = 0;
  if (scanEpoch !== epoch || !active) return;
  const deadline = performance.now() + SLICE_BUDGET_MS;
  try {
    while (performance.now() < deadline) {
      if (cursor >= work.length) {
        if (!fullScanPending && pendingRoots.size === 0) break;
        expandWork();
        continue;
      }
      // Advance first, so an element that throws is skipped next time.
      const index = cursor++;
      processElement(work[index], index);
    }
    flushPropagation();
  } catch (err) {
    console.warn("[ref-count] scan slice failed", err);
  } finally {
    discardOwnRecords();
  }
  if (cursor < work.length || fullScanPending || pendingRoots.size > 0) {
    schedule(0);
  } else {
    work = [];
    cursor = 0;
    forcedPrev.clear();
  }
}

function collectCandidates(root, out) {
  if (root !== document && root.matches(currentSel)) out.push(root);
  const found = root.querySelectorAll(currentSel);
  for (let i = 0; i < found.length; i++) out.push(found[i]);
}

// Turns pending roots (or a pending full scan) into the next work list.
function expandWork() {
  work = [];
  cursor = 0;
  currentSel = selectorForEnabledTypes();
  const roots = Array.from(pendingRoots);
  const full = fullScanPending;
  pendingRoots.clear();
  fullScanPending = false;
  if (!currentSel) return;

  for (const [root, flags] of roots) {
    if (!root.isConnected) continue;
    if (flags.sweep) sweepCounters(root);
    // During a full scan the document pass below collects every element;
    // a forced root only needs its titles marked for refetching.
    if (full && !flags.force) continue;
    const start = work.length;
    collectCandidates(root, work);
    if (flags.force) stashForcedEntries(start);
    if (full) work.length = start;
  }
  if (full) collectCandidates(document, work);
}

function stashForcedEntries(start) {
  for (let i = start; i < work.length; i++) {
    const info = describe(work[i]);
    if (!info || forcedPrev.has(info.title)) continue;
    const prev = takeEntry(info.title);
    if (prev) forcedPrev.set(info.title, prev);
  }
}

// Returns { kind, title } for an element that should get a counter.
function describe(el) {
  let kind;
  let title;
  if (referenceCounter && el.matches(REF_SEL)) {
    kind = "ref";
    title = el.parentElement?.dataset.linkTitle;
  } else if (referenceCounter && el.matches(TITLE_SEL)) {
    kind = "ref";
    title = el.textContent;
  } else if (tagCounter && el.matches(TAG_SEL)) {
    kind = "tag";
    title = el.dataset.tag;
    if (title && excludedTags.test(title)) return null;
  } else if (attributeCounter && el.matches(ATTR_SEL)) {
    kind = "attribute";
    title = el.textContent.slice(0, -1); // drop the trailing ":"
  } else {
    return null;
  }
  return title ? { kind, title } : null;
}

function processElement(el, index) {
  if (!el.isConnected) return;
  const info = describe(el);
  if (!info || hasValidCounter(el, info.title)) return;

  let entry = getFreshEntry(info.title);
  if (!entry) {
    prefetchFrom(index);
    entry = getFreshEntry(info.title);
    if (!entry) return;
  }
  ensureCount(entry);

  const prev = forcedPrev.get(info.title);
  if (prev) {
    forcedPrev.delete(info.title);
    if (
      prev.count !== entry.count ||
      prev.isVoid !== entry.isVoid ||
      prev.uid !== entry.uid
    ) {
      changed.set(info.title, entry);
    }
  }
  renderCounter(el, info, entry);
}

// Fetches metadata for up to META_BATCH uncached titles among the next
// LOOKAHEAD elements, in one pull_many.
function prefetchFrom(from) {
  const titles = new Set();
  const end = Math.min(work.length, from + LOOKAHEAD);
  for (let i = from; i < end && titles.size < META_BATCH; i++) {
    if (!work[i].isConnected) continue;
    const info = describe(work[i]);
    if (info && !getFreshEntry(info.title)) titles.add(info.title);
  }
  fetchPageMeta(Array.from(titles));
}

function isCounter(node) {
  return (
    !!node && node.nodeType === 1 && node.classList.contains(COUNTER_CLASS)
  );
}

function isCandidate(node) {
  return (
    !!node && node.nodeType === 1 && !!currentSel && node.matches(currentSel)
  );
}

// A counter sits right after its element, or after the element's next
// sibling (the closing "]]" of a page ref).
function findCounter(el) {
  const next = el.nextSibling;
  if (isCounter(next)) return next;
  if (next && !isCandidate(next) && isCounter(next.nextSibling)) {
    return next.nextSibling;
  }
  return null;
}

function hasValidCounter(el, title) {
  const counter = findCounter(el);
  if (!counter) return false;
  if (counter.dataset.rcTitle === title) return true;
  counter.remove(); // the reference was renamed in place
  return false;
}

// Removes counters whose reference is gone or now points to another title.
function sweepCounters(root) {
  const counters = root.querySelectorAll("." + COUNTER_CLASS);
  for (let i = 0; i < counters.length; i++) {
    const counter = counters[i];
    const prev = counter.previousSibling;
    let anchor = null;
    if (isCandidate(prev)) anchor = prev;
    else if (prev && isCandidate(prev.previousSibling)) {
      anchor = prev.previousSibling;
    }
    const info = anchor && describe(anchor);
    if (!info || info.title !== counter.dataset.rcTitle) counter.remove();
  }
}

function statusClass(entry) {
  if (!displayPageStatus) return "";
  const showAsVoid = reversePageStatus ? !entry.isVoid : entry.isVoid;
  return showAsVoid ? "rc-void-page" : "rc-notvoid-page";
}

function supClassName(displayClass, entry) {
  return [displayClass, countOpacity, countSize, statusClass(entry)]
    .filter(Boolean)
    .join(" ");
}

function buildCounter(title, entry, displayClass) {
  const counter = document.createElement("span");
  counter.className = COUNTER_CLASS;
  counter.dataset.rcTitle = title;
  if (entry.uid) counter.dataset.rcUid = entry.uid;
  const sup = document.createElement("sup");
  sup.className = supClassName(displayClass, entry);
  sup.textContent = String(entry.count);
  counter.appendChild(sup);
  return counter;
}

function renderCounter(el, info, entry) {
  const counter = buildCounter(info.title, entry, countClass);
  // Visible page-ref counters go after the closing "]]"; hover-mode counters
  // stay adjacent to the ref so the `:hover + span` CSS rule applies.
  if (
    info.kind === "ref" &&
    countClass === "ref-count-visible" &&
    el.nextSibling
  ) {
    insertAfter(el.nextSibling, counter);
  } else {
    insertAfter(el, counter);
  }
}

function updateCounter(counter, entry) {
  const sup = counter.firstElementChild;
  if (!sup) return;
  const displayClass = sup.classList.contains("ref-count-hidden")
    ? "ref-count-hidden"
    : "ref-count-visible";
  sup.className = supClassName(displayClass, entry);
  sup.textContent = String(entry.count);
  if (entry.uid) counter.dataset.rcUid = entry.uid;
}

// Pushes refetched values to every counter showing the same title.
function flushPropagation() {
  if (!changed.size) return;
  const updates = new Map(changed);
  changed.clear();
  const counters = document.querySelectorAll("." + COUNTER_CLASS);
  for (let i = 0; i < counters.length; i++) {
    const entry = updates.get(counters[i].dataset.rcTitle);
    if (entry) updateCounter(counters[i], entry);
  }
}

// Removes counters from the DOM. Never touches the cache.
export function hiddeCounters(elt = document) {
  const nodes = elt.querySelectorAll(
    `.${COUNTER_CLASS}, ${LEGACY_COUNTER_SEL}`
  );
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const counter = node.classList.contains(COUNTER_CLASS)
      ? node
      : node.parentElement;
    if (counter) counter.remove();
  }
}

// Decorates Quick Search results synchronously, so counts show with them.
export function decorateSearch(menu) {
  if (!active) return;
  try {
    hiddeCounters(menu);
    const items = [];
    const titleEls = menu.querySelectorAll(".rm-search-title");
    for (let i = 0; i < titleEls.length; i++) {
      const textNode = titleEls[i].childNodes[0];
      const text = textNode?.textContent;
      if (!text || (i === 0 && text.startsWith("New Page:"))) continue;
      items.push([textNode, text]);
    }

    const missing = new Set();
    for (const [, text] of items) {
      if (!getFreshEntry(text)) missing.add(text);
    }
    fetchPageMeta(Array.from(missing));

    for (const [textNode, text] of items) {
      const entry = getFreshEntry(text);
      if (!entry || !entry.uid) continue; // no page with this title
      ensureCount(entry);
      insertAfter(textNode, buildCounter(text, entry, "ref-count-visible"));
    }
  } catch (err) {
    console.warn("[ref-count] search decoration failed", err);
  } finally {
    discardOwnRecords();
  }
}

// One capture-phase listener on document handles every counter. It does not
// stop propagation, so Roam still handles the mousedown as before.
export function onCounterMouseDown(e) {
  if (e.button !== 0) return;
  const target = e.target;
  const counter =
    target && target.nodeType === 1
      ? target.closest("." + COUNTER_CLASS)
      : null;
  if (!counter) return;
  const title = counter.dataset.rcTitle;
  const uid =
    counter.dataset.rcUid ||
    getFreshEntry(title)?.uid ||
    getUidByPageTitle(title);
  if (!uid) return;
  try {
    Promise.resolve(
      window.roamAlphaAPI.ui.rightSidebar.addWindow({
        window: { type: "mentions", "block-uid": uid },
      })
    ).catch((err) => console.warn("[ref-count] addWindow failed", err));
  } catch (err) {
    console.warn("[ref-count] addWindow failed", err);
  }
}
