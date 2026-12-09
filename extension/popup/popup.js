import {
  archiveTabs, captureSource, ConnectionLostError, domainLabel, isModeAvailable, openArchive, takeLastResult,
} from "./controller.js";
import { isUnfinished, showResult } from "../shared/results.js";
import { resultKey, wakeWorker } from "../shared/messages.js";

const openArchiveButton = document.querySelector("#open-archive");
const modeButtons = [...document.querySelectorAll("button[data-mode]")];
const domainText = document.querySelector("#domain");
const status = document.querySelector("#status");
let source;
let busy = false;
let following = false;

function render() {
  openArchiveButton.disabled = busy || !source;
  for (const button of modeButtons) button.disabled = busy || !isModeAvailable(source, button.dataset.mode);
}

async function run(action, progress = null) {
  if (busy || !source) return;
  busy = true;
  showResult(status, progress);
  render();
  let lost = false;
  try {
    showResult(status, await action());
  } catch (error) {
    lost = error instanceof ConnectionLostError;
    showResult(status, { error: { message: error.message } });
  } finally {
    busy = false;
    render();
  }
  if (lost) await recoverResult(true);
}

// The worker may have stopped mid-command: show the stored result and follow it until it is final.
// After a lost connection nothing may be stored yet (the worker stopped while saving), so the
// result is followed anyway: the restarted worker writes the interrupted state there.
async function recoverResult(lost = false) {
  const last = await takeLastResult(chrome, source.windowId).catch(() => null);
  if (last) showResult(status, last);
  if (lost || isUnfinished(last)) followResult(source.windowId);
}

try {
  source = await captureSource(chrome);
  domainText.textContent = domainLabel(source);
  domainText.title = domainText.textContent;
  await recoverResult();
} catch (error) {
  domainText.textContent = "Domain unavailable";
  showResult(status, { error: { message: error.message || "Could not identify the source tab." } });
}
render();

// A command left in progress by a closed popup: show how it ends, even if the worker was stopped.
function followResult(windowId) {
  if (following) return;
  following = true;
  const key = resultKey(windowId);
  chrome.storage.session.onChanged.addListener((changes) => {
    const next = changes[key]?.newValue;
    if (busy || next === undefined) return;
    showResult(status, next);
  });
  wakeWorker(chrome);
}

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
