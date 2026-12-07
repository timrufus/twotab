import { buildCollection, isQuotaError } from "./archive-store.js";
import { CommandError } from "./errors.js";

const IMPORT_PREFIX = "import:";
const importKey = (requestId) => `${IMPORT_PREFIX}${requestId}`;

const notStarted = () => new CommandError("IMPORT_FAILED", "Could not start the import. Nothing was added.");

/**
 * Imports a batch of collections on top of the archive. For each requestId the IDs and sortOrder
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

  async function createPlan(requestId, drafts) {
    const createdAt = Date.now();
    let base;
    try {
      base = await store.reserveSortOrders(drafts.length);
    } catch {
      throw notStarted();
    }
    // The first collection of the batch gets the highest value and is shown on top.
    const collections = drafts.map((tabs, index) => buildCollection({
      id: crypto.randomUUID(), createdAt, sortOrder: base + drafts.length - 1 - index, tabs,
    }));
    const record = { requestId, status: "importing", collections };
    try {
      await session.set({ [importKey(requestId)]: record });
    } catch {
      throw notStarted();
    }
    return record;
  }

  async function execute({ requestId, buildDrafts }) {
    const key = importKey(requestId);
    const existing = (await session.get(key))[key];
    if (existing?.status === "done") return existing.result;

    let record;
    if (existing) {
      record = { ...existing, status: "importing" };
      await session.set({ [key]: record }).catch(() => {});
    } else {
      record = await createPlan(requestId, buildDrafts());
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

    const ids = collections.map((collection) => collection.id);
    const added = await store.countExisting(ids).catch(() => null);
    const complete = !failure && added === ids.length;
    const result = {
      requestId, total: ids.length, added, complete,
      links: collections.reduce((sum, collection) => sum + collection.items.length, 0),
    };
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

  /**
   * `buildDrafts()` returns an array of link arrays; it is called only for a new request.
   * Resolves to { requestId, total, added, links, complete, error? }.
   */
  return function importCollections(request) {
    if (running.has(request.requestId)) return running.get(request.requestId);
    const operation = (async () => {
      await ready;
      return execute(request);
    })();
    running.set(request.requestId, operation);
    const forget = () => running.delete(request.requestId);
    operation.then(forget, forget);
    return operation;
  };
}
