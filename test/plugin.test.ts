/**
 * Runs the plugin's real sync engine against this Worker. Needs the plugin repository checked out
 * next to this one as ../vaultflare-plugin, with its dependencies installed: npm run test:plugin
 */
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { E2ECodec, type HttpClient, HttpRemote, type VaultInfo } from "../../vaultflare-plugin/src/core/index.ts";
import pluginProtocol from "../../vaultflare-plugin/src/core/protocol.ts?raw";
import { Device } from "../../vaultflare-plugin/test/core/support.ts";
import workerProtocol from "../src/protocol.ts?raw";

const TOKEN = "test-token-test-token-test-token-1234";
const ORIGIN = "https://sync.example";

const http: HttpClient = async ({ url, method, headers, body }) => {
  const response = await exports.default.fetch(new Request(url, { method, headers, body }));
  return { status: response.status, body: await response.arrayBuffer() };
};

let vaultId = "";
let counter = 0;
let remote: HttpRemote;
let info: VaultInfo;
beforeEach(async () => {
  vaultId = `plugin-${++counter}`;
  remote = new HttpRemote(http, ORIGIN, TOKEN, vaultId);
  info = await remote.create({ mode: "none" });
});
const objects = async () => (await env.BLOBS.list({ prefix: `${vaultId}/` })).objects.length;

it("uses the same protocol file as the plugin", () => {
  expect(workerProtocol).toBe(pluginProtocol);
});

it("announces a sync to connected devices", async () => {
  const response = await exports.default.fetch(new Request(`${ORIGIN}/v1/vaults/${vaultId}/ws`, {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `vaultflare, ${btoa(TOKEN).replace(/=+$/, "")}` },
  }));
  const socket = response.webSocket!;
  socket.accept();
  const message = new Promise<string>((resolve) => socket.addEventListener("message", (e) => resolve(e.data as string)));
  const a = new Device("A", remote, info.epoch);
  a.fs.put("a.md", "x");
  await a.sync();
  expect(JSON.parse(await message)).toEqual({ type: "changed", seq: 1, deviceId: "A" });
  socket.close();
});

describe("sync through the real engine", () => {
  it("syncs, merges, keeps conflicts and deletes", async () => {
    const [a, b] = ["A", "B"].map((name) => new Device(name, remote, info.epoch)) as [Device, Device];
    a.fs.put("note.md", "1\n2\n3\n");
    a.fs.put("empty.md", "");
    a.fs.put("clash.md", "base");
    await a.sync();
    await b.sync();
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());

    a.fs.put("note.md", "one\n2\n3\n");
    a.fs.put("clash.md", "A");
    a.fs.files.delete("empty.md");
    b.fs.put("note.md", "1\n2\nthree\n");
    b.fs.put("clash.md", "B");
    await a.sync();
    expect(await b.sync()).toMatchObject({ merged: 1, deletedLocally: 1, incomplete: false, problems: [] });
    await a.sync();
    expect(a.fs.text("note.md")).toBe("one\n2\nthree\n");
    expect(Object.keys(a.fs.snapshot())).toHaveLength(3);
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
  });

  it("stores only ciphertext in an encrypted vault", async () => {
    const { codec, encryption } = await E2ECodec.create("passphrase", 1000);
    const secure = new HttpRemote(http, ORIGIN, TOKEN, `${vaultId}-e2e`);
    const created = await secure.create(encryption);
    expect(created.encryption).toEqual(encryption);
    const a = new Device("A", secure, created.epoch, codec);
    const b = new Device("B", secure, created.epoch, await E2ECodec.unlock("passphrase", created.encryption, 1000));
    a.fs.put("Diary.md", "dear diary");
    await a.sync();
    await b.sync();
    expect(b.fs.text("Diary.md")).toBe("dear diary");
    const listed = await env.BLOBS.list({ prefix: `${vaultId}-e2e/` });
    const stored = await (await env.BLOBS.get(listed.objects[0]!.key))!.text();
    expect(stored + JSON.stringify(await secure.changes(0))).not.toMatch(/diary/i);
  });

  it("pages through a large vault", async () => {
    const [a, b] = ["A", "B"].map((name) => new Device(name, remote, info.epoch)) as [Device, Device];
    for (let i = 0; i < 620; i++) a.fs.put(`${i}.md`, "same content");
    await a.sync();
    expect((await remote.changes(0)).more).toBe(true);
    expect((await b.sync()).downloaded).toBe(620);
    expect(await objects()).toBe(1);
  });
});
