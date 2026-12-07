export const NAMESPACE = "twotab";
export const ARCHIVE_PATH = "archive/index.html";

export const Command = Object.freeze({
  OPEN_ARCHIVE: "open-archive",
  ARCHIVE_TABS: "archive-tabs",
});

export const ArchiveMode = Object.freeze({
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

// Last command result per source window, kept in chrome.storage.session.
export const resultKey = (windowId) => `result:${windowId}`;
