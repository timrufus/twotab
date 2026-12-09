import assert from "node:assert/strict";
import { test } from "node:test";
import { isArchivableTab, isModeAvailable, SelectionProblem, selectTabs } from "../extension/shared/selection.js";
import { ArchiveMode } from "../extension/shared/messages.js";

// The acceptance scenario: window A has GitHub, YouTube #1 (active), Wikipedia, YouTube #2; window B has YouTube #3.
function scenario() {
  return [
    { id: 1, windowId: 1, index: 0, title: "GitHub", url: "https://github.com/" },
    { id: 2, windowId: 1, index: 1, title: "YouTube #1", url: "https://www.youtube.com/watch?v=1&t=5#c", active: true, status: "complete" },
    { id: 3, windowId: 1, index: 2, title: "Wikipedia", url: "https://en.wikipedia.org/wiki/Tab" },
    { id: 4, windowId: 1, index: 3, title: "YouTube #2", url: "https://youtube.com/watch?v=2" },
    { id: 5, windowId: 2, index: 0, title: "YouTube #3", url: "https://www.youtube.com/watch?v=3" },
  ];
}

const select = (mode, tabs = scenario(), overrides = {}) =>
  selectTabs({ mode, sourceTabId: 2, hostname: "youtube.com", windowId: 1, tabs, ...overrides });
const titles = (result) => (assert.equal(result.ok, true), result.tabs.map((tab) => tab.title));

test("send all takes every eligible tab of the source window, left to right", () => {
  assert.deepEqual(titles(select(ArchiveMode.ALL)), ["GitHub", "YouTube #1", "Wikipedia", "YouTube #2"]);
});

test("send only this uses the captured tab ID even when another tab becomes active", () => {
  const tabs = scenario();
  tabs[1].active = false;
  tabs[3].active = true;
  tabs[3].url = tabs[1].url;
  tabs[1].pinned = true;
  const result = select(ArchiveMode.CURRENT, tabs);
  assert.deepEqual(titles(result), ["YouTube #1"]);
  assert.equal(result.tabs[0].id, 2);
  assert.equal(result.tabs[0].pinned, true);
  assert.equal(result.tabs[0].url, tabs[1].url);
});

test("send only this refuses an unsupported, navigating or changed source", () => {
  for (const change of [
    { url: "brave://settings" },
    { url: "https://github.com/" },
    { pendingUrl: "https://youtube.com/next" },
    { status: "loading" },
    { windowId: 2 },
  ]) {
    const tabs = scenario();
    Object.assign(tabs[1], change);
    assert.deepEqual(select(ArchiveMode.CURRENT, tabs), { ok: false, problem: SelectionProblem.SOURCE_CHANGED });
  }
});

test("send all except this leaves out only the tab active when the menu opened", () => {
  assert.deepEqual(titles(select(ArchiveMode.EXCEPT_CURRENT)), ["GitHub", "Wikipedia", "YouTube #2"]);
});

test("send same domain includes the source tab and its www/no-www siblings only", () => {
  assert.deepEqual(titles(select(ArchiveMode.SAME_DOMAIN)), ["YouTube #1", "YouTube #2"]);
});

test("tabs of the second window are never selected", () => {
  for (const mode of Object.values(ArchiveMode)) {
    assert(select(mode).tabs.every((tab) => tab.id !== 5));
  }
});

test("order follows tab index rather than snapshot order", () => {
  assert.deepEqual(titles(select(ArchiveMode.ALL, scenario().reverse())), ["GitHub", "YouTube #1", "Wikipedia", "YouTube #2"]);
});

test("duplicate URLs stay separate and full URLs with query and fragment are kept", () => {
  const tabs = [
    { id: 2, windowId: 1, index: 0, title: "A", url: "https://youtube.com/watch?v=1&list=x#t=10" },
    { id: 6, windowId: 1, index: 1, title: "B", url: "https://youtube.com/watch?v=1&list=x#t=10" },
  ];
  const result = select(ArchiveMode.SAME_DOMAIN, tabs);
  assert.deepEqual(result.tabs.map((tab) => [tab.id, tab.url]), [
    [2, "https://youtube.com/watch?v=1&list=x#t=10"],
    [6, "https://youtube.com/watch?v=1&list=x#t=10"],
  ]);
});

test("a single tab window", () => {
  const tabs = [scenario()[1]];
  assert.deepEqual(titles(select(ArchiveMode.CURRENT, tabs)), ["YouTube #1"]);
  assert.deepEqual(titles(select(ArchiveMode.ALL, tabs)), ["YouTube #1"]);
  assert.deepEqual(titles(select(ArchiveMode.SAME_DOMAIN, tabs)), ["YouTube #1"]);
  assert.deepEqual(select(ArchiveMode.EXCEPT_CURRENT, tabs), { ok: true, tabs: [] });
});

