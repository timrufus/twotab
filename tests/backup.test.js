import assert from "node:assert/strict";
import { test } from "node:test";
import { BackupProblem, buildBackup, classifyBackup, parseBackup } from "../extension/shared/backup.js";
import { createCommandHandler } from "../extension/background/commands.js";
import { collectionKey, readArchive } from "../extension/shared/archive-format.js";
import { Command, NAMESPACE } from "../extension/shared/messages.js";
import {
  attachBackupForm, attachExport, describeBackup, formatBackupResult, formatExportResult,
} from "../extension/archive/backup-form.js";
import { createBrowser } from "./helpers/browser.js";
import { createDocument } from "./helpers/dom.js";

const ARCHIVE_URL = "chrome-extension://test/archive/index.html";

const item = (id, url, extra = {}) => ({ id, title: `T ${url}`, url, pinned: false, ...extra });
const stored = (id, sortOrder, items, createdAt = 1000 + sortOrder) => ({ schemaVersion: 1, id, createdAt, sortOrder, items });

const A = stored("a", 3, [
  item("a:0", "https://x.example/?q=1#frag", { pinned: true }),
  item("a:1", "https://dup.example/"),
  item("a:2", "https://dup.example/", { title: "" }),
], 111);
const B = stored("b", 2, [item("b:0", "https://b.example/")], 111);
const C = stored("c", 1, [item("c:0", "https://c.example/")], 50);

async function setup({ existing = [], raw = {} } = {}) {
  const browser = createBrowser({ windows: [1], tabs: [{ id: 1, windowId: 1, url: ARCHIVE_URL, active: true }] });
  for (const entry of existing) await browser.api.storage.local.set({ [collectionKey(entry.id)]: entry });
  if (Object.keys(raw).length) await browser.api.storage.local.set(raw);
  const sender = { id: "test", url: ARCHIVE_URL, tab: { id: 1, windowId: 1, incognito: false } };
  let handler = createCommandHandler(browser.api);
  let counter = 0;
  const send = (type, fields, { requestId = `r-${++counter}` } = {}) =>
    handler({ namespace: NAMESPACE, requestId, type, ...fields }, sender);
  return {
    ...browser,
    send,
    exportArchive: () => send(Command.EXPORT_ARCHIVE, {}),
    importBackup: (backup, options) =>
      send(Command.IMPORT_BACKUP, { text: typeof backup === "string" ? backup : JSON.stringify(backup) }, options),
    restart: () => { handler = createCommandHandler(browser.api); },
    stored: () => readArchive(Object.fromEntries(browser.api.storage.local.data)).collections,
    snapshot: () => structuredClone(Object.fromEntries(browser.api.storage.local.data)),
  };
}

const content = (collections) => collections.map(({ id, createdAt, items }) => ({ id, createdAt, items }));

// ---------- format ----------

test("export keeps IDs, dates, link order, titles, full URLs and pinning, without local or service fields", async () => {
  const env = await setup({ existing: [C, A, B] });
  await env.api.storage.session.set({ "result:1": { saved: 1 }, "restore:x": { tabIds: [5] } });
  const backup = await env.exportArchive();
  assert.equal(backup.format, "twotab-archive");
  assert.equal(backup.schemaVersion, 1);
  assert(Number.isFinite(Date.parse(backup.exportedAt)));
  assert.equal(backup.incomplete, undefined);
  assert.deepEqual(backup.collections, content([A, B, C]), "display order, no sortOrder or schemaVersion per record");
  assert.deepEqual(Object.keys(backup).sort(), ["collections", "exportedAt", "format", "schemaVersion"]);
  assert.deepEqual(env.state.changes, [], "export opens and closes nothing");
});

test("export of an archive with unreadable records is marked incomplete with the number skipped", async () => {
  const env = await setup({
    existing: [A],
    raw: { "collection:bad": { schemaVersion: 1, id: "bad" }, "collection:future": { ...B, id: "future", schemaVersion: 2 } },
  });
  const backup = await env.exportArchive();
  assert.equal(backup.incomplete, true);
  assert.equal(backup.skippedRecords, 2);
  assert.deepEqual(backup.collections, content([A]));
  assert.match(formatExportResult(backup), /Export incomplete: skipped corrupted records — 2/);
  assert(env.api.storage.local.data.has("collection:bad"), "unreadable records are not removed");
});

