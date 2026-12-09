import assert from "node:assert/strict";
import { test } from "node:test";
import { createAutoBackup, installAutoBackup } from "../extension/background/auto-backup.js";
import { createArchiveStore } from "../extension/background/archive-store.js";
import { AUTO_BACKUP_ALARM, AUTO_BACKUP_KEY } from "../extension/shared/auto-backup.js";
import { parseBackup } from "../extension/shared/backup.js";
import { createStorageArea } from "./helpers/browser.js";

function event() {
  const listeners = new Set();
  return { addListener: (listener) => listeners.add(listener), emit: (value) => { for (const listener of listeners) listener(value); } };
}

function fixture(t) {
  let time = Date.parse("2026-12-08T10:00:00.000Z");
  let nextId = 0;
  let nextTimer = 0;
  const timers = new Map();
  const alarms = new Map();
  const downloads = [];
  const state = { allowed: true, failStart: false, releases: 0, hidden: false };
  const api = {
    runtime: { id: "test", onStartup: event() },
    storage: { local: createStorageArea() },
    permissions: { contains: async () => state.allowed, onAdded: event(), onRemoved: event() },
    alarms: {
      get: async (name) => alarms.get(name),
      create: async (name, { when }) => alarms.set(name, { scheduledTime: when }),
      clear: async (name) => alarms.delete(name),
      onAlarm: event(),
    },
    downloads: { onChanged: event() },
  };
  const store = createArchiveStore(api);
  const download = {
    async start(job, backup) {
      if (state.failStart) throw new Error("Disk unavailable");
      const item = { id: downloads.length + 1, jobId: job.id, filename: `/Downloads/${job.fileName}`, state: "in_progress", backup: structuredClone(backup) };
      downloads.push(item);
      return item.id;
    },
    find: async (job) => state.hidden ? null : downloads.find((item) => item.jobId === job.id) ?? null,
    release: async () => { state.releases++; },
  };
  const create = () => {
    const controller = createAutoBackup(api, {
      store, download, now: () => new Date(time), newId: () => `job-${++nextId}`,
      setTimer: (fn) => { const id = ++nextTimer; timers.set(id, fn); return id; },
      clearTimer: (id) => timers.delete(id),
    });
    t.after(() => controller.dispose());
    return controller;
  };
  const controller = create();
  const add = (id = "collection-1") => store.saveCollection({
    id, createdAt: time,
    tabs: [{ title: "Link | example 🌿", url: "https://example.com/?q=test#part", pinned: true }],
  });
  const finish = async (item = downloads.at(-1), active = controller) => {
    item.state = "complete";
    return active.onDownloadChanged({ id: item.id, state: { current: "complete" } });
  };
  const fireTimers = async (active = controller) => {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const callback of callbacks) callback();
    await active.getState();
  };
  return { api, store, state, controller, create, add, finish, fireTimers, timers, alarms, downloads, advance: (ms) => { time += ms; } };
}

test("auto backup is off by default and cannot be enabled without downloads permission", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.noteChange();
  await f.controller.flush();
  assert.equal(f.downloads.length, 0);
  assert.equal((await f.controller.getState()).enabled, false);
  f.state.allowed = false;
  await assert.rejects(f.controller.setEnabled(true), { code: "DOWNLOAD_PERMISSION" });
  assert.equal(f.alarms.size, 0);
});

test("the initial copy keeps archive data and succeeds only when the download completes", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.fireTimers();
  const copying = await f.controller.getState();
  assert.equal(copying.phase, "saving");
  assert.equal(copying.lastSavedAt, null);
  assert.equal(f.downloads.length, 1);
  assert.match(f.downloads[0].filename, /\/TwoTab\/twotab-2026-12-08T10-00-00-000Z-job-1\.json$/);
  const backup = parseBackup(JSON.stringify(f.downloads[0].backup));
  assert.equal(backup.ok, true);
  assert.equal(backup.collections[0].items[0].pinned, true);
  assert.equal(backup.collections[0].items[0].url, "https://example.com/?q=test#part");
  assert.equal(backup.collections[0].sortOrder, undefined);
  await f.finish();
  const saved = await f.controller.getState();
  assert.equal(saved.phase, "saved");
  assert(saved.lastSavedAt);
  assert.equal(saved.pending, false);
  assert.equal(saved.job, null);
  assert.equal(f.alarms.size, 0);
});

test("nearby changes coalesce and metadata updates do not schedule more copies", async (t) => {
  const f = fixture(t);
  const errors = [];
  installAutoBackup(f.api, f.controller, (error) => errors.push(error));
  await f.controller.setEnabled(true);
  await Promise.all([f.add("a"), f.add("b"), f.add("c")]);
  await f.controller.getState();
  assert.equal(f.timers.size, 1);
  assert.equal(f.alarms.size, 1);
  await f.fireTimers();
  assert.equal(f.downloads.length, 1);
  assert.equal(f.downloads[0].backup.collections.length, 3);
  await f.finish();
  await f.controller.getState();
  assert.equal(f.timers.size, 0);
  assert.deepEqual(errors, []);
});

test("changes during a download are saved in another file without overwriting the first copy", async (t) => {
  const f = fixture(t);
  await f.add("a");
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.add("b");
  await f.controller.noteChange();
  await f.controller.flush();
  assert.equal(f.downloads.length, 1);
  await f.finish(f.downloads[0]);
  assert.equal(f.downloads.length, 2);
  assert.notEqual(f.downloads[0].filename, f.downloads[1].filename);
  assert.equal(f.downloads[0].backup.collections.length, 1);
  assert.equal(f.downloads[1].backup.collections.length, 2);
});

