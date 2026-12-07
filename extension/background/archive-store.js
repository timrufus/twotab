export const SCHEMA_VERSION = 1;
export const COLLECTION_PREFIX = "collection:";
export const collectionKey = (id) => `${COLLECTION_PREFIX}${id}`;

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

function nextSortOrder(items) {
  let max = 0;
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

    async hasCollection(id) {
      const key = collectionKey(id);
      return Boolean((await local.get(key))[key]);
    },
  };
}
