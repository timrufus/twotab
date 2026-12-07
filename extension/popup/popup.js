import { archiveTabs, captureSource, isModeAvailable, openArchive } from "./controller.js";

const openArchiveButton = document.querySelector("#open-archive");
const modeButtons = [...document.querySelectorAll("button[data-mode]")];
const domainLabel = document.querySelector("#domain");
const status = document.querySelector("#status");
let source;
let busy = false;

function render() {
  openArchiveButton.disabled = busy || !source;
  for (const button of modeButtons) button.disabled = busy || !isModeAvailable(source, button.dataset.mode);
}

async function run(action) {
  if (busy || !source) return;
  busy = true;
  status.textContent = "";
  render();
  try {
    await action();
  } catch (error) {
    status.textContent = error.message || "Could not complete the command.";
  } finally {
    busy = false;
    render();
  }
}

try {
  source = await captureSource(chrome);
  domainLabel.textContent = source.hostname ?? "Unavailable on this page";
} catch (error) {
  domainLabel.textContent = "Domain unavailable";
  status.textContent = error.message || "Could not identify the source tab.";
}
render();

openArchiveButton.addEventListener("click", () => run(async () => {
  await openArchive(chrome, source);
  window.close();
}));

for (const button of modeButtons) {
  button.addEventListener("click", () => run(() => archiveTabs(chrome, source, button.dataset.mode)));
}
