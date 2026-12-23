# Termux Bridge MCP

A **zero-dependency, general-purpose Termux MCP Bridge** that connects the **Gemini App (Custom Connectors)**—or any Streamable HTTP MCP client—directly to your Android phone's Termux environment over a private Cloudflare Tunnel.

Derived from the MIT-licensed [Pocket Studio MCP Bridge](https://github.com/mehhhtaabhi-dotcom/pocket-studio) by Abhishek Mehta, generalized for multi-project software development, local-network (LAN) testing, Git syncing, and everyday phone automation.

## Why Use It

- **Zero npm dependencies:** Pure Node.js 20+ ESM—clones and runs in seconds on Android Termux.
- **Multi-project ready:** Pull any GitHub repo, start dev servers in detached `tmux` jobs, probe `localhost` or LAN hardware (like IP printers), open local URLs on your phone, and preview media files right from Gemini chat.
- **$0 permanent URL support:** Deploy the included [`cloudflare-relay/`](cloudflare-relay/README.md) Worker on Cloudflare's free `workers.dev` tier so Gemini never needs a new URL after phone reboots (no custom domain required).
- **Hardened by default:**
  - Timing-safe secret token auth (`chmod 600` `.token`) + per-IP sliding-window rate limiting.
  - Self-protection: MCP tools cannot read/edit `termux-bridge` files, `.token`, `bridge.env`, `~/.config/gh/hosts.yml`, SSH private keys, or `.env` files (unless you explicitly set `ALLOW_DOTENV=1`).
  - Protected `tmux` sessions (`mcp-server` and `mcp-tunnel`) cannot be read, killed, or injected remotely.
  - `http_probe` and `tcp_probe` are strictly locked to `localhost` and private RFC1918 LAN IPs (no public SSRF).
  - Optional `DISABLE_SHELL=1` mode disables `run_cmd`, `dispatch_job`, and `tmux_send` while keeping read-only, Git, LAN, and file tools active.

## All 24 MCP Tools

| Category | Tools | Purpose |
| --- | --- | --- |
| **Filesystem (5)** | `fs_list`, `fs_read`, `fs_write`, `fs_patch`, `fs_manage` | Browse, read, edit, and organize files inside `~` and `/sdcard` (blocks `.env` & credential files). |
| **Shell & Jobs (6)** | `run_cmd`, `check_env`, `dispatch_job`, `list_jobs`, `check_job`, `kill_job` | Run guarded bash commands or long-running dev servers/scripts in detached `tmux` `job_*` sessions. |
| **Tmux Control (3)** | `tmux_list`, `tmux_read`, `tmux_send` | Inspect and interact with non-protected `tmux` panes. |
| **Git Workflow (2)** | `git_status`, `git_sync` | Check branch/dirty state and safely `fetch` + `pull --ff-only` any cloned repo. |
| **LAN & Dev Server (3)** | `lan_info`, `tcp_probe`, `http_probe` | Get phone Wi-Fi LAN IP, check open ports / LAN IP printers, and test local HTTP endpoints. |
| **Android Device (4)** | `device_status`, `device_notify`, `clipboard_io`, `device_open_url` | Check battery/RAM/storage, send notifications/toasts, sync clipboard, and open URLs in your phone browser. |
| **Media Preview (1)** | `preview_media` | Generate expiring HTTPS HTML5 player/download links (+ optional inline thumbnails if `ffmpeg` is installed). |

## Quick Start on Android Termux

> Install **Termux** and **Termux:API** from **F-Droid** or **GitHub Releases** (`termux/termux-app`) — avoid the outdated Google Play Store build.

### 1. Clone and install dependencies

```bash
pkg update && pkg upgrade -y && pkg install -y git
git clone https://github.com/roviesegubre/termux-bridge.git ~/termux-bridge
~/termux-bridge/scripts/install-termux.sh
```

*(Optional: run `pkg install -y gh ffmpeg python` if you want GitHub CLI, inline video/image thumbnails, or Python runners.)*

### 2. Start the bridge and copy your private connector URL

```bash
~/termux-bridge/start-bridge.sh start --copy
```

This acquires an Android wake-lock, starts the local MCP server (`tmux: mcp-server`) on `127.0.0.1:8765`, opens an HTTPS Cloudflare Quick Tunnel (`tmux: mcp-tunnel`), and copies your private connector URL to your clipboard:

```text
https://<random-subdomain>.trycloudflare.com/<YOUR_TOKEN>/mcp
```

### 3. Add to Gemini App Custom Connectors

1. Open **Gemini** → **Settings** → **Connected Apps / Custom Connectors** (`https://gemini.google.com/customize/connectors`).
2. Tap **Add custom MCP server / connector**.
3. **Name:** `Termux Bridge`
4. **Server URL:** Paste the URL copied by `start-bridge.sh start --copy`.
5. **Authentication:** `None` *(the 48-char private token in the URL authenticates every request; clients that support custom headers can use `https://<host>/mcp` with `Authorization: Bearer <token>`)*.
6. Save, toggle ON, and start a **new chat** (Gemini caches connector URLs per chat thread). Test with:
   > *"Run `check_env` and `lan_info` on Termux Bridge."*

## Permanent URL Options (Survive Phone Reboots)

### Option A: $0 Cloudflare Worker Relay (No Domain Needed — Recommended)

Deploy the bundled [`cloudflare-relay/`](cloudflare-relay/README.md) Worker to your free `workers.dev` subdomain, then put `RELAY_URL` and `RELAY_SECRET` in `~/.config/termux-bridge/bridge.env` (`chmod 600`). Every time Termux starts, `start-bridge.sh` automatically registers the new Quick Tunnel with your Worker so Gemini keeps using `https://termux-relay.<you>.workers.dev/<YOUR_TOKEN>/mcp` forever.

### Option B: Cloudflare Named Tunnel (Own Domain)

Save your domain config in `~/.config/termux-bridge/bridge.env` (`chmod 600`):

```bash
mkdir -p ~/.config/termux-bridge
cat <<'EOF' > ~/.config/termux-bridge/bridge.env
PUBLIC_URL="https://mcp.yourdomain.com"
TUNNEL_NAME="termux-bridge"
TUNNEL_CONFIG="$HOME/.cloudflared/config.yml"
EOF
chmod 600 ~/.config/termux-bridge/bridge.env
```

## Daily Commands

| Command | Action |
| --- | --- |
| `~/termux-bridge/start-bridge.sh start --copy` | Start wake-lock, MCP server, and Cloudflare Tunnel (+ register with Worker Relay if configured); copy connector URL. |
| `~/termux-bridge/start-bridge.sh status` | Show server health, tunnel status, and relay status (without printing your token). |
| `~/termux-bridge/start-bridge.sh url --copy` | Re-print and copy the active Gemini Connector URL. |
| `~/termux-bridge/start-bridge.sh sync-relay` | Re-register the active Quick Tunnel with your Worker Relay without restarting. |
| `~/termux-bridge/start-bridge.sh reload-server` | Restart only `mcp-server` after `git pull` (keeps Quick Tunnel URL intact). |
| `~/termux-bridge/start-bridge.sh rotate-token` | Generate a brand-new secret token and reload the server. |
| `~/termux-bridge/start-bridge.sh stop` | Stop both tmux sessions and release wake-lock. |

## Running Tests Locally

```bash
npm run check
npm test
```

## License

MIT License — see [LICENSE](LICENSE). Built on top of the MIT-licensed MCP bridge architecture from [mehhhtaabhi-dotcom/pocket-studio](https://github.com/mehhhtaabhi-dotcom/pocket-studio).
