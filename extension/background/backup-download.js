import { NAMESPACE } from "../shared/messages.js";

export const BACKUP_DOCUMENT = "offscreen/backup.html";

// Blob URLs live in a short-lived offscreen document: large archives do not have to fit in a data URL.
export function createBackupDownload(api) {
  let creating = null;

  async function exists() {
    const contexts = await api.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [api.runtime.getURL(BACKUP_DOCUMENT)],
    });
    return contexts.length > 0;
  }

  async function ensureDocument() {
    if (creating) return creating;
    if (await exists()) return;
    if (creating) return creating;
    creating = api.offscreen.createDocument({
      url: BACKUP_DOCUMENT,
      reasons: ["BLOBS"],
      justification: "Preparing a JSON file for an automatic archive backup.",
    });
    try { await creating; } finally { creating = null; }
  }

  return {
    async start(job, backup) {
      await ensureDocument();
      const response = await api.runtime.sendMessage({
        namespace: NAMESPACE, target: "backup-document", type: "create-url", text: JSON.stringify(backup, null, 2),
      });
      if (!response?.ok || typeof response.url !== "string" || !response.url.startsWith("blob:")) {
        throw new Error("Could not prepare the backup file.");
      }
      return api.downloads.download({
        url: response.url,
        filename: job.fileName,
        saveAs: false,
        conflictAction: "uniquify",
      });
    },

    async find(job) {
      const query = Number.isInteger(job.downloadId)
        ? { id: job.downloadId }
        // The unique job ID also recovers a download started just before the worker was stopped.
        : { filenameRegex: job.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), limit: 10 };
      const downloads = await api.downloads.search(query);
      return downloads.find((item) => item.byExtensionId === api.runtime.id && item.filename.includes(job.id)) ?? null;
    },

    async release() {
      if (await exists()) await api.offscreen.closeDocument();
    },
  };
}
