import assert from "node:assert/strict";
import { test } from "node:test";
import { collectionKey, readArchive, validateCollection } from "../extension/shared/archive-format.js";
import { countLabel, displayTitle, renderArchive } from "../extension/archive/view.js";
import { deleteEntry, formatUsage, importBackup, importOneTab, loadArchive, restore, watchArchive } from "../extension/archive/controller.js";
import { Command, NAMESPACE } from "../extension/shared/messages.js";
import { formatRestoreResult, plural } from "../extension/shared/results.js";
import { createStorageArea } from "./helpers/browser.js";
import { createDocument } from "./helpers/dom.js";

const item = (id, url, title = "", pinned = false) => ({ id, url, title, pinned });
const collection = (id, sortOrder, items, createdAt = 1_700_000_000_000) => ({
  schemaVersion: 1, id, createdAt, sortOrder, items,
});

test("collections are shown newest sortOrder first, items keep their stored order", () => {
  const a = collection("a", 1, [item("a:0", "https://b.example/"), item("a:1", "https://a.example/")], 3);
  const b = collection("b", 3, [item("b:0", "https://c.example/")], 1);
  const c = collection("c", 2, [item("c:0", "https://d.example/")], 2);
  const { collections, invalidKeys } = readArchive({
    [collectionKey("a")]: a, [collectionKey("b")]: b, [collectionKey("c")]: c, "other:key": { x: 1 },
  });
  assert.deepEqual(collections.map((entry) => entry.id), ["b", "c", "a"]);
  assert.deepEqual(collections[2].items.map((entry) => entry.url), ["https://b.example/", "https://a.example/"]);
  assert.deepEqual(invalidKeys, []);
});

test("equal sortOrder falls back to date, then ID", () => {
  const { collections } = readArchive({
    [collectionKey("x")]: collection("x", 5, [item("x:0", "https://x.example/")], 1),
    [collectionKey("y")]: collection("y", 5, [item("y:0", "https://y.example/")], 2),
    [collectionKey("z")]: collection("z", 5, [item("z:0", "https://z.example/")], 2),
  });
  assert.deepEqual(collections.map((entry) => entry.id), ["y", "z", "x"]);
});

test("damaged or unknown-version records are reported, not dropped from storage, and good ones remain", async () => {
  const good = collection("good", 1, [item("good:0", "https://ok.example/")]);
  const broken = {
    [collectionKey("v2")]: { ...collection("v2", 2, [item("v2:0", "https://a.example/")]), schemaVersion: 2 },
    [collectionKey("bad-url")]: collection("bad-url", 3, [item("b:0", "javascript:alert(1)")]),
    [collectionKey("no-items")]: collection("no-items", 4, []),
    [collectionKey("wrong-key")]: collection("other", 5, [item("o:0", "https://a.example/")]),
    [collectionKey("dup")]: collection("dup", 6, [item("d", "https://a.example/"), item("d", "https://b.example/")]),
    [collectionKey("junk")]: "not an object",
  };
  const local = createStorageArea();
  await local.set({ [collectionKey("good")]: good, ...broken });
  const { collections, invalidKeys } = await loadArchive({ storage: { local } });
  assert.deepEqual(collections.map((entry) => entry.id), ["good"]);
  assert.equal(invalidKeys.length, 6);
  assert.equal(local.data.size, 7, "nothing is deleted when reading");
  assert.equal(validateCollection(good, collectionKey("good")), good);
});

function render(state) {
  const doc = createDocument();
  const container = doc.createElement("div");
  const calls = [];
  const handlers = Object.fromEntries(["openItem", "openCollection", "deleteItem", "deleteCollection"]
    .map((name) => [name, (...args) => calls.push([name, ...args.map((arg) => arg.id)])]));
  renderArchive(doc, container, { invalidCount: 0, readError: false, opening: new Set(), results: new Map(), ...state }, handlers);
  return { container, calls };
}

test("titles are rendered as text; an empty title shows the URL; each link shows its domain", () => {
  const entry = collection("c", 1, [
    item("c:0", "https://www.example.com/a?x=1#y", "<img src=x onerror=alert(1)> & <b>bold</b>"),
    item("c:1", "https://news.example.org/", "   "),
    item("c:2", "https://pinned.example/", "Pinned", true),
  ]);
  const { container } = render({ collections: [entry] });

  const titles = container.byClass("link-title");
  assert.deepEqual(titles.map((node) => node.textContent), [
    "<img src=x onerror=alert(1)> & <b>bold</b>", "https://news.example.org/", "Pinned",
  ]);
  assert.equal(titles.every((node) => node.children.length === 0), true, "no markup nodes are created from titles");
  assert.equal(titles[0].getAttribute("href"), "https://www.example.com/a?x=1#y");
  assert.deepEqual(container.byClass("link-domain").map((node) => node.textContent),
    ["example.com", "news.example.org", "pinned.example"]);
  assert.equal(container.byClass("pin").length, 1);
  assert.equal(container.byClass("collection-count")[0].textContent, "3 tabs");
  assert.match(container.byClass("collection-date")[0].textContent, /2023/);
});

