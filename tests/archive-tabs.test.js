import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandHandler } from "../extension/background/commands.js";
import { closeTabs } from "../extension/background/archive-tabs.js";
import { COLLECTION_PREFIX, SCHEMA_VERSION, createQueue } from "../extension/background/archive-store.js";
import { ArchiveMode, Command, NAMESPACE, resultKey } from "../extension/shared/messages.js";
import { formatResult, resultKind } from "../extension/shared/results.js";
import { createBrowser, deferred } from "./helpers/browser.js";

const ARCHIVE_URL = "chrome-extension://test/archive/index.html";

function setup() {
  const browser = createBrowser({
    windows: [1, 2],
    tabs: [
      { id: 11, windowId: 1, url: "https://github.com/", title: "GitHub" },
      { id: 10, windowId: 1, url: "https://www.youtube.com/watch?v=1#t=5", title: "YouTube 1", active: true },
      { id: 12, windowId: 1, url: "https://en.wikipedia.org/wiki/Tab", title: "Wikipedia" },
      { id: 13, windowId: 1, url: "https://youtube.com/watch?v=2", title: "YouTube 2" },
      { id: 20, windowId: 2, url: "https://www.youtube.com/watch?v=3", title: "YouTube 3", active: true },
    ],
  });
  const sender = { id: "test", url: browser.api.runtime.getURL("popup/index.html") };
  let counter = 0;
  const request = (mode, source = { windowId: 1, tabId: 10, hostname: "youtube.com" }, requestId = `req-${++counter}`) => ({
    namespace: NAMESPACE, type: Command.ARCHIVE_TABS, requestId, source, mode,
  });
  const handler = createCommandHandler(browser.api);
  return {
    ...browser, sender, request,
    handle: (message, h = handler) => h(message, sender),
    collections: () => [...browser.api.storage.local.data]
      .filter(([key]) => key.startsWith(COLLECTION_PREFIX)).map(([, value]) => value),
    open: (windowId) => browser.state.tabs.filter((tab) => tab.windowId === windowId).map((tab) => tab.id),
    archiveTab: (windowId) => browser.state.tabs.find((tab) => tab.windowId === windowId && tab.url === ARCHIVE_URL),
    lastResult: (windowId) => browser.api.storage.session.data.get(resultKey(windowId)),
  };
}

test("send all: one collection in the documented format, archive opened before any tab closes", async () => {
  const f = setup();
  f.state.tabs.find((tab) => tab.id === 12).pinned = true;
  f.state.tabs.push({ id: 14, windowId: 1, url: "https://github.com/", title: "", status: "complete" });
  const result = await f.handle(f.request(ArchiveMode.ALL));

  const [collection] = f.collections();
  assert.equal(f.collections().length, 1);
  assert.equal(collection.schemaVersion, SCHEMA_VERSION);
  assert.equal(collection.sortOrder, 1);
  assert.equal(typeof collection.createdAt, "number");
  assert.equal(f.api.storage.local.data.has(`${COLLECTION_PREFIX}${collection.id}`), true);
  assert.deepEqual(collection.items.map(({ url, title, pinned }) => ({ url, title, pinned })), [
    { url: "https://github.com/", title: "GitHub", pinned: false },
    { url: "https://www.youtube.com/watch?v=1#t=5", title: "YouTube 1", pinned: false },
    { url: "https://en.wikipedia.org/wiki/Tab", title: "Wikipedia", pinned: true },
    { url: "https://youtube.com/watch?v=2", title: "YouTube 2", pinned: false },
    { url: "https://github.com/", title: "", pinned: false },
  ]);
  assert.equal(new Set(collection.items.map((item) => item.id)).size, 5);

  const firstRemove = f.state.changes.findIndex((change) => change.type === "remove");
  const archiveOpened = f.state.changes.findIndex((change) => change.type === "create" && change.url === ARCHIVE_URL);
  assert(archiveOpened >= 0 && archiveOpened < firstRemove);
  assert.deepEqual(f.open(1), [f.archiveTab(1).id]);
  assert.equal(f.archiveTab(1).active, true);
  assert.deepEqual(f.open(2), [20]);
  assert.deepEqual(
    { saved: result.saved, closed: result.closed, changed: result.changed, gone: result.gone, failed: result.failed },
    { saved: 5, closed: 5, changed: 0, gone: 0, failed: 0 },
  );
  assert.deepEqual(f.lastResult(1), result);
  assert.equal(formatResult(result), "Saved tabs: 5. Closed: 5.");
});

