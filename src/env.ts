import type { VaultObject } from "./vault.ts";

export interface Env {
  VAULTS: DurableObjectNamespace<VaultObject>;
  BLOBS: R2Bucket;
  AUTH_TOKEN?: string;
  HISTORY_DAYS?: string;
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./index.ts");
    }
    interface Env {
      VAULTS: DurableObjectNamespace<VaultObject>;
      BLOBS: R2Bucket;
      AUTH_TOKEN?: string;
      HISTORY_DAYS?: string;
    }
  }
}
