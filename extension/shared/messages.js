export const NAMESPACE = "twotab";
export const ARCHIVE_PATH = "archive/index.html";

export const Command = Object.freeze({
  OPEN_ARCHIVE: "open-archive",
  ARCHIVE_TABS: "archive-tabs",
  RESTORE: "restore",
  DELETE: "delete",
  IMPORT_ONETAB: "import-onetab",
  EXPORT_ARCHIVE: "export-archive",
  IMPORT_BACKUP: "import-backup",
  AUTO_BACKUP_STATUS: "auto-backup-status",
  AUTO_BACKUP_CONFIGURE: "auto-backup-configure",
  AUTO_BACKUP_NOW: "auto-backup-now",
  WAKE: "wake",
});

export const ArchiveMode = Object.freeze({
  CURRENT: "current",
  ALL: "all",
  EXCEPT_CURRENT: "except-current",
  SAME_DOMAIN: "same-domain",
});

export function createRequest(type, source, mode) {
  return {
    namespace: NAMESPACE,
    requestId: crypto.randomUUID(),
    type,
    source,
    ...(mode ? { mode } : {}),
  };
}

// Requests from the archive page; the worker takes the target window from the sender tab.
export function createArchivePageRequest(type, fields, requestId = crypto.randomUUID()) {
  return { namespace: NAMESPACE, requestId, type, ...fields };
}

// Last command result per source window, kept in chrome.storage.session.
export const resultKey = (windowId) => `result:${windowId}`;

// Starts the worker if the browser stopped it, so a send command it left at "Closing tabs…"
// is marked interrupted. Pages call it when they see a result still in progress.
export const wakeWorker = (api) => Promise.resolve()
  .then(() => api.runtime.sendMessage({ namespace: NAMESPACE, requestId: crypto.randomUUID(), type: Command.WAKE }))
  .catch(() => {});
