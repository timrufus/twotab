import { COLLECTION_PREFIX, SCHEMA_VERSION, collectionKey, readArchive, validateCollection } from "../shared/archive-format.js";
import { classifyBackup, sameContent } from "../shared/backup.js";
import { CommandError } from "./errors.js";

export { COLLECTION_PREFIX, SCHEMA_VERSION, collectionKey };

// Runs read-modify-write tasks one at a time. A failed task does not stop the next one.
export function createQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(() => task());
    tail = run.catch(() => {});
    return run;
  };
}

export const isQuotaError = (error) => /quota/i.test(String(error?.message ?? error ?? ""));

// Highest sortOrder already promised to a batch that may not be fully written yet.
export const SORT_ORDER_FLOOR_KEY = "meta:sortOrderFloor";

function nextSortOrder(items) {
  let max = Number.isFinite(items[SORT_ORDER_FLOOR_KEY]) ? items[SORT_ORDER_FLOOR_KEY] : 0;
  for (const [key, value] of Object.entries(items)) {
    if (key.startsWith(COLLECTION_PREFIX) && Number.isFinite(value?.sortOrder)) max = Math.max(max, value.sortOrder);
  }
  return max + 1;
}

export function buildCollection({ id, createdAt, sortOrder, tabs }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    createdAt,
    sortOrder,
    items: tabs.map((tab, index) => ({
      id: `${id}:${index}`,
      title: typeof tab.title === "string" ? tab.title : "",
      url: tab.url,
      pinned: Boolean(tab.pinned),
    })),
  };
}

const unreadable = () => new CommandError("COLLECTION_UNREADABLE",
  "The collection is corrupted or uses an unknown version. It has not been changed.");

export function createArchiveStore(api, enqueue = createQueue()) {
  const local = api.storage.local;

  return {
    enqueue,

    // One collection is written with a single set() under its own key, so writes from
    // different windows never overwrite each other. The ID is assigned by the caller in advance;
    // an already written collection with that ID is returned instead of a duplicate.
    saveCollection({ id, createdAt, tabs }) {
      return enqueue(async () => {
        const key = collectionKey(id);
        const items = await local.get(null);
        if (items[key]) return items[key];
        const collection = buildCollection({ id, createdAt, sortOrder: nextSortOrder(items), tabs });
        await local.set({ [key]: collection });
        return collection;
      });
    },

    // Reserves `count` consecutive sortOrder values above everything stored and returns the lowest.
    // The reservation is persisted, so later collections are placed above a batch even while
    // part of it is still unwritten.
    reserveSortOrders(count) {
      return enqueue(async () => {
        const base = nextSortOrder(await local.get(null));
        await local.set({ [SORT_ORDER_FLOOR_KEY]: base + count - 1 });
        return base;
      });
    },

    // Writes a fully built collection unless its key is already taken. Returns true if written.
    writeCollectionIfMissing(collection) {
      return enqueue(async () => {
        const key = collectionKey(collection.id);
        if ((await local.get(key))[key] !== undefined) return false;
        await local.set({ [key]: collection });
        return true;
      });
    },

    // Readable collections in display order and keys of unreadable records, read inside the queue
    // so a snapshot never sees half of another operation.
    snapshot() {
      return enqueue(async () => readArchive(await local.get(null)));
    },

    // Plans a backup import in one queue step: collections missing from the archive get the next
    // sortOrder values (first one on top), identical ones are skipped, taken IDs are conflicts.
    // The range is reserved like reserveSortOrders, so later collections land above the batch.
    planBackup(incoming) {
      return enqueue(async () => {
        const items = await local.get(null);
        const { missing, same, conflicts } = classifyBackup(incoming, readArchive(items));
        const base = nextSortOrder(items);
        if (missing.length) await local.set({ [SORT_ORDER_FLOOR_KEY]: base + missing.length - 1 });
        const collections = missing.map((collection, index) => ({
          schemaVersion: SCHEMA_VERSION,
          id: collection.id,
          createdAt: collection.createdAt,
          sortOrder: base + missing.length - 1 - index,
          items: collection.items.map(({ id, title, url, pinned }) => ({ id, title, url, pinned })),
        }));
        return { collections, skipped: same.length, conflicts: conflicts.map((collection) => collection.id) };
      });
    },

    // For planned collections: how many are stored with the planned content, and which IDs are
    // now taken by something else.
    async checkCollections(collections) {
      const items = await local.get(collections.map((collection) => collectionKey(collection.id)));
      let present = 0;
      const conflicts = [];
      for (const collection of collections) {
        const key = collectionKey(collection.id);
        if (items[key] === undefined) continue;
        const stored = validateCollection(items[key], key);
        if (stored && sameContent(stored, collection)) present++;
        else conflicts.push(collection.id);
      }
      return { present, conflicts };
    },

    // Number of the given collection IDs that are present in storage.
    async countExisting(ids) {
      const items = await local.get(ids.map(collectionKey));
      return ids.filter((id) => items[collectionKey(id)] !== undefined).length;
    },

    async hasCollection(id) {
      const key = collectionKey(id);
      return Boolean((await local.get(key))[key]);
    },

    // Reads and checks one collection. Returns null if it does not exist; throws if it is unreadable.
    async getCollection(id) {
      const key = collectionKey(id);
      const stored = (await local.get(key))[key];
      if (stored === undefined) return null;
      const collection = validateCollection(stored, key);
      if (!collection) throw unreadable();
      return collection;
    },

    // Removes the given items of one collection inside the queue, from a fresh read, so deletions
    // from different windows never restore each other's items. A collection left empty is removed.
    // Items or collections that are already gone are not an error.
    deleteItems(collectionId, itemIds) {
      return enqueue(async () => {
        const key = collectionKey(collectionId);
        const stored = (await local.get(key))[key];
        if (stored === undefined) return { removedItems: 0, removedCollection: false };
        const collection = validateCollection(stored, key);
        if (!collection) throw unreadable();
        const remove = new Set(itemIds);
        const items = collection.items.filter((item) => !remove.has(item.id));
        const removedItems = collection.items.length - items.length;
        if (removedItems === 0) return { removedItems, removedCollection: false };
        if (items.length === 0) {
          await local.remove(key);
          return { removedItems, removedCollection: true };
        }
        await local.set({ [key]: { ...collection, items } });
        return { removedItems, removedCollection: false };
      });
    },

    deleteCollection(collectionId) {
      return enqueue(async () => {
        const key = collectionKey(collectionId);
        const exists = (await local.get(key))[key] !== undefined;
        if (exists) await local.remove(key);
        return { removedCollection: exists };
      });
    },
  };
}
