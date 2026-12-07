// In-memory stand-in for the chrome.* APIs the extension uses.
export function createStorageArea() {
  const data = new Map();
  const listeners = new Set();
  const notify = (changes) => {
    if (Object.keys(changes).length) for (const listener of listeners) listener(changes);
  };
  const area = {
    data,
    beforeSet: null,
    onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data].map(([key, value]) => [key, structuredClone(value)]));
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(list.filter((key) => data.has(key)).map((key) => [key, structuredClone(data.get(key))]));
    },
    async set(items) {
      if (area.beforeSet) await area.beforeSet(items);
      const changes = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: data.get(key), newValue: structuredClone(value) };
        data.set(key, structuredClone(value));
      }
      notify(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const key of [keys].flat()) {
        if (data.has(key)) changes[key] = { oldValue: data.get(key) };
        data.delete(key);
      }
      notify(changes);
    },
  };
  return area;
}

export function createBrowser({ windows = [1], tabs = [] } = {}) {
  const state = {
    windows: windows.map((id) => ({ id, type: "normal", incognito: false })),
    tabs: tabs.map((tab) => ({ status: "complete", active: false, pinned: false, title: "", ...tab })),
    changes: [],
    failRemove: new Set(),
    failCreate: new Set(),
    beforeCreate: null,
    beforeRemove: null,
  };
  let nextId = 1000;
  const copy = (tab) => ({ ...tab, index: state.tabs.filter((item) => item.windowId === tab.windowId).indexOf(tab) });
  const find = (id) => {
    const tab = state.tabs.find((item) => item.id === id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  };
  const activate = (tab) => {
    for (const item of state.tabs) if (item.windowId === tab.windowId) item.active = item === tab;
  };

  const api = {
    runtime: { id: "test", getURL: (file) => `chrome-extension://test/${file}` },
    windows: {
      get: async (id) => {
        const window = state.windows.find((item) => item.id === id);
        if (!window) throw new Error(`No window with id: ${id}.`);
        return { ...window };
      },
    },
    tabs: {
      get: async (id) => copy(find(id)),
      query: async ({ windowId } = {}) => state.tabs.filter((tab) => windowId === undefined || tab.windowId === windowId).map(copy),
      create: async ({ windowId, url, active = true, pinned = false, index }) => {
        if (state.beforeCreate) await state.beforeCreate({ windowId, url });
        if (!state.windows.some((window) => window.id === windowId)) throw new Error(`No window with id: ${windowId}.`);
        if (state.failCreate.has(url)) throw new Error("Cannot create tab.");
        const tab = { id: nextId++, windowId, url, status: "complete", active: false, pinned, title: "" };
        const windowTabs = state.tabs.filter((item) => item.windowId === windowId);
        const before = Number.isInteger(index) ? windowTabs[index] : undefined;
        if (before) state.tabs.splice(state.tabs.indexOf(before), 0, tab);
        else state.tabs.push(tab);
        if (active) activate(tab);
        state.changes.push({ type: "create", id: tab.id, windowId, url, active, pinned });
        return copy(tab);
      },
      update: async (id, properties) => {
        const tab = find(id);
        if (properties.active) activate(tab);
        state.changes.push({ type: "update", id, ...properties });
        return copy(tab);
      },
      remove: async (id) => {
        if (state.beforeRemove) await state.beforeRemove(id);
        const tab = find(id);
        if (state.failRemove.has(id)) throw new Error("Tabs cannot be edited right now.");
        state.tabs.splice(state.tabs.indexOf(tab), 1);
        state.changes.push({ type: "remove", id });
        // Closing the last tab closes its window, as in the browser.
        if (!state.tabs.some((item) => item.windowId === tab.windowId)) {
          state.windows = state.windows.filter((window) => window.id !== tab.windowId);
        }
      },
    },
    storage: { local: createStorageArea(), session: createStorageArea() },
  };
  return { api, state };
}

export const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
