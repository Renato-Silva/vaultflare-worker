import {
  type CommitChange, type CommitRequest, type EncryptionParams, HEX_ID_RE, MAX_BLOBS_PER_CHECK,
  MAX_CHANGES_PER_COMMIT, MAX_META_CHARS,
} from "./protocol.ts";

export class BadRequest extends Error {}

type Json = Record<string, unknown>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new BadRequest(message);
}
function object(value: unknown): Json {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), "Expected a JSON object");
  return value as Json;
}
const isShortString = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
export const isHexId = (v: unknown): v is string => typeof v === "string" && HEX_ID_RE.test(v);
const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export function parseCreate(body: unknown): EncryptionParams {
  const e = object(object(body).encryption);
  if (e.mode === "none") return { mode: "none" };
  assert(e.mode === "e2e" && e.kdf === "PBKDF2-SHA256", "Unknown encryption mode");
  assert(isSeq(e.iterations) && isShortString(e.salt, 256) && isShortString(e.check, 256), "Invalid encryption parameters");
  return { mode: "e2e", kdf: "PBKDF2-SHA256", iterations: e.iterations, salt: e.salt, check: e.check };
}

export function parseCommit(body: unknown): CommitRequest {
  const { epoch, deviceId, changes } = object(body);
  assert(isShortString(epoch, 64) && isShortString(deviceId, 64), "Invalid epoch or deviceId");
  assert(Array.isArray(changes) && changes.length > 0 && changes.length <= MAX_CHANGES_PER_COMMIT, "Invalid number of changes");
  return {
    epoch,
    deviceId,
    changes: changes.map((value): CommitChange => {
      const { fileId, meta, blobId, baseSeq } = object(value);
      assert(isHexId(fileId) && (blobId === null || isHexId(blobId)), "Invalid ID");
      assert(isShortString(meta, MAX_META_CHARS) && isSeq(baseSeq), "Invalid change");
      return { fileId, meta, blobId, baseSeq };
    }),
  };
}

export function parseBlobIds(body: unknown): string[] {
  const { blobIds } = object(body);
  assert(Array.isArray(blobIds) && blobIds.length <= MAX_BLOBS_PER_CHECK && blobIds.every(isHexId), "Invalid blobIds");
  return blobIds;
}

export function parseSince(value: string | null): number {
  const since = Number(value ?? "0");
  assert(isSeq(since), "Invalid since");
  return since;
}
