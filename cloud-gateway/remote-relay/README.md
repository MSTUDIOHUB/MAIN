# MAIN Remote Relay

The Cloudflare Worker serves the browser workbench and relays encrypted WebSocket messages through SQLite-backed Durable Objects. The default deployment uses the account's `workers.dev` address. Keep existing DNS hosting, nameservers and VPS services unchanged.

[中文部署指南](CLOUDFLARE_SETUP_ZH.md) covers first-time setup, pairing, optional Web Push and troubleshooting.

## Deploy

Use Node.js 22.19 or a newer supported version. Install dependencies in the repository root, `remote-web` and this directory. Run the following here after checking that the intended Cloudflare account owns the target Worker.

```bash
npx wrangler login --use-keyring --scopes account:read user:read workers_scripts:write
npx wrangler whoami
npm run typecheck
npm test
npm run deploy -- --dry-run
npm run deploy
npx wrangler secret put RELAY_INVITE_CODES
```

The commands above configure a private relay. Enter the invite code interactively. To run a shared relay without invitation codes, use `npm run deploy:open` in place of the last two commands for initial publication and updates. Anyone can register their own desktop against the operator’s quota in this mode. A configured nonempty `RELAY_INVITE_CODES` secret takes priority over open registration.

Copy the production URL printed by Wrangler, normally `https://main.<account-subdomain>.workers.dev`. Confirm that `/health` returns `ok: true`, `service: "main-remote-relay"` and the expected `registrationMode` (open, invite or closed). Closed relays reject connections. Deploy the updated relay before updating MAIN so it can confirm QR registration.

End users only need the relay URL in desktop settings. Choose **Connect & generate QR code**, enter an invite code if requested, then scan the QR code with the phone’s camera. Only operators need Wrangler.

## Local development

`npm run build:web` builds the assets. `npm run dev` serves them through Wrangler on `http://127.0.0.1:8787`. Set a test invite code in the ignored `.dev.vars` file for local pairing. Production secrets belong in [Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
