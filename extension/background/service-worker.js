import { CommandError, createCommandHandler } from "./commands.js";
import { NAMESPACE } from "../shared/messages.js";
import { createArchiveStore } from "./archive-store.js";
import { createAutoBackup, installAutoBackup } from "./auto-backup.js";
import { createBackupDownload } from "./backup-download.js";

const store = createArchiveStore(chrome);
const autoBackup = createAutoBackup(chrome, { store, download: createBackupDownload(chrome) });
const handleCommand = createCommandHandler(chrome, { store, autoBackup });
installAutoBackup(chrome, autoBackup);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.namespace !== NAMESPACE || message.target === "backup-document") return false;

  handleCommand(message, sender).then(
    (data) => sendResponse({ ok: true, data }),
    (error) => {
      if (!(error instanceof CommandError)) console.error("TwoTab command failed:", error);
      sendResponse({
        ok: false,
        error: {
          code: error instanceof CommandError ? error.code : "COMMAND_FAILED",
          message: error instanceof CommandError
            ? error.message
            : "Could not complete the command. Open the menu again.",
        },
      });
    },
  );

  // Keep the response channel open on all supported Chromium versions.
  return true;
});