test("export and import are accepted only from an archive page", async () => {
  const env = await setup();
  const popup = { id: "test", url: "chrome-extension://test/popup/index.html" };
  const handler = createCommandHandler(env.api);
  for (const type of [Command.EXPORT_ARCHIVE, Command.IMPORT_BACKUP]) {
    await assert.rejects(handler({ namespace: NAMESPACE, requestId: "x", type, text: "{}" }, popup), { code: "INVALID_SENDER" });
  }
});

test("export → clean storage → import restores dates, pinning, duplicate URLs, order and content", async () => {
  const source = await setup({ existing: [A, B, C] });
  const backup = await source.exportArchive();
  const text = JSON.stringify(backup, null, 2);

  const target = await setup();
  const result = await target.importBackup(text);
  assert.deepEqual(result, {
    requestId: "r-1", total: 3, planned: 3, added: 3, skipped: 0, conflicts: [], links: 5, complete: true,
  });
  assert.deepEqual(content(target.stored()), content([A, B, C]));
  assert.deepEqual(target.state.changes, [], "import opens and closes nothing");
  // A re-export of the restored archive is the same backup.
  assert.deepEqual((await target.exportArchive()).collections, backup.collections);
});

test("repeating the import of the same backup creates no duplicates and does not overwrite changes", async () => {
  const env = await setup({ existing: [A, B] });
  const backup = await env.exportArchive();
  const result = await env.importBackup(backup);
  assert.equal(result.added, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.complete, true);

  // A collection changed after the export is a conflict and stays as it is now.
  await env.send(Command.DELETE, { collectionId: "a", itemId: "a:1" });
  const changed = env.stored().find((c) => c.id === "a");
  const again = await env.importBackup(backup);
  assert.deepEqual(again.conflicts, ["a"]);
  assert.equal(again.skipped, 1);
  assert.equal(again.added, 0);
  assert.deepEqual(env.stored().find((c) => c.id === "a"), changed);
  assert.equal(env.stored().length, 2);
  assert.match(formatBackupResult(again), /ID conflicts: 1 — Existing collections were not changed/);
});

test("comparison ignores the local sortOrder; missing collections go above existing ones in file order", async () => {
  const env = await setup({ existing: [{ ...B, sortOrder: 40 }] });
  const backup = buildBackup({ collections: [A, B, C] });
  const result = await env.importBackup(backup);
  assert.equal(result.skipped, 1);
  assert.equal(result.added, 2);
  assert.deepEqual(env.stored().map((c) => c.id), ["a", "c", "b"]);
  assert(env.stored()[1].sortOrder > 40);
  assert.equal(env.stored()[2].sortOrder, 40, "existing record not moved");
});

test("an ID taken by an unreadable record is a conflict and the record is left alone", async () => {
  const broken = { schemaVersion: 7, id: "a" };
  const env = await setup({ raw: { "collection:a": broken } });
  const result = await env.importBackup(buildBackup({ collections: [A, B] }));
  assert.deepEqual(result.conflicts, ["a"]);
  assert.equal(result.added, 1);
  assert.deepEqual(env.api.storage.local.data.get("collection:a"), broken);
});

test("invalid files and unknown versions write nothing and report the reason", async () => {
  const good = buildBackup({ collections: [A, B] });
  const cases = [
    ["not json", BackupProblem.NOT_JSON],
    [JSON.stringify([1]), BackupProblem.NOT_BACKUP],
    [JSON.stringify({ ...good, format: "other" }), BackupProblem.NOT_BACKUP],
    [JSON.stringify({ ...good, schemaVersion: 2 }), BackupProblem.UNSUPPORTED_VERSION],
    [JSON.stringify({ ...good, exportedAt: "yesterday" }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: {} }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: [] }), BackupProblem.EMPTY],
    [JSON.stringify({ ...good, collections: [good.collections[0], good.collections[0]] }), BackupProblem.DUPLICATE_ID],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[0], createdAt: "1" }] }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[0], items: [] }] }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[0], id: "x".repeat(257) }] }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[1], items: [item("i", "https://a/"), item("i", "https://b/")] }] }), BackupProblem.DUPLICATE_ID],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[1], items: [{ ...item("i", "https://a/"), pinned: "yes" }] }] }), BackupProblem.INVALID_STRUCTURE],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[1], items: [item("i", "javascript:alert(1)")] }] }), BackupProblem.INVALID_URL],
    [JSON.stringify({ ...good, collections: [{ ...good.collections[1], items: [item("i", "chrome://settings")] }] }), BackupProblem.INVALID_URL],
  ];
  for (const [text, problem] of cases) {
    assert.equal(parseBackup(text).problem, problem, text.slice(0, 80));
    const env = await setup({ existing: [C] });
    const before = env.snapshot();
    await assert.rejects(env.importBackup(text), (error) => {
      assert.equal(error.code, "INVALID_BACKUP");
      assert.equal(error.message, parseBackup(text).message);
      return true;
    });
    assert.deepEqual(env.snapshot(), before, "nothing written");
    assert.equal(env.api.storage.session.data.size, 0);
  }
  assert.match(parseBackup(JSON.stringify({ ...good, schemaVersion: 2 })).message, /Data version 2 is not supported/);
  assert.equal(parseBackup("﻿" + JSON.stringify(good)).ok, true, "a BOM is accepted");
});