test("send all except this keeps the source tab active and opens no archive", async () => {
  const f = setup();
  const result = await f.handle(f.request(ArchiveMode.EXCEPT_CURRENT));
  assert.deepEqual(f.collections()[0].items.map((item) => item.url),
    ["https://github.com/", "https://en.wikipedia.org/wiki/Tab", "https://youtube.com/watch?v=2"]);
  assert.deepEqual(f.open(1), [10]);
  assert.equal(f.state.tabs.find((tab) => tab.id === 10).active, true);
  assert.equal(f.archiveTab(1), undefined);
  assert.equal(result.closed, 3);
  assert.deepEqual(f.open(2), [20]);
});

test("send only this saves one pinned tab before closing and reuses the archive without touching siblings", async () => {
  const f = setup();
  const source = f.state.tabs.find((tab) => tab.id === 10);
  source.pinned = true;
  source.active = false;
  f.state.tabs.find((tab) => tab.id === 13).active = true;
  f.state.tabs.push({ id: 30, windowId: 1, url: ARCHIVE_URL, status: "complete", active: false });
  f.state.beforeRemove = (id) => {
    assert.equal(id, 10);
    assert.equal(f.collections().length, 1, "persist before closing");
    assert.equal(f.archiveTab(1).active, true);
  };
  const result = await f.handle(f.request(ArchiveMode.CURRENT));
  assert.equal(f.collections().length, 1);
  const { items } = f.collections()[0];
  assert.equal(items.length, 1);
  assert.deepEqual({ url: items[0].url, title: items[0].title, pinned: items[0].pinned },
    { url: source.url, title: source.title, pinned: true });
  assert.deepEqual(f.open(1), [11, 12, 13, 30]);
  assert.deepEqual(f.open(2), [20]);
  assert.equal(f.state.changes.some((change) => change.type === "create"), false);
  assert.equal(result.saved, 1);
  assert.equal(result.closed, 1);
});

test("send only this leaves the tab open if its URL changes while the collection is saved", async () => {
  const f = setup();
  const source = f.state.tabs.find((tab) => tab.id === 10);
  const originalUrl = source.url;
  f.api.storage.local.beforeSet = async () => { source.url = "https://example.com/new"; };
  const result = await f.handle(f.request(ArchiveMode.CURRENT));
  assert.equal(f.collections()[0].items[0].url, originalUrl);
  assert.equal(result.saved, 1);
  assert.equal(result.closed, 0);
  assert.equal(result.changed, 1);
  assert(f.open(1).includes(10));
});

test("send only this refuses a closed, moved, unsupported or navigating source without saving siblings", async () => {
  for (const change of [
    null,
    { windowId: 2 },
    { url: "brave://settings" },
    { url: "https://example.com/" },
    { pendingUrl: "https://youtube.com/next" },
    { status: "loading" },
  ]) {
    const f = setup();
    const source = f.state.tabs.find((tab) => tab.id === 10);
    if (change) Object.assign(source, change);
    else f.state.tabs.splice(f.state.tabs.indexOf(source), 1);
    const before = f.open(1);
    await assert.rejects(f.handle(f.request(ArchiveMode.CURRENT)), { code: "SOURCE_CHANGED" });
    assert.deepEqual(f.open(1), before);
    assert.equal(f.collections().length, 0);
    assert.deepEqual(f.state.changes, []);
  }
});

test("send this domain leaves other sites and other windows, then shows the archive", async () => {
  const f = setup();
  await f.handle(f.request(ArchiveMode.SAME_DOMAIN));
  assert.deepEqual(f.collections()[0].items.map((item) => item.title), ["YouTube 1", "YouTube 2"]);
  assert.deepEqual(f.open(1), [11, 12, f.archiveTab(1).id]);
  assert.equal(f.archiveTab(1).active, true);
  assert.deepEqual(f.open(2), [20]);
});

