import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archiveTabs, captureSource, domainLabel, forgetResult, isModeAvailable, openArchive, takeLastResult,
} from "../extension/popup/controller.js";
import { createCommandHandler } from "../extension/background/commands.js";
import { ArchiveMode, Command, NAMESPACE, resultKey } from "../extension/shared/messages.js";
import { createStorageArea } from "./helpers/browser.js";

function browser(activeTab) {
  const windows = [{ id: 1, type: "normal", incognito: false }];
  const tabs = [activeTab];
  const sent = [];
  const api = {
    runtime: { id: "test", getURL: (file) => `chrome-extension://test/${file}` },
    storage: { local: createStorageArea(), session: createStorageArea() },
    windows: { get: async (id) => {
      const window = windows.find((item) => item.id === id);
      if (!window) throw new Error("Window not found");
      return window;
    } },
    tabs: {
      query: async () => tabs.filter((tab) => tab.active),
      get: async (id) => {
        const tab = tabs.find((item) => item.id === id);
        if (!tab) throw new Error("Tab not found");
        return tab;
      },
    },
  };
  const handle = createCommandHandler(api);
  const sender = { id: "test", url: api.runtime.getURL("popup/index.html") };
  api.runtime.sendMessage = async (message) => {
    sent.push(message);
    try {
      return { ok: true, data: await handle(message, sender) };
    } catch (error) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
  };
  return { api, tabs, windows, sent };
}

const youtube = { id: 10, windowId: 1, active: true, url: "https://www.youtube.com/watch?v=1", status: "complete" };

test("the popup captures the original window, tab and displayed hostname", async () => {
  const { api } = browser({ ...youtube });
  const source = await captureSource(api);
  assert.deepEqual(source, { windowId: 1, tabId: 10, hostname: "youtube.com" });
  assert(Object.isFrozen(source));
});

test("a private or missing active tab cannot become a source", async () => {
  await assert.rejects(captureSource(browser({ ...youtube, incognito: true }).api), /regular browser window/);
  await assert.rejects(captureSource(browser({ ...youtube, active: false }).api), /regular browser window/);
});

test("current-tab and domain commands are unavailable on a browser page", async () => {
  const source = await captureSource(browser({ ...youtube, url: "brave://settings" }).api);
  assert.equal(source.hostname, null);
  assert.equal(isModeAvailable(source, ArchiveMode.CURRENT), false);
  assert.equal(isModeAvailable(source, ArchiveMode.SAME_DOMAIN), false);
  assert.equal(isModeAvailable(source, ArchiveMode.ALL), true);
  assert.equal(isModeAvailable(source, ArchiveMode.EXCEPT_CURRENT), true);
  assert.equal(isModeAvailable(undefined, ArchiveMode.ALL), false);
  assert.equal(domainLabel(source), "Unavailable on this page");
});

test("the popup shows the normalized hostname the worker will compare", async () => {
  const source = await captureSource(browser({ ...youtube, url: "https://WWW.YouTube.com:443/watch?v=1#t" }).api);
  assert.equal(domainLabel(source), "youtube.com");
  assert.equal(isModeAvailable(source, ArchiveMode.CURRENT), true);
  assert.equal(isModeAvailable(source, ArchiveMode.SAME_DOMAIN), true);
});

test("archive commands carry the captured source, mode and a unique request id", async () => {
  const f = browser({ ...youtube });
  const source = await captureSource(f.api);
  f.tabs[0].url = "brave://settings";
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.CURRENT), /Open the extension menu/);
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.SAME_DOMAIN), /Open the extension menu/);
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /No eligible tabs/);
  assert.equal(f.sent.length, 3);
  for (const message of f.sent) {
    assert.equal(message.namespace, NAMESPACE);
    assert.equal(message.type, Command.ARCHIVE_TABS);
    assert.deepEqual(message.source, { windowId: 1, tabId: 10, hostname: "youtube.com" });
    assert.match(message.requestId, /^[0-9a-f-]{36}$/);
  }
  assert.deepEqual(f.sent.map((message) => message.mode), [ArchiveMode.CURRENT, ArchiveMode.SAME_DOMAIN, ArchiveMode.ALL]);
  assert.notEqual(f.sent[0].requestId, f.sent[1].requestId);
});

