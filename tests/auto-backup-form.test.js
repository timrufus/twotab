import assert from "node:assert/strict";
import { test } from "node:test";
import { attachAutoBackupForm } from "../extension/archive/auto-backup-form.js";
import { defaultAutoBackupState } from "../extension/shared/auto-backup.js";
import { createDocument } from "./helpers/dom.js";
import { deferred } from "./helpers/browser.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ initial = {}, getState } = {}) {
  const document = createDocument();
  const elements = Object.fromEntries(["toggle", "retry", "show", "status", "lastFile"].map((key) => [key, document.createElement("button")]));
  const calls = [];
  const data = { state: { ...defaultAutoBackupState(), ...initial }, granted: true };
  let notify;
  const form = attachAutoBackupForm(elements, {
    getState: getState ?? (async () => data.state),
    configure: async (enabled) => {
      calls.push(["configure", enabled]);
      data.state = { ...data.state, enabled, phase: enabled ? "pending" : "off", pending: enabled, error: null };
    },
    saveNow: async () => { calls.push(["save"]); },
    requestPermission: () => { calls.push(["permission"]); return Promise.resolve(data.granted); },
    showDownload: (id) => { calls.push(["show", id]); },
    watch: (fn) => { notify = fn; return () => { notify = null; }; },
  });
  return { elements, calls, data, form, notify: (state) => { data.state = state; notify(state); } };
}

test("enabling requests permission within the click gesture; denial never enables backups", async () => {
  const f = fixture();
  await f.form.ready;
  f.data.granted = false;
  f.elements.toggle.click();
  assert.deepEqual(f.calls, [["permission"]], "permission is requested synchronously, before yielding");
  assert.equal(f.elements.toggle.disabled, true);
  await settle();
  assert.deepEqual(f.calls, [["permission"]]);
  assert.match(f.elements.status.textContent, /was not granted/);
  assert.equal(f.elements.toggle.disabled, false);

  f.data.granted = true;
  f.elements.toggle.click();
  await settle();
  assert.deepEqual(f.calls.at(-1), ["configure", true]);
  assert.match(f.elements.toggle.textContent, /Disable/);
  f.elements.retry.click();
  await settle();
  assert.deepEqual(f.calls.at(-1), ["save"]);
});

test("revoked permission can be restored or backups disabled without another permission prompt", async () => {
  const state = { enabled: true, phase: "permission", error: "Download access is missing." };
  const f = fixture({ initial: state });
  await f.form.ready;
  assert.equal(f.elements.retry.textContent, "Allow access");
  f.elements.retry.click();
  assert.deepEqual(f.calls, [["permission"]]);
  await settle();
  assert.deepEqual(f.calls.at(-1), ["configure", true]);

  f.notify({ ...f.data.state, ...state });
  f.calls.length = 0;
  f.elements.toggle.click();
  await settle();
  assert.deepEqual(f.calls, [["configure", false]]);
  assert.equal(f.elements.retry.disabled, true);
});

test("live status from another archive page wins over an older initial response", async () => {
  const read = deferred();
  const f = fixture({ getState: () => read.promise });
  assert.equal(f.elements.toggle.disabled, true);
  f.notify({ ...defaultAutoBackupState(), enabled: true, phase: "saving", job: { id: "job-1" } });
  read.resolve(defaultAutoBackupState());
  await f.form.ready;
  assert.match(f.elements.status.textContent, /Saving/);
  assert.match(f.elements.toggle.textContent, /Disable/);
  assert.equal(f.elements.retry.disabled, true);
  f.elements.retry.click();
  assert.deepEqual(f.calls, []);
});

test("completed copies show their actual path as text and reveal the correct download", async () => {
  const f = fixture();
  await f.form.ready;
  assert.equal(f.elements.show.disabled, true);
  const path = "/Users/<name>/Downloads/TwoTab/snapshot.json";
  f.notify({ ...defaultAutoBackupState(), enabled: true, phase: "saved", lastSavedAt: "2026-12-08T10:00:00Z", lastFileName: path, lastDownloadId: 42 });
  assert.equal(f.elements.lastFile.textContent, `File: ${path}`);
  assert.match(f.elements.status.textContent, /Latest backup saved/);
  assert.equal(f.elements.show.disabled, false);
  f.elements.show.click();
  await settle();
  assert.deepEqual(f.calls, [["show", 42]]);
});

test("failure to read settings is visible and leaves controls disabled", async () => {
  const f = fixture({ getState: async () => { throw new Error("Worker unavailable"); } });
  await f.form.ready;
  assert.equal(f.elements.status.textContent, "Worker unavailable");
  assert.equal(f.elements.toggle.disabled, true);
  f.elements.toggle.click();
  assert.deepEqual(f.calls, []);
});
