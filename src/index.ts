import { MAX_BLOB_BYTES, PROTOCOL_HEADER, PROTOCOL_VERSION, VAULT_ID_RE, WS_PROTOCOL } from "./protocol.ts";
import type { Env } from "./env.ts";
import { BadRequest, isHexId, parseBlobIds, parseCommit, parseCreate, parseSince } from "./validate.ts";

export { VaultObject } from "./vault.ts";

const MIN_TOKEN_CHARS = 32;

const fail = (status: number, error: string) => Response.json({ error }, { status });
const notFound = () => fail(404, "Not found");
const noVault = () => fail(404, "This vault does not exist on the server.");
const wrongEpoch = () => fail(409, "The remote vault was deleted or recreated. Reconnect this device to continue.");

async function tokenMatches(given: string, expected: string): Promise<boolean> {
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  // Hashing gives both sides equal length, which timingSafeEqual requires.
  return crypto.subtle.timingSafeEqual(await digest(given), await digest(expected));
}

/** Browsers cannot set headers on WebSockets, so there the token arrives as a second subprotocol. */
function readToken(request: Request): string {
  const header = request.headers.get("Authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7);
  const [protocol, token] = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
  if (protocol !== WS_PROTOCOL || !token) return "";
  try {
    return atob(token.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "";
  }
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new BadRequest("Invalid JSON");
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/vaults/")) return notFound();
  if (!env.AUTH_TOKEN || env.AUTH_TOKEN.length < MIN_TOKEN_CHARS) {
    return fail(500, `Set the AUTH_TOKEN secret to at least ${MIN_TOKEN_CHARS} characters.`);
  }
  if (!(await tokenMatches(readToken(request), env.AUTH_TOKEN))) return fail(401, "Invalid access token");

  // WebSockets cannot carry the header. Their only message leads to a sync, which is checked.
  const isSocket = request.headers.get("Upgrade") === "websocket";
  const version = request.headers.get(PROTOCOL_HEADER);
  if (!isSocket && version !== String(PROTOCOL_VERSION)) {
    const older = Number(version) > PROTOCOL_VERSION ? "server" : "plugin";
    return fail(426, `The Vaultflare plugin and server versions do not match. Update the ${older}.`);
  }

  const [vaultId = "", ...rest] = url.pathname.slice("/v1/vaults/".length).split("/");
  if (!VAULT_ID_RE.test(vaultId)) return fail(400, "Invalid vault name");
  const vault = env.VAULTS.get(env.VAULTS.idFromName(vaultId));
  const action = `${request.method} ${rest[0] ?? ""}${rest.length > 1 ? "/*" : ""}`;

  switch (action) {
    case "GET ": {
      const info = await vault.info();
      return info ? Response.json(info) : noVault();
    }
    case "PUT ": {
      const info = await vault.create(parseCreate(await readJson(request)));
      return info ? Response.json(info, { status: 201 }) : fail(409, "This vault already exists.");
    }
    case "DELETE ": {
      const result = await vault.destroy(url.searchParams.get("epoch") ?? "");
      return result === "ok" ? new Response(null, { status: 204 }) : result === "epoch" ? wrongEpoch() : noVault();
    }
    case "GET changes": {
      const page = await vault.changes(parseSince(url.searchParams.get("since")));
      return page ? Response.json(page) : noVault();
    }
    case "POST commit": {
      const result = await vault.commit(parseCommit(await readJson(request)));
      return result === "not-found" ? noVault() : result === "epoch" ? wrongEpoch() : Response.json(result);
    }
    case "GET ws":
      if (request.headers.get("Upgrade") !== "websocket") return fail(426, "Expected a WebSocket upgrade");
      return vault.fetch(request);
    case "POST blobs/*": {
      if (rest.length !== 2 || rest[1] !== "missing") return notFound();
      const missing = await vault.missingBlobs(parseBlobIds(await readJson(request)));
      return missing ? Response.json({ missing }) : noVault();
    }
    case "PUT blobs/*":
    case "GET blobs/*": {
      const blobId = rest[1];
      if (rest.length !== 2 || !isHexId(blobId)) return notFound();
      if (request.method === "PUT") return putBlob(request, env, vault, vaultId, blobId);
      const key = await vault.blobKey(blobId);
      const object = key && (await env.BLOBS.get(key));
      if (!object) return notFound();
      return new Response(object.body, {
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    default:
      return notFound();
  }
}

async function putBlob(
  request: Request, env: Env, vault: DurableObjectStub<import("./vault.ts").VaultObject>, vaultId: string, blobId: string,
): Promise<Response> {
  // R2 needs a known length to stream. Some clients omit it, notably for empty bodies, so buffer those.
  const header = request.headers.get("Content-Length");
  const body = header === null || header === "0" ? await request.arrayBuffer() : request.body;
  const length = body instanceof ArrayBuffer ? body.byteLength : Number(header);
  if (length > MAX_BLOB_BYTES) return fail(413, "This file is too large to sync.");
  const missing = await vault.missingBlobs([blobId]);
  if (!missing) return noVault();
  if (missing.length === 0) return new Response(null, { status: 204 });

  const key = `${vaultId}/${blobId}/${crypto.randomUUID()}`;
  await env.BLOBS.put(key, body);
  let registered = false;
  try {
    registered = await vault.registerBlob(blobId, key);
  } finally {
    if (!registered) await env.BLOBS.delete(key);
  }
  return new Response(null, { status: 204 });
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof BadRequest) return fail(400, error.message);
      console.error(error);
      return fail(500, "Internal error");
    }
  },
} satisfies ExportedHandler<Env>;
