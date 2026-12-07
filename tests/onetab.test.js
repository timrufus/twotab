import assert from "node:assert/strict";
import { test } from "node:test";
import { SkipReason, parseOneTab } from "../extension/shared/onetab.js";
import { createCommandHandler } from "../extension/background/commands.js";
import { SORT_ORDER_FLOOR_KEY } from "../extension/background/archive-store.js";
import { collectionKey, readArchive } from "../extension/shared/archive-format.js";
import { Command, NAMESPACE, resultKey } from "../extension/shared/messages.js";
import { attachImportForm, describePreview, formatImportResult } from "../extension/archive/onetab-form.js";
import { createBrowser, deferred } from "./helpers/browser.js";
import { createDocument } from "./helpers/dom.js";

const ARCHIVE_URL = "chrome-extension://test/archive/index.html";
const urls = (collection) => collection.map((link) => link.url);

// ---------- parser ----------

test("two collections separated by a blank line, titles split at the first separator only", () => {
  const { collections, linkCount, skipped } = parseOneTab([
    "https://a.example/ | A",
    "https://b.example/ | B | with | pipes",
    "",
    "https://c.example/",
  ].join("\n"));
  assert.equal(linkCount, 3);
  assert.deepEqual(skipped, []);
  assert.deepEqual(collections, [
    [
      { url: "https://a.example/", title: "A", pinned: false },
      { url: "https://b.example/", title: "B | with | pipes", pinned: false },
    ],
    [{ url: "https://c.example/", title: "https://c.example/", pinned: false }],
  ]);
});

test("empty input and whitespace-only input produce nothing", () => {
  for (const text of ["", "   ", "\n\n \t\n", "﻿"]) {
    assert.deepEqual(parseOneTab(text), { collections: [], linkCount: 0, skipped: [] });
  }
});

test("several blank or whitespace lines do not create empty collections", () => {
  const { collections } = parseOneTab("\n\nhttps://a.example/\n\n  \n\t\nhttps://b.example/\n\n\n");
  assert.deepEqual(collections.map(urls), [["https://a.example/"], ["https://b.example/"]]);
});

test("CRLF line endings and a leading BOM are supported", () => {
  const { collections, skipped } = parseOneTab("﻿https://a.example/ | A\r\nhttps://b.example/ | B\r\n\r\nhttps://c.example/ | C\r\n");
  assert.deepEqual(skipped, []);
  assert.deepEqual(collections.map(urls), [["https://a.example/", "https://b.example/"], ["https://c.example/"]]);
  assert.equal(collections[0][1].title, "B");
});

test("wrong scheme and invalid lines are skipped with line numbers, the rest of their collection is kept", () => {
  const { collections, skipped, linkCount } = parseOneTab([
    "https://a.example/ | A",
    "ftp://files.example/x | FTP",
    "javascript:alert(1) | JS",
    "example.com | no scheme",
    "chrome://extensions | Chrome",
    "https:example.com | missing slashes",
    "http:// | no host",
    "https://ok.example/ | OK",
    "",
    "file:///etc/passwd",
    "not a url at all",
  ].join("\n"));
  assert.deepEqual(collections.map(urls), [["https://a.example/", "https://ok.example/"]],
    "a collection with no valid links is not imported");
  assert.equal(linkCount, 2);
  assert.deepEqual(skipped.map(({ line, reason }) => [line, reason]), [
    [2, SkipReason.UNSUPPORTED_SCHEME],
    [3, SkipReason.UNSUPPORTED_SCHEME],
    [4, SkipReason.INVALID_URL],
    [5, SkipReason.UNSUPPORTED_SCHEME],
    [6, SkipReason.INVALID_URL],
    [7, SkipReason.INVALID_URL],
    [10, SkipReason.UNSUPPORTED_SCHEME],
    [11, SkipReason.INVALID_URL],
  ]);
  assert.equal(skipped[0].text, "ftp://files.example/x | FTP");
});

test("full URLs with query and fragment and repeated URLs are kept as written", () => {
  const url = "https://Example.com/path?a=1&b=%20x#frag|ment";
  const { collections } = parseOneTab(`${url} | T\n${url} | T\nhttps://a.example/ |`);
  assert.deepEqual(urls(collections[0]), [url, url, "https://a.example/"]);
  assert.equal(collections[0][2].title, "https://a.example/", "empty title falls back to the URL");
});