test("partial failure reports actual results; the same request resumes with the same IDs and sortOrder", async () => {
  const env = await setup({ existing: [{ ...C, id: "old", sortOrder: 5 }] });
  const backup = buildBackup({ collections: [A, B, C] });
  let writes = 0;
  env.api.storage.local.beforeSet = (items) => {
    if (Object.keys(items).some((key) => key.startsWith("collection:")) && ++writes === 2) {
      throw new Error("QUOTA_BYTES quota exceeded");
    }
  };
  const first = await env.importBackup(backup, { requestId: "imp" });
  assert.equal(first.complete, false);
  assert.equal(first.added, 1);
  assert.equal(first.planned, 3);
  assert.equal(first.error.code, "STORAGE_FULL");
  assert.match(formatBackupResult(first), /Added collections: 1 of 3/);
  const planned = env.api.storage.session.data.get("import:imp").collections.map((c) => [c.id, c.sortOrder]);

  env.api.storage.local.beforeSet = null;
  const second = await env.importBackup("ignored on resume", { requestId: "imp" });
  assert.equal(second.complete, true);
  assert.equal(second.added, 3);
  assert.deepEqual(env.stored().map((c) => [c.id, c.sortOrder]), [...planned, ["old", 5]]);
  assert.deepEqual(await env.importBackup(backup, { requestId: "imp" }), second, "repeated delivery changes nothing");
});

test("a new import of the same file after a partial failure adds only what is missing, above existing, without moving written ones", async () => {
  const env = await setup({ existing: [{ ...C, id: "old", sortOrder: 5 }] });
  const backup = buildBackup({ collections: [A, B, C] });
  let writes = 0;
  env.api.storage.local.beforeSet = (items) => {
    if (Object.keys(items).some((key) => key.startsWith("collection:")) && ++writes === 2) throw new Error("disk error");
  };
  const first = await env.importBackup(backup, { requestId: "one" });
  assert.equal(first.error.code, "IMPORT_PARTIAL");
  const aOrder = env.stored().find((c) => c.id === "a").sortOrder;
  env.api.storage.local.beforeSet = null;

  // Something else is saved in between.
  await env.importBackup(buildBackup({ collections: [{ ...B, id: "between" }] }));

  env.restart();
  const second = await env.importBackup(backup, { requestId: "two" });
  assert.equal(second.skipped, 1);
  assert.equal(second.added, 2);
  assert.deepEqual(env.stored().map((c) => c.id), ["b", "c", "between", "a", "old"]);
  assert.equal(env.stored().find((c) => c.id === "a").sortOrder, aOrder);
});

test("updating the extension keeps the archive: a new worker over existing data clears nothing", async () => {
  const env = await setup({ existing: [A, B], raw: { "collection:future": { ...C, id: "future", schemaVersion: 2 } } });
  const before = env.snapshot();
  env.restart();
  await env.exportArchive();
  assert.deepEqual(env.snapshot(), before);
});

// ---------- page ----------

