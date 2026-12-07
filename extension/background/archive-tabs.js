import { ArchiveMode, resultKey } from "../shared/messages.js";
import { isQuotaError } from "./archive-store.js";
import { CommandError } from "./errors.js";
import { writeWithSpace } from "./session-space.js";

const REQUEST_PREFIX = "request:";
const requestKey = (requestId) => `${REQUEST_PREFIX}${requestId}`;
const ACTIVE_STATUSES = new Set(["saving", "closing"]);

const busy = () => new CommandError("BUSY", "A command is already running for this window. Wait until it finishes.");

function storageFailure(error) {
  return isQuotaError(error)
    ? new CommandError("STORAGE_FULL",
      "Not enough space in the archive. Tabs were left open. Delete unneeded collections or export a backup.")
    : new CommandError("STORAGE_FAILED", "Could not save the collection. Tabs were left open.");
}

/**
 * Re-checks each saved tab right before closing it and skips tabs that navigated, are loading,
 * moved to another window or are already gone. Check and close are separate browser calls,
 * so a navigation between them cannot be ruled out completely.
 */
export async function closeTabs(api, windowId, tabs) {
  const outcome = { closed: 0, changed: 0, gone: 0, failed: 0 };
  for (const saved of tabs) {
    let tab;
    try {
      tab = await api.tabs.get(saved.id);
    } catch {
      outcome.gone++;
      continue;
    }
    if (!tab || tab.windowId !== windowId || tab.url !== saved.url || tab.pendingUrl || tab.status === "loading") {
      outcome.changed++;
      continue;
    }
    try {
      await api.tabs.remove(saved.id);
      outcome.closed++;
    } catch {
      outcome.failed++;
    }
  }
  return outcome;
}

export function createArchiveTabs(api, { store, collectTabs, openArchive }) {
  const session = api.storage.session;
  const running = new Map();
  const lockedWindows = new Set();

  // A new worker instance marks operations left unfinished by the previous one as interrupted
  // before it accepts commands. It never resumes closing: old tab IDs are not reused.
  const ready = (async () => {
    const items = await session.get(null);
    const updates = {};
    for (const [key, record] of Object.entries(items)) {
      if (!key.startsWith(REQUEST_PREFIX) || !ACTIVE_STATUSES.has(record?.status)) continue;
      let collectionSaved = record.status === "closing";
      if (!collectionSaved) collectionSaved = await store.hasCollection(record.collectionId).catch(() => false);
      const result = {
        requestId: record.requestId, windowId: record.windowId, collectionId: record.collectionId,
        interrupted: true, collectionSaved, saved: collectionSaved ? record.count : 0,
      };
      updates[key] = { ...record, status: "interrupted", result };
      updates[resultKey(record.windowId)] = result;
    }
    if (Object.keys(updates).length) await session.set(updates);
  })().catch((error) => console.error("TwoTab could not recover interrupted commands:", error));

  // Leftover session records must not leave a command stuck in progress: on a full storage.session
  // space is released and the write is tried once more.
  const writeState = (record, result) => writeWithSpace(session, () => session.set({
    [requestKey(record.requestId)]: record,
    [resultKey(record.windowId)]: result,
  }));

  // If the final state cannot be stored together with the window result, the terminal request
  // record is stored on its own, so a repeated delivery gets the real answer instead of "busy" or
  // "interrupted". The in-progress window result is dropped rather than left showing progress forever.
  async function writeFinal(record, result) {
    try {
      await writeState(record, result);
    } catch {
      await session.remove(resultKey(record.windowId)).catch(() => {});
      await writeWithSpace(session, () => session.set({ [requestKey(record.requestId)]: record })).catch(() => {});
    }
  }

  async function fail(record, error) {
    const result = { requestId: record.requestId, windowId: record.windowId, error: { code: error.code, message: error.message } };
    await writeFinal({ ...record, status: "failed", result }, result);
    throw error;
  }

  async function finish(record, fields) {
    const result = {
      requestId: record.requestId, windowId: record.windowId, collectionId: record.collectionId,
      saved: record.count, closed: 0, changed: 0, gone: 0, failed: 0, ...fields,
    };
    await writeFinal({ ...record, status: "done", result }, result);
    return result;
  }

  async function execute({ requestId, source, mode }) {
    const tabs = await collectTabs(api, source, mode);
    const record = {
      requestId, windowId: source.windowId, mode, count: tabs.length,
      collectionId: crypto.randomUUID(), createdAt: Date.now(), status: "saving",
    };
    // The pending window result lets a popup opened while the collection is saving follow the command.
    try {
      await writeState(record, { requestId, windowId: record.windowId, pending: true });
    } catch {
      throw new CommandError("STATE_FAILED", "Could not start the command. Tabs were left open.");
    }

    try {
      await store.saveCollection({ id: record.collectionId, createdAt: record.createdAt, tabs });
    } catch (error) {
      return fail(record, storageFailure(error));
    }

    const closing = { ...record, status: "closing" };
    await writeState(closing, { requestId, windowId: record.windowId, inProgress: true, saved: record.count }).catch(() => {});

    if (mode === ArchiveMode.EXCEPT_CURRENT) {
      await api.tabs.update(source.tabId, { active: true }).catch(() => {});
    } else {
      try {
        await openArchive(record.windowId);
      } catch {
        return finish(closing, { changed: tabs.length, warning: "ARCHIVE_OPEN_FAILED" });
      }
    }

    return finish(closing, await closeTabs(api, record.windowId, tabs));
  }

  function replay(record) {
    if (record.status === "failed") throw new CommandError(record.result.error.code, record.result.error.message);
    if (record.result) return record.result;
    throw busy();
  }

  return function archiveTabs(message) {
    // Repeated delivery of a running request joins it instead of starting a second operation.
    if (running.has(message.requestId)) return running.get(message.requestId);

    const operation = (async () => {
      await ready;
      const key = requestKey(message.requestId);
      const existing = (await session.get(key))[key];
      if (existing) return replay(existing);

      const windowId = message.source?.windowId;
      if (lockedWindows.has(windowId)) throw busy();
      lockedWindows.add(windowId);
      try {
        return await execute(message);
      } finally {
        lockedWindows.delete(windowId);
      }
    })();

    running.set(message.requestId, operation);
    operation.then(
      () => running.delete(message.requestId),
      () => running.delete(message.requestId),
    );
    return operation;
  };
}
