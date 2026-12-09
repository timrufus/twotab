import { resultKey, wakeWorker } from "../shared/messages.js";
import { isUnfinished, notOpenedCount, showResult } from "../shared/results.js";
import { autoBackupStatus, configureAutoBackup, deleteEntry, exportArchive, formatUsage, importBackup, importOneTab, loadArchive, restore, saveAutoBackupNow, storageUsage, watchArchive } from "./controller.js";
import { attachImportForm } from "./onetab-form.js";
import { attachBackupForm, attachExport, downloadBackup } from "./backup-form.js";
import { countLabel, displayTitle, renderArchive } from "./view.js";
import { attachAutoBackupForm } from "./auto-backup-form.js";
import { AUTO_BACKUP_KEY } from "../shared/auto-backup.js";

const status = document.querySelector("#status");
const list = document.querySelector("#collections");
const usage = document.querySelector("#usage");
const summary = document.querySelector("#archive-summary");

attachAutoBackupForm({
  toggle: document.querySelector("#auto-backup-toggle"),
  retry: document.querySelector("#auto-backup-now"),
  show: document.querySelector("#auto-backup-show"),
  status: document.querySelector("#auto-backup-status"),
  lastFile: document.querySelector("#auto-backup-file"),
}, {
  getState: () => autoBackupStatus(chrome),
  configure: (enabled) => configureAutoBackup(chrome, enabled),
  saveNow: () => saveAutoBackupNow(chrome),
  requestPermission: () => chrome.permissions.request({ permissions: ["downloads"] }),
  showDownload: (id) => chrome.downloads.show(id),
  watch: (onChange) => {
    const listener = (changes) => {
      if (AUTO_BACKUP_KEY in changes) onChange(changes[AUTO_BACKUP_KEY].newValue);
    };
    chrome.storage.local.onChanged.addListener(listener);
    return () => chrome.storage.local.onChanged.removeListener(listener);
  },
});

const state = { collections: [], invalidKeys: [], invalidCount: 0, readError: false, opening: new Set(), results: new Map() };

const handlers = {
  async openItem(collection, item) {
    try {
      const result = await restore(chrome, collection.id, item.id);
      if (notOpenedCount(result) || result.windowGone) {
        showResult(status, { error: { message: `Could not open link: ${displayTitle(item)}` } });
      }
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },

  async openCollection(collection) {
    if (state.opening.has(collection.id)) return;
    state.opening.add(collection.id);
    state.results.delete(collection.id);
    render();
    try {
      state.results.set(collection.id, await restore(chrome, collection.id));
    } catch (error) {
      state.results.set(collection.id, { error: { message: error.message } });
    } finally {
      state.opening.delete(collection.id);
      render();
    }
  },

  async deleteItem(collection, item) {
    try {
      await deleteEntry(chrome, collection.id, item.id);
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },

  async deleteCollection(collection) {
    if (!window.confirm(`Delete this collection (${countLabel(collection.items.length)})? This cannot be undone.`)) return;
    try {
      await deleteEntry(chrome, collection.id);
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },
};

function render() {
  renderArchive(document, list, state, handlers);
  const collections = state.collections.length;
  const tabs = state.collections.reduce((total, collection) => total + collection.items.length, 0);
  summary.textContent = state.readError ? "" : `${countLabel(tabs)} in ${collections} ${collections === 1 ? "collection" : "collections"}`;
}

// Reloads are serialized; a change arriving during a load schedules one more load.
let loading = null;
let reloadRequested = false;
async function reload() {
  if (loading) {
    reloadRequested = true;
    return loading;
  }
  loading = (async () => {
    do {
      reloadRequested = false;
      try {
        const { collections, invalidKeys } = await loadArchive(chrome);
        Object.assign(state, { collections, invalidKeys, invalidCount: invalidKeys.length, readError: false });
      } catch {
        state.readError = true;
      }
      try {
        render();
        backupForm.refresh();
      } catch (error) {
        showResult(status, { error: { message: `Could not display the archive: ${error.message}` } });
      }
      const bytes = await storageUsage(chrome).catch(() => null);
      usage.textContent = bytes ? formatUsage(bytes) : "";
    } while (reloadRequested);
  })();
  try {
    await loading;
  } finally {
    loading = null;
  }
}

attachImportForm(document, {
  textarea: document.querySelector("#onetab-text"),
  preview: document.querySelector("#onetab-preview"),
  skipped: document.querySelector("#onetab-skipped"),
  confirm: document.querySelector("#onetab-confirm"),
  retry: document.querySelector("#onetab-retry"),
  result: document.querySelector("#onetab-result"),
}, { send: (text, requestId) => importOneTab(chrome, text, requestId) });

attachExport(document.querySelector("#backup-export"), document.querySelector("#backup-export-result"), {
  request: () => exportArchive(chrome),
  save: (backup) => downloadBackup(document, backup),
});

const backupForm = attachBackupForm(document, {
  file: document.querySelector("#backup-file"),
  preview: document.querySelector("#backup-preview"),
  conflicts: document.querySelector("#backup-conflicts"),
  confirm: document.querySelector("#backup-confirm"),
  retry: document.querySelector("#backup-retry"),
  result: document.querySelector("#backup-result"),
}, {
  send: (text, requestId) => importBackup(chrome, text, requestId),
  readFile: (file) => file.text(),
  getArchive: () => ({ collections: state.collections, invalidKeys: state.invalidKeys }),
});

watchArchive(chrome, reload);
await reload();

// Shows the latest send command result of this page's window, including progress after the popup closed.
const tab = await chrome.tabs.getCurrent().catch(() => null);
if (tab && Number.isInteger(tab.windowId)) {
  const key = resultKey(tab.windowId);
  let changed = false;
  let shown = null;
  let wakes = 0;
  const show = (result) => {
    if (result?.requestId !== shown?.requestId) wakes = 0;
    shown = result;
    showResult(status, result);
  };
  chrome.storage.session.onChanged.addListener((changes) => {
    // The popup removes the key once it has shown the result; this page keeps showing it.
    if (!(key in changes) || changes[key].newValue === undefined) return;
    changed = true;
    show(changes[key].newValue);
  });
  const stored = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (!changed) show(stored);
  // The worker can be stopped at any point while it saves or closes tabs. While a result here is still in
  // progress, wake it now and then, so a stopped command is marked interrupted instead of hanging.
  // The number of wakes is limited, so a live worker is not kept running by this page forever.
  const WAKE_INTERVAL_MS = 30_000;
  const MAX_WAKES = 10;
  const wake = () => {
    if (!isUnfinished(shown) || wakes >= MAX_WAKES) return;
    wakes++;
    wakeWorker(chrome);
  };
  wake();
  setInterval(wake, WAKE_INTERVAL_MS);
}
