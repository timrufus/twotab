import { AUTO_BACKUP_ALARM, AUTO_BACKUP_KEY, autoBackupFileName, defaultAutoBackupState } from "../shared/auto-backup.js";
import { isCollectionKey } from "../shared/archive-format.js";
import { buildBackup } from "../shared/backup.js";
import { createQueue } from "./archive-store.js";
import { CommandError } from "./errors.js";

const DEBOUNCE_MS = 2000;
const WATCHDOG_MS = 60_000;
const RETRY_MS = 5 * 60_000;

async function contentHash(backup) {
  const { exportedAt: _exportedAt, ...content } = backup;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(content)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// File work has its own queue. A failed disk write can never fail an archive save or prevent tab closing.
export function createAutoBackup(api, {
  store,
  download,
  now = () => new Date(),
  newId = () => crypto.randomUUID(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const enqueue = createQueue();
  let timer = null;

  async function read() {
    const stored = (await api.storage.local.get(AUTO_BACKUP_KEY))[AUTO_BACKUP_KEY];
    if (stored && stored.version !== 1) {
      throw new CommandError("AUTO_BACKUP_VERSION", "The automatic backup settings have an unsupported version.");
    }
    return { ...defaultAutoBackupState(), ...stored };
  }
  const save = (state) => api.storage.local.set({ [AUTO_BACKUP_KEY]: state });
  const permitted = () => api.permissions.contains({ permissions: ["downloads"] });
  const release = () => download.release().catch((error) => console.warn("TwoTab backup cleanup:", error));

  function cancelTimer() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  async function alarm(delay, preserveEarlier = false) {
    const when = now().getTime() + delay;
    const existing = preserveEarlier ? await api.alarms.get(AUTO_BACKUP_ALARM) : null;
    if (!existing || existing.scheduledTime > when) await api.alarms.create(AUTO_BACKUP_ALARM, { when });
  }

  async function schedule() {
    cancelTimer();
    // The alarm survives worker suspension; the short timer makes normal saves feel immediate.
    await alarm(WATCHDOG_MS, true);
    timer = setTimer(() => {
      timer = null;
      controller.flush().catch((error) => console.error("TwoTab auto backup:", error));
    }, DEBOUNCE_MS);
  }

  async function permissionMissing(state) {
    state.pending = state.enabled;
    state.phase = "permission";
    state.error = "Download access is missing. Click “Allow access” to resume automatic backups.";
    await save(state);
    cancelTimer();
    await api.alarms.clear(AUTO_BACKUP_ALARM);
    // Keep an in-flight job: after permission is restored its actual result can be checked.
    if (!state.job) await release();
  }

  async function inspectJob(state, force = false) {
    const item = await download.find(state.job);
    // The download can take a moment to become searchable after download() returns.
    const justStarted = !item && !force && now().getTime() - Date.parse(state.job.startedAt) < WATCHDOG_MS;
    if (item?.state === "in_progress" || justStarted) {
      await alarm(WATCHDOG_MS);
      return "waiting";
    }
    if (item?.state === "complete" && item.exists !== false) {
      state.lastHash = state.job.hash;
      state.lastSavedAt = now().toISOString();
      state.lastFileName = item.filename || state.job.fileName;
      state.lastDownloadId = item.id;
      state.pending = state.enabled && state.revision !== state.job.revision;
      state.phase = state.enabled ? (state.pending ? "pending" : "saved") : "off";
      state.error = null;
    } else {
      state.pending = state.enabled;
      state.phase = state.enabled ? "error" : "off";
      state.error = state.enabled
        ? `Backup not saved${item?.error ? ` (${item.error})` : ""}. Check your downloads and available disk space. Retrying in 5 minutes.`
        : null;
    }
    state.job = null;
    await save(state);
    await release();
    if (state.error) {
      await alarm(RETRY_MS);
      return "failed";
    }
    return "settled";
  }

  async function flush(force = false) {
    cancelTimer();
    const state = await read();
    if (!state.enabled && !state.job) {
      await api.alarms.clear(AUTO_BACKUP_ALARM);
      await release();
      return state;
    }
    try {
      if (!await permitted()) {
        await permissionMissing(state);
        return state;
      }
      if (state.job) {
        const outcome = await inspectJob(state, force);
        if (outcome === "waiting" || (outcome === "failed" && !force)) return state;
      }
      if (!state.enabled) {
        await api.alarms.clear(AUTO_BACKUP_ALARM);
        return state;
      }
      const snapshot = await store.snapshot();
      if (snapshot.invalidKeys.length) {
        state.phase = "error";
        state.pending = true;
        state.error = "The archive contains corrupted records. A complete automatic backup could not be created; previous files are kept. Manual export is still available.";
        await save(state);
        await api.alarms.clear(AUTO_BACKUP_ALARM);
        return state;
      }
      const date = now();
      const backup = buildBackup({ collections: snapshot.collections, exportedAt: date });
      const hash = await contentHash(backup);
      if (!force && hash === state.lastHash) {
        Object.assign(state, { pending: false, phase: "saved", error: null });
        await save(state);
        await api.alarms.clear(AUTO_BACKUP_ALARM);
        return state;
      }
      const id = newId();
      state.job = { id, hash, revision: state.revision, startedAt: date.toISOString(), fileName: autoBackupFileName(date, id), downloadId: null };
      state.phase = "saving";
      state.pending = true;
      state.error = null;
      // Record the job before the first file side effect. Recovery searches by its unique ID.
      await save(state);
      await alarm(WATCHDOG_MS);
      state.job.downloadId = await download.start(state.job, backup);
      await save(state);
      const outcome = await inspectJob(state);
      if (outcome === "settled") await api.alarms.clear(AUTO_BACKUP_ALARM);
      return state;
    } catch (error) {
      // Keep the job if start() may already have reached the browser. The next run checks it first.
      state.phase = "error";
      state.pending = state.enabled;
      state.error = `Could not save the automatic backup. ${error.message || "Try again."}`;
      await save(state);
      if (state.enabled || state.job) await alarm(RETRY_MS);
      if (!state.job) await release();
      return state;
    }
  }

  const controller = {
    getState: () => enqueue(read),

    setEnabled(enabled) {
      return enqueue(async () => {
        if (typeof enabled !== "boolean") throw new CommandError("INVALID_REQUEST", "Invalid automatic backup setting.");
        if (enabled && !await permitted()) throw new CommandError("DOWNLOAD_PERMISSION", "Allow TwoTab to save files to your downloads folder.");
        const state = await read();
        Object.assign(state, { enabled, pending: enabled, error: null, phase: enabled ? "pending" : "off" });
        await save(state);
        if (enabled) await schedule();
        else {
          cancelTimer();
          if (state.job) await alarm(WATCHDOG_MS);
          else {
            await api.alarms.clear(AUTO_BACKUP_ALARM);
            await release();
          }
        }
        return state;
      });
    },

    noteChange() {
      return enqueue(async () => {
        const state = await read();
        if (!state.enabled) return;
        state.revision++;
        state.pending = true;
        if (!state.job) state.phase = "pending";
        await save(state);
        await schedule();
      });
    },

    recover() {
      return enqueue(async () => {
        const state = await read();
        if (state.enabled || state.job) {
          // Recheck the snapshot even without pending=true: termination can precede onChanged.
          if (state.enabled) {
            state.pending = true;
            if (!state.job) state.phase = "pending";
            await save(state);
          }
          await schedule();
        } else {
          await api.alarms.clear(AUTO_BACKUP_ALARM);
          await release();
        }
      });
    },

    flush: () => enqueue(() => flush()),
    saveNow: () => enqueue(() => flush(true)),

    onDownloadChanged(delta) {
      if (!delta.state && !delta.error) return Promise.resolve();
      return enqueue(async () => {
        const state = await read();
        if (!state.job || (state.job.downloadId !== null && state.job.downloadId !== delta.id)) return;
        return flush();
      });
    },

    dispose: cancelTimer,
  };
  return controller;
}

// Register synchronously at worker startup so browser events can wake a dormant worker.
export function installAutoBackup(api, controller, report = (error) => console.error("TwoTab auto backup:", error)) {
  const run = (promise) => promise.catch(report);
  api.storage.local.onChanged.addListener((changes) => {
    if (Object.keys(changes).some(isCollectionKey)) run(controller.noteChange());
  });
  api.alarms.onAlarm.addListener(({ name }) => {
    if (name === AUTO_BACKUP_ALARM) run(controller.flush());
  });
  api.runtime.onStartup.addListener(() => run(controller.recover()));
  let downloadsListenerInstalled = false;
  const listenToDownloads = () => {
    if (!downloadsListenerInstalled && api.downloads?.onChanged) {
      api.downloads.onChanged.addListener((delta) => run(controller.onDownloadChanged(delta)));
      downloadsListenerInstalled = true;
    }
  };
  listenToDownloads();
  api.permissions.onAdded.addListener(({ permissions }) => {
    if (permissions?.includes("downloads")) {
      listenToDownloads();
      run(controller.recover());
    }
  });
  api.permissions.onRemoved.addListener(({ permissions }) => {
    if (permissions?.includes("downloads")) run(controller.flush());
  });
  run(controller.recover());
}
