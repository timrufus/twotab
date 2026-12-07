import { ARCHIVE_PATH, ArchiveMode, Command, NAMESPACE } from "../shared/messages.js";
import { getHostname } from "../shared/urls.js";
import { SelectionProblem, selectTabs } from "../shared/selection.js";

export class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CommandError";
    this.code = code;
  }
}

const reopenMenu = () => new CommandError(
  "SOURCE_CHANGED",
  "The source tab has changed. Open the extension menu again.",
);

async function validateWindow(api, windowId) {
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

  if (mode === ArchiveMode.SAME_DOMAIN) {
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
  if (!result.ok) {
    if (result.problem === SelectionProblem.INVALID_MODE) {
      throw new CommandError("INVALID_MODE", "Unknown tab archiving mode.");
    }
    throw reopenMenu();
  }
  if (result.tabs.length === 0) throw new CommandError("NO_TABS", "No eligible tabs.");
  return result.tabs;
}

export function createCommandHandler(api) {
  const openingArchives = new Map();

  async function openArchive(windowId) {
    await validateWindow(api, windowId);
    const url = api.runtime.getURL(ARCHIVE_PATH);
    const tabs = await api.tabs.query({ windowId });
    const existing = tabs.find((tab) => tab.url?.split(/[?#]/, 1)[0] === url);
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
      case Command.OPEN_ARCHIVE:
        return openArchiveOnce(message.source?.windowId);
      case Command.ARCHIVE_TABS:
        await collectTabs(api, message.source, message.mode);
        // Enable the UI only after save-before-close is implemented and tested.
        throw new CommandError("NOT_IMPLEMENTED", "Saving tabs is not available yet.");
      default:
        throw new CommandError("UNKNOWN_COMMAND", "Unknown extension command.");
    }
  };
}