test("browser pages, the archive and other extensions' pages are skipped", () => {
  const tabs = [
    { id: 1, windowId: 1, index: 0, url: "brave://settings" },
    { id: 2, windowId: 1, index: 1, url: "chrome://newtab/" },
    { id: 3, windowId: 1, index: 2, url: "chrome-extension://twotab/archive/index.html" },
    { id: 4, windowId: 1, index: 3, url: "chrome-extension://other/page.html" },
    { id: 7, windowId: 1, index: 4, url: "file:///tmp/a.html" },
    { id: 8, windowId: 1, index: 5, url: undefined },
    { id: 9, windowId: 1, index: 6, url: "http://example.com/", title: "Example" },
  ];
  assert.deepEqual(titles(select(ArchiveMode.ALL, tabs, { sourceTabId: 1, hostname: null })), ["Example"]);
  assert.deepEqual(titles(select(ArchiveMode.EXCEPT_CURRENT, tabs, { sourceTabId: 1, hostname: null })), ["Example"]);
  assert.deepEqual(select(ArchiveMode.ALL, tabs.slice(0, 6), { sourceTabId: 1, hostname: null }), { ok: true, tabs: [] });
  assert.deepEqual(select(ArchiveMode.SAME_DOMAIN, tabs, { sourceTabId: 1, hostname: null }),
    { ok: false, problem: SelectionProblem.SOURCE_CHANGED });
});

test("pinned tabs are included and keep their pinned flag", () => {
  const tabs = scenario();
  tabs[0].pinned = true;
  tabs[1].pinned = true;
  const all = select(ArchiveMode.ALL, tabs);
  assert.deepEqual(all.tabs.map((tab) => tab.pinned), [true, true, false, false]);
  assert.deepEqual(select(ArchiveMode.SAME_DOMAIN, tabs).tabs.map((tab) => tab.pinned), [true, false]);
});

test("subdomains and lookalike hostnames are different sites", () => {
  const tabs = [
    scenario()[1],
    { id: 6, windowId: 1, index: 4, url: "https://music.youtube.com/" },
    { id: 7, windowId: 1, index: 5, url: "https://youtube.com.example.org/" },
    { id: 8, windowId: 1, index: 6, url: "https://youtu.be/1" },
    { id: 9, windowId: 1, index: 7, url: "http://www.youtube.com:8080/other", title: "Other port" },
  ];
  assert.deepEqual(titles(select(ArchiveMode.SAME_DOMAIN, tabs)), ["YouTube #1", "Other port"]);
});

test("same domain is cancelled if the source tab changed domain or is navigating after the menu opened", () => {
  const changed = scenario();
  changed[1].url = "https://github.com/other";
  assert.deepEqual(select(ArchiveMode.SAME_DOMAIN, changed), { ok: false, problem: SelectionProblem.SOURCE_CHANGED });

  const pending = scenario();
  pending[1].pendingUrl = "https://youtube.com/next";
  assert.equal(select(ArchiveMode.SAME_DOMAIN, pending).ok, false);

  const loading = scenario();
  loading[1].status = "loading";
  assert.equal(select(ArchiveMode.SAME_DOMAIN, loading).ok, false);

  const samePath = scenario();
  samePath[1].url = "https://youtube.com/another/path";
  assert.deepEqual(titles(select(ArchiveMode.SAME_DOMAIN, samePath)), ["YouTube #1", "YouTube #2"]);
});

test("a missing or moved source tab cancels modes that depend on it, but not send all", () => {
  const moved = scenario();
  moved[1].windowId = 2;
  assert.deepEqual(select(ArchiveMode.EXCEPT_CURRENT, moved), { ok: false, problem: SelectionProblem.SOURCE_CHANGED });
  assert.deepEqual(select(ArchiveMode.SAME_DOMAIN, moved), { ok: false, problem: SelectionProblem.SOURCE_CHANGED });
  assert.deepEqual(titles(select(ArchiveMode.ALL, moved)), ["GitHub", "Wikipedia", "YouTube #2"]);
});

test("unknown modes and private tabs are rejected", () => {
  assert.deepEqual(select("everything"), { ok: false, problem: SelectionProblem.INVALID_MODE });
  const tabs = scenario();
  tabs[0].incognito = true;
  assert.equal(isArchivableTab(tabs[0]), false);
  assert.deepEqual(titles(select(ArchiveMode.ALL, tabs)), ["YouTube #1", "Wikipedia", "YouTube #2"]);
});

test("the result is a detached copy that does not mutate the snapshot", () => {
  const tabs = scenario();
  const snapshot = structuredClone(tabs);
  const result = select(ArchiveMode.ALL, tabs);
  assert.deepEqual(tabs, snapshot);
  assert(Object.isFrozen(result.tabs[0]));
  assert.deepEqual(Object.keys(result.tabs[0]).sort(), ["id", "pinned", "title", "url"]);
});

test("mode availability uses the same normalized hostname", () => {
  assert.equal(isModeAvailable(ArchiveMode.CURRENT, "youtube.com"), true);
  assert.equal(isModeAvailable(ArchiveMode.CURRENT, null), false);
  assert.equal(isModeAvailable(ArchiveMode.CURRENT, ""), false);
  assert.equal(isModeAvailable(ArchiveMode.SAME_DOMAIN, "youtube.com"), true);
  assert.equal(isModeAvailable(ArchiveMode.SAME_DOMAIN, null), false);
  assert.equal(isModeAvailable(ArchiveMode.SAME_DOMAIN, ""), false);
  assert.equal(isModeAvailable(ArchiveMode.ALL, null), true);
  assert.equal(isModeAvailable("unknown", "youtube.com"), false);
});
