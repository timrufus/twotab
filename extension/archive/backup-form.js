import { backupFileName, classifyBackup, parseBackup } from "../shared/backup.js";
import { plural } from "../shared/results.js";

const collectionsLabel = (count) => `${count} ${plural(count, ["collection", "collections"])}`;
const linksLabel = (count) => `${count} ${plural(count, ["link", "links"])}`;

export function formatExportResult(backup) {
  const links = backup.collections.reduce((sum, collection) => sum + collection.items.length, 0);
  const text = `Exported: ${collectionsLabel(backup.collections.length)}, ${linksLabel(links)}.`;
  if (!backup.incomplete) return text;
  return `${text} Export incomplete: skipped corrupted records — ${backup.skippedRecords}.`;
}

/** Saves the backup as a file through a Blob link; no `downloads` permission is needed. */
export function downloadBackup(doc, backup, urls = URL) {
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  const href = urls.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = href;
  link.download = backupFileName(backup.exportedAt);
  link.hidden = true;
  doc.body.append(link);
  link.click();
  link.remove();
  // Revoking right away can cancel a download that has not started yet.
  setTimeout(() => urls.revokeObjectURL(href), 60_000);
}

/** Wires the export button. `request()` resolves to the backup object, `save(backup)` stores it. */
export function attachExport(button, status, { request, save }) {
  let busy = false;
  button.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    status.textContent = "Preparing file…";
    status.dataset.kind = "info";
    try {
      const backup = await request();
      save(backup);
      status.textContent = formatExportResult(backup);
      status.dataset.kind = backup.incomplete ? "error" : "info";
    } catch (error) {
      status.textContent = error.message;
      status.dataset.kind = "error";
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
}

/**
 * Summary before confirmation. `archive` is the page's current view of the archive
 * ({ collections, invalidKeys }); the worker classifies again from storage when importing.
 */
export function describeBackup(text, archive) {
  const parsed = parseBackup(text);
  if (!parsed.ok) return { canImport: false, kind: "error", summary: `File rejected: ${parsed.message} Nothing was written.`, conflicts: [] };
  const { missing, same, conflicts } = classifyBackup(parsed.collections, archive);
  const date = new Date(parsed.backup.exportedAt).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" });
  const parts = [
    `Backup from ${date}: ${collectionsLabel(parsed.collections.length)}, ${linksLabel(parsed.linkCount)}.`,
    `To add: ${missing.length}. Already in the archive: ${same.length}. ID conflicts: ${conflicts.length}.`,
  ];
  if (parsed.backup.incomplete) parts.push(`Backup incomplete: records skipped during export — ${parsed.backup.skippedRecords}.`);
  return {
    canImport: missing.length > 0,
    kind: conflicts.length || parsed.backup.incomplete ? "error" : "info",
    summary: parts.join(" "),
    conflicts: conflicts.map((collection) => collection.id),
  };
}

// Conflicting IDs of a finished import may have been dropped to free storage.session; their number is kept.
const conflictCount = (result) => (result?.conflictCount ?? 0) + (result?.conflicts?.length ?? 0);

export function formatBackupResult(result) {
  if (!result || typeof result !== "object") return "";
  const conflicts = conflictCount(result);
  const tail = `Already in the archive: ${result.skipped}. ID conflicts: ${conflicts}`
    + (conflicts ? " — Existing collections were not changed." : ".");
  if (result.complete) return `Added collections: ${result.added}. ${tail}`;
  const added = Number.isInteger(result.added) ? result.added : "unknown";
  return `${result.error?.message ?? "Import incomplete."} Added collections: ${added} of ${result.planned}. ${tail} `
    + "Retrying resumes this import without duplicates.";
}

/**
 * Wires the backup import. `elements`: { file, preview, conflicts, confirm, retry, result };
 * `readFile(file)` resolves to its text, `getArchive()` returns the current archive view,
 * `send(text, requestId)` resolves to the worker's result. A confirmed import keeps its requestId
 * so "Retry" resumes the same batch; choosing a file again starts a new import.
 */
export function attachBackupForm(doc, elements, { send, readFile, getArchive, newId = () => crypto.randomUUID() }) {
  const { file, preview, conflicts, confirm, retry, result } = elements;
  const state = { requestId: null, text: "", busy: false, canImport: false };

  function showConflicts(ids) {
    conflicts.replaceChildren(...ids.map((id) => {
      const node = doc.createElement("li");
      node.textContent = `Conflict: collection ${id} already exists in the archive with different content.`;
      return node;
    }));
  }

  function update() {
    if (!state.text) {
      preview.textContent = "";
      state.canImport = false;
      showConflicts([]);
    } else {
      const view = describeBackup(state.text, getArchive());
      state.canImport = view.canImport;
      preview.textContent = view.summary;
      preview.dataset.kind = view.kind;
      showConflicts(view.conflicts);
    }
    confirm.disabled = state.busy || !state.canImport;
  }

  async function run() {
    state.busy = true;
    file.disabled = true;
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
    file.disabled = false;
    if (outcome.complete) {
      result.textContent = formatBackupResult(outcome);
      result.dataset.kind = conflictCount(outcome) ? "error" : "info";
      showConflicts(outcome.conflicts ?? []);
      state.requestId = null;
      state.text = "";
      state.canImport = false;
      file.value = "";
      preview.textContent = "";
      confirm.disabled = true;
      return;
    }
    result.textContent = outcome.total === undefined ? outcome.error.message : formatBackupResult(outcome);
    result.dataset.kind = "error";
    retry.hidden = false;
    confirm.disabled = !state.canImport;
  }

  file.addEventListener("change", async () => {
    if (state.busy) return;
    state.requestId = null;
    retry.hidden = true;
    result.textContent = "";
    const chosen = file.files?.[0];
    let text = "";
    let failed = false;
    try {
      text = chosen ? await readFile(chosen) : "";
    } catch {
      failed = true;
    }
    // A file chosen while this one was still being read wins.
    if (file.files?.[0] !== chosen) return;
    state.text = text;
    if (failed) {
      result.textContent = "Could not read the file.";
      result.dataset.kind = "error";
    }
    update();
  });
  confirm.addEventListener("click", () => {
    if (state.busy || !state.canImport) return;
    state.requestId = newId();
    run();
  });
  retry.addEventListener("click", () => {
    if (state.busy || !state.requestId) return;
    run();
  });

  update();
  return { state, refresh: () => { if (!state.busy) update(); } };
}
