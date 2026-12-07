import { backupCollection, buildCollection, isQuotaError } from "./archive-store.js";
import { CommandError } from "./errors.js";
import { IMPORT_PREFIX, releaseSessionSpace, writeWithSpace } from "./session-space.js";

const importKey = (requestId) => `${IMPORT_PREFIX}${requestId}`;
// Default storage.session quota, used when the API does not expose QUOTA_BYTES.
const SESSION_QUOTA_BYTES = 10 * 1024 * 1024;

const notStarted = () => new CommandError("IMPORT_FAILED", "Could not start the import. Nothing was added.");
const changed = () => new CommandError("IMPORT_CHANGED",
  "The retry data differs from the original import. Start a new import.");
const expired = () => new CommandError("IMPORT_EXPIRED",
  "This import can no longer be resumed because the browser needed storage space. Some collections may already be in the archive — "
  + "check it before starting a new import.");

async function fingerprint(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Imports batches of collections (OneTab text or a backup) on top of the archive. For each requestId the IDs and sortOrder
 * values are assigned once and kept in storage.session, so a repeated or resumed request in the
 * same browser session writes only what is missing, with the same IDs and order. The stored plan
 * holds only IDs and sortOrder values plus a hash of the text: the content is rebuilt from the
 * text the page sends again, so the plan stays small for any archive size.
 * Progress is checked against the keys in storage.local, not against a counter.
 */
export function createImporter(api, { store }) {
  const session = api.storage.session;
  const running = new Map();

  // A batch started by a previous worker instance is not continued on its own;
  // it can be resumed by repeating the same request.
  const ready = (async () => {
    const items = await session.get(null);
    const updates = {};
    for (const [key, record] of Object.entries(items)) {
      if (key.startsWith(IMPORT_PREFIX) && record?.status === "importing") {
        updates[key] = { ...record, status: "interrupted" };
      }
    }
    if (Object.keys(updates).length) await session.set(updates);
  })().catch((error) => console.error("TwoTab could not recover interrupted imports:", error));

  // A new OneTab batch: fresh IDs, one creation time, a reserved sortOrder range.
  async function planDrafts(drafts) {
    const createdAt = Date.now();
    const base = await store.reserveSortOrders(drafts.length);
    // The first collection of the batch gets the highest value and is shown on top.
    const planned = drafts.map((_, index) => ({ id: crypto.randomUUID(), sortOrder: base + drafts.length - 1 - index }));
    return { createdAt, planned };
  }

  function buildDraftCollections(record, drafts) {
    if (drafts.length !== record.planned.length) return null;
    return drafts.map((tabs, index) => buildCollection({ ...record.planned[index], createdAt: record.createdAt, tabs }));
  }

  function buildBackupCollections(record, incoming) {
    const byId = new Map(incoming.map((collection) => [collection.id, collection]));
    const collections = [];
    for (const { id, sortOrder } of record.planned) {
      const collection = byId.get(id);
      if (!collection) return null;
      collections.push(backupCollection(collection, sortOrder));
    }
    return collections;
  }

  async function createPlan(requestId, kind, hash, buildPlan) {
    let plan;
    try {
      plan = await buildPlan();
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw notStarted();
    }
    const record = { requestId, kind, status: "importing", hash, ...plan };
    const tooLarge = () => new CommandError("IMPORT_TOO_LARGE", "The import is too large: its plan does not fit in the "
      + "browser’s session storage. Split the data into smaller parts. Nothing was added.");
    // A plan may take at most half of storage.session, so archive commands and the import's own
    // final status still have room while it runs. A larger one is refused before other plans are released.
    const size = new TextEncoder().encode(importKey(requestId) + JSON.stringify(record)).length;
    if (size > (session.QUOTA_BYTES ?? SESSION_QUOTA_BYTES) / 2) throw tooLarge();
    const save = () => session.set({ [importKey(requestId)]: record });
    try {
      await save();
    } catch (error) {
      if (!isQuotaError(error)) throw notStarted();
      // Make room by releasing plans of earlier unfinished imports, then try once more.
      try {
        if (await releaseSessionSpace(session)) {
          await save();
          return record;
        }
      } catch (retryError) {
        if (!isQuotaError(retryError)) throw notStarted();
      }
      throw tooLarge();
    }
    return record;
  }

  async function execute({ requestId, kind, text, read, plan, build, summarize }) {
    const key = importKey(requestId);
    const existing = (await session.get(key))[key];
    if (existing?.status === "done") return existing.result;
    if (existing?.status === "expired") throw expired();

    const hash = await fingerprint(text);
    if (existing && existing.hash !== hash) throw changed();
    // The text is read again on every attempt; a resumed import must yield the planned batch.
    const input = read();
    let record;
    if (existing) {
      record = { ...existing, status: "importing" };
      await session.set({ [key]: record }).catch(() => {});
    } else {
      record = await createPlan(requestId, kind, hash, () => plan(input));
    }
    const collections = build(record, input);
    if (!collections) throw changed();

    let failure = null;
    for (const collection of collections) {
      try {
        await store.writeCollectionIfMissing(collection);
      } catch (error) {
        failure = error;
        break;
      }
    }

    // Progress is taken from storage: a collection counts as added only with the planned content.
    const check = await store.checkCollections(collections).catch(() => null);
    const added = check ? check.present : null;
    const lateConflicts = check ? check.conflicts : [];
    const complete = !failure && check !== null && added + lateConflicts.length === collections.length;
    const result = summarize({ record, collections, added, lateConflicts, complete });
    if (!complete) {
      result.error = isQuotaError(failure)
        ? { code: "STORAGE_FULL", message: "Not enough space in the archive. Delete unneeded collections and retry the import." }
        : { code: "IMPORT_PARTIAL", message: "Could not save all collections. Retry the import." };
    }
    // A finished batch no longer needs its plan; only the result is kept for repeated delivery.
    const next = complete ? { requestId, status: "done", result } : { ...record, status: "partial", result };
    await writeWithSpace(session, () => session.set({ [key]: next })).catch(() => {});
    return result;
  }

  function run(request) {
    if (running.has(request.requestId)) return running.get(request.requestId);
    const operation = (async () => {
      await ready;
      return execute(request);
    })();
    running.set(request.requestId, operation);
    const forget = () => running.delete(request.requestId);
    operation.then(forget, forget);
    return operation;
  }

  const linkCount = (collections) => collections.reduce((sum, collection) => sum + collection.items.length, 0);

  return {
    /**
     * `buildDrafts()` returns an array of link arrays parsed from `text`; it is called on every
     * attempt, and a resumed request must send the same text.
     * Resolves to { requestId, total, added, links, complete, error? }.
     */
    importCollections({ requestId, text, buildDrafts }) {
      return run({
        requestId,
        kind: "onetab",
        text,
        read: buildDrafts,
        plan: planDrafts,
        build: buildDraftCollections,
        summarize: ({ collections, added, complete }) => ({
          requestId, total: collections.length, added, complete, links: linkCount(collections),
        }),
      });
    },

    /**
     * `readBackup()` returns the checked backup collections of `text` in file order; it is called
     * on every attempt, and a resumed request must send the same text. Collections keep their IDs
     * and content; existing records are never replaced.
     * Resolves to { requestId, total, planned, added, skipped, conflicts, links, complete, error? }; a finished
     * result replayed after storage.session ran short may carry conflictCount with an emptied conflicts list.
     */
    importBackup({ requestId, text, readBackup }) {
      return run({
        requestId,
        kind: "backup",
        text,
        read: readBackup,
        plan: async (incoming) => ({ total: incoming.length, ...(await store.planBackup(incoming)) }),
        build: buildBackupCollections,
        summarize: ({ record, collections, added, lateConflicts, complete }) => ({
          requestId,
          total: record.total,
          planned: collections.length,
          added,
          skipped: record.skipped,
          conflicts: [...record.conflicts, ...lateConflicts],
          links: linkCount(collections),
          complete,
        }),
      });
    },
  };
}
