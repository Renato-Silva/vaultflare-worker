import { DurableObject } from "cloudflare:workers";
import {
  type ChangedMessage, CHANGES_PAGE_SIZE, type ChangesResponse, type CommitRequest, type CommitResponse,
  type CommitResult, type EncryptionParams, type RemoteEntry, type VaultInfo, WS_PROTOCOL,
} from "./protocol.ts";
import type { Env } from "./env.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Uploads stay this long without being referenced, so a slow client can finish its commit. */
const UPLOAD_GRACE_MS = DAY_MS;
const R2_DELETE_BATCH = 1000;

type FileRow = { file_id: string; seq: number; meta: string; blob_id: string | null };
const toEntry = (r: FileRow): RemoteEntry => ({ fileId: r.file_id, seq: r.seq, meta: r.meta, blobId: r.blob_id });

/**
 * One instance per vault. It orders commits, tracks which R2 object holds each blob, and tells
 * connected devices about changes. Blob contents never pass through it.
 */
export class VaultObject extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS vault (
        id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL, seq INTEGER NOT NULL, encryption TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        file_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, meta TEXT NOT NULL, blob_id TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS files_blob ON files (blob_id);
      CREATE TABLE IF NOT EXISTS versions (
        seq INTEGER PRIMARY KEY, file_id TEXT NOT NULL, meta TEXT NOT NULL, blob_id TEXT NOT NULL, replaced_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS versions_blob ON versions (blob_id);
      CREATE INDEX IF NOT EXISTS versions_replaced ON versions (replaced_at);
      CREATE TABLE IF NOT EXISTS blobs (
        blob_id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, touched_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS trash (r2_key TEXT PRIMARY KEY) WITHOUT ROWID;
    `);
  }

  info(): VaultInfo | null {
    const row = this.sql.exec<{ epoch: string; seq: number; encryption: string }>("SELECT epoch, seq, encryption FROM vault").toArray()[0];
    return row ? { epoch: row.epoch, seq: row.seq, encryption: JSON.parse(row.encryption) } : null;
  }

  /** Returns null if the vault already exists. */
  async create(encryption: EncryptionParams): Promise<VaultInfo | null> {
    if (this.info()) return null;
    this.sql.exec("INSERT INTO vault VALUES (1, ?, 0, ?)", crypto.randomUUID(), JSON.stringify(encryption));
    await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    return this.info();
  }

  /** The epoch check stops a stale client from deleting a vault that was recreated since. */
  async destroy(epoch: string): Promise<"ok" | "not-found" | "epoch"> {
    const info = this.info();
    if (!info) return "not-found";
    if (info.epoch !== epoch) return "epoch";
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT OR IGNORE INTO trash SELECT r2_key FROM blobs");
      for (const table of ["vault", "files", "versions", "blobs"]) this.sql.exec(`DELETE FROM ${table}`);
    });
    for (const socket of this.ctx.getWebSockets()) socket.close(4000, "Vault deleted");
    // Schedule first, so R2 cleanup continues in the alarm if this request is cut short.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    await this.emptyTrash();
    return "ok";
  }

  changes(since: number): ChangesResponse | null {
    const info = this.info();
    if (!info) return null;
    const rows = this.sql
      .exec<FileRow>("SELECT file_id, seq, meta, blob_id FROM files WHERE seq > ? ORDER BY seq LIMIT ?", since, CHANGES_PAGE_SIZE + 1)
      .toArray();
    const page = rows.slice(0, CHANGES_PAGE_SIZE);
    return { epoch: info.epoch, entries: page.map(toEntry), cursor: page.at(-1)?.seq ?? since, more: rows.length > page.length };
  }

  commit(request: CommitRequest): CommitResponse | "not-found" | "epoch" {
    const info = this.info();
    if (!info) return "not-found";
    if (info.epoch !== request.epoch) return "epoch";
    let seq = info.seq;
    const results = this.ctx.storage.transactionSync(() => {
      const out = request.changes.map((change): CommitResult => {
        const { fileId, blobId } = change;
        const row = this.sql.exec<FileRow>("SELECT file_id, seq, meta, blob_id FROM files WHERE file_id = ?", fileId).toArray()[0];
        // Creating a file is allowed on top of a deleted one.
        const currentSeq = row && (row.blob_id !== null || change.baseSeq !== 0) ? row.seq : 0;
        if (currentSeq !== change.baseSeq) return { fileId, status: "conflict", current: row ? toEntry(row) : null };
        if (blobId !== null && this.sql.exec("SELECT 1 FROM blobs WHERE blob_id = ?", blobId).toArray().length === 0) {
          return { fileId, status: "missing-blob" };
        }
        if (row?.blob_id) {
          this.sql.exec("INSERT INTO versions VALUES (?, ?, ?, ?, ?)", row.seq, row.file_id, row.meta, row.blob_id, Date.now());
        }
        seq++;
        this.sql.exec("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?)", fileId, seq, change.meta, blobId);
        return { fileId, status: "ok", seq };
      });
      this.sql.exec("UPDATE vault SET seq = ?", seq);
      return out;
    });
    if (seq !== info.seq) this.broadcast({ type: "changed", seq, deviceId: request.deviceId });
    return { results };
  }

  /** Also renews the blobs that exist, so they are not collected before the caller commits. */
  missingBlobs(blobIds: string[]): string[] | null {
    if (!this.info()) return null;
    return blobIds.filter(
      (id) => this.sql.exec("UPDATE blobs SET touched_at = ? WHERE blob_id = ? RETURNING blob_id", Date.now(), id).toArray().length === 0,
    );
  }

  /** Returns false if the upload is not needed, in which case the caller deletes its R2 object. */
  registerBlob(blobId: string, r2Key: string): boolean {
    if (!this.info() || this.missingBlobs([blobId])?.length === 0) return false;
    this.sql.exec("INSERT INTO blobs VALUES (?, ?, ?)", blobId, r2Key, Date.now());
    return true;
  }

  blobKey(blobId: string): string | null {
    return this.sql.exec<{ r2_key: string }>("SELECT r2_key FROM blobs WHERE blob_id = ?", blobId).toArray()[0]?.r2_key ?? null;
  }

  override async alarm(): Promise<void> {
    if (this.info()) {
      await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
      this.collectGarbage(Date.now());
    }
    await this.emptyTrash();
  }

  private collectGarbage(now: number): void {
    const days = Number(this.env.HISTORY_DAYS ?? 30);
    const historyMs = (Number.isFinite(days) && days >= 0 ? days : 30) * DAY_MS;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM versions WHERE replaced_at < ?", now - historyMs);
      const unused = `touched_at < ${now - UPLOAD_GRACE_MS}
        AND NOT EXISTS (SELECT 1 FROM files WHERE files.blob_id = blobs.blob_id)
        AND NOT EXISTS (SELECT 1 FROM versions WHERE versions.blob_id = blobs.blob_id)`;
      this.sql.exec(`INSERT OR IGNORE INTO trash SELECT r2_key FROM blobs WHERE ${unused}`);
      this.sql.exec(`DELETE FROM blobs WHERE ${unused}`);
    });
  }

  /** R2 keys are never reused, so this cannot race with a new upload of the same content. */
  private async emptyTrash(): Promise<void> {
    for (;;) {
      const keys = this.sql.exec<{ r2_key: string }>("SELECT r2_key FROM trash LIMIT ?", R2_DELETE_BATCH).toArray().map((r) => r.r2_key);
      if (keys.length === 0) return;
      await this.env.BLOBS.delete(keys);
      for (const key of keys) this.sql.exec("DELETE FROM trash WHERE r2_key = ?", key);
    }
  }

  /** WebSocket upgrades only; everything else uses RPC. */
  override async fetch(): Promise<Response> {
    if (!this.info()) return new Response(null, { status: 404 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_PROTOCOL } });
  }

  override webSocketMessage(): void {
    // Clients only send "ping", which is answered without waking this object.
  }

  private broadcast(message: ChangedMessage): void {
    const text = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(text);
      } catch {
        // The socket is closing. The device catches up when it reconnects.
      }
    }
  }
}