test("blank title after the separator uses the URL", () => {
  const { collections } = parseOneTab("https://a.example/ |    ");
  assert.equal(collections[0][0].title, "https://a.example/");
});

// ---------- worker ----------

async function setup({ existing = [] } = {}) {
  const browser = createBrowser({
    windows: [1],
    tabs: [{ id: 1, windowId: 1, url: ARCHIVE_URL, active: true }],
  });
  for (const entry of existing) await browser.api.storage.local.set({ [collectionKey(entry.id)]: entry });
  const sender = { id: "test", url: ARCHIVE_URL, tab: { id: 1, windowId: 1, incognito: false } };
  let handler = createCommandHandler(browser.api);
  let counter = 0;
  const send = (type, fields, { requestId = `r-${++counter}` } = {}) =>
    handler({ namespace: NAMESPACE, requestId, type, ...fields }, sender);
  return {
    ...browser,
    send,
    importText: (text, options) => send(Command.IMPORT_ONETAB, { text }, options),
    restart: () => { handler = createCommandHandler(browser.api); },
    stored: () => readArchive(Object.fromEntries(browser.api.storage.local.data)).collections,
  };
}

const OLD = {
  schemaVersion: 1, id: "old", createdAt: 1, sortOrder: 5,
  items: [{ id: "old:0", title: "Old", url: "https://old.example/", pinned: false }],
};

const TWO = "https://a.example/ | A\nhttps://a.example/ | A\n\nhttps://b.example/?q=1#x | B\n";

test("import adds collections above existing ones in source order, closes and opens nothing", async () => {
  const env = await setup({ existing: [OLD] });
  const before = Date.now();
  const result = await env.importText(TWO);
  assert.deepEqual(result, { requestId: "r-1", total: 2, added: 2, complete: true, links: 3 });

  const stored = env.stored();
  assert.deepEqual(stored.map((c) => c.items.map((i) => i.url)),
    [["https://a.example/", "https://a.example/"], ["https://b.example/?q=1#x"], ["https://old.example/"]]);
  assert.equal(stored[0].createdAt, stored[1].createdAt, "both use the import time");
  assert(stored[0].createdAt >= before);
  assert(stored[0].sortOrder > stored[1].sortOrder && stored[1].sortOrder > OLD.sortOrder);
  assert(stored[0].items.every((i) => i.pinned === false));
  assert.deepEqual(env.state.changes, [], "no tabs opened or closed");

  // A later send command still lands above the imported batch.
  const next = (await env.importText("https://c.example/")).total;
  assert.equal(next, 1);
  assert.equal(env.stored()[0].items[0].url, "https://c.example/");
});

test("equal dates keep the batch order through sortOrder", async () => {
  const env = await setup();
  const text = Array.from({ length: 12 }, (_, i) => `https://s${i}.example/`).join("\n\n");
  await env.importText(text);
  assert.deepEqual(env.stored().map((c) => c.items[0].url), Array.from({ length: 12 }, (_, i) => `https://s${i}.example/`));
});

test("empty text, nothing valid, or a non-string are rejected without writing", async () => {
  const env = await setup();
  await assert.rejects(env.importText(""), { code: "NOTHING_TO_IMPORT" });
  await assert.rejects(env.importText("ftp://a.example/\nexample.com"), { code: "NOTHING_TO_IMPORT" });
  await assert.rejects(env.send(Command.IMPORT_ONETAB, { text: 5 }), { code: "INVALID_REQUEST" });
  assert.equal(env.stored().length, 0);
});

test("import is accepted only from an archive page", async () => {
  const env = await setup();
  const popup = { id: "test", url: "chrome-extension://test/popup/index.html" };
  const handler = createCommandHandler(env.api);
  await assert.rejects(handler({ namespace: NAMESPACE, requestId: "x", type: Command.IMPORT_ONETAB, text: TWO }, popup),
    { code: "INVALID_SENDER" });
});

