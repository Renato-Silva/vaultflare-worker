# Vaultflare Worker

The server for [Vaultflare](https://github.com/Renato-Silva/vaultflare-plugin), an Obsidian plugin that keeps vaults in sync across devices. It runs in your own Cloudflare account. File contents are stored in R2, and a Durable Object per vault orders changes and notifies devices.

![A line typed in Obsidian on the desktop appears in the mobile layout a few seconds later, and a box ticked there updates the desktop](https://raw.githubusercontent.com/Renato-Silva/vaultflare-plugin/main/docs/demo.gif)

*Two Obsidian windows on one computer, one in the mobile layout. The sync wait was shortened for this recording; changes normally take about 4–6 seconds to appear.*

After deploying, [install the plugin](https://community.obsidian.md/plugins/vaultflare) on each device. To see how it differs from Obsidian Sync, Self-hosted LiveSync and Remotely Save, read the [comparison](https://github.com/Renato-Silva/vaultflare-plugin#compared-with-the-alternatives).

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

## Updating

Updates are not installed automatically. An older Worker keeps working until the plugin needs a newer one, and the plugin then tells you to update the server. Updating keeps your files, vaults and access token.

**If you used the deploy button**, Cloudflare made a copy of this repository in your Git account. In a clone of that copy, run:

```sh
git remote add upstream https://github.com/Renato-Silva/vaultflare-worker.git    # first time only
git fetch upstream
git checkout upstream/main -- src test package.json package-lock.json
git commit -m "Update Vaultflare Worker"
git push
```

Cloudflare deploys the new version after the push. This leaves your `wrangler.jsonc` unchanged, because it holds the names of your Worker and bucket. If an update needs a change there, the release notes will say so.

**If you connected a fork to Cloudflare**, choose Sync fork on its GitHub page.

**If you deployed from the command line**, run `git pull`, `npm install` and `npm run deploy`.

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
