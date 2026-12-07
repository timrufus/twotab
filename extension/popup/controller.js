import { Command, createRequest, resultKey } from "../shared/messages.js";
import { getHostname } from "../shared/urls.js";
import { isModeAvailable as isModeAvailableFor } from "../shared/selection.js";

export class PopupError extends Error {}

// Captured once when the popup opens; later commands must act on this exact context.
export async function captureSource(api) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.incognito || !Number.isInteger(tab.windowId) || !Number.isInteger(tab.id)) {
    throw new PopupError("Use a regular browser window.");
  }
  return Object.freeze({ windowId: tab.windowId, tabId: tab.id, hostname: getHostname(tab.url) });
}

export const isModeAvailable = (source, mode) => Boolean(source) && isModeAvailableFor(mode, source.hostname);

// The same normalized hostname the worker compares against; null on browser pages.
export const domainLabel = (source) => source?.hostname ?? "Unavailable on this page";

async function send(api, request) {
  let response;
  try {
    response = await api.runtime.sendMessage(request);
  } catch {
    throw new PopupError("Could not connect to the extension.");
  }
  if (!response?.ok) throw new PopupError(response?.error?.message || "Could not complete the command.");
  return response.data;
}

export const sendCommand = (api, type, source, mode) => send(api, createRequest(type, source, mode));

// Drops the stored result of a request whose answer this popup has already shown.
export async function forgetResult(api, windowId, requestId) {
  const key = resultKey(windowId);
  const stored = (await api.storage.session.get(key))[key];
  if (stored?.requestId === requestId) await api.storage.session.remove(key);
}

// A result left for a popup that closed before the command finished. Shown once;
// a command still in progress stays visible until it finishes.
export async function takeLastResult(api, windowId) {
  const key = resultKey(windowId);
  const stored = (await api.storage.session.get(key))[key];
  if (stored && !stored.inProgress) await api.storage.session.remove(key);
  return stored ?? null;
}

export async function archiveTabs(api, source, mode) {
  const request = createRequest(Command.ARCHIVE_TABS, source, mode);
  try {
    return await send(api, request);
  } finally {
    await forgetResult(api, source.windowId, request.requestId).catch(() => {});
  }
}

export const openArchive = (api, source) => sendCommand(api, Command.OPEN_ARCHIVE, source);
