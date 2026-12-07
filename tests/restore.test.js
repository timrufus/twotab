import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandHandler } from "../extension/background/commands.js";
import { collectionKey, readArchive } from "../extension/shared/archive-format.js";
import { Command, NAMESPACE } from "../extension/shared/messages.js";
import { formatRestoreResult } from "../extension/shared/results.js";
import { createBrowser, deferred } from "./helpers/browser.js";

const ARCHIVE_URL = "chrome-extension://test/archive/index.html";

const item = (id, url, title = "", pinned = false) => ({ id, url, title, pinned });
const COLLECTION = {
  schemaVersion: 1, id: "c", createdAt: 1, sortOrder: 1,
  items: [
    item("c:0", "https://a.example/", "A"),
    item("c:1", "https://pin1.example/", "P1", true),
    item("c:2", "https://a.example/", "A again"),
    item("c:3", "https://pin2.example/", "P2", true),
    item("c:4", "https://b.example/?q=1#top", "B"),
  ],
};

async function setup({ collections = [COLLECTION] } = {}) {
  const browser = createBrowser({
    windows: [1, 2],
    tabs: [
      { id: 1, windowId: 1, url: "https://existing-pin.example/", pinned: true },
      { id: 2, windowId: 1, url: "https://existing.example/" },
      { id: 3, windowId: 1, url: ARCHIVE_URL, active: true },
      { id: 4, windowId: 2, url: ARCHIVE_URL, active: true },
    ],
  });
  for (const entry of collections) await browser.api.storage.local.set({ [collectionKey(entry.id)]: entry });
  let counter = 0;
  const pageSender = (windowId = 1, tabId = windowId === 1 ? 3 : 4) => ({
    id: "test", url: ARCHIVE_URL, tab: { id: tabId, windowId, incognito: false },
  });
  const make = () => createCommandHandler(browser.api);
  let handler = make();
  const send = (type, fields, { windowId = 1, requestId = `r-${++counter}`, sender = pageSender(windowId) } = {}) =>
    handler({ namespace: NAMESPACE, requestId, type, ...fields }, sender);
  return {
    ...browser,
    send,
    restore: (fields, options) => send(Command.RESTORE, fields, options),
    remove: (fields, options) => send(Command.DELETE, fields, options),
    restart: () => { handler = make(); },
    window: (windowId) => browser.state.tabs.filter((tab) => tab.windowId === windowId)
      .map(({ url, pinned, active }) => ({ url, pinned, active })),
    stored: () => readArchive(Object.fromEntries(browser.api.storage.local.data)).collections,
  };
}

test("opening a whole collection: background tabs, pinned after existing pinned, others at the end, order kept", async () => {
  const f = await setup();
  const result = await f.restore({ collectionId: "c" });
  assert.deepEqual(result, { requestId: "r-1", collectionId: "c", total: 5, opened: 5, notOpened: [], windowGone: false });
  assert.deepEqual(f.window(1), [
    { url: "https://existing-pin.example/", pinned: true, active: false },
    { url: "https://pin1.example/", pinned: true, active: false },
    { url: "https://pin2.example/", pinned: true, active: false },
    { url: "https://existing.example/", pinned: false, active: false },
    { url: ARCHIVE_URL, pinned: false, active: true },
    { url: "https://a.example/", pinned: false, active: false },
    { url: "https://a.example/", pinned: false, active: false },
    { url: "https://b.example/?q=1#top", pinned: false, active: false },
  ]);
  assert.equal(f.state.changes.some((change) => change.type === "update" || change.type === "remove"), false,
    "existing tabs are neither moved, reused nor closed");
  assert.equal(f.window(2).length, 1, "another window is untouched");
  assert.equal(f.stored()[0].items.length, 5, "opened links stay in the archive");
});

test("opening one link creates an active tab in the archive page's window; pinned links stay pinned", async () => {
  const f = await setup();
  await f.restore({ collectionId: "c", itemId: "c:4" }, { windowId: 2 });
  assert.deepEqual(f.window(2).at(-1), { url: "https://b.example/?q=1#top", pinned: false, active: true });
  await f.restore({ collectionId: "c", itemId: "c:3" });
  assert.deepEqual(f.window(1)[1], { url: "https://pin2.example/", pinned: true, active: true });
  assert.equal(f.window(1).length, 4);
});

