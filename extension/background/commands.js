import { ARCHIVE_PATH, ArchiveMode, Command, NAMESPACE } from "../shared/messages.js";
import { getHostname } from "../shared/urls.js";
import { selectTabs } from "../shared/selection.js";
import { createArchiveStore } from "./archive-store.js";
import { createArchiveTabs } from "./archive-tabs.js";
import { createRestoreTabs } from "./restore-tabs.js";
import { createImporter } from "./import-collections.js";
import { parseOneTab } from "../shared/onetab.js";
import { buildBackup, parseBackup } from "../shared/backup.js";
import { CommandError } from "./errors.js";

export { CommandError };

// Upper bound on import text. It is above the 10 MB storage.local quota on purpose: a pretty-printed
// backup of a full archive is larger than the archive itself and must still be accepted.
const MAX_IMPORT_TEXT = 32 * 1024 * 1024;

function checkImportText(text, unreadable) {
  if (typeof text !== "string") throw new CommandError("INVALID_REQUEST", unreadable);
  if (text.length > MAX_IMPORT_TEXT) {
    throw new CommandError("IMPORT_TOO_LARGE", "The import exceeds 32 MB. Split the data into smaller parts.");
  }
}

const reopenMenu = () => new CommandError(
  "SOURCE_CHANGED",
  "The source tab has changed. Open the extension menu again.",
);

export async function validateWindow(api, windowId) {
  if (!Number.isInteger(windowId) || windowId < 0) throw reopenMenu();

  let window;
  try {
    window = await api.windows.get(windowId);
  } catch {
    throw reopenMenu();
  }

  if (window.incognito || window.type !== "normal") {
    throw new CommandError("UNSUPPORTED_WINDOW", "Use a regular browser window.");
  }
}

export async function validateSource(api, source, mode) {
  if (!Object.values(ArchiveMode).includes(mode)) {
    throw new CommandError("INVALID_MODE", "Unknown tab archiving mode.");
  }
  await validateWindow(api, source?.windowId);
  if (source.hostname !== null && typeof source.hostname !== "string") throw reopenMenu();
  if (mode === ArchiveMode.ALL) return;
  if (!Number.isInteger(source.tabId) || source.tabId < 0) throw reopenMenu();

  let tab;
  try {
    tab = await api.tabs.get(source.tabId);
  } catch {
    throw reopenMenu();
  }
  if (tab.incognito || tab.windowId !== source.windowId) throw reopenMenu();

  if (mode === ArchiveMode.CURRENT || mode === ArchiveMode.SAME_DOMAIN) {
    const hostname = getHostname(tab.url);
    if (!hostname || hostname !== source.hostname || tab.pendingUrl || tab.status === "loading") {
      throw reopenMenu();
    }
  }
}

// Snapshot the source window at execution time and apply the shared selection rules.
export async function collectTabs(api, source, mode) {
  await validateSource(api, source, mode);
  const tabs = await api.tabs.query({ windowId: source.windowId });
  const result = selectTabs({
    mode, sourceTabId: source.tabId, hostname: source.hostname, windowId: source.windowId, tabs,
  });
  // The mode is already checked by validateSource; any other problem means the source changed.
  if (!result.ok) throw reopenMenu();
  if (result.tabs.length === 0) throw new CommandError("NO_TABS", "No eligible tabs.");
  return result.tabs;
}

