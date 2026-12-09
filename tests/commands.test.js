import assert from "node:assert/strict";
import { test } from "node:test";
import { collectTabs, createCommandHandler, validateSource } from "../extension/background/commands.js";
import { ArchiveMode, Command, NAMESPACE } from "../extension/shared/messages.js";
import { createStorageArea } from "./helpers/browser.js";

function fixture() {
  const changes = [];
  const windows = [{ id: 1, type: "normal", incognito: false }, { id: 2, type: "normal", incognito: false }];
  const tabs = [{ id: 10, windowId: 1, url: "https://www.youtube.com/watch?v=1", status: "complete" }];
  const api = {
    runtime: { id: "test", getURL: (file) => `chrome-extension://test/${file}` },
    storage: { local: createStorageArea(), session: createStorageArea() },
    windows: { get: async (id) => {
      const window = windows.find((item) => item.id === id);
      if (!window) throw new Error("Window not found");
      return window;
    } },
    tabs: {
      get: async (id) => {
        const tab = tabs.find((item) => item.id === id);
        if (!tab) throw new Error("Tab not found");
        return tab;
      },
      query: async ({ windowId }) => tabs.filter((tab) => tab.windowId === windowId),
      create: async (properties) => {
        const tab = { id: 100 + tabs.length, ...properties };
        changes.push({ type: "create", ...tab });
        tabs.push(tab);
        return tab;
      },
      update: async (id, properties) => {
        const tab = tabs.find((item) => item.id === id);
        changes.push({ type: "update", id, ...properties });
        Object.assign(tab, properties);
        return tab;
      },
    },
  };
  const sender = { id: "test", url: api.runtime.getURL("popup/index.html") };
  const source = { windowId: 1, tabId: 10, hostname: "youtube.com" };
  const request = (type = Command.OPEN_ARCHIVE, mode) => ({
    namespace: NAMESPACE, requestId: "request-1", type, source, mode,
  });
  return { api, tabs, windows, changes, sender, source, request, handle: createCommandHandler(api) };
}

test("opening the archive is isolated to the original window and reuses an existing page", async () => {
  const f = fixture();
  f.tabs.push({ id: 20, windowId: 2, url: f.api.runtime.getURL("archive/index.html") });
  const first = await f.handle(f.request(), f.sender);
  await f.handle(f.request(), f.sender);
  assert.equal(first.windowId, 1);
  assert.equal(f.changes.filter((change) => change.type === "create").length, 1);
  assert.equal(f.changes.at(-1).type, "update");
  assert.equal(f.changes.at(-1).id, first.tabId);
  assert(f.changes.every((change) => change.id !== 20));
});

test("simultaneous open requests create only one archive page", async () => {
  const f = fixture();
  await Promise.all([f.handle(f.request(), f.sender), f.handle(f.request(), f.sender)]);
  assert.equal(f.changes.filter((change) => change.type === "create").length, 1);
});

test("a failed archive creation does not block the next attempt", async () => {
  const f = fixture();
  const create = f.api.tabs.create;
  f.api.tabs.create = async () => { throw new Error("Browser unavailable"); };
  await assert.rejects(f.handle(f.request(), f.sender), /Browser unavailable/);
  f.api.tabs.create = create;
  await f.handle(f.request(), f.sender);
  assert.equal(f.changes.length, 1);
});

test("private windows, private senders and foreign senders cannot issue commands", async () => {
  const f = fixture();
  await assert.rejects(f.handle(f.request(), { ...f.sender, id: "other" }), { code: "INVALID_SENDER" });
  await assert.rejects(f.handle(f.request(), { ...f.sender, tab: { incognito: true } }), { code: "UNSUPPORTED_WINDOW" });
  f.windows[0].incognito = true;
  await assert.rejects(f.handle(f.request(), f.sender), { code: "UNSUPPORTED_WINDOW" });
  assert.equal(f.changes.length, 0);
  assert.equal(f.api.storage.local.data.size, 0);
});

test("a closed window is not silently replaced by another window", async () => {
  const f = fixture();
  f.windows.shift();
  await assert.rejects(f.handle(f.request(), f.sender), { code: "SOURCE_CHANGED" });
  assert.equal(f.changes.length, 0);
  assert.equal(f.api.storage.local.data.size, 0);
});