test("an already open archive page is reused instead of opening a second one", async () => {
  const f = setup();
  f.state.tabs.push({ id: 30, windowId: 1, url: ARCHIVE_URL, status: "complete", active: false });
  await f.handle(f.request(ArchiveMode.ALL));
  assert.deepEqual(f.open(1), [30]);
  assert.equal(f.state.changes.some((change) => change.type === "create"), false);
});

test("saving from two windows at once keeps both collections with distinct order", async () => {
  const f = setup();
  await Promise.all([
    f.handle(f.request(ArchiveMode.EXCEPT_CURRENT)),
    f.handle(f.request(ArchiveMode.ALL, { windowId: 2, tabId: 20, hostname: "youtube.com" })),
  ]);
  const collections = f.collections();
  assert.equal(collections.length, 2);
  assert.deepEqual(collections.map((item) => item.sortOrder).sort(), [1, 2]);
  assert.deepEqual(collections.map((item) => item.items.length).sort(), [1, 3]);
});

test("a repeated delivery of the same request does not create a duplicate or repeat closing", async () => {
  const f = setup();
  const message = f.request(ArchiveMode.EXCEPT_CURRENT);
  const [first, second] = await Promise.all([f.handle(message), f.handle(message)]);
  const third = await f.handle(message);
  assert.equal(f.collections().length, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first, third);
  assert.equal(f.state.changes.filter((change) => change.type === "remove").length, 3);
});

test("a second command for the same window is rejected while the first runs; other windows are not blocked", async () => {
  const f = setup();
  const gate = deferred();
  f.api.storage.local.beforeSet = () => gate.promise;
  const first = f.handle(f.request(ArchiveMode.EXCEPT_CURRENT));
  await assert.rejects(f.handle(f.request(ArchiveMode.ALL)), { code: "BUSY" });
  const other = f.handle(f.request(ArchiveMode.ALL, { windowId: 2, tabId: 20, hostname: "youtube.com" }));
  gate.resolve();
  await Promise.all([first, other]);
  f.api.storage.local.beforeSet = null;
  assert.equal(f.collections().length, 2);
  await f.handle(f.request(ArchiveMode.ALL));
  assert.equal(f.collections().length, 3);
});

for (const [name, error, code, pattern] of [
  ["a failed write", new Error("IO error: storage unavailable"), "STORAGE_FAILED", /Could not save the collection/],
  ["exceeding the quota", new Error("Resource::kQuotaBytes quota exceeded"), "STORAGE_FULL", /Not enough space/],
]) {
  for (const mode of [ArchiveMode.ALL, ArchiveMode.CURRENT]) {
    test(`${name} in ${mode} keeps every tab open, reports the reason and does not block the next command`, async () => {
      const f = setup();
      const before = f.open(1);
      f.api.storage.local.beforeSet = async () => { throw error; };
      await assert.rejects(f.handle(f.request(mode)), { code, message: pattern });
      assert.deepEqual(f.open(1), before);
      assert.equal(f.collections().length, 0);
      assert.equal(f.archiveTab(1), undefined);
      assert.match(formatResult(f.lastResult(1)), pattern);
      assert.equal(resultKind(f.lastResult(1)), "error");

      f.api.storage.local.beforeSet = null;
      const message = f.request(mode);
      await f.handle(message);
      assert.equal(f.collections().length, 1);
    });
  }
}

test("a redelivered failed request reports the same error and does not save later", async () => {
  const f = setup();
  f.api.storage.local.beforeSet = async () => { throw new Error("quota exceeded"); };
  const message = f.request(ArchiveMode.ALL);
  await assert.rejects(f.handle(message), { code: "STORAGE_FULL" });
  f.api.storage.local.beforeSet = null;
  await assert.rejects(f.handle(message), { code: "STORAGE_FULL" });
  assert.equal(f.collections().length, 0);
});

for (const mode of [ArchiveMode.ALL, ArchiveMode.CURRENT]) {
  test(`sending the only tab of a window in ${mode} leaves the archive page open`, async () => {
    const f = setup();
    const result = await f.handle(f.request(mode, { windowId: 2, tabId: 20, hostname: "youtube.com" }));
    assert.equal(result.closed, 1);
    assert.deepEqual(f.open(2), [f.archiveTab(2).id]);
    assert(f.state.windows.some((window) => window.id === 2));
  });
}

