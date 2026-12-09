import { defaultAutoBackupState, formatAutoBackupStatus } from "../shared/auto-backup.js";

export function attachAutoBackupForm(elements, { getState, configure, saveNow, requestPermission, showDownload, watch }) {
  const { toggle, retry, show, status, lastFile } = elements;
  let state = defaultAutoBackupState();
  let busy = false;
  let loaded = false;
  let revision = 0;

  function render() {
    toggle.textContent = state.enabled ? "Disable automatic backups" : "Enable automatic backups";
    toggle.disabled = busy || !loaded;
    retry.textContent = state.phase === "permission" ? "Allow access" : "Back up now";
    retry.disabled = busy || !loaded || !state.enabled || (Boolean(state.job) && !["error", "permission"].includes(state.phase));
    show.disabled = busy || !loaded || !Number.isInteger(state.lastDownloadId) || state.phase === "permission";
    status.textContent = formatAutoBackupStatus(state);
    status.dataset.kind = state.error ? "error" : "info";
    lastFile.textContent = state.lastFileName ? `File: ${state.lastFileName}` : "";
  }

  async function refresh() {
    const before = revision;
    const next = await getState();
    if (revision === before) state = next;
    loaded = true;
    render();
  }

  async function run(action) {
    if (busy || !loaded) return;
    busy = true;
    render();
    let failure = null;
    try {
      await action();
      await refresh();
    } catch (error) {
      failure = error.message || "Could not change the automatic backup setting.";
    } finally {
      busy = false;
      render();
      if (failure) {
        status.textContent = failure;
        status.dataset.kind = "error";
      }
    }
  }

  async function enableWithPermission() {
    // Called directly from the click handler, before any asynchronous work consumes the user gesture.
    if (!await requestPermission()) {
      throw new Error("Download access was not granted. Automatic backups require this permission.");
    }
    await configure(true);
  }

  toggle.addEventListener("click", () => run(() => state.enabled ? configure(false) : enableWithPermission()));
  retry.addEventListener("click", () => {
    if (!retry.disabled) return run(state.phase === "permission" ? enableWithPermission : saveNow);
  });
  show.addEventListener("click", () => {
    if (!show.disabled) return run(() => showDownload(state.lastDownloadId));
  });

  const unsubscribe = watch((next) => {
    revision++;
    state = next ?? defaultAutoBackupState();
    loaded = true;
    render();
  });
  render();
  const ready = refresh().catch((error) => {
    status.textContent = error.message || "Could not read the automatic backup settings. Refresh this page.";
    status.dataset.kind = "error";
  });
  return { ready, dispose: unsubscribe };
}
