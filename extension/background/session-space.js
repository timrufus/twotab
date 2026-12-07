import { isQuotaError } from "./archive-store.js";

export const IMPORT_PREFIX = "import:";
export const RESTORE_PREFIX = "restore:";

/**
 * Frees room in a full storage.session without breaking repeated delivery of any request:
 * - plans of unfinished imports (partial or interrupted) are replaced by a small "expired" marker,
 *   so a later retry of the same requestId is refused instead of writing the batch again under new IDs;
 * - finished restore results drop their list of unopened links and keep only its length, so a repeated
 *   delivery still returns the counts and never opens anything again;
 * - finished backup imports drop their list of conflicting IDs and keep only its length, so a repeated
 *   delivery still returns the counts and writes nothing again.
 * Records of operations running right now are kept. Resolves to true if anything was released.
 */
export async function releaseSessionSpace(session) {
  const items = await session.get(null);
  const updates = {};
  for (const [key, record] of Object.entries(items)) {
    if (key.startsWith(IMPORT_PREFIX) && (record?.status === "partial" || record?.status === "interrupted")) {
      updates[key] = { requestId: record.requestId, kind: record.kind, status: "expired" };
    } else if (key.startsWith(IMPORT_PREFIX) && record?.status === "done" && record.result?.conflicts?.length) {
      updates[key] = { ...record, result: compactImportResult(record.result) };
    } else if (key.startsWith(RESTORE_PREFIX) && record?.result?.notOpened?.length) {
      updates[key] = { ...record, result: compactRestoreResult(record.result) };
    }
  }
  if (!Object.keys(updates).length) return false;
  await session.set(updates);
  return true;
}

// A restore result without the titles and URLs of unopened links; their number is kept.
export function compactRestoreResult(result) {
  const { notOpened = [], ...rest } = result;
  return { ...rest, notOpened: [], notOpenedCount: (result.notOpenedCount ?? 0) + notOpened.length };
}

// A backup import result without the conflicting IDs; their number is kept.
export function compactImportResult(result) {
  const { conflicts = [], ...rest } = result;
  return { ...rest, conflicts: [], conflictCount: (result.conflictCount ?? 0) + conflicts.length };
}

/** Runs a storage.session write; on a full storage it releases space once and tries again. */
export async function writeWithSpace(session, write) {
  try {
    await write();
  } catch (error) {
    if (!isQuotaError(error) || !(await releaseSessionSpace(session))) throw error;
    await write();
  }
}
