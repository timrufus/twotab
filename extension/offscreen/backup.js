import { NAMESPACE } from "../shared/messages.js";

let currentUrl = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.namespace !== NAMESPACE || message.target !== "backup-document") return false;
  if (sender.id !== chrome.runtime.id || message.type !== "create-url" || typeof message.text !== "string") {
    sendResponse({ ok: false });
    return false;
  }
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = URL.createObjectURL(new Blob([message.text], { type: "application/json" }));
  sendResponse({ ok: true, url: currentUrl });
  return false;
});
