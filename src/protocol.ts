/**
 * Wire types shared by the plugin and the Worker. The server treats `meta` and blobs as opaque.
 *
 * This file is identical in the vaultflare-plugin and vaultflare-worker repositories. Change both together,
 * and raise PROTOCOL_VERSION if older versions could misread the result.
 */

export const PROTOCOL_VERSION = 1;
/** Clients send their protocol version in this header. The Worker rejects any other version. */
export const PROTOCOL_HEADER = "X-Vaultflare-Protocol";
export const WS_PROTOCOL = "vaultflare";
/** Cloudflare Free/Pro request bodies stop at 100 MB; this leaves room for encryption overhead. */
export const MAX_FILE_BYTES = 95 * 1024 * 1024;
export const MAX_BLOB_BYTES = MAX_FILE_BYTES + 1024;
export const MAX_META_CHARS = 16 * 1024;
export const MAX_CHANGES_PER_COMMIT = 200;
export const MAX_BLOBS_PER_CHECK = 500;
export const CHANGES_PAGE_SIZE = 500;

/** At most 40 characters: clients put the name in secret IDs, which Obsidian limits to 64. */
export const VAULT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const HEX_ID_RE = /^[0-9a-f]{64}$/;

export type EncryptionParams =
  | { mode: "none" }
  | {
      mode: "e2e";
      kdf: "PBKDF2-SHA256";
      iterations: number;
      /** base64 */
      salt: string;
      /** A known constant sealed with the vault key, used to detect a wrong passphrase. */
      check: string;
    };

export interface VaultInfo {
  /** Changes whenever the vault is recreated, which invalidates all client sync state. */
  epoch: string;
  seq: number;
  encryption: EncryptionParams;
}

export interface RemoteEntry {
  fileId: string;
  seq: number;
  meta: string;
  /** null marks a deleted file. */
  blobId: string | null;
}

export interface ChangesResponse {
  epoch: string;
  entries: RemoteEntry[];
  /** Pass as `since` for the next page. */
  cursor: number;
  more: boolean;
}

export interface CommitChange {
  fileId: string;
  meta: string;
  blobId: string | null;
  /** The seq this change is based on; 0 if the client knows of no live version. */
  baseSeq: number;
}

export interface CommitRequest {
  epoch: string;
  deviceId: string;
  changes: CommitChange[];
}

export type CommitResult =
  | { fileId: string; status: "ok"; seq: number }
  | { fileId: string; status: "conflict"; current: RemoteEntry | null }
  | { fileId: string; status: "missing-blob" };

export interface CommitResponse {
  results: CommitResult[];
}

export interface ChangedMessage {
  type: "changed";
  seq: number;
  deviceId: string;
}
