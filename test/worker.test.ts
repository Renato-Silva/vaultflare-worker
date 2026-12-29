import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { CommitResponse, EncryptionParams, VaultInfo } from "../src/protocol.ts";

const TOKEN = "test-token-test-token-test-token-1234";
const ORIGIN = "https://sync.example";
const DAY_MS = 86_400_000;

const PROTOCOL = { "X-Vaultflare-Protocol": "1" };

/** A minimal client. The plugin's real one is covered by plugin.test.ts. */
class Client {
  constructor(private readonly vault: string) {}
  private async send(method: string, path: string, body?: BodyInit): Promise<Response> {
    const headers = { Authorization: `Bearer ${TOKEN}`, ...PROTOCOL };
    const response = await exports.default.fetch(new Request(`${ORIGIN}/v1/vaults/${this.vault}${path}`, { method, headers, body }));
    if (!response.ok && response.status !== 404) throw new Error(((await response.json()) as { error: string }).error);
    return response;
  }
  async info(): Promise<VaultInfo | null> {
    const response = await this.send("GET", "");
    return response.ok ? response.json() : null;
  }
  async create(encryption: EncryptionParams): Promise<VaultInfo> {
    return (await this.send("PUT", "", JSON.stringify({ encryption }))).json();
  }
  async destroy(epoch: string): Promise<void> {
    await this.send("DELETE", `?epoch=${epoch}`);
  }
  async commit(request: unknown): Promise<CommitResponse> {
    return (await this.send("POST", "/commit", JSON.stringify(request))).json();
  }
  async putBlob(id: string, data: string): Promise<void> {
    await this.send("PUT", `/blobs/${id}`, data);
  }
  async getBlob(id: string): Promise<string | null> {
    const response = await this.send("GET", `/blobs/${id}`);
    return response.ok ? new TextDecoder().decode(await response.arrayBuffer()) : null;
  }
}

const hash = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

let vaultId = "";
let counter = 0;
let remote: Client;
let info: VaultInfo;
beforeEach(async () => {
  vaultId = `vault-${++counter}`;
  remote = new Client(vaultId);
  info = await remote.create({ mode: "none" });
});

