import { resultKey } from "../shared/messages.js";
import { showResult } from "../shared/results.js";

// Shows the latest command result of this page's window, including progress after the popup closed.
const status = document.querySelector("#status");
const tab = await chrome.tabs.getCurrent().catch(() => null);

if (tab && Number.isInteger(tab.windowId)) {
  const key = resultKey(tab.windowId);
  let changed = false;
  chrome.storage.session.onChanged.addListener((changes) => {
    if (!(key in changes)) return;
    changed = true;
    showResult(status, changes[key].newValue);
  });
  const stored = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (!changed) showResult(status, stored);
}
