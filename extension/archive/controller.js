import { Command, createArchivePageRequest } from "../shared/messages.js";
import { isCollectionKey, readArchive } from "../shared/archive-format.js";

export class ArchivePageError extends Error {}

// Reads every collection and reports unreadable records without touching them.
export async function loadArchive(api) {
  return readArchive(await api.storage.local.get(null));
}

// Calls onChange when any collection changes, including changes made from another window.
export function watchArchive(api, onChange) {
  const listener = (changes) => {
    if (Object.keys(changes).some(isCollectionKey)) onChange();
  };
  api.storage.local.onChanged.addListener(listener);
  return () => api.storage.local.onChanged.removeListener(listener);
}

async function send(api, type, fields, requestId) {
  let response;
  try {
    response = await api.runtime.sendMessage(createArchivePageRequest(type, fields, requestId));
  } catch {
    throw new ArchivePageError("Could not connect to the extension. Refresh this page.");
  }
  if (!response?.ok) throw new ArchivePageError(response?.error?.message || "Could not complete the command.");
  return response.data;
}

const target = (collectionId, itemId) => (itemId === undefined ? { collectionId } : { collectionId, itemId });

// The worker opens tabs in this page's window: one link in an active tab, a collection in the background.
export const restore = (api, collectionId, itemId) => send(api, Command.RESTORE, target(collectionId, itemId));

// Only IDs go to the worker; it removes them from a fresh copy of the collection.
export const deleteEntry = (api, collectionId, itemId) => send(api, Command.DELETE, target(collectionId, itemId));

// The same requestId continues a partly written import instead of starting a new one.
export const importOneTab = (api, text, requestId) => send(api, Command.IMPORT_ONETAB, { text }, requestId);

// The worker reads the snapshot inside its storage queue and returns the backup object.
export const exportArchive = (api) => send(api, Command.EXPORT_ARCHIVE, {});

// The same requestId continues a partly written backup import with the same IDs and order.
export const importBackup = (api, text, requestId) => send(api, Command.IMPORT_BACKUP, { text }, requestId);

export const autoBackupStatus = (api) => send(api, Command.AUTO_BACKUP_STATUS, {});
export const configureAutoBackup = (api, enabled) => send(api, Command.AUTO_BACKUP_CONFIGURE, { enabled });
export const saveAutoBackupNow = (api) => send(api, Command.AUTO_BACKUP_NOW, {});

export async function storageUsage(api) {
  const local = api.storage.local;
  if (typeof local.getBytesInUse !== "function") return null;
  const used = await local.getBytesInUse(null);
  return { used, quota: local.QUOTA_BYTES ?? 10 * 1024 * 1024 };
}

export function formatUsage({ used, quota }) {
  const mb = (bytes) => (bytes / (1024 * 1024)).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return `Used ${mb(used)} of ${mb(quota)} MB`;
}
