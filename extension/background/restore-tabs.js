import { getHostname } from "../shared/urls.js";
import { CommandError } from "./errors.js";

const RESTORE_PREFIX = "restore:";
const restoreKey = (requestId) => `${RESTORE_PREFIX}${requestId}`;

const busy = () => new CommandError("RESTORE_BUSY",
  "This collection is already being opened in this window. Wait until it finishes.");

/**
 * Opens one archived link. Pinned links go right after the tabs already pinned in the window,
 * other links go to the end; existing tabs are never moved or reused.
 */
async function createTab(api, windowId, item, active) {
  if (getHostname(item.url) === null) throw new Error("Unsupported URL scheme");
  const properties = { windowId, url: item.url, active };
  if (item.pinned) {
    const tabs = await api.tabs.query({ windowId });
    properties.pinned = true;
    properties.index = tabs.filter((tab) => tab.pinned).length;
  }
  return api.tabs.create(properties);
}

const windowExists = (api, windowId) => api.windows.get(windowId).then(() => true, () => false);

export function createRestoreTabs(api, { store, validateWindow }) {
  const session = api.storage.session;
  const running = new Map();
  const locks = new Set();

  // Opening started by a previous worker instance is not resumed: its result is marked interrupted.
  const ready = (async () => {
    const items = await session.get(null);
    const updates = {};
    for (const [key, record] of Object.entries(items)) {
      if (!key.startsWith(RESTORE_PREFIX) || record?.status !== "opening") continue;
      updates[key] = {
        ...record,
        status: "interrupted",
        result: { requestId: record.requestId, collectionId: record.collectionId, interrupted: true, total: record.total },
      };
    }
    if (Object.keys(updates).length) await session.set(updates);
  })().catch((error) => console.error("TwoTab could not recover interrupted restores:", error));

  async function execute({ requestId, collectionId, itemId, windowId }) {
    await validateWindow(api, windowId);
    let collection;
    try {
      collection = await store.getCollection(collectionId);
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError("STORAGE_FAILED", "Could not read the archive.");
    }
    if (!collection) throw new CommandError("NOT_FOUND", "Collection not found — it may have already been deleted.");

    const single = itemId !== undefined;
    const items = single ? collection.items.filter((item) => item.id === itemId) : collection.items;
    if (items.length === 0) throw new CommandError("NOT_FOUND", "Link not found — it may have already been deleted.");

    const record = { requestId, collectionId, windowId, total: items.length, status: "opening" };
    await session.set({ [restoreKey(requestId)]: record }).catch(() => {});

    const result = { requestId, collectionId, total: items.length, opened: 0, notOpened: [], windowGone: false };
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      // Stop instead of silently switching to another window when the archive's window is gone.
      if (!(await windowExists(api, windowId))) {
        result.windowGone = true;
        result.notOpened.push(...items.slice(index).map(({ title, url }) => ({ title, url })));
        break;
      }
      try {
        await createTab(api, windowId, item, single);
        result.opened++;
      } catch {
        result.notOpened.push({ title: item.title, url: item.url });
      }
    }
    await session.set({ [restoreKey(requestId)]: { ...record, status: "done", result } }).catch(() => {});
    return result;
  }

  return function restoreTabs(message) {
    if (running.has(message.requestId)) return running.get(message.requestId);

    const operation = (async () => {
      await ready;
      const key = restoreKey(message.requestId);
      const existing = (await session.get(key).catch(() => ({})))[key];
      // A repeated delivery never repeats openings that already happened.
      if (existing?.result) return existing.result;
      if (existing) throw busy();

      const single = message.itemId !== undefined;
      const lock = `${message.windowId}:${message.collectionId}`;
      if (!single) {
        if (locks.has(lock)) throw busy();
        locks.add(lock);
      }
      try {
        return await execute(message);
      } finally {
        if (!single) locks.delete(lock);
      }
    })();

    running.set(message.requestId, operation);
    const forget = () => running.delete(message.requestId);
    operation.then(forget, forget);
    return operation;
  };
}
