# Vaultflare Worker

The server for [Vaultflare](https://github.com/Renato-Silva/vaultflare-plugin), an Obsidian plugin that keeps vaults in sync across devices. It runs in your own Cloudflare account. File contents are stored in R2, and a Durable Object per vault orders changes and notifies devices.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Renato-Silva/vaultflare-worker)

R2 must be turned on in your Cloudflare account. When asked for `AUTH_TOKEN`, enter a random value of at least 32 characters, for example from `openssl rand -hex 32`, and save it. The plugin asks for this token and the Worker's URL.

To deploy from the command line instead:

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create vaultflare
npx wrangler deploy
npx wrangler secret put AUTH_TOKEN
```

## Security

`AUTH_TOKEN` gives full access to every vault on the Worker. If a vault does not use end-to-end encryption, anyone with access to the Cloudflare account can read its files.

## Configuration

`HISTORY_DAYS` in `wrangler.jsonc` sets how long replaced and deleted versions are kept (30 days by default). Devices that were offline for longer get conflict copies instead of merges.

## Development

```sh
cp .dev.vars.example .dev.vars    # then set AUTH_TOKEN
npm run dev
npm test
npm run typecheck
npm run test:plugin    # runs the plugin's sync engine against this Worker
```

`test:plugin` needs the plugin repository next to this one, as `../vaultflare-plugin`, with its dependencies installed. It also checks that `src/protocol.ts` is identical in both repositories.