test("tabs that navigated, started loading or moved after saving stay open; the collection stays whole", async () => {
  const f = setup();
  f.api.storage.local.beforeSet = async () => {
    const tab = (id) => f.state.tabs.find((item) => item.id === id);
    tab(11).url = "https://github.com/other";
    tab(12).pendingUrl = "https://example.com/";
    tab(13).windowId = 2;
  };
  const result = await f.handle(f.request(ArchiveMode.ALL));
  assert.equal(f.collections()[0].items.length, 4);
  assert.deepEqual(f.open(1), [11, 12, f.archiveTab(1).id]);
  assert.deepEqual(f.open(2).sort(), [13, 20]);
  assert.deepEqual([result.closed, result.changed, result.failed], [1, 3, 0]);
  assert.match(formatResult(result), /Closed: 1\. Left open: 3/);
});

test("a tab still loading or closed by the user before closing is counted separately", async () => {
  const f = setup();
  f.api.storage.local.beforeSet = async () => {
    f.state.tabs.find((item) => item.id === 11).status = "loading";
    f.state.tabs.splice(f.state.tabs.findIndex((item) => item.id === 12), 1);
  };
  const result = await f.handle(f.request(ArchiveMode.EXCEPT_CURRENT));
  assert.deepEqual([result.saved, result.closed, result.changed, result.gone], [3, 1, 1, 1]);
  assert.match(formatResult(result), /Already closed: 1/);
});

test("if the archive cannot be opened the collection is kept and no tab is closed", async () => {
  const f = setup();
  const create = f.api.tabs.create;
  f.api.tabs.create = async () => { throw new Error("Tabs cannot be edited right now."); };
  const result = await f.handle(f.request(ArchiveMode.SAME_DOMAIN));
  assert.equal(result.warning, "ARCHIVE_OPEN_FAILED");
  assert.equal(result.closed, 0);
  assert.equal(f.collections().length, 1);
  assert.deepEqual(f.open(1), [11, 10, 12, 13]);
  assert.match(formatResult(result), /the archive could not be opened/);

  f.api.tabs.create = create;
  await f.handle(f.request(ArchiveMode.SAME_DOMAIN));
  assert.equal(f.collections().length, 2);
  assert.deepEqual(f.open(1), [11, 12, f.archiveTab(1).id]);
});

test("a partial closing failure closes the rest and keeps the whole collection", async () => {
  const f = setup();
  f.state.failRemove.add(12);
  const result = await f.handle(f.request(ArchiveMode.ALL));
  assert.deepEqual([result.closed, result.failed], [3, 1]);
  assert.equal(f.collections()[0].items.length, 4);
  assert.deepEqual(f.open(1), [12, f.archiveTab(1).id]);
  assert.match(formatResult(result), /Could not close: 1/);

  f.state.failRemove.clear();
  await f.handle(f.request(ArchiveMode.ALL));
  assert.deepEqual(f.open(1), [f.archiveTab(1).id]);
});

test("a worker stopped after saving: the collection stays, nothing resumes, the next command works", async () => {
  const f = setup();
  const removed = [];
  const stop = deferred();
  f.state.beforeRemove = (id) => {
    removed.push(id);
    if (removed.length === 2) return new Promise(() => stop.resolve()); // the old worker never gets further
    return undefined;
  };
  const message = f.request(ArchiveMode.ALL);
  f.handle(message).catch(() => {}); // the old worker never finishes
  await stop.promise;
  f.state.beforeRemove = null;
  assert.equal(f.collections().length, 1);
  assert.deepEqual(f.lastResult(1).inProgress, true);

  const restarted = createCommandHandler(f.api);
  const openBefore = f.open(1);
  const replay = await f.handle(message, restarted);
  assert.deepEqual(replay, f.lastResult(1));
  assert.equal(replay.interrupted, true);
  assert.equal(replay.collectionSaved, true);
  assert.equal(formatResult(replay), "Operation interrupted. The collection was saved.");
  assert.equal(f.collections().length, 1);
  assert.deepEqual(f.open(1), openBefore);

  await f.handle(f.request(ArchiveMode.ALL), restarted);
  assert.equal(f.collections().length, 2);
  assert.deepEqual(f.open(1), [f.archiveTab(1).id]);
});