test("a changed domain, pending navigation or moved tab invalidates the source", async () => {
  const f = fixture();
  f.tabs[0].url = "https://github.com/";
  await assert.rejects(validateSource(f.api, f.source, ArchiveMode.SAME_DOMAIN), { code: "SOURCE_CHANGED" });
  f.tabs[0].url = "https://youtube.com/other";
  f.tabs[0].pendingUrl = "https://youtube.com/next";
  await assert.rejects(validateSource(f.api, f.source, ArchiveMode.SAME_DOMAIN), { code: "SOURCE_CHANGED" });
  delete f.tabs[0].pendingUrl;
  await validateSource(f.api, f.source, ArchiveMode.SAME_DOMAIN);
  f.tabs[0].windowId = 2;
  await assert.rejects(validateSource(f.api, f.source, ArchiveMode.EXCEPT_CURRENT), { code: "SOURCE_CHANGED" });
});

test("all-tabs mode does not depend on the original tab still existing", async () => {
  const f = fixture();
  f.tabs.length = 0;
  await validateSource(f.api, f.source, ArchiveMode.ALL);
  await assert.rejects(validateSource(f.api, f.source, ArchiveMode.EXCEPT_CURRENT), { code: "SOURCE_CHANGED" });
});

test("the worker snapshots only the source window and reports an empty selection", async () => {
  const f = fixture();
  f.tabs.push(
    { id: 11, windowId: 1, index: 1, url: "https://github.com/", status: "complete" },
    { id: 12, windowId: 1, index: 2, url: "https://youtube.com/watch?v=2", status: "complete" },
    { id: 20, windowId: 2, index: 0, url: "https://www.youtube.com/watch?v=3", status: "complete" },
  );
  f.tabs[0].index = 0;
  assert.deepEqual((await collectTabs(f.api, f.source, ArchiveMode.SAME_DOMAIN)).map((tab) => tab.id), [10, 12]);
  assert.deepEqual((await collectTabs(f.api, f.source, ArchiveMode.EXCEPT_CURRENT)).map((tab) => tab.id), [11, 12]);

  f.tabs.splice(1, 2);
  await assert.rejects(collectTabs(f.api, f.source, ArchiveMode.EXCEPT_CURRENT), { code: "NO_TABS", message: "No eligible tabs." });
  f.tabs[0].url = "brave://newtab";
  await assert.rejects(f.handle(f.request(Command.ARCHIVE_TABS, ArchiveMode.ALL), f.sender), { code: "NO_TABS" });
  assert.equal(f.changes.length, 0);
  assert.equal(f.api.storage.local.data.size, 0);
});

test("an archive page that is still loading is reused instead of opening a second one", async () => {
  const f = fixture();
  f.tabs.push({ id: 30, windowId: 1, url: "", pendingUrl: f.api.runtime.getURL("archive/index.html") });
  const result = await f.handle(f.request(), f.sender);
  assert.equal(result.tabId, 30);
  assert.deepEqual(f.changes.map(({ type, id }) => ({ type, id })), [{ type: "update", id: 30 }]);
});

test("a wake-up message does nothing and answers", async () => {
  const f = fixture();
  assert.equal(await f.handle({ namespace: NAMESPACE, requestId: "w", type: Command.WAKE }, f.sender), null);
  assert.deepEqual(f.changes, []);
  await assert.rejects(f.handle({ namespace: NAMESPACE, requestId: "u", type: "nope" }, f.sender), { code: "UNKNOWN_COMMAND" });
});

test("auto backup controls accept only archive-page senders and route through the backup controller", async () => {
  const f = fixture();
  const calls = [];
  const handle = createCommandHandler(f.api, { autoBackup: {
    getState: async () => { calls.push("status"); return { enabled: false }; },
    setEnabled: async (enabled) => { calls.push(["configure", enabled]); return { enabled }; },
    saveNow: async () => { calls.push("now"); return { phase: "saving" }; },
  } });
  const archive = { id: "test", url: f.api.runtime.getURL("archive/index.html"), tab: { id: 30, windowId: 1 } };
  for (const type of [Command.AUTO_BACKUP_STATUS, Command.AUTO_BACKUP_CONFIGURE, Command.AUTO_BACKUP_NOW]) {
    await assert.rejects(handle(f.request(type), f.sender), { code: "INVALID_SENDER" });
    await assert.rejects(handle(f.request(type), { ...archive, id: "other" }), { code: "INVALID_SENDER" });
    await assert.rejects(handle(f.request(type), { ...archive, tab: { ...archive.tab, incognito: true } }), { code: "UNSUPPORTED_WINDOW" });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await handle(f.request(Command.AUTO_BACKUP_STATUS), archive), { enabled: false });
  assert.deepEqual(await handle({ ...f.request(Command.AUTO_BACKUP_CONFIGURE), enabled: true }, archive), { enabled: true });
  assert.deepEqual(await handle(f.request(Command.AUTO_BACKUP_NOW), archive), { phase: "saving" });
  assert.deepEqual(calls, ["status", ["configure", true], "now"]);
});