test("an empty archive shows the empty state; unreadable records show an error next to good collections", () => {
  assert.equal(render({ collections: [] }).container.byClass("empty-state").length, 1);

  const { container } = render({
    collections: [collection("c", 1, [item("c:0", "https://a.example/")])], invalidCount: 2,
  });
  assert.equal(container.byClass("empty-state").length, 0);
  assert.equal(container.byClass("collection").length, 1);
  assert.match(container.byClass("read-error")[0].textContent, /2 archive records.*not been deleted/);
});

test("site icons use the extension favicon resource with the complete encoded page URL", () => {
  const pageUrl = 'https://www.example.com/a?query=a%26b&title="Hello"#section';
  const entry = collection("c", 1, [item("c:0", pageUrl, "Example")]);
  const { container } = render({ collections: [entry] });
  const [image] = container.byClass("site-favicon");
  const src = new URL(image.getAttribute("src"), "chrome-extension://twotab/archive/index.html");
  assert.equal(src.protocol, "chrome-extension:");
  assert.equal(src.hostname, "twotab");
  assert.equal(src.pathname, "/_favicon/");
  assert.equal(src.searchParams.get("pageUrl"), pageUrl);
  assert.equal(src.searchParams.get("size"), "32");
  assert.deepEqual([...src.searchParams.keys()], ["pageUrl", "size"]);
  assert.equal(image.getAttribute("loading"), "lazy");
  assert.equal(image.getAttribute("alt"), "");
  assert.equal(container.byClass("link-symbol")[0].getAttribute("aria-hidden"), "true");
});

test("site icons keep a fallback while loading and after failure without disrupting archive actions", () => {
  const entry = collection("c", 1, [item("c:0", "https://a.example/", "A"), item("c:1", "https://b.example/", "B")]);
  const { container, calls } = render({ collections: [entry] });
  const [loaded, failed] = container.byClass("site-favicon");
  const symbols = container.byClass("link-symbol");
  assert.equal(symbols.every((symbol) => symbol.dataset.favicon === "loading"), true);
  loaded.dispatch("load");
  failed.dispatch("error");
  assert.equal(symbols[0].dataset.favicon, "loaded");
  assert.equal(symbols[1].dataset.favicon, "error");
  assert.equal(failed.hidden, true, "a failed image never shows the browser's broken-image marker");
  assert.equal(symbols[1].byClass("icon-globe").length, 1);
  assert.equal(container.byClass("link-title")[1].textContent, "B");
  container.byClass("link-title")[1].click();
  assert.deepEqual(calls, [["openItem", "c", "c:1"]]);
});