const stub = () => env.VAULTS.get(env.VAULTS.idFromName(vaultId));
const objects = async () => (await env.BLOBS.list({ prefix: `${vaultId}/` })).objects.length;
const request = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(`${ORIGIN}/v1/vaults/${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...PROTOCOL, ...init.headers } }));

describe("access", () => {
  it.each([{}, { Authorization: "Bearer wrong" }, { Authorization: TOKEN }])("rejects %j", async (headers) => {
    const response = await exports.default.fetch(new Request(`${ORIGIN}/v1/vaults/${vaultId}`, { headers: headers as Record<string, string> }));
    expect(response.status).toBe(401);
  });

  it("rejects other protocol versions and says what to update", async () => {
    const version = async (v: string) => {
      const response = await request(vaultId, { headers: { "X-Vaultflare-Protocol": v } });
      return [response.status, await response.text()];
    };
    expect(await version("2")).toEqual([426, expect.stringContaining("Update the server")]);
    expect(await version("0")).toEqual([426, expect.stringContaining("Update the plugin")]);
  });

  it("accepts an empty file", async () => {
    await remote.putBlob(await hash(""), "");
    expect(await remote.getBlob(await hash(""))).toBe("");
  });

  it("validates input", async () => {
    expect((await request("Bad_Name")).status).toBe(400);
    expect((await request(`${vaultId}/changes?since=-1`)).status).toBe(400);
    expect((await request(`${vaultId}/commit`, { method: "POST", body: "{" })).status).toBe(400);
    expect((await request(`${vaultId}/commit`, { method: "POST", body: JSON.stringify({ epoch: info.epoch, deviceId: "d", changes: [{ fileId: "x" }] }) })).status).toBe(400);
    expect((await request(`${vaultId}/blobs/../../x`)).status).not.toBe(200);
    expect((await request(`${vaultId}/nope`)).status).toBe(404);
  });

  it("reports missing and duplicate vaults", async () => {
    expect(await new Client("missing").info()).toBeNull();
    await expect(remote.create({ mode: "none" })).rejects.toThrow("already exists");
  });
});

describe("commits", () => {
  async function change(text: string | null, baseSeq: number) {
    const fileId = await hash("a.md");
    const blobId = text === null ? null : await hash(text);
    const { results } = await remote.commit({ epoch: info.epoch, deviceId: "d", changes: [{ fileId, blobId, baseSeq, meta: "m" }] });
    return results[0]!;
  }
  const upload = async (text: string) => remote.putBlob(await hash(text), text);

  it("requires the current base version and an uploaded blob", async () => {
    expect((await change("one", 0)).status).toBe("missing-blob");
    await upload("one");
    expect(await change("one", 0)).toMatchObject({ status: "ok", seq: 1 });
    expect(await change("one", 0)).toMatchObject({ status: "conflict", current: { seq: 1 } });
    expect(await change(null, 1)).toMatchObject({ status: "ok", seq: 2 });
    expect(await change("one", 1)).toMatchObject({ status: "conflict" });
    expect(await change("one", 0)).toMatchObject({ status: "ok", seq: 3 });
  });

  it("rejects commits from before the vault was recreated", async () => {
    await expect(remote.commit({ epoch: "old", deviceId: "d", changes: [{ fileId: "0".repeat(64), blobId: null, baseSeq: 0, meta: "m" }] }))
      .rejects.toThrow("recreated");
  });

  it("keeps replaced versions until they expire", async () => {
    for (const text of ["one", "two", "orphan"]) await upload(text);
    await change("one", 0);
    await change("two", 1);
    const age = (days: number) => runInDurableObject(stub(), (_, state) => {
      state.storage.sql.exec("UPDATE versions SET replaced_at = replaced_at - ?", days * DAY_MS);
      state.storage.sql.exec("UPDATE blobs SET touched_at = touched_at - ?", days * DAY_MS);
    });
    await runDurableObjectAlarm(stub());
    expect(await objects()).toBe(3); // Recent uploads are kept even when unreferenced.
    await age(2);
    await runDurableObjectAlarm(stub());
    expect(await objects()).toBe(2);
    expect(await remote.getBlob(await hash("one"))).toEqual("one");
    await age(31);
    await runDurableObjectAlarm(stub());
    expect(await objects()).toBe(1);
    expect(await remote.getBlob(await hash("one"))).toBeNull();
    expect(await remote.getBlob(await hash("two"))).toEqual("two");
  });

  it("deletes everything with the vault", async () => {
    await upload("one");
    await change("one", 0);
    await expect(remote.destroy("old")).rejects.toThrow();
    await remote.destroy(info.epoch);
    expect(await objects()).toBe(0);
    expect(await remote.info()).toBeNull();
    expect((await remote.create({ mode: "none" })).epoch).not.toBe(info.epoch);
  });
});

describe("live updates", () => {
  const connect = (token: string) =>
    exports.default.fetch(new Request(`${ORIGIN}/v1/vaults/${vaultId}/ws`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `vaultflare, ${btoa(token).replace(/=+$/, "")}` },
    }));

  it("announces commits to connected devices", async () => {
    const response = await connect(TOKEN);
    expect(response.status).toBe(101);
    expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("vaultflare");
    const socket = response.webSocket!;
    socket.accept();
    const message = new Promise<string>((resolve) => socket.addEventListener("message", (e) => resolve(e.data as string)));
    await remote.putBlob(await hash("x"), "x");
    const change = { fileId: await hash("a.md"), blobId: await hash("x"), baseSeq: 0, meta: "m" };
    await remote.commit({ epoch: info.epoch, deviceId: "A", changes: [change] });
    expect(JSON.parse(await message)).toEqual({ type: "changed", seq: 1, deviceId: "A" });
    socket.close();
  });

  it("rejects a wrong token", async () => {
    expect((await connect("wrong")).status).toBe(401);
  });
});
