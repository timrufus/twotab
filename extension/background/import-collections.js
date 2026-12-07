import { buildCollection, isQuotaError } from "./archive-store.js";
import { CommandError } from "./errors.js";

const IMPORT_PREFIX = "import:";
const importKey = (requestId) => `${IMPORT_PREFIX}${requestId}`;

const notStarted = () => new CommandError("IMPORT_FAILED", "Could not start the import. Nothing was added.");

/**
 * Imports batches of collections (OneTab text or a backup) on top of the archive. For each requestId the IDs and sortOrder
 * values are assigned once and the plan is kept in storage.session, so a repeated or resumed
 * request in the same browser session writes only what is missing, with the same IDs and order.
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
    const collections = drafts.map((tabs, index) => buildCollection({
      id: crypto.randomUUID(), createdAt, sortOrder: base + drafts.length - 1 - index, tabs,
    }));
    return { collections };
  }

  async function createPlan(requestId, kind, buildPlan) {
    let plan;
    try {
      plan = await buildPlan();
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw notStarted();
    }
    const record = { requestId, kind, status: "importing", ...plan };
    try {
      await session.set({ [importKey(requestId)]: record });
    } catch {
      throw notStarted();
    }
    return record;
  }

  async function execute({ requestId, kind, prepare, summarize }) {
    const key = importKey(requestId);
    const existing = (await session.get(key))[key];
    if (existing?.status === "done") return existing.result;

    let record;
    if (existing) {
      record = { ...existing, status: "importing" };
      await session.set({ [key]: record }).catch(() => {});
    } else {
      record = await createPlan(requestId, kind, prepare);
    }

    const { collections } = record;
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
    const result = summarize({ record, added, lateConflicts, complete });
    if (!complete) {
      result.error = isQuotaError(failure)
        ? { code: "STORAGE_FULL", message: "Not enough space in the archive. Delete unneeded collections and retry the import." }
        : { code: "IMPORT_PARTIAL", message: "Could not save all collections. Retry the import." };
    }
    // A finished batch no longer needs its plan; only the result is kept for repeated delivery.
    const next = complete ? { requestId, status: "done", result } : { ...record, status: "partial", result };
    await session.set({ [key]: next }).catch(() => {});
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
     * `buildDrafts()` returns an array of link arrays; it is called only for a new request.
     * Resolves to { requestId, total, added, links, complete, error? }.
     */
    importCollections({ requestId, buildDrafts }) {
      return run({
        requestId,
        kind: "onetab",
        prepare: () => planDrafts(buildDrafts()),
        summarize: ({ record, added, complete }) => ({
          requestId, total: record.collections.length, added, complete, links: linkCount(record.collections),
        }),
      });
    },

    /**
     * `readBackup()` returns the checked backup collections in file order; it is called only for a
     * new request. Collections keep their IDs and content; existing records are never replaced.
     * Resolves to { requestId, total, planned, added, skipped, conflicts, links, complete, error? }.
     */
    importBackup({ requestId, readBackup }) {
      return run({
        requestId,
        kind: "backup",
        prepare: async () => {
          const incoming = readBackup();
          return { total: incoming.length, ...(await store.planBackup(incoming)) };
        },
        summarize: ({ record, added, lateConflicts, complete }) => ({
          requestId,
          total: record.total,
          planned: record.collections.length,
          added,
          skipped: record.skipped,
          conflicts: [...record.conflicts, ...lateConflicts],
          links: linkCount(record.collections),
          complete,
        }),
      });
    },
  };
}
