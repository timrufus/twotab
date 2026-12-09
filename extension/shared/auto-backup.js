export const AUTO_BACKUP_KEY = "settings:autoBackup";
export const AUTO_BACKUP_ALARM = "twotab-auto-backup";
export const AUTO_BACKUP_DIRECTORY = "TwoTab";

export function defaultAutoBackupState() {
  return {
    version: 1,
    enabled: false,
    pending: false,
    revision: 0,
    phase: "off",
    job: null,
    lastSavedAt: null,
    lastFileName: null,
    lastDownloadId: null,
    lastHash: null,
    error: null,
  };
}

export function autoBackupFileName(date, id) {
  const timestamp = date.toISOString().replace(/[:.]/g, "-");
  return `${AUTO_BACKUP_DIRECTORY}/twotab-${timestamp}-${id}.json`;
}

export function formatAutoBackupStatus(state) {
  if (!state.enabled && !state.job) return "Automatic backups are disabled.";
  if (state.error) return state.error;
  if (state.job) return "Saving backup…";
  if (state.pending) return "Changes detected. Preparing a backup…";
  if (state.lastSavedAt) {
    const date = new Date(state.lastSavedAt).toLocaleString("en-US");
    return `Latest backup saved: ${date}.`;
  }
  return "Automatic backups are enabled.";
}
