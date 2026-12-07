import { SKIP_REASON_TEXT, parseOneTab } from "../shared/onetab.js";

// Preview of the pasted text before the import is confirmed.
export function describePreview(text) {
  const parsed = parseOneTab(text);
  const { collections, linkCount, skipped } = parsed;
  let summary;
  if (!text.trim()) summary = "Paste text from OneTab: OneTab menu → Export URLs.";
  else if (collections.length === 0) summary = `No links to import. Skipped lines: ${skipped.length}.`;
  else {
    summary = `Recognized links: ${linkCount}, collections: ${collections.length}. Skipped lines: ${skipped.length}.`;
  }
  const skippedLines = skipped.map(({ line, text: source, reason }) =>
    `Line ${line}: ${SKIP_REASON_TEXT[reason]} — ${source}`);
  return { summary, skippedLines, canImport: collections.length > 0 };
}

export function formatImportResult(result) {
  if (!result || typeof result !== "object") return "";
  if (result.complete) return `Imported collections: ${result.total}, links: ${result.links}.`;
  const added = Number.isInteger(result.added) ? result.added : "unknown";
  return `${result.error?.message ?? "Import incomplete."} Added collections: ${added} of ${result.total}. `
    + "Retrying resumes this import without duplicates.";
}

/**
 * Wires the import form. `elements`: { textarea, preview, skipped, confirm, retry, result };
 * `send(text, requestId)` resolves to the worker's import result. A confirmed import keeps its
 * requestId so "Retry" resumes the same batch; editing the text starts a new import.
 */
export function attachImportForm(doc, elements, { send, newId = () => crypto.randomUUID() }) {
  const { textarea, preview, skipped, confirm, retry, result } = elements;
  const state = { requestId: null, text: "", busy: false, canImport: false };

  function update() {
    const view = describePreview(textarea.value);
    state.canImport = view.canImport;
    preview.textContent = view.summary;
    skipped.replaceChildren(...view.skippedLines.map((line) => {
      const node = doc.createElement("li");
      node.textContent = line;
      return node;
    }));
    // After a failed import only "Retry" may continue it; a new import of the same text would
    // write the already imported collections again under fresh IDs.
    confirm.disabled = state.busy || !state.canImport || state.requestId !== null;
  }

  async function run() {
    state.busy = true;
    textarea.readOnly = true;
    confirm.disabled = true;
    retry.hidden = true;
    result.textContent = "Importing…";
    result.dataset.kind = "info";
    let outcome;
    try {
      outcome = await send(state.text, state.requestId);
    } catch (error) {
      outcome = { error: { message: error.message } };
    }
    state.busy = false;
    textarea.readOnly = false;
    if (outcome.complete) {
      result.textContent = formatImportResult(outcome);
      result.dataset.kind = "info";
      state.requestId = null;
      textarea.value = "";
    } else {
      result.textContent = outcome.total === undefined ? outcome.error.message : formatImportResult(outcome);
      result.dataset.kind = "error";
      retry.hidden = false;
    }
    update();
  }

  textarea.addEventListener("input", () => {
    if (state.busy) return;
    state.requestId = null;
    retry.hidden = true;
    update();
  });
  confirm.addEventListener("click", () => {
    if (state.busy || !state.canImport || state.requestId !== null) return;
    state.requestId = newId();
    state.text = textarea.value;
    run();
  });
  retry.addEventListener("click", () => {
    if (state.busy || !state.requestId) return;
    run();
  });

  update();
  return state;
}