test("the worker rejects a source window that closed or became private", async () => {
  const f = browser({ ...youtube });
  const source = await captureSource(f.api);
  f.windows[0].incognito = true;
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /regular browser window/);
  f.windows.length = 0;
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /Open the extension menu/);
  await assert.rejects(openArchive(f.api, source), /Open the extension menu/);
});

test("a malformed captured hostname is rejected", async () => {
  const f = browser({ ...youtube });
  await assert.rejects(archiveTabs(f.api, { windowId: 1, tabId: 10, hostname: 42 }, ArchiveMode.ALL), /Open the extension menu/);
});

test("a broken connection to the worker is reported", async () => {
  const f = browser({ ...youtube });
  f.api.runtime.sendMessage = async () => { throw new Error("Receiving end does not exist"); };
  await assert.rejects(openArchive(f.api, await captureSource(f.api)), /connect/);
});

test("a result for a closed popup is shown once at the next opening; progress stays visible", async () => {
  const { api } = browser({ ...youtube });
  const session = api.storage.session;
  await session.set({ [resultKey(1)]: { requestId: "a", saved: 2, inProgress: true } });
  assert.equal((await takeLastResult(api, 1)).inProgress, true);
  assert.equal(session.data.has(resultKey(1)), true);
  await session.set({ [resultKey(1)]: { requestId: "a", windowId: 1, pending: true } });
  assert.equal((await takeLastResult(api, 1)).pending, true);
  assert.equal(session.data.has(resultKey(1)), true, "a command still saving stays visible");

  await session.set({ [resultKey(1)]: { requestId: "a", saved: 2, closed: 2 } });
  assert.equal((await takeLastResult(api, 1)).closed, 2);
  assert.equal(await takeLastResult(api, 1), null);
  assert.equal(await takeLastResult(api, 2), null);
});

test("a result the open popup already showed is not shown again; a newer one is kept", async () => {
  const { api } = browser({ ...youtube });
  const session = api.storage.session;
  await session.set({ [resultKey(1)]: { requestId: "b", saved: 1 } });
  await forgetResult(api, 1, "a");
  assert.equal(session.data.has(resultKey(1)), true);
  await forgetResult(api, 1, "b");
  assert.equal(session.data.has(resultKey(1)), false);
});

test("an answered archive command leaves no stale result behind", async () => {
  const f = browser({ ...youtube });
  const source = await captureSource(f.api);
  const result = { saved: 3, closed: 3, changed: 0, gone: 0, failed: 0 };
  f.api.runtime.sendMessage = async (message) => {
    await f.api.storage.session.set({ [resultKey(1)]: { ...result, requestId: message.requestId } });
    return { ok: true, data: { ...result, requestId: message.requestId } };
  };
  assert.equal((await archiveTabs(f.api, source, ArchiveMode.EXCEPT_CURRENT)).closed, 3);
  assert.equal(f.api.storage.session.data.has(resultKey(1)), false);

  f.api.runtime.sendMessage = async (message) => {
    await f.api.storage.session.set({ [resultKey(1)]: { requestId: message.requestId, error: { message: "Not enough space" } } });
    return { ok: false, error: { message: "Not enough space" } };
  };
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /Not enough space/);
  assert.equal(f.api.storage.session.data.has(resultKey(1)), false);
});

test("when the worker stops before answering, the stored result is kept for the restarted worker to finish", async () => {
  const f = browser({ ...youtube });
  const source = await captureSource(f.api);
  f.api.runtime.sendMessage = async (message) => {
    await f.api.storage.session.set({ [`result:1`]: { requestId: message.requestId, windowId: 1, inProgress: true } });
    throw new Error("The message port closed before a response was received.");
  };
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /connect/);
  assert.equal((await takeLastResult(f.api, 1)).inProgress, true);
});