export function createCommandHandler(api, { store = createArchiveStore(api), autoBackup } = {}) {
  const openingArchives = new Map();

  async function openArchive(windowId) {
    await validateWindow(api, windowId);
    const url = api.runtime.getURL(ARCHIVE_PATH);
    const tabs = await api.tabs.query({ windowId });
    // A tab that is still loading has its address only in pendingUrl.
    const existing = tabs.find((tab) => (tab.pendingUrl || tab.url)?.split(/[?#]/, 1)[0] === url);
    const tab = existing
      ? await api.tabs.update(existing.id, { active: true })
      : await api.tabs.create({ windowId, url, active: true });
    return { tabId: tab.id, windowId };
  }

  async function openArchiveOnce(windowId) {
    if (openingArchives.has(windowId)) return openingArchives.get(windowId);
    const operation = openArchive(windowId);
    openingArchives.set(windowId, operation);
    try {
      return await operation;
    } finally {
      openingArchives.delete(windowId);
    }
  }

  const archiveTabs = createArchiveTabs(api, { store, collectTabs, openArchive: openArchiveOnce });
  const restoreTabs = createRestoreTabs(api, { store, validateWindow });
  const { importCollections, importBackup } = createImporter(api, { store });

  // Restore and delete come only from an archive page; its own window is the target window.
  function archivePageWindow(sender) {
    const archiveUrl = api.runtime.getURL(ARCHIVE_PATH);
    if (!sender.tab || !Number.isInteger(sender.tab.windowId) || sender.url?.split(/[?#]/, 1)[0] !== archiveUrl) {
      throw new CommandError("INVALID_SENDER", "This command is only available on the archive page.");
    }
    return sender.tab.windowId;
  }

  const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256;
  function readTarget(message, { allowItem }) {
    const { collectionId, itemId } = message;
    if (!isId(collectionId) || (itemId !== undefined && (!allowItem || !isId(itemId)))) {
      throw new CommandError("INVALID_REQUEST", "Could not read the command.");
    }
    return { collectionId, itemId };
  }

  async function deleteEntries(message) {
    const { collectionId, itemId } = readTarget(message, { allowItem: true });
    try {
      return itemId === undefined
        ? await store.deleteCollection(collectionId)
        : await store.deleteItems(collectionId, [itemId]);
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError("DELETE_FAILED", "Could not delete from the archive. Try again.");
    }
  }

  // The worker parses the text again instead of trusting the page's preview. A repeated request
  // with the same requestId and text resumes the planned batch.
  function importOneTab(message) {
    checkImportText(message.text, "Could not read the import text.");
    return importCollections({
      requestId: message.requestId,
      text: message.text,
      buildDrafts() {
        const { collections } = parseOneTab(message.text);
        if (collections.length === 0) throw new CommandError("NOTHING_TO_IMPORT", "The text contains no links to import.");
        return collections;
      },
    });
  }

  // The snapshot is read inside the storage queue; unreadable records are counted, never exported.
  async function exportArchive() {
    let snapshot;
    try {
      snapshot = await store.snapshot();
    } catch {
      throw new CommandError("EXPORT_FAILED", "Could not read the archive for export. Try again.");
    }
    return buildBackup({ collections: snapshot.collections, skippedRecords: snapshot.invalidKeys.length });
  }

  // The worker checks the file again instead of trusting the page's preview. An invalid file or an
  // unsupported version writes nothing. A repeated requestId with the same file resumes the planned batch.
  function restoreBackup(message) {
    checkImportText(message.text, "Could not read the backup file.");
    return importBackup({
      requestId: message.requestId,
      text: message.text,
      readBackup() {
        const parsed = parseBackup(message.text);
        if (!parsed.ok) throw new CommandError("INVALID_BACKUP", parsed.message);
        return parsed.collections;
      },
    });
  }

  return async function handleCommand(message, sender) {
    if (sender?.id !== api.runtime.id || !sender.url?.startsWith(api.runtime.getURL(""))) {
      throw new CommandError("INVALID_SENDER", "This command is unavailable in this context.");
    }
    if (sender.tab?.incognito) {
      throw new CommandError("UNSUPPORTED_WINDOW", "Use a regular browser window.");
    }
    if (message?.namespace !== NAMESPACE || typeof message.requestId !== "string"
      || !message.requestId || message.requestId.length > 128) {
      throw new CommandError("INVALID_REQUEST", "Could not read the command.");
    }

    switch (message.type) {
      // Any message starts a stopped worker, which marks commands it left unfinished as interrupted.
      case Command.WAKE:
        return null;
      case Command.OPEN_ARCHIVE:
        return openArchiveOnce(message.source?.windowId);
      case Command.ARCHIVE_TABS:
        return archiveTabs(message);
      case Command.RESTORE: {
        const windowId = archivePageWindow(sender);
        const { collectionId, itemId } = readTarget(message, { allowItem: true });
        return restoreTabs({ requestId: message.requestId, collectionId, itemId, windowId });
      }
      case Command.DELETE:
        archivePageWindow(sender);
        return deleteEntries(message);
      case Command.IMPORT_ONETAB:
        archivePageWindow(sender);
        return importOneTab(message);
      case Command.EXPORT_ARCHIVE:
        archivePageWindow(sender);
        return exportArchive();
      case Command.IMPORT_BACKUP:
        archivePageWindow(sender);
        return restoreBackup(message);
      case Command.AUTO_BACKUP_STATUS:
      case Command.AUTO_BACKUP_CONFIGURE:
      case Command.AUTO_BACKUP_NOW:
        archivePageWindow(sender);
        if (!autoBackup) throw new CommandError("AUTO_BACKUP_UNAVAILABLE", "Automatic backups are unavailable. Reload the extension.");
        if (message.type === Command.AUTO_BACKUP_STATUS) return autoBackup.getState();
        if (message.type === Command.AUTO_BACKUP_CONFIGURE) return autoBackup.setEnabled(message.enabled);
        return autoBackup.saveNow();
      default:
        throw new CommandError("UNKNOWN_COMMAND", "Unknown extension command.");
    }
  };
}
