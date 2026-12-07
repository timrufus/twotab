// Turns a stored command result into the text shown in the popup and on archive pages.
export function formatResult(result) {
  if (!result || typeof result !== "object") return "";
  if (result.pending) return "Saving tabs…";
  if (result.error) return result.error.message || "Could not complete the command.";
  if (!Number.isInteger(result.saved)) return "";
  if (result.interrupted) {
    return result.collectionSaved
      ? "Operation interrupted. The collection was saved."
      : "Operation interrupted. The collection was not saved. Tabs were left open.";
  }
  if (result.inProgress) return `Collection saved (tabs: ${result.saved}). Closing tabs…`;
  if (result.warning === "ARCHIVE_OPEN_FAILED") {
    return `Collection saved (tabs: ${result.saved}), but the archive could not be opened. Tabs were left open.`;
  }

  const parts = [`Saved tabs: ${result.saved}.`, `Closed: ${result.closed}.`];
  if (result.changed) parts.push(`Left open: ${result.changed} — the URL changed, the page is loading, or the tab moved.`);
  if (result.gone) parts.push(`Already closed: ${result.gone}.`);
  if (result.failed) parts.push(`Could not close: ${result.failed}.`);
  return parts.join(" ");
}

// A send command still running: saving the collection or closing tabs.
export const isUnfinished = (result) => Boolean(result?.pending || result?.inProgress);

// "error" when something did not go as asked and the user should look; "info" otherwise.
export function resultKind(result) {
  if (!result || typeof result !== "object") return "info";
  return result.error || result.interrupted || result.warning || result.changed || result.gone || result.failed
    ? "error"
    : "info";
}

export function showResult(element, result) {
  element.textContent = formatResult(result);
  element.dataset.kind = resultKind(result);
}

// English singular and plural forms.
export function plural(count, [one, many]) {
  return count === 1 ? one : many;
}

// Text for the result of opening a link or a whole collection from the archive page.
// Unopened links of a restore result; a result compacted to free storage keeps only their number.
export const notOpenedCount = (result) => (result?.notOpenedCount ?? 0) + (result?.notOpened?.length ?? 0);

export function formatRestoreResult(result) {
  if (!result || typeof result !== "object") return "";
  if (result.error) return result.error.message || "Could not open the links.";
  if (result.interrupted) return "Opening the collection was interrupted. Tabs already opened will not be opened again.";
  const parts = [`Opened ${result.opened} of ${result.total}.`];
  if (result.windowGone) parts.push("The archive window was closed. Opening stopped.");
  if (notOpenedCount(result)) parts.push(`Not opened: ${notOpenedCount(result)}.`);
  return parts.join(" ");
}

export const restoreResultKind = (result) => (
  result && (result.error || result.interrupted || result.windowGone || notOpenedCount(result)) ? "error" : "info"
);