test("preview classifies against the page's archive and lists conflicts", () => {
  const text = JSON.stringify(buildBackup({ collections: [A, B, C] }));
  const changedA = { ...A, items: A.items.slice(1) };
  const view = describeBackup(text, { collections: [changedA, { ...B, sortOrder: 99 }], invalidKeys: [] });
  assert.match(view.summary, /3 collections, 5 links/);
  assert.match(view.summary, /To add: 1. Already in the archive: 1. ID conflicts: 1/);
  assert.deepEqual(view.conflicts, ["a"]);
  assert.equal(view.canImport, true);

  const bad = describeBackup(JSON.stringify({ format: "twotab-archive", schemaVersion: 9 }), { collections: [] });
  assert.equal(bad.canImport, false);
  assert.match(bad.summary, /is not supported.*Nothing was written/);
  assert.equal(describeBackup(text, { collections: [A, B, C] }).canImport, false, "nothing new to add");
  assert.deepEqual(classifyBackup([A], { collections: [], invalidKeys: ["collection:a"] }).conflicts, [A]);
});

function fakeForm({ send, files }) {
  const doc = createDocument();
  const elements = Object.fromEntries(["file", "preview", "conflicts", "confirm", "retry", "result"]
    .map((name) => [name, doc.createElement(name === "file" ? "input" : "div")]));
  elements.retry.hidden = true;
  let id = 0;
  const form = attachBackupForm(doc, elements, {
    send,
    readFile: async (file) => files[file],
    getArchive: () => ({ collections: [], invalidKeys: [] }),
    newId: () => `id-${++id}`,
  });
  const choose = async (name) => {
    elements.file.files = [name];
    elements.file.dispatch("change");
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { elements, form, choose };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("backup form sends nothing until confirmed, retries with the same requestId, and a new file starts a new import", async () => {
  const calls = [];
  const replies = [
    { requestId: "id-1", total: 2, planned: 2, added: 1, skipped: 0, conflicts: [], links: 2, complete: false, error: { message: "Not enough space." } },
    { requestId: "id-1", total: 2, planned: 2, added: 2, skipped: 0, conflicts: [], links: 2, complete: true },
    { requestId: "id-2", total: 2, planned: 0, added: 0, skipped: 2, conflicts: [], links: 0, complete: true },
  ];
  const good = JSON.stringify(buildBackup({ collections: [A, B] }));
  const { elements, choose } = fakeForm({
    files: { good, bad: "{" },
    send: async (text, requestId) => { calls.push([text, requestId]); return replies.shift(); },
  });
  assert.equal(elements.confirm.disabled, true);

  await choose("bad");
  assert.equal(elements.confirm.disabled, true);
  assert.match(elements.preview.textContent, /File rejected: The file is not valid JSON/);

  await choose("good");
  assert.equal(calls.length, 0);
  assert.equal(elements.confirm.disabled, false);
  elements.confirm.click();
  await tick();
  assert.equal(elements.result.dataset.kind, "error");
  assert.match(elements.result.textContent, /Added collections: 1 of 2/);
  assert.equal(elements.retry.hidden, false);

  elements.retry.click();
  await tick();
  assert.equal(elements.result.textContent, "Added collections: 2. Already in the archive: 0. ID conflicts: 0.");
  assert.equal(elements.retry.hidden, true);
  assert.equal(elements.confirm.disabled, true);

  await choose("good");
  elements.confirm.click();
  await tick();
  assert.deepEqual(calls.map(([text, id]) => [text === good, id]), [[true, "id-1"], [true, "id-1"], [true, "id-2"]]);
});

test("export button saves the file and shows the result, including an incomplete export", async () => {
  const doc = createDocument();
  const button = doc.createElement("button");
  const status = doc.createElement("p");
  const saved = [];
  const replies = [
    buildBackup({ collections: [A, B] }),
    buildBackup({ collections: [A], skippedRecords: 3 }),
  ];
  attachExport(button, status, {
    request: async () => {
      const reply = replies.shift();
      if (!reply) throw new Error("Could not connect to the extension.");
      return reply;
    },
    save: (backup) => saved.push(backup),
  });
  button.click();
  await tick();
  assert.equal(status.textContent, "Exported: 2 collections, 4 links.");
  assert.equal(status.dataset.kind, "info");
  button.click();
  await tick();
  assert.match(status.textContent, /incomplete: skipped corrupted records — 3/);
  assert.equal(status.dataset.kind, "error");
  button.click();
  await tick();
  assert.equal(status.textContent, "Could not connect to the extension.");
  assert.equal(saved.length, 2);
  assert.equal(button.disabled, false);
});
