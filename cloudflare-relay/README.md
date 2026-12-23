# Cloudflare Worker Relay ($0 Permanent URL)

Deploy this tiny Cloudflare Worker once to get a **permanent `https://termux-relay.<your-subdomain>.workers.dev` URL** for Gemini Custom Connectors—with **no custom domain required**.

Whenever your phone reboots and Termux opens a new `trycloudflare.com` Quick Tunnel, `start-bridge.sh` automatically updates the Worker's KV target so Gemini stays connected to the exact same URL forever.

## 1. Deploy the Worker (One-Time Setup)

From Termux (or any machine with Node.js + Wrangler):

```bash
cd ~/termux-bridge/cloudflare-relay
npx wrangler login
npx wrangler kv namespace create RELAY_KV
```

Copy the `id` printed by `wrangler kv namespace create RELAY_KV` and paste it into `cloudflare-relay/wrangler.jsonc` in place of `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`.

Next, generate a strong secret and save it as an encrypted Worker secret (never commit it):

```bash
RELAY_SECRET="$(openssl rand -hex 24)"
printf '%s' "$RELAY_SECRET" | npx wrangler secret put RELAY_SECRET
npx wrangler deploy
```

Note the deployed URL printed by Wrangler—for example:
`https://termux-relay.roviesegubre.workers.dev`

## 2. Configure Termux (`~/.config/termux-bridge/bridge.env`)

Save your Worker URL and matching `RELAY_SECRET` locally on your phone (`chmod 600`):

```bash
mkdir -p ~/.config/termux-bridge
cat <<EOF > ~/.config/termux-bridge/bridge.env
RELAY_URL="https://termux-relay.<your-subdomain>.workers.dev"
RELAY_SECRET="${RELAY_SECRET}"
EOF
chmod 600 ~/.config/termux-bridge/bridge.env
```

## 3. Restart the Bridge & Save the Permanent URL in Gemini

```bash
~/termux-bridge/start-bridge.sh restart --copy
```

`start-bridge.sh` will:
1. Start `mcp-server` with `PUBLIC_URL` set to your Worker URL.
2. Open a fresh Cloudflare Quick Tunnel.
3. Register the tunnel URL with `POST ${RELAY_URL}/_relay/register`.
4. Copy your **permanent** Gemini Connector URL (`https://termux-relay.<your-subdomain>.workers.dev/<YOUR_TOKEN>/mcp`) to your clipboard.

Paste that URL into **Gemini Custom Connectors** once—you never have to change it again after reboots.

## Optional: Auto-Start on Phone Boot (`Termux:Boot`)

1. Install **Termux:Boot** from the same source as Termux (**F-Droid** or **GitHub Releases**) and open it once.
2. Set Android **Settings → Apps → Termux → Battery** to **Unrestricted**.
3. Create the boot script:
   ```bash
   mkdir -p ~/.termux/boot
   cat <<'EOF' > ~/.termux/boot/start-bridge.sh
   #!/data/data/com.termux/files/usr/bin/sh
   termux-wake-lock
   sleep 15
   "$HOME/termux-bridge/start-bridge.sh" start
   EOF
   chmod +x ~/.termux/boot/start-bridge.sh
   ```