test("partial write failure reports the actual count; retry with the same request finishes without duplicates or reordering", async () => {
  const env = await setup({ existing: [OLD] });
  const text = "https://1.example/\n\nhttps://2.example/\n\nhttps://3.example/";
  let writes = 0;
  env.api.storage.local.beforeSet = (items) => {
    if (Object.keys(items).some((key) => key.startsWith("collection:")) && ++writes === 2) {
      throw new Error("QUOTA_BYTES quota exceeded");
    }
  };
  const first = await env.importText(text, { requestId: "imp" });
  assert.equal(first.complete, false);
  assert.equal(first.added, 1);
  assert.equal(first.total, 3);
  assert.equal(first.error.code, "STORAGE_FULL");
  assert.match(formatImportResult(first), /Added collections: 1 of 3/);
  assert.deepEqual(env.stored().map((c) => c.items[0].url), ["https://1.example/", "https://old.example/"]);
  const firstStored = env.stored()[0];

  // Meanwhile another collection is saved; the reserved range keeps the batch below it but intact.
  env.api.storage.local.beforeSet = null;
  await env.importText("https://new.example/", { requestId: "other" });

  await assert.rejects(env.importText("https://changed.example/", { requestId: "imp" }), { code: "IMPORT_CHANGED" });
  const second = await env.importText(text, { requestId: "imp" });
  assert.deepEqual(second, { requestId: "imp", total: 3, added: 3, complete: true, links: 3 });
  const order = env.stored().map((c) => c.items[0].url);
  assert.deepEqual(order, ["https://new.example/", "https://1.example/", "https://2.example/", "https://3.example/", "https://old.example/"]);
  assert.deepEqual(env.stored()[1], firstStored, "already written collection is not rewritten");

  // Repeated delivery after completion changes nothing.
  assert.deepEqual(await env.importText(text, { requestId: "imp" }), second);
  assert.equal(env.stored().length, 5);
});

test("a failure before the plan is stored writes nothing", async () => {
  const env = await setup();
  env.api.storage.session.beforeSet = () => { throw new Error("session unavailable"); };
  await assert.rejects(env.importText(TWO), { code: "IMPORT_FAILED" });
  assert.equal(env.stored().length, 0);
});

test("repeated delivery while running joins the same import", async () => {
  const env = await setup();
  const gate = deferred();
  env.api.storage.local.beforeSet = (items) => (SORT_ORDER_FLOOR_KEY in items ? gate.promise : undefined);
  const a = env.importText(TWO, { requestId: "same" });
  const b = env.importText(TWO, { requestId: "same" });
  gate.resolve();
  assert.deepEqual(await a, await b);
  assert.equal(env.stored().length, 2);
});

test("after a worker restart the import is not continued automatically; the same request resumes by checking stored keys", async () => {
  const env = await setup();
  const text = "https://1.example/\n\nhttps://2.example/\n\nhttps://3.example/";
  let writes = 0;
  const stall = deferred();
  env.api.storage.local.beforeSet = (items) => {
    if (Object.keys(items).some((key) => key.startsWith("collection:")) && ++writes === 2) return stall.promise;
  };
  env.importText(text, { requestId: "imp" }).catch(() => {}); // the old worker never finishes
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(env.stored().length, 1);

  // The old worker is gone; its pending write never completes.
  env.api.storage.local.beforeSet = null;
  env.restart();
  // Initialise the new worker's recovery through an unrelated command.
  await env.importText("https://x.example/", { requestId: "warm-up" });
  const record = env.api.storage.session.data.get("import:imp");
  assert.equal(record.status, "interrupted");
  assert.equal(env.stored().length, 2, "nothing written automatically after restart");

  const resumed = await env.importText(text, { requestId: "imp" });
  assert.equal(resumed.complete, true);
  assert.equal(resumed.added, 3);
  const urlsInOrder = env.stored().map((c) => c.items[0].url);
  assert.deepEqual(urlsInOrder, ["https://x.example/", "https://1.example/", "https://2.example/", "https://3.example/"]);
});

test("a new separate import of the same text creates duplicates, as the form says", async () => {
  const env = await setup();
  await env.importText(TWO);
  await env.importText(TWO);
  assert.equal(env.stored().length, 4);
});

// ---------- form ----------

