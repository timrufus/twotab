import { Command, createRequest } from "../shared/messages.js";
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

export async function sendCommand(api, type, source, mode) {
  let response;
  try {
    response = await api.runtime.sendMessage(createRequest(type, source, mode));
  } catch {
    throw new PopupError("Could not connect to the extension.");
  }
  if (!response?.ok) throw new PopupError(response?.error?.message || "Could not complete the command.");
  return response.data;
}

export const archiveTabs = (api, source, mode) => sendCommand(api, Command.ARCHIVE_TABS, source, mode);
export const openArchive = (api, source) => sendCommand(api, Command.OPEN_ARCHIVE, source);
