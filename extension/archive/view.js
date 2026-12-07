import { getHostname } from "../shared/urls.js";
import { formatRestoreResult, plural, restoreResultKind } from "../shared/results.js";

// Everything from the user's data is set through textContent or attributes, never parsed as HTML.

export const displayTitle = (item) => (item.title.trim() ? item.title : item.url);

export function formatDate(timestamp) {
  return new Date(timestamp).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" });
}

export const countLabel = (count) => `${count} ${plural(count, ["tab", "tabs"])}`;

export function unreadableMessage(count) {
  return `Could not read ${count} archive ${plural(count, ["record", "records"])}: `
    + "the data is corrupted or uses an unknown version. Records have not been deleted; readable collections are shown below.";
}

function element(doc, tag, { className, text, attributes } = {}) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attributes ?? {})) node.setAttribute(name, value);
  return node;
}

function button(doc, text, onClick, { className, label, disabled = false } = {}) {
  const node = element(doc, "button", { className, text, attributes: { type: "button" } });
  if (label) node.setAttribute("aria-label", label);
  node.disabled = disabled;
  node.addEventListener("click", onClick);
  return node;
}

function renderItem(doc, collection, item, handlers) {
  const row = element(doc, "li", { className: "link" });
  row.dataset.itemId = item.id;
  const title = displayTitle(item);
  const link = element(doc, "a", { className: "link-title", text: title, attributes: { href: item.url, title: item.url } });
  // A plain click opens through the worker so window and pinning rules apply;
  // modified and middle clicks keep the browser's default behaviour.
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    handlers.openItem(collection, item);
  });
  row.append(link);
  if (item.pinned) row.append(element(doc, "span", { className: "pin", text: "pinned" }));
  row.append(
    element(doc, "span", { className: "link-domain muted", text: getHostname(item.url) ?? "" }),
    button(doc, "×", () => handlers.deleteItem(collection, item), { className: "remove", label: `Remove “${title}”` }),
  );
  return row;
}

function renderCollection(doc, collection, state, handlers) {
  const section = element(doc, "section", { className: "collection" });
  section.dataset.collectionId = collection.id;
  const opening = state.opening.has(collection.id);

  const header = element(doc, "header", { className: "collection-header" });
  header.append(
    element(doc, "h2", { className: "collection-count", text: countLabel(collection.items.length) }),
    element(doc, "time", {
      className: "collection-date muted",
      text: formatDate(collection.createdAt),
      attributes: { datetime: new Date(collection.createdAt).toISOString() },
    }),
    button(doc, opening ? "Opening…" : "Open collection", () => handlers.openCollection(collection), {
      className: "open-all", disabled: opening,
    }),
    button(doc, "Delete collection", () => handlers.deleteCollection(collection), { className: "remove-all" }),
  );
  section.append(header);

  const result = state.results.get(collection.id);
  if (result) {
    const status = element(doc, "p", { className: "status", text: formatRestoreResult(result) });
    status.dataset.kind = restoreResultKind(result);
    section.append(status);
    if (result.notOpened?.length) {
      const failed = element(doc, "ul", { className: "not-opened" });
      for (const item of result.notOpened) failed.append(element(doc, "li", { text: item.url }));
      section.append(failed);
    }
  }

  const list = element(doc, "ol", { className: "links" });
  for (const item of collection.items) list.append(renderItem(doc, collection, item, handlers));
  section.append(list);
  return section;
}

/**
 * Renders the archive into `container`. `state`: { collections, invalidCount, readError,
 * opening: Set of collection IDs, results: Map of collection ID → restore result }.
 */
export function renderArchive(doc, container, state, handlers) {
  const nodes = [];
  if (state.readError) {
    nodes.push(element(doc, "p", { className: "read-error", text: "Could not read the archive. Refresh this page.", attributes: { role: "alert" } }));
  }
  if (state.invalidCount > 0) {
    nodes.push(element(doc, "p", { className: "read-error", text: unreadableMessage(state.invalidCount), attributes: { role: "alert" } }));
  }
  if (state.collections.length === 0 && !state.readError) {
    const empty = element(doc, "section", { className: "empty-state" });
    empty.append(
      element(doc, "span", { className: "tab-symbol", attributes: { "aria-hidden": "true" } }),
      element(doc, "h1", { text: "Your archive is empty" }),
      element(doc, "p", { className: "muted", text: "Archive tabs from the extension menu to see your collections here." }),
    );
    nodes.push(empty);
  }
  for (const collection of state.collections) nodes.push(renderCollection(doc, collection, state, handlers));
  container.replaceChildren(...nodes);
}