test("a worker stopped before the write finished reports that nothing was saved", async () => {
  const f = setup();
  const reached = deferred();
  f.api.storage.local.beforeSet = () => new Promise(() => reached.resolve());
  f.handle(f.request(ArchiveMode.ALL)).catch(() => {}); // the old worker never finishes
  await reached.promise;
  f.api.storage.local.beforeSet = null;

  const restarted = createCommandHandler(f.api);
  await f.handle(f.request(ArchiveMode.EXCEPT_CURRENT), restarted);
  const interrupted = [...f.api.storage.session.data.values()].find((value) => value.status === "interrupted");
  assert.equal(interrupted.result.collectionSaved, false);
  assert.equal(formatResult(interrupted.result), "Operation interrupted. The collection was not saved. Tabs were left open.");
});

test("closeTabs never closes tabs outside the window it was given", async () => {
  const f = setup();
  const outcome = await closeTabs(f.api, 2, [{ id: 10, url: "https://www.youtube.com/watch?v=1#t=5" }]);
  assert.deepEqual(outcome, { closed: 0, changed: 1, gone: 0, failed: 0 });
});

test("the storage queue runs tasks one at a time and survives a failed task", async () => {
  const enqueue = createQueue();
  const order = [];
  const gate = deferred();
  const first = enqueue(async () => { await gate.promise; order.push(1); throw new Error("boom"); });
  const second = enqueue(async () => { order.push(2); return "ok"; });
  gate.resolve();
  await assert.rejects(first, /boom/);
  assert.equal(await second, "ok");
  assert.deepEqual(order, [1, 2]);
});

test("result texts distinguish saved, closed and skipped tabs", () => {
  assert.equal(formatResult(null), "");
  assert.equal(formatResult({ pending: true }), "Saving tabs…");
  assert.equal(formatResult({ saved: 4, inProgress: true }), "Collection saved (tabs: 4). Closing tabs…");
  assert.equal(
    formatResult({ saved: 4, closed: 1, changed: 1, gone: 1, failed: 1 }),
    "Saved tabs: 4. Closed: 1. Left open: 1 — the URL changed, the page is loading, or the tab moved. "
      + "Already closed: 1. Could not close: 1.",
  );
  assert.equal(resultKind({ saved: 2, closed: 2, changed: 0, gone: 0, failed: 0 }), "info");
  assert.equal(resultKind({ error: { message: "x" } }), "error");
});

test("a final status that cannot be stored drops the in-progress result instead of leaving it stuck", async () => {
  const f = setup();
  f.api.storage.session.beforeSet = async (items) => {
    if (Object.values(items).some((record) => record?.status === "done")) throw new Error("storage write failed");
  };
  const result = await f.handle(f.request(ArchiveMode.ALL));
  assert.equal(result.saved, 4);
  assert.equal(f.lastResult(1), undefined);
});

test("a final status stored without the window result still answers a repeated delivery, even after a restart", async () => {
  const f = setup();
  f.api.storage.session.beforeSet = async (items) => {
    if (resultKey(1) in items && Object.values(items).some((record) => record?.status === "done")) {
      throw new Error("storage write failed");
    }
  };
  const message = f.request(ArchiveMode.ALL);
  const result = await f.handle(message);
  assert.equal(f.lastResult(1), undefined);
  assert.deepEqual(await f.handle(message), result, "not reported as busy");
  assert.deepEqual(await f.handle(message, createCommandHandler(f.api)), result, "not reported as interrupted");
  assert.equal(f.collections().length, 1);
});

test("a pending result is stored as soon as the command starts, so a reopened popup can follow it", async () => {
  const f = setup();
  const reached = deferred();
  const release = deferred();
  f.api.storage.local.beforeSet = () => { reached.resolve(); return release.promise; };
  const running = f.handle(f.request(ArchiveMode.ALL));
  await reached.promise;
  assert.equal(f.lastResult(1).pending, true);
  assert.equal(formatResult(f.lastResult(1)), "Saving tabs…");
  release.resolve();
  f.api.storage.local.beforeSet = null;
  const result = await running;
  assert.deepEqual(f.lastResult(1), result);
});
