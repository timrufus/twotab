import { Command, createRequest } from "../shared/messages.js";
import { getHostname } from "../shared/urls.js";

const openArchiveButton = document.querySelector("#open-archive");
const domainLabel = document.querySelector("#domain");
const status = document.querySelector("#status");
let source;

async function initialize() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.incognito) throw new Error("Use a regular browser window.");
    source = Object.freeze({ windowId: tab.windowId, tabId: tab.id, hostname: getHostname(tab.url) });
    domainLabel.textContent = source.hostname ?? "Unavailable on this page";
    openArchiveButton.disabled = false;
  } catch (error) {
    domainLabel.textContent = "Domain unavailable";
    status.textContent = error.message || "Could not identify the source tab.";
  }
}

openArchiveButton.addEventListener("click", async () => {
  openArchiveButton.disabled = true;
  status.textContent = "";
  try {
    const response = await chrome.runtime.sendMessage(createRequest(Command.OPEN_ARCHIVE, source));
    if (!response?.ok) throw new Error(response?.error?.message || "Could not open the archive.");
    window.close();
  } catch (error) {
    status.textContent = error.message || "Could not connect to the extension.";
  } finally {
    openArchiveButton.disabled = false;
  }
});

await initialize();
