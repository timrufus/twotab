import { archiveTabs, captureSource, domainLabel, isModeAvailable, openArchive, takeLastResult } from "./controller.js";
import { showResult } from "../shared/results.js";

const openArchiveButton = document.querySelector("#open-archive");
const modeButtons = [...document.querySelectorAll("button[data-mode]")];
const domainText = document.querySelector("#domain");
const status = document.querySelector("#status");
let source;
let busy = false;

function render() {
  openArchiveButton.disabled = busy || !source;
  for (const button of modeButtons) button.disabled = busy || !isModeAvailable(source, button.dataset.mode);
}

async function run(action, progress = null) {
  if (busy || !source) return;
  busy = true;
  showResult(status, progress);
  render();
  try {
    showResult(status, await action());
  } catch (error) {
    showResult(status, { error: { message: error.message } });
  } finally {
    busy = false;
    render();
  }
}

try {
  source = await captureSource(chrome);
  domainText.textContent = domainLabel(source);
  showResult(status, await takeLastResult(chrome, source.windowId).catch(() => null));
} catch (error) {
  domainText.textContent = "Domain unavailable";
  showResult(status, { error: { message: error.message || "Could not identify the source tab." } });
}
render();

openArchiveButton.addEventListener("click", () => run(async () => {
  await openArchive(chrome, source);
  window.close();
}));

// Closing the popup does not cancel a command: the worker finishes it and stores the result.
for (const button of modeButtons) {
  button.addEventListener("click", () => run(
    () => archiveTabs(chrome, source, button.dataset.mode),
    { pending: true },
  ));
}