function fakeForm(send) {
  const doc = createDocument();
  const elements = Object.fromEntries(["textarea", "preview", "skipped", "confirm", "retry", "result"]
    .map((name) => [name, doc.createElement(name === "textarea" ? "textarea" : "div")]));
  elements.textarea.value = "";
  elements.retry.hidden = true;
  let id = 0;
  const state = attachImportForm(doc, elements, { send, newId: () => `id-${++id}` });
  const type = (text) => { elements.textarea.value = text; elements.textarea.dispatch("input"); };
  return { elements, state, type };
}

test("preview shows counts and skipped lines with reasons before confirmation", () => {
  const view = describePreview("https://a.example/\nftp://x\n\nhttps://b.example/");
  assert.equal(view.summary, "Recognized links: 2, collections: 2. Skipped lines: 1.");
  assert.deepEqual(view.skippedLines, ["Line 2: only http:// and https:// URLs are supported — ftp://x"]);
  assert.equal(view.canImport, true);
  assert.equal(describePreview("").canImport, false);
  assert.equal(describePreview("bad").canImport, false);
});

test("form sends nothing until confirmed and retries with the same requestId", async () => {
  const calls = [];
  const replies = [
    { requestId: "id-1", total: 2, added: 1, links: 2, complete: false, error: { message: "Not enough space." } },
    { requestId: "id-1", total: 2, added: 2, links: 2, complete: true },
  ];
  const { elements, type } = fakeForm(async (text, requestId) => {
    calls.push([text, requestId]);
    return replies.shift();
  });
  assert.equal(elements.confirm.disabled, true);
  type("https://a.example/\n\nhttps://b.example/\nnope");
  assert.equal(calls.length, 0);
  assert.equal(elements.confirm.disabled, false);
  assert.equal(elements.skipped.children.length, 1);

  elements.confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.result.dataset.kind, "error");
  assert.match(elements.result.textContent, /Added collections: 1 of 2/);
  assert.equal(elements.retry.hidden, false);
  assert.equal(elements.confirm.disabled, true, "a new import of the same text would duplicate what was written");
  elements.confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);

  elements.retry.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map(([, id]) => id), ["id-1", "id-1"]);
  assert.equal(elements.result.textContent, "Imported collections: 2, links: 2.");
  assert.equal(elements.textarea.value, "");
  assert.equal(elements.retry.hidden, true);
});

test("editing the text after a failure starts a new import", async () => {
  const calls = [];
  const { elements, type } = fakeForm(async (text, requestId) => {
    calls.push(requestId);
    throw new Error("Could not connect to the extension.");
  });
  type("https://a.example/");
  elements.confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.result.textContent, "Could not connect to the extension.");
  assert.equal(elements.retry.hidden, false);
  assert.equal(elements.confirm.disabled, true);
  type("https://b.example/");
  assert.equal(elements.retry.hidden, true);
  assert.equal(elements.confirm.disabled, false);
  elements.confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["id-1", "id-2"]);
});

// Leaves a partial OneTab import with requestId "old-imp": its plan stays in storage.session.
async function leavePartialImport(env) {
  let writes = 0;
  env.api.storage.local.beforeSet = (items) => {
    if (Object.keys(items).some((key) => key.startsWith("collection:")) && ++writes === 2) {
      throw new Error("QUOTA_BYTES quota exceeded");
    }
  };
  const partial = await env.importText("https://1.example/\n\nhttps://2.example/", { requestId: "old-imp" });
  assert.equal(partial.complete, false);
  env.api.storage.local.beforeSet = null;
}

// storage.session refuses new data while any unfinished import plan is still there.
function fillSessionWhilePlansRemain(env) {
  env.api.storage.session.beforeSet = (items) => {
    const hasPlan = [...env.api.storage.session.data.values()].some((record) => Array.isArray(record?.planned)
      && (record.status === "partial" || record.status === "interrupted"));
    const growing = Object.values(items).some((record) => record?.status !== "expired");
    if (hasPlan && growing) throw new Error("QUOTA_BYTES quota exceeded");
  };
}

test("full session storage releases plans of unfinished imports; their retry is refused instead of duplicating", async () => {
  const env = await setup();
  await leavePartialImport(env);
  fillSessionWhilePlansRemain(env);

  const fresh = await env.importText("https://new.example/", { requestId: "new-imp" });
  assert.equal(fresh.complete, true);
  assert.deepEqual(env.api.storage.session.data.get("import:old-imp"), { requestId: "old-imp", kind: "onetab", status: "expired" });

  await assert.rejects(env.importText("https://1.example/\n\nhttps://2.example/", { requestId: "old-imp" }),
    { code: "IMPORT_EXPIRED" });
  assert.deepEqual(env.stored().map((c) => c.items[0].url).sort(), ["https://1.example/", "https://new.example/"]);
});

