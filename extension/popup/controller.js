import { Command, createRequest, resultKey } from "../shared/messages.js";
import { isUnfinished } from "../shared/results.js";
import { getHostname } from "../shared/urls.js";
import { isModeAvailable as isModeAvailableFor } from "../shared/selection.js";

export class PopupError extends Error {}

// The worker stopped or could not be reached before it answered; the command may still have run.
export class ConnectionLostError extends PopupError {}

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
    throw new ConnectionLostError("Could not connect to the extension.");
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
  if (stored && !isUnfinished(stored)) await api.storage.session.remove(key);
  return stored ?? null;
}

// When no answer arrives, the stored result is kept: the restarted worker marks an unfinished
// command as interrupted there, and the popup shows that instead of the connection error.
export async function archiveTabs(api, source, mode) {
  const request = createRequest(Command.ARCHIVE_TABS, source, mode);
  let answered = true;
  try {
    return await send(api, request);
  } catch (error) {
    if (error instanceof ConnectionLostError) answered = false;
    throw error;
  } finally {
    if (answered) await forgetResult(api, source.windowId, request.requestId).catch(() => {});
  }
}

export const openArchive = (api, source) => sendCommand(api, Command.OPEN_ARCHIVE, source);
