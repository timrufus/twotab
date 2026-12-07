import { CommandError, createCommandHandler } from "./commands.js";
import { NAMESPACE } from "../shared/messages.js";

const handleCommand = createCommandHandler(chrome);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.namespace !== NAMESPACE) return false;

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
