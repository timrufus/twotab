import assert from "node:assert/strict";
import { test } from "node:test";
import { archiveTabs, captureSource, domainLabel, isModeAvailable, openArchive } from "../extension/popup/controller.js";
import { createCommandHandler } from "../extension/background/commands.js";
import { ArchiveMode, Command, NAMESPACE } from "../extension/shared/messages.js";

function browser(activeTab) {
  const windows = [{ id: 1, type: "normal", incognito: false }];
  const tabs = [activeTab];
  const sent = [];
  const api = {
    runtime: { id: "test", getURL: (file) => `chrome-extension://test/${file}` },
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

test("only the domain command is unavailable on a browser page", async () => {
  const source = await captureSource(browser({ ...youtube, url: "brave://settings" }).api);
  assert.equal(source.hostname, null);
  assert.equal(isModeAvailable(source, ArchiveMode.SAME_DOMAIN), false);
  assert.equal(isModeAvailable(source, ArchiveMode.ALL), true);
  assert.equal(isModeAvailable(source, ArchiveMode.EXCEPT_CURRENT), true);
  assert.equal(isModeAvailable(undefined, ArchiveMode.ALL), false);
  assert.equal(domainLabel(source), "Unavailable on this page");
});

test("the popup shows the normalized hostname the worker will compare", async () => {
  const source = await captureSource(browser({ ...youtube, url: "https://WWW.YouTube.com:443/watch?v=1#t" }).api);
  assert.equal(domainLabel(source), "youtube.com");
  assert.equal(isModeAvailable(source, ArchiveMode.SAME_DOMAIN), true);
});

test("archive commands carry the captured source, mode and a unique request id", async () => {
  const f = browser({ ...youtube });
  const source = await captureSource(f.api);
  f.tabs[0].url = "https://github.com/";
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.SAME_DOMAIN), /Open the extension menu/);
  await assert.rejects(archiveTabs(f.api, source, ArchiveMode.ALL), /is not available yet/);
  assert.equal(f.sent.length, 2);
  for (const message of f.sent) {
    assert.equal(message.namespace, NAMESPACE);
    assert.equal(message.type, Command.ARCHIVE_TABS);
    assert.deepEqual(message.source, { windowId: 1, tabId: 10, hostname: "youtube.com" });
    assert.match(message.requestId, /^[0-9a-f-]{36}$/);
  }
  assert.deepEqual(f.sent.map((message) => message.mode), [ArchiveMode.SAME_DOMAIN, ArchiveMode.ALL]);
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
