import { getHostname } from "./urls.js";

export const SCHEMA_VERSION = 1;
export const COLLECTION_PREFIX = "collection:";
export const collectionKey = (id) => `${COLLECTION_PREFIX}${id}`;
export const isCollectionKey = (key) => typeof key === "string" && key.startsWith(COLLECTION_PREFIX);

const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;

// Largest absolute time value a JS Date accepts; anything beyond makes toISOString() throw.
const MAX_TIME = 8.64e15;
export const isTimestamp = (value) => Number.isFinite(value) && Math.abs(value) <= MAX_TIME;

function isValidItem(item) {
  return Boolean(item) && typeof item === "object"
    && isNonEmptyString(item.id)
    && typeof item.title === "string"
    && getHostname(item.url) !== null
    && typeof item.pinned === "boolean";
}

/**
 * Checks one stored collection against schema version 1. Returns the collection or null.
 * A record that fails the check is reported as unreadable and is never deleted automatically.
 */
export function validateCollection(value, key = null) {
  if (!value || typeof value !== "object") return null;
  if (value.schemaVersion !== SCHEMA_VERSION) return null;
  if (!isNonEmptyString(value.id) || (key !== null && key !== collectionKey(value.id))) return null;
  if (!isTimestamp(value.createdAt) || !Number.isFinite(value.sortOrder)) return null;
  if (!Array.isArray(value.items) || value.items.length === 0 || !value.items.every(isValidItem)) return null;
  if (new Set(value.items.map((item) => item.id)).size !== value.items.length) return null;
  return value;
}

// Newest first by sortOrder; equal values fall back to date and then ID for a stable order.
export function compareCollections(a, b) {
  return b.sortOrder - a.sortOrder || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Splits everything in storage.local into readable collections (display order) and unreadable keys. */
export function readArchive(items) {
  const collections = [];
  const invalidKeys = [];
  for (const [key, value] of Object.entries(items ?? {})) {
    if (!isCollectionKey(key)) continue;
    const collection = validateCollection(value, key);
    if (collection) collections.push(collection);
    else invalidKeys.push(key);
  }
  collections.sort(compareCollections);
  return { collections, invalidKeys };
}