test("a double click or a second archive page of the same window cannot start a second opening", async () => {
  const f = await setup();
  const gate = deferred();
  f.state.beforeCreate = () => gate.promise;
  const first = f.restore({ collectionId: "c" });
  await assert.rejects(f.restore({ collectionId: "c" }), { code: "RESTORE_BUSY" });
  await assert.rejects(f.restore({ collectionId: "c" }, { sender: { id: "test", url: ARCHIVE_URL, tab: { id: 99, windowId: 1 } } }),
    { code: "RESTORE_BUSY" });
  // Another window is not blocked.
  const other = f.restore({ collectionId: "c" }, { windowId: 2 });
  gate.resolve();
  assert.equal((await first).opened, 5);
  assert.equal((await other).opened, 5);
  f.state.beforeCreate = null;
  assert.equal((await f.restore({ collectionId: "c" })).opened, 5, "allowed again once finished");
});

test("a failing link does not stop the rest; failures are listed and successes not repeated on redelivery", async () => {
  const f = await setup();
  f.state.failCreate.add("https://pin1.example/");
  const result = await f.restore({ collectionId: "c" }, { requestId: "same" });
  assert.equal(result.opened, 4);
  assert.deepEqual(result.notOpened, [{ title: "P1", url: "https://pin1.example/" }]);
  const tabsAfter = f.state.tabs.length;
  assert.deepEqual(await f.restore({ collectionId: "c" }, { requestId: "same" }), result);
  assert.equal(f.state.tabs.length, tabsAfter);
});

test("if the archive's window closes mid-way, opening stops and is not moved to another window", async () => {
  const f = await setup();
  let created = 0;
  f.state.beforeCreate = () => {
    if (++created === 3) f.state.windows = f.state.windows.filter((window) => window.id !== 1);
  };
  const result = await f.restore({ collectionId: "c" });
  assert.equal(result.windowGone, true);
  assert.equal(result.opened, 2);
  assert.deepEqual(result.notOpened.map((entry) => entry.url),
    ["https://a.example/", "https://pin2.example/", "https://b.example/?q=1#top"]);
  assert.equal(f.window(2).length, 1);
});