test("restart checks for missed changes and does not duplicate unchanged snapshots", async (t) => {
  const f = fixture(t);
  await f.add("a");
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.finish();
  f.controller.dispose();
  const restarted = f.create();
  await restarted.recover();
  await f.fireTimers(restarted);
  assert.equal(f.downloads.length, 1);
  await f.add("missed-event");
  await restarted.recover();
  await f.fireTimers(restarted);
  assert.equal(f.downloads.length, 2);
  assert.equal(f.downloads[1].backup.collections.length, 2);
});

test("an alarm resumes pending work after the debounce timer was lost", async (t) => {
  const f = fixture(t);
  installAutoBackup(f.api, f.controller);
  await f.add();
  await f.controller.setEnabled(true);
  f.controller.dispose();
  assert(f.alarms.has(AUTO_BACKUP_ALARM));
  f.api.alarms.onAlarm.emit({ name: AUTO_BACKUP_ALARM });
  await f.controller.getState();
  assert.equal(f.downloads.length, 1);
});

test("restart recovers a completed download even if its ID was not recorded before suspension", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.controller.flush();
  const persisted = await f.controller.getState();
  persisted.job.downloadId = null;
  await f.api.storage.local.set({ [AUTO_BACKUP_KEY]: persisted });
  f.downloads[0].state = "complete";
  f.controller.dispose();
  const restarted = f.create();
  await restarted.recover();
  await f.fireTimers(restarted);
  assert.equal((await restarted.getState()).phase, "saved");
  assert.equal(f.downloads.length, 1);
});

test("a download not immediately searchable is not reported as failed", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  f.state.hidden = true;
  await f.controller.flush();
  assert.equal((await f.controller.getState()).phase, "saving");
  assert.equal((await f.controller.getState()).error, null);
  f.state.hidden = false;
  await f.finish();
  assert.equal((await f.controller.getState()).phase, "saved");
});

test("interrupted downloads keep the last good copy and a manual retry starts a new job", async (t) => {
  const f = fixture(t);
  await f.add("a");
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.finish();
  const previous = await f.controller.getState();
  await f.add("b");
  await f.controller.noteChange();
  await f.controller.flush();
  Object.assign(f.downloads[1], { state: "interrupted", error: "FILE_NO_SPACE" });
  await f.controller.onDownloadChanged({ id: 2, state: { current: "interrupted" } });
  const failed = await f.controller.getState();
  assert.equal(failed.phase, "error");
  assert.equal(failed.lastFileName, previous.lastFileName);
  assert.match(failed.error, /FILE_NO_SPACE/);
  assert.equal(f.alarms.get(AUTO_BACKUP_ALARM).scheduledTime, Date.parse(previous.lastSavedAt) + 300_000);
  await f.controller.saveNow();
  assert.equal(f.downloads.length, 3);
});

test("failed download creation does not change archive data and can be retried immediately", async (t) => {
  const f = fixture(t);
  const collection = await f.add();
  await f.controller.setEnabled(true);
  f.state.failStart = true;
  await f.controller.flush();
  assert.equal((await f.controller.getState()).phase, "error");
  assert.deepEqual(await f.store.getCollection(collection.id), collection);
  f.state.failStart = false;
  await f.controller.saveNow();
  assert.equal(f.downloads.length, 1);
});

test("revoked permissions pause copying until permission is granted again", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  f.state.allowed = false;
  await f.controller.flush();
  assert.equal((await f.controller.getState()).phase, "permission");
  assert.equal(f.downloads.length, 0);
  assert.equal(f.alarms.size, 0);
  f.state.allowed = true;
  await f.controller.setEnabled(true);
  await f.fireTimers();
  assert.equal(f.downloads.length, 1);
});

test("turning copying off allows an already started copy to finish but schedules no new one", async (t) => {
  const f = fixture(t);
  await f.add("a");
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.controller.setEnabled(false);
  await f.add("b");
  await f.controller.noteChange();
  await f.finish();
  const state = await f.controller.getState();
  assert.equal(state.enabled, false);
  assert.equal(state.phase, "off");
  assert.equal(f.downloads.length, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.alarms.size, 0);
});

test("corrupted records block incomplete automatic copies and leave existing files intact", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.finish();
  await f.api.storage.local.set({ "collection:broken": { id: "broken" } });
  await f.controller.noteChange();
  await f.controller.flush();
  assert.equal(f.downloads.length, 1);
  assert.match((await f.controller.getState()).error, /corrupted/);
  assert(f.api.storage.local.data.has("collection:broken"));
});

test("deleting the last collection creates an empty snapshot while preserving the previous file", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.finish();
  await f.store.deleteCollection("collection-1");
  await f.controller.noteChange();
  await f.controller.flush();
  assert.equal(f.downloads.length, 2);
  assert.equal(f.downloads[0].backup.collections.length, 1);
  assert.deepEqual(f.downloads[1].backup.collections, []);
});

test("manual save makes a fresh copy even if the archive has not changed", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.controller.flush();
  await f.finish();
  await f.controller.saveNow();
  assert.equal(f.downloads.length, 2);
});

test("unrelated download events do not change the active job", async (t) => {
  const f = fixture(t);
  await f.add();
  await f.controller.setEnabled(true);
  await f.controller.flush();
  const before = await f.controller.getState();
  await f.controller.onDownloadChanged({ id: 999, state: { current: "complete" } });
  assert.deepEqual(await f.controller.getState(), before);
});