test("a plan that does not fit even after releasing old plans is reported as too large", async () => {
  const env = await setup();
  env.api.storage.session.beforeSet = () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  await assert.rejects(env.importText(TWO), { code: "IMPORT_TOO_LARGE", message: /too large/ });
  assert.equal(env.stored().length, 0);
});

test("text larger than the import limit is rejected with a size message", async () => {
  const env = await setup();
  await assert.rejects(env.importText("x".repeat(32 * 1024 * 1024 + 1)), { code: "IMPORT_TOO_LARGE", message: /32 MB/ });
});

test("leftover import plans do not block sending tabs", async () => {
  const env = await setup();
  env.state.tabs.push({ id: 5, windowId: 1, url: "https://keep.example/", status: "complete", active: false, pinned: false, title: "" });
  await leavePartialImport(env);
  fillSessionWhilePlansRemain(env);
  const popup = { id: "test", url: env.api.runtime.getURL("popup/index.html") };
  const handler = createCommandHandler(env.api);
  const result = await handler({
    namespace: NAMESPACE, requestId: "send", type: Command.ARCHIVE_TABS,
    source: { windowId: 1, tabId: 1, hostname: null }, mode: "all",
  }, popup);
  assert.equal(result.saved, 1);
  assert.equal(env.api.storage.session.data.get("import:old-imp").status, "expired");
});

test("a plan larger than the whole session storage is refused without releasing other unfinished imports", async () => {
  const env = await setup();
  await leavePartialImport(env);
  env.api.storage.session.QUOTA_BYTES = 2000;
  const big = Array.from({ length: 100 }, (_, index) => `https://big.example/${index}`).join("\n\n");
  await assert.rejects(env.importText(big), { code: "IMPORT_TOO_LARGE", message: /too large/ });
  assert.equal(env.api.storage.session.data.get("import:old-imp").status, "partial");
});

test("a plan larger than half of the session storage is refused, leaving room for other commands", async () => {
  const env = await setup();
  const big = Array.from({ length: 100 }, (_, index) => `https://big.example/${index}`).join("\n\n");
  const probe = await setup();
  let planSize = 0;
  probe.api.storage.session.beforeSet = (items) => {
    for (const [key, value] of Object.entries(items)) {
      if (value?.status === "importing") planSize = Math.max(planSize, key.length + JSON.stringify(value).length);
    }
  };
  await probe.importText(big);
  env.api.storage.session.QUOTA_BYTES = planSize + 1000;
  await assert.rejects(env.importText(big), { code: "IMPORT_TOO_LARGE" });
});

test("a full session storage while closing tabs releases leftover import plans so the result becomes final", async () => {
  const env = await setup();
  env.state.tabs.push({ id: 5, windowId: 1, url: "https://keep.example/", status: "complete", active: false, pinned: false, title: "" });
  const handler = createCommandHandler(env.api);
  const popup = { id: "test", url: env.api.runtime.getURL("popup/index.html") };
  // An import that is left partial after the command has started fills the storage.
  const realSet = env.api.storage.session.set.bind(env.api.storage.session);
  let leftPlan = false;
  env.api.storage.session.set = async (items) => {
    const closing = Object.values(items).some((record) => record?.status === "closing");
    if (closing && !leftPlan) {
      leftPlan = true;
      await realSet(items);
      await leavePartialImport(env);
      fillSessionWhilePlansRemain(env);
      return;
    }
    return realSet(items);
  };
  const result = await handler({
    namespace: NAMESPACE, requestId: "send", type: Command.ARCHIVE_TABS,
    source: { windowId: 1, tabId: 1, hostname: null }, mode: "all",
  }, popup);
  assert.equal(result.saved, 1);
  const stored = env.api.storage.session.data.get(resultKey(1));
  assert.equal(stored.requestId, "send");
  assert.equal(stored.inProgress, undefined);
  assert.equal(env.api.storage.session.data.get("import:old-imp").status, "expired");
});