test("an opening interrupted by a worker restart is not resumed", async () => {
  const f = await setup();
  const gate = deferred();
  f.state.beforeCreate = () => gate.promise;
  f.restore({ collectionId: "c" }, { requestId: "lost" }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  f.restart();
  f.state.beforeCreate = null;
  const replay = await f.restore({ collectionId: "c" }, { requestId: "lost" });
  assert.equal(replay.interrupted, true);
  assert.equal(f.window(1).length, 3, "nothing is opened by the new worker");
  assert.equal((await f.restore({ collectionId: "c" })).opened, 5, "a new click works");
});

test("nothing is opened when the request record cannot be stored, so a redelivery cannot open links twice", async () => {
  const f = await setup();
  f.api.storage.session.beforeSet = async () => { throw new Error("Resource::kQuotaBytes quota exceeded"); };
  await assert.rejects(f.restore({ collectionId: "c" }, { requestId: "same" }), { code: "STATE_FAILED" });
  await assert.rejects(f.restore({ collectionId: "c" }, { requestId: "same" }), { code: "STATE_FAILED" });
  assert.equal(f.window(1).length, 3);
  f.api.storage.session.beforeSet = null;
  assert.equal((await f.restore({ collectionId: "c" }, { requestId: "same" })).opened, 5);
});

test("a full session storage compacts finished restore results instead of blocking later commands", async () => {
  const f = await setup();
  f.state.failCreate.add("https://pin1.example/");
  const first = await f.restore({ collectionId: "c" }, { requestId: "old" });
  assert.equal(first.notOpened.length, 1);
  f.state.failCreate.clear();
  // Storage stays full until the old result gives up its list of unopened links.
  f.api.storage.session.beforeSet = async (items) => {
    const old = f.api.storage.session.data.get("restore:old");
    if (old?.result.notOpened.length && !("restore:old" in items)) throw new Error("Resource::kQuotaBytes quota exceeded");
  };
  assert.equal((await f.restore({ collectionId: "c" }, { requestId: "new" })).opened, 5);
  const replay = await f.restore({ collectionId: "c" }, { requestId: "old" });
  assert.deepEqual(replay.notOpened, []);
  assert.equal(replay.notOpenedCount, 1);
  assert.equal(formatRestoreResult(replay), "Opened 4 of 5. Not opened: 1.");
  assert.equal(f.window(1).length, 3 + 4 + 5, "the replay opens nothing");
});

test("missing, deleted and damaged targets are reported", async () => {
  const f = await setup({ collections: [COLLECTION, { ...COLLECTION, id: "bad", items: [item("x", "file:///etc/passwd")] }] });
  await assert.rejects(f.restore({ collectionId: "nope" }), { code: "NOT_FOUND" });
  await assert.rejects(f.restore({ collectionId: "c", itemId: "nope" }), { code: "NOT_FOUND" });
  await assert.rejects(f.restore({ collectionId: "bad" }), { code: "COLLECTION_UNREADABLE" });
  await assert.rejects(f.remove({ collectionId: "bad", itemId: "x" }), { code: "COLLECTION_UNREADABLE" });
  assert.equal(f.api.storage.local.data.has(collectionKey("bad")), true, "a damaged record is left as is");
  assert.equal(f.window(1).length, 3);
});

test("restore and delete are accepted only from an archive page", async () => {
  const f = await setup();
  const popup = { id: "test", url: "chrome-extension://test/popup/index.html" };
  await assert.rejects(f.restore({ collectionId: "c" }, { sender: popup }), { code: "INVALID_SENDER" });
  await assert.rejects(f.remove({ collectionId: "c" }, { sender: popup }), { code: "INVALID_SENDER" });
  await assert.rejects(f.restore({ collectionId: "" }), { code: "INVALID_REQUEST" });
  await assert.rejects(f.remove({ collectionId: "c", itemId: 5 }), { code: "INVALID_REQUEST" });
  assert.equal(f.stored()[0].items.length, 5);
});

test("deleting links and collections by ID; the last link removes the collection; repeats are safe", async () => {
  const other = { ...COLLECTION, id: "d", sortOrder: 2, items: [item("d:0", "https://d.example/")] };
  const f = await setup({ collections: [COLLECTION, other] });
  assert.deepEqual(await f.remove({ collectionId: "c", itemId: "c:2" }), { removedItems: 1, removedCollection: false });
  assert.deepEqual(await f.remove({ collectionId: "c", itemId: "c:2" }), { removedItems: 0, removedCollection: false });
  assert.deepEqual(f.stored().find((entry) => entry.id === "c").items.map((entry) => entry.id), ["c:0", "c:1", "c:3", "c:4"]);

  assert.deepEqual(await f.remove({ collectionId: "d", itemId: "d:0" }), { removedItems: 1, removedCollection: true });
  assert.equal(f.api.storage.local.data.has(collectionKey("d")), false);
  assert.deepEqual(await f.remove({ collectionId: "d", itemId: "d:0" }), { removedItems: 0, removedCollection: false });

  assert.deepEqual(await f.remove({ collectionId: "c" }), { removedCollection: true });
  assert.deepEqual(await f.remove({ collectionId: "c" }), { removedCollection: false });
  assert.deepEqual(f.stored(), []);
});

test("two windows deleting different links of one collection at the same time both succeed", async () => {
  const f = await setup();
  // Slow writes make the two read-modify-write operations overlap if they were not queued.
  f.api.storage.local.beforeSet = () => new Promise((resolve) => setTimeout(resolve, 5));
  await Promise.all([
    f.remove({ collectionId: "c", itemId: "c:0" }, { windowId: 1 }),
    f.remove({ collectionId: "c", itemId: "c:4" }, { windowId: 2 }),
  ]);
  assert.deepEqual(f.stored()[0].items.map((entry) => entry.id), ["c:1", "c:2", "c:3"]);
});

test("opening a collection keeps it in the archive", async () => {
  const f = await setup();
  const before = JSON.stringify([...f.api.storage.local.data]);
  await f.restore({ collectionId: "c" });
  await f.restore({ collectionId: "c", itemId: "c:0" });
  assert.equal(JSON.stringify([...f.api.storage.local.data]), before);
});

test("a storage failure while deleting is reported and the next deletion works", async () => {
  const f = await setup();
  f.api.storage.local.beforeSet = () => { throw new Error("IO error"); };
  await assert.rejects(f.remove({ collectionId: "c", itemId: "c:0" }), { code: "DELETE_FAILED" });
  f.api.storage.local.beforeSet = null;
  assert.equal((await f.remove({ collectionId: "c", itemId: "c:0" })).removedItems, 1);
});
