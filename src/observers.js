import { autocompleteCount, isOn } from ".";
import {
  cancelScans,
  COUNTER_CLASS,
  decorateSearch,
  hiddeCounters,
  onCounterMouseDown,
  requestFullScan,
  requestScan,
  setActive,
} from "./display";
import { clearCache } from "./utils";

const NAV_DELAY_MS = 50;
const ROOT_RETRY_MS = 300;
const ROOT_RETRY_MAX = 20;

// Subtrees whose mutations never need an inline scan.
const IGNORE_SEL =
  ".rm-topbar, .rm-find-or-create__menu, .rm-autocomplete__results, .cm-editor, .CodeMirror";
// The Quick Search menu renders inside .rm-topbar, within .roam-app.
const SEARCH_SEL = ".rm-topbar, .rm-find-or-create__menu";

const OBSERVER_OPTIONS = {
  childList: true,
  subtree: true,
  // When a block's text changes in place, React may reuse a ref's element
  // and only rewrite these attributes. Watching them lets the counter follow.
  attributes: true,
  attributeFilter: ["data-link-title", "data-link-uid", "data-tag"],
};

let loaded = false;
let observer = null;
let retryTimer = 0;
let retryCount = 0;
// URL of the last popstate, whose matching hashchange is still to come.
let pairedHref = null;

export function init() {
  loaded = true;
  pairedHref = null;
  setActive(true);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("hashchange", onHashChange);
  document.addEventListener("mousedown", onCounterMouseDown, true);
  syncObserver();
  requestFullScan(NAV_DELAY_MS);
}

export function teardown() {
  loaded = false;
  setActive(false);
  stopObserver();
  retryCount = 0;
  pairedHref = null;
  window.removeEventListener("popstate", onPopState);
  window.removeEventListener("hashchange", onHashChange);
  document.removeEventListener("mousedown", onCounterMouseDown, true);
  hiddeCounters(document);
  clearCache();
}

// Runs the observer only while inline or search counters are enabled.
export function syncObserver() {
  if (loaded && (isOn || autocompleteCount)) startObserver();
  else stopObserver();
}

// Re-renders every counter with current settings. The cache is kept.
export function refreshCounters() {
  cancelScans();
  hiddeCounters(document);
  syncObserver();
  requestFullScan(0);
}

// Drops the mutation records produced by the extension's own DOM writes.
// Only call this where nothing else can have mutated the DOM since the last
// delivery: inside the observer callback or a scan timer.
export function discardOwnRecords() {
  if (observer) observer.takeRecords();
}

function startObserver() {
  if (observer || !loaded) return;
  const app = document.querySelector(".roam-app");
  if (!app) {
    if (!retryTimer && retryCount < ROOT_RETRY_MAX) {
      retryTimer = setTimeout(() => {
        retryTimer = 0;
        retryCount++;
        syncObserver();
      }, ROOT_RETRY_MS);
    }
    return;
  }
  retryCount = 0;
  observer = new MutationObserver(onMutations);
  observer.observe(app, OBSERVER_OPTIONS);
  // #right-sidebar is inside .roam-app today; observe it separately if not.
  const sidebar = document.getElementById("right-sidebar");
  if (sidebar && !app.contains(sidebar)) {
    observer.observe(sidebar, OBSERVER_OPTIONS);
  }
}

function stopObserver() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = 0;
  if (observer) {
    observer.disconnect();
    observer = null;
  }
}

// Roam fires popstate and then hashchange for each navigation. Handle each
// navigation once: a hashchange to the URL of the popstate just before it is
// the second half of the same navigation.
function onPopState() {
  pairedHref = window.location.href;
  onNavigate();
}

function onHashChange() {
  const isPair = window.location.href === pairedHref;
  pairedHref = null;
  if (!isPair) onNavigate();
}

// Navigation is the cache's freshness boundary.
function onNavigate() {
  if (!loaded) return;
  cancelScans();
  clearCache();
  requestFullScan(NAV_DELAY_MS);
}

function isOwn(node) {
  return node.nodeType === 1 && node.classList.contains(COUNTER_CLASS);
}

function hasForeign(nodes) {
  for (let i = 0; i < nodes.length; i++) {
    if (!isOwn(nodes[i])) return true;
  }
  return false;
}

function isBlockInput(node) {
  return node.nodeType === 1 && node.classList.contains("rm-block__input");
}

function hasTextarea(node) {
  return (
    node.nodeName === "TEXTAREA" ||
    (node.nodeType === 1 && node.getElementsByTagName("textarea").length > 0)
  );
}

// Leaving edit mode replaces the .rm-autocomplete__wrapper (holding the
// textarea) with a new .rm-block__input under the same .rm-block-main.
// Returns those parents, or null.
function findEditExits(records) {
  let parents = null;
  for (const record of records) {
    if (record.type !== "childList") continue;
    const added = record.addedNodes;
    for (let i = 0; i < added.length; i++) {
      if (!isBlockInput(added[i])) continue;
      if (!parents) parents = new Set();
      parents.add(record.target);
    }
  }
  if (!parents) return null;

  let exits = null;
  for (const record of records) {
    if (record.type !== "childList" || !parents.has(record.target)) continue;
    const removed = record.removedNodes;
    for (let i = 0; i < removed.length; i++) {
      if (!hasTextarea(removed[i])) continue;
      if (!exits) exits = new Set();
      exits.add(record.target);
    }
  }
  return exits;
}

// Kept cheap: it only sorts records into scan requests. Inline scanning runs
// later in time slices; only the Quick Search menu is decorated right away.
function onMutations(records) {
  if (!loaded) return;
  try {
    const editExits = isOn ? findEditExits(records) : null;
    let searchTouched = false;

    for (const record of records) {
      const target = record.target;
      if (!(target instanceof Element)) continue;
      if (target.closest("." + COUNTER_CLASS)) continue;

      if (record.type === "attributes") {
        if (isOn && !target.closest(IGNORE_SEL)) {
          requestScan(target, { sweep: true });
        }
        continue;
      }
      if (record.type !== "childList") continue;

      const foreignAdded = hasForeign(record.addedNodes);
      if (!foreignAdded && !hasForeign(record.removedNodes)) continue;

      if (autocompleteCount && !searchTouched && target.closest(SEARCH_SEL)) {
        searchTouched = true;
        continue;
      }
      if (
        !isOn ||
        !foreignAdded ||
        target.nodeName === "TEXTAREA" ||
        target.closest(IGNORE_SEL)
      ) {
        continue;
      }

      // A block that just left edit mode gets its titles refetched. Checked
      // first: an embedded block sits inside its host's .rm-block__input.
      const isEditExit = !!editExits && editExits.has(target);
      if (!isEditExit) {
        // A block re-rendered its content in place: rescan the whole block
        // and drop counters left behind by the re-render.
        const content = target.closest(".rm-block__input");
        if (content) {
          requestScan(content, { sweep: true });
          continue;
        }
      }

      const added = record.addedNodes;
      for (let i = 0; i < added.length; i++) {
        const node = added[i];
        if (node.nodeType !== 1 || isOwn(node)) continue;
        requestScan(node, { force: isEditExit && isBlockInput(node) });
      }
    }

    if (searchTouched) {
      const menu = document.querySelector(".rm-find-or-create__menu");
      if (menu) decorateSearch(menu);
    }
  } catch (err) {
    console.warn("[ref-count] mutation handling failed", err);
  }
}
