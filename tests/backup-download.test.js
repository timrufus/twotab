import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKUP_DOCUMENT, createBackupDownload } from "../extension/background/backup-download.js";
import { NAMESPACE } from "../extension/shared/messages.js";

function fixture() {
  const state = { open: false, creates: 0, closed: 0, files: [], queries: [], records: [], response: { ok: true, url: "blob:chrome-extension://test/snapshot" } };
  const api = {
    runtime: {
      id: "test", getURL: (file) => `chrome-extension://test/${file}`,
      getContexts: async ({ contextTypes, documentUrls }) => {
        assert.deepEqual(contextTypes, ["OFFSCREEN_DOCUMENT"]);
        assert.deepEqual(documentUrls, [`chrome-extension://test/${BACKUP_DOCUMENT}`]);
        return state.open ? [{}] : [];
      },
      sendMessage: async (message) => { state.message = message; return state.response; },
    },
    offscreen: {
      createDocument: async ({ url, reasons }) => {
        assert.equal(url, BACKUP_DOCUMENT);
        assert.deepEqual(reasons, ["BLOBS"]);
        state.open = true;
        state.creates++;
      },
      closeDocument: async () => { state.open = false; state.closed++; },
    },
    downloads: {
      download: async (options) => { state.files.push(options); return 42; },
      search: async (query) => { state.queries.push(query); return state.records; },
    },
  };
  return { state, backend: createBackupDownload(api) };
}

test("JSON downloads use a live Blob document and a relative TwoTab path without a file chooser", async () => {
  const f = fixture();
  const backup = { format: "twotab-archive", collections: [{ title: "Test <>& 🌿", url: "https://example.com/?a=1&b=2" }] };
  const id = await f.backend.start({ fileName: "TwoTab/twotab-job-1.json" }, backup);
  assert.equal(id, 42);
  assert.equal(f.state.message.namespace, NAMESPACE);
  assert.equal(f.state.message.target, "backup-document");
  assert.deepEqual(JSON.parse(f.state.message.text), backup);
  assert.deepEqual(f.state.files[0], {
    url: f.state.response.url, filename: "TwoTab/twotab-job-1.json", saveAs: false, conflictAction: "uniquify",
  });
  assert.equal(f.state.open, true, "document lives until the caller observes download completion");
  await f.backend.start({ fileName: "TwoTab/twotab-job-2.json" }, backup);
  assert.equal(f.state.creates, 1, "reuse a document left by a previous worker");
  await f.backend.release();
  await f.backend.release();
  assert.equal(f.state.closed, 1);
});

test("missing Blob response cannot start a download", async () => {
  const f = fixture();
  for (const response of [undefined, { ok: false }, { ok: true, url: "https://example.com/" }]) {
    f.state.response = response;
    await assert.rejects(f.backend.start({ fileName: "TwoTab/test.json" }, {}), /prepare the backup file/);
  }
  assert.deepEqual(f.state.files, []);
});

test("recovery matches only this extension's job, whether or not its download ID was persisted", async () => {
  const f = fixture();
  const own = { id: 42, byExtensionId: "test", filename: "/Downloads/TwoTab/twotab-job-1.json", state: "complete" };
  f.state.records = [{ ...own, byExtensionId: "other" }, { ...own, filename: "/Downloads/TwoTab/twotab-job-2.json" }, own];
  assert.equal(await f.backend.find({ id: "job-1", downloadId: null }), own);
  assert.deepEqual(f.state.queries[0], { filenameRegex: "job-1", limit: 10 });
  assert.equal(await f.backend.find({ id: "job-1", downloadId: 42 }), own);
  assert.deepEqual(f.state.queries[1], { id: 42 });
  f.state.records.pop();
  assert.equal(await f.backend.find({ id: "job-1", downloadId: 42 }), null);
});