test("buttons and plain link clicks call handlers; modified clicks keep the browser default", () => {
  const entry = collection("c", 1, [item("c:0", "https://a.example/", "A"), item("c:1", "https://b.example/", "B")]);
  const { container, calls } = render({ collections: [entry] });
  const [link] = container.byClass("link-title");
  assert.equal(link.click().defaultPrevented, true);
  assert.equal(link.click({ metaKey: true }).defaultPrevented, false);
  assert.equal(link.click({ button: 1 }).defaultPrevented, false);
  assert.equal(container.byClass("remove")[1].getAttribute("aria-label"), "Remove “B”");
  assert.match(container.byClass("remove-all")[0].getAttribute("aria-label"), /^Delete collection \(2 tabs, /);
  assert.equal(container.byClass("remove")[1].children[0].getAttribute("aria-hidden"), "true");
  container.byClass("open-all")[0].click();
  container.byClass("remove")[1].click();
  container.byClass("remove-all")[0].click();
  assert.deepEqual(calls, [
    ["openItem", "c", "c:0"], ["openCollection", "c"], ["deleteItem", "c", "c:1"], ["deleteCollection", "c"],
  ]);
});

test("a collection being opened has its button disabled; its result and failed links are listed", () => {
  const entry = collection("c", 1, [item("c:0", "https://a.example/")]);
  const busy = render({ collections: [entry], opening: new Set(["c"]) }).container;
  assert.equal(busy.byClass("open-all")[0].disabled, true);

  const result = { opened: 1, total: 3, notOpened: [{ title: "", url: "https://x.example/" }, { title: "", url: "https://y.example/" }] };
  const done = render({ collections: [entry], results: new Map([["c", result]]) }).container;
  assert.equal(done.byClass("open-all")[0].disabled, false);
  assert.equal(done.byClass("status")[0].textContent, "Opened 1 of 3. Not opened: 2.");
  assert.equal(done.byClass("status")[0].dataset.kind, "error");
  assert.deepEqual(done.byClass("not-opened")[0].children.map((node) => node.textContent),
    ["https://x.example/", "https://y.example/"]);
});

test("the page reloads only when collections change, from any window", async () => {
  const local = createStorageArea();
  let calls = 0;
  const stop = watchArchive({ storage: { local } }, () => calls++);
  await local.set({ "something:else": 1 });
  assert.equal(calls, 0);
  await local.set({ [collectionKey("x")]: {} });
  await local.remove(collectionKey("x"));
  assert.equal(calls, 2);
  stop();
  await local.set({ [collectionKey("y")]: {} });
  assert.equal(calls, 2);
});

test("archive page requests carry only IDs and report worker errors", async () => {
  const sent = [];
  const api = {
    runtime: {
      sendMessage: async (message) => {
        sent.push(message);
        return message.type === Command.DELETE ? { ok: true, data: {} } : { ok: false, error: { message: "Unavailable" } };
      },
    },
  };
  await deleteEntry(api, "c", "c:1");
  await deleteEntry(api, "c");
  await assert.rejects(restore(api, "c"), /Unavailable/);
  assert.deepEqual(sent.map(({ namespace, type, collectionId, itemId }) => ({ namespace, type, collectionId, itemId })), [
    { namespace: NAMESPACE, type: Command.DELETE, collectionId: "c", itemId: "c:1" },
    { namespace: NAMESPACE, type: Command.DELETE, collectionId: "c", itemId: undefined },
    { namespace: NAMESPACE, type: Command.RESTORE, collectionId: "c", itemId: undefined },
  ]);
  assert.equal("itemId" in sent[1], false);
  assert.equal(new Set(sent.map((message) => message.requestId)).size, 3);
});

test("labels and result texts", () => {
  assert.deepEqual([0, 1, 2, 5, 11, 21, 22, 112].map((n) => plural(n, ["tab", "tabs"])), ["tabs", "tab", "tabs", "tabs", "tabs", "tabs", "tabs", "tabs"]);
  assert.equal(countLabel(1), "1 tab");
  assert.equal(displayTitle({ title: "", url: "https://a/" }), "https://a/");
  assert.equal(formatUsage({ used: 1024 * 1024, quota: 10 * 1024 * 1024 }), "Used 1 of 10 MB");
  assert.equal(formatRestoreResult({ opened: 2, total: 2, notOpened: [] }), "Opened 2 of 2.");
  assert.match(formatRestoreResult({ opened: 1, total: 3, notOpened: [{}, {}], windowGone: true }), /The archive window was closed/);
  assert.match(formatRestoreResult({ interrupted: true }), /interrupted/);
});

test("imports send the text with the caller's requestId, so a retry resumes the same batch", async () => {
  const sent = [];
  const api = { runtime: { sendMessage: async (message) => { sent.push(message); return { ok: true, data: {} }; } } };
  await importOneTab(api, "https://a.example/", "id-x");
  await importOneTab(api, "https://a.example/", "id-x");
  await importBackup(api, "{}", "id-y");
  assert.deepEqual(sent.map(({ namespace, type, text, requestId }) => ({ namespace, type, text, requestId })), [
    { namespace: NAMESPACE, type: Command.IMPORT_ONETAB, text: "https://a.example/", requestId: "id-x" },
    { namespace: NAMESPACE, type: Command.IMPORT_ONETAB, text: "https://a.example/", requestId: "id-x" },
    { namespace: NAMESPACE, type: Command.IMPORT_BACKUP, text: "{}", requestId: "id-y" },
  ]);
});

test("loading the archive page never writes to storage, even with damaged records", async () => {
  const local = createStorageArea();
  await local.set({ [collectionKey("a")]: collection("a", 1, [item("a:0", "https://a.example/")]), [collectionKey("bad")]: { id: "bad" } });
  const writes = [];
  local.onChanged.addListener((changes) => writes.push(changes));
  const result = await loadArchive({ storage: { local } });
  await loadArchive({ storage: { local } });
  assert.deepEqual(result.invalidKeys, [collectionKey("bad")]);
  assert.equal(result.collections.length, 1);
  assert.deepEqual(writes, []);
});
