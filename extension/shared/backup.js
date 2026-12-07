// Backup file format of the archive. Pure: used by the archive page for the preview and again by the
// worker for the confirmed import, so both see the same result.
import { SCHEMA_VERSION, collectionKey, isTimestamp } from "./archive-format.js";
import { getHostname } from "./urls.js";

export const BACKUP_FORMAT = "twotab-archive";
export const MAX_ID_LENGTH = 256;

export const BackupProblem = Object.freeze({
  NOT_JSON: "NOT_JSON",
  NOT_BACKUP: "NOT_BACKUP",
  UNSUPPORTED_VERSION: "UNSUPPORTED_VERSION",
  INVALID_STRUCTURE: "INVALID_STRUCTURE",
  DUPLICATE_ID: "DUPLICATE_ID",
  INVALID_URL: "INVALID_URL",
  EMPTY: "EMPTY",
});

const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;

// Only the user's content leaves the archive: the local sortOrder, locks, operation results and
// live tab IDs are not part of a backup. The collection order is the order of the array.
function exportCollection(collection) {
  return {
    id: collection.id,
    createdAt: collection.createdAt,
    items: collection.items.map(({ id, title, url, pinned }) => ({ id, title, url, pinned })),
  };
}

/** Builds the backup object from readable collections in display order. */
export function buildBackup({ collections, skippedRecords = 0, exportedAt = new Date() }) {
  return {
    format: BACKUP_FORMAT,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: exportedAt.toISOString(),
    ...(skippedRecords > 0 ? { incomplete: true, skippedRecords } : {}),
    collections: collections.map(exportCollection),
  };
}

export const backupFileName = (exportedAt) => `twotab-backup-${exportedAt.slice(0, 10)}.json`;

const fail = (problem, message) => ({ ok: false, problem, message });
const where = (index, itemIndex) => (itemIndex === undefined
  ? `collection #${index + 1}`
  : `collection #${index + 1}, link #${itemIndex + 1}`);

function checkItem(item, index, itemIndex) {
  if (!item || typeof item !== "object" || Array.isArray(item) || !isId(item.id)
    || typeof item.title !== "string" || typeof item.url !== "string" || typeof item.pinned !== "boolean") {
    return fail(BackupProblem.INVALID_STRUCTURE, `Invalid link format: ${where(index, itemIndex)}.`);
  }
  if (getHostname(item.url) === null || /[\s\u0000-\u001f\u007f]/.test(item.url)) {
    return fail(BackupProblem.INVALID_URL, `Invalid URL (http:// or https:// required): ${where(index, itemIndex)}.`);
  }
  return null;
}

function checkCollection(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !isId(value.id)
    || !isTimestamp(value.createdAt) || !Array.isArray(value.items) || value.items.length === 0) {
    return fail(BackupProblem.INVALID_STRUCTURE, `Invalid collection format: ${where(index)}.`);
  }
  const itemIds = new Set();
  for (const [itemIndex, item] of value.items.entries()) {
    const problem = checkItem(item, index, itemIndex);
    if (problem) return problem;
    if (itemIds.has(item.id)) {
      return fail(BackupProblem.DUPLICATE_ID, `Duplicate link ID: ${where(index, itemIndex)}.`);
    }
    itemIds.add(item.id);
  }
  return null;
}

/**
 * Parses and fully checks a backup file. Returns { ok: true, backup, collections, linkCount }
 * or { ok: false, problem, message }. Nothing is fixed or guessed: any problem rejects the whole file.
 */
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(typeof text === "string" ? text.replace(/^﻿/, "") : "");
  } catch {
    return fail(BackupProblem.NOT_JSON, "The file is not valid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.format !== BACKUP_FORMAT) {
    return fail(BackupProblem.NOT_BACKUP, "This is not a TwoTab backup.");
  }
  if (data.schemaVersion !== SCHEMA_VERSION) {
    return fail(BackupProblem.UNSUPPORTED_VERSION,
      `Data version ${JSON.stringify(data.schemaVersion)} is not supported. Supported version: ${SCHEMA_VERSION}.`);
  }
  if (typeof data.exportedAt !== "string" || !Number.isFinite(Date.parse(data.exportedAt))
    || !Array.isArray(data.collections)
    || (data.skippedRecords !== undefined && !(Number.isInteger(data.skippedRecords) && data.skippedRecords >= 0))
    || (data.incomplete !== undefined && typeof data.incomplete !== "boolean")) {
    return fail(BackupProblem.INVALID_STRUCTURE, "Invalid backup file structure.");
  }
  const ids = new Set();
  let linkCount = 0;
  for (const [index, collection] of data.collections.entries()) {
    const problem = checkCollection(collection, index);
    if (problem) return problem;
    if (ids.has(collection.id)) return fail(BackupProblem.DUPLICATE_ID, `Duplicate collection ID: ${where(index)}.`);
    ids.add(collection.id);
    linkCount += collection.items.length;
  }
  if (data.collections.length === 0) return fail(BackupProblem.EMPTY, "The backup contains no collections.");
  const collections = data.collections.map(exportCollection);
  return { ok: true, backup: data, collections, linkCount };
}

/** Same content regardless of the local sortOrder: date and items with their IDs, titles, URLs and pinning. */
export function sameContent(a, b) {
  return a.id === b.id && a.createdAt === b.createdAt && a.items.length === b.items.length
    && a.items.every((item, index) => {
      const other = b.items[index];
      return item.id === other.id && item.title === other.title && item.url === other.url && item.pinned === other.pinned;
    });
}

/**
 * Splits backup collections against the archive: `missing` are added, `same` are skipped,
 * `conflicts` have an ID that is taken by different content (or by an unreadable record).
 */
export function classifyBackup(incoming, { collections, invalidKeys = [] }) {
  const byId = new Map(collections.map((collection) => [collection.id, collection]));
  const invalid = new Set(invalidKeys);
  const result = { missing: [], same: [], conflicts: [] };
  for (const collection of incoming) {
    const stored = byId.get(collection.id);
    if (stored) (sameContent(stored, collection) ? result.same : result.conflicts).push(collection);
    else if (invalid.has(collectionKey(collection.id))) result.conflicts.push(collection);
    else result.missing.push(collection);
  }
  return result;
}
