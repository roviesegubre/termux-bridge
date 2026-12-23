#!/usr/bin/env bash
# Termux Bridge MCP Launcher for Android Termux
# Manages Android wake-lock, local MCP Node server (tmux: mcp-server),
# and Cloudflare Tunnel (Named Tunnel when TUNNEL_NAME is set, or Quick Tunnel).
#
# Optional config file: ~/.config/termux-bridge/bridge.env
#   PUBLIC_URL="https://mcp.yourdomain.com"
#   TUNNEL_NAME="termux-bridge"
#   TUNNEL_CONFIG="$HOME/.cloudflared/config.yml"
#   DISABLE_SHELL="1"   # optional: disable shell/tmux_send
#
# Usage:
#   ./start-bridge.sh [start|stop|restart|reload-server|status|url|rotate-token] [--copy]

set -euo pipefail

BRIDGE_ENV_FILE="${BRIDGE_ENV_FILE:-$HOME/.config/termux-bridge/bridge.env}"
if [ -f "$BRIDGE_ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$BRIDGE_ENV_FILE"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="${BRIDGE_DIR:-$SCRIPT_DIR}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8765}"
TUNNEL_NAME="${TUNNEL_NAME:-}"
TUNNEL_CONFIG="${TUNNEL_CONFIG:-$HOME/.cloudflared/config.yml}"
PUBLIC_URL="${PUBLIC_URL:-}"
ALLOWED_HOSTS="${ALLOWED_HOSTS:-}"
DISABLE_SHELL="${DISABLE_SHELL:-}"
ALLOW_DOTENV="${ALLOW_DOTENV:-}"
WORKSPACE_ROOTS="${WORKSPACE_ROOTS:-}"

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "Error: Invalid PORT '$PORT' (must be 1-65535)." >&2
  exit 1
fi
if ! [[ "$HOST" =~ ^[a-zA-Z0-9.:-]+$ ]]; then
  echo "Error: Invalid HOST '$HOST'." >&2
  exit 1
fi
if [ -n "$TUNNEL_NAME" ] && ! [[ "$TUNNEL_NAME" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "Error: Invalid TUNNEL_NAME '$TUNNEL_NAME'." >&2
  exit 1
fi

if [ -n "$TUNNEL_NAME" ] && [ -z "$PUBLIC_URL" ] && [ -f "$TUNNEL_CONFIG" ]; then
  DETECTED_HOST="$(awk '/^[[:space:]]*-[[:space:]]*hostname:[[:space:]]*/ { sub(/.*hostname:[[:space:]]*/, ""); gsub(/["'\''[:space:]]/, ""); print; exit }' "$TUNNEL_CONFIG")"
  if [ -n "$DETECTED_HOST" ]; then
    PUBLIC_URL="https://${DETECTED_HOST}"
  fi
fi

PUBLIC_URL="${PUBLIC_URL%/}"
if [ -n "$PUBLIC_URL" ] && ! [[ "$PUBLIC_URL" =~ ^https?://[a-zA-Z0-9._:/-]+$ ]]; then
  echo "Error: Invalid PUBLIC_URL '$PUBLIC_URL'." >&2
  exit 1
fi

LOCAL_ORIGIN="http://${HOST}:${PORT}"
SERVER_SESSION="mcp-server"
TUNNEL_SESSION="mcp-tunnel"
TOKEN_FILE="$BRIDGE_DIR/.token"
RUNNERS_FILE="$BRIDGE_DIR/runners.json"
RUNNERS_EXAMPLE="$BRIDGE_DIR/runners.example.json"

CMD="${1:-start}"
COPY_FLAG=false
for arg in "$@"; do
  [ "$arg" = "--copy" ] && COPY_FLAG=true
done

is_named_tunnel() {
  [ -n "$TUNNEL_NAME" ]
}

require_bin() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: '$1' is not installed. Run: pkg install -y $2" >&2
    exit 1
  fi
}

generate_token() {
  (
    umask 077
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 24 > "$TOKEN_FILE"
    else
      node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))' > "$TOKEN_FILE"
    fi
  )
  chmod 600 "$TOKEN_FILE"
}

ensure_files() {
  if [ ! -f "$BRIDGE_DIR/server.mjs" ]; then
    echo "Error: server.mjs not found in $BRIDGE_DIR" >&2
    exit 1
  fi

  if [ ! -f "$RUNNERS_FILE" ] && [ -f "$RUNNERS_EXAMPLE" ]; then
    cp "$RUNNERS_EXAMPLE" "$RUNNERS_FILE"
    echo "Created $RUNNERS_FILE from runners.example.json"
  fi

  if [ ! -f "$TOKEN_FILE" ]; then
    generate_token
    echo "Generated new secret token at $TOKEN_FILE (chmod 600)"
  fi
}

build_server_cmd() {
  local cmd="HOST=$(printf '%q' "$HOST") PORT=$(printf '%q' "$PORT")"
  [ -n "$PUBLIC_URL" ] && cmd+=" PUBLIC_URL=$(printf '%q' "$PUBLIC_URL")"
  [ -n "$ALLOWED_HOSTS" ] && cmd+=" ALLOWED_HOSTS=$(printf '%q' "$ALLOWED_HOSTS")"
  [ -n "$DISABLE_SHELL" ] && cmd+=" DISABLE_SHELL=$(printf '%q' "$DISABLE_SHELL")"
  [ -n "$ALLOW_DOTENV" ] && cmd+=" ALLOW_DOTENV=$(printf '%q' "$ALLOW_DOTENV")"
  [ -n "$WORKSPACE_ROOTS" ] && cmd+=" WORKSPACE_ROOTS=$(printf '%q' "$WORKSPACE_ROOTS")"
  cmd+=" node server.mjs"
  printf '%s\n' "$cmd"
}

get_tunnel_url() {
  if ! tmux has-session -t "$TUNNEL_SESSION" 2>/dev/null; then
    return 1
  fi
  if is_named_tunnel; then
    if [ -n "$PUBLIC_URL" ]; then
      printf '%s\n' "$PUBLIC_URL"
      return 0
    fi
    return 1
  fi
  tmux capture-pane -J -pt "$TUNNEL_SESSION" -S -1000 2>/dev/null \
    | grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' \
    | tail -n 1
}

wait_for_health() {
  local i
  for i in $(seq 1 15); do
    if curl -fsS "${LOCAL_ORIGIN}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_tunnel() {
  local i url
  if is_named_tunnel; then
    for i in $(seq 1 25); do
      if tmux capture-pane -J -pt "$TUNNEL_SESSION" -S -1000 2>/dev/null | grep -q 'Registered tunnel connection'; then
        printf '%s\n' "${PUBLIC_URL:-named:${TUNNEL_NAME}}"
        return 0
      fi
      sleep 1
    done
    return 1
  fi

  for i in $(seq 1 25); do
    url="$(get_tunnel_url || true)"
    if [ -n "$url" ]; then
      printf '%s\n' "$url"
      return 0
    fi
    sleep 1
  done
  return 1
}

print_connector_info() {
  local base_url="$1"
  local token
  token="$(tr -d '[:space:]' < "$TOKEN_FILE")"
  local full_url="${base_url}/${token}/mcp"

  echo ""
  echo "=== Termux Bridge MCP Ready ==="
  echo "Health check:          ${LOCAL_ORIGIN}/health"
  echo "Tunnel base URL:       ${base_url}"
  echo "Gemini Connector URL:  ${full_url}"
  echo "(Header auth clients): URL=${base_url}/mcp  |  Authorization: Bearer <token>"
  echo ""
  if is_named_tunnel; then
    echo "Tip: Permanent Named Tunnel ('${TUNNEL_NAME}') active. Keep this URL private."
  else
    echo "Tip: Keep this URL private and run './start-bridge.sh stop' when done. Quick Tunnel URLs change on restart."
  fi

  if [ "$COPY_FLAG" = true ]; then
    if command -v termux-clipboard-set >/dev/null 2>&1; then
      printf '%s' "$full_url" | termux-clipboard-set
      echo "Copied Gemini Connector URL to Android clipboard."
    else
      echo "Tip: install termux-api to enable --copy clipboard support."
    fi
  fi
}

reload_server_only() {
  require_bin node nodejs-lts
  require_bin tmux tmux
  require_bin curl curl
  ensure_files
  if tmux has-session -t "$SERVER_SESSION" 2>/dev/null; then
    tmux kill-session -t "$SERVER_SESSION"
    sleep 1
  fi
  local server_cmd
  server_cmd="$(build_server_cmd)"
  tmux new-session -d -s "$SERVER_SESSION" -c "$BRIDGE_DIR" "$server_cmd"
  if ! wait_for_health; then
    echo "Error: MCP server failed health check. Inspect: tmux attach -t $SERVER_SESSION" >&2
    exit 1
  fi
  echo "Reloaded '$SERVER_SESSION' without restarting '$TUNNEL_SESSION' (tunnel URL unchanged)."
  echo "Health OK: $(curl -fsS "${LOCAL_ORIGIN}/health")"
}

start_bridge() {
  require_bin node nodejs-lts
  require_bin tmux tmux
  require_bin cloudflared cloudflared
  require_bin curl curl
  ensure_files

  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
    echo "[1/3] Android wake-lock acquired."
  else
    echo "[1/3] Skipping wake-lock (install termux-api for background stability)."
  fi

  if tmux has-session -t "$SERVER_SESSION" 2>/dev/null; then
    echo "[2/3] tmux session '$SERVER_SESSION' already running."
  else
    local server_cmd
    server_cmd="$(build_server_cmd)"
    tmux new-session -d -s "$SERVER_SESSION" -c "$BRIDGE_DIR" "$server_cmd"
    echo "[2/3] Started tmux session '$SERVER_SESSION' on ${HOST}:${PORT}."
  fi

  if ! wait_for_health; then
    echo "Error: MCP server failed health check. Inspect: tmux attach -t $SERVER_SESSION" >&2
    exit 1
  fi
  echo "      Health OK: $(curl -fsS "${LOCAL_ORIGIN}/health")"

  if tmux has-session -t "$TUNNEL_SESSION" 2>/dev/null; then
    echo "[3/3] tmux session '$TUNNEL_SESSION' already running."
  else
    if is_named_tunnel; then
      if [ ! -f "$TUNNEL_CONFIG" ]; then
        echo "Error: TUNNEL_CONFIG not found at $TUNNEL_CONFIG" >&2
        exit 1
      fi
      local tunnel_cmd
      tunnel_cmd="cloudflared tunnel --no-autoupdate --config $(printf '%q' "$TUNNEL_CONFIG") run $(printf '%q' "$TUNNEL_NAME")"
      tmux new-session -d -s "$TUNNEL_SESSION" "$tunnel_cmd"
      echo "[3/3] Started Named Tunnel '$TUNNEL_NAME' in tmux '$TUNNEL_SESSION'..."
    else
      tmux new-session -d -s "$TUNNEL_SESSION" "cloudflared tunnel --url ${LOCAL_ORIGIN} --no-autoupdate"
      echo "[3/3] Started Quick Tunnel in tmux '$TUNNEL_SESSION'..."
    fi
  fi

  local tunnel_url
  if ! tunnel_url="$(wait_for_tunnel)"; then
    echo "Error: Timed out waiting for tunnel connection. Inspect: tmux attach -t $TUNNEL_SESSION" >&2
    exit 1
  fi

  print_connector_info "$tunnel_url"
}

stop_bridge() {
  if tmux has-session -t "$TUNNEL_SESSION" 2>/dev/null; then
    tmux kill-session -t "$TUNNEL_SESSION"
    echo "Stopped '$TUNNEL_SESSION'."
  fi
  if tmux has-session -t "$SERVER_SESSION" 2>/dev/null; then
    tmux kill-session -t "$SERVER_SESSION"
    echo "Stopped '$SERVER_SESSION'."
  fi
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock || true
    echo "Released Android wake-lock."
  fi
}

show_status() {
  echo "=== Termux Bridge MCP Status ==="
  if tmux has-session -t "$SERVER_SESSION" 2>/dev/null; then
    echo "mcp-server: RUNNING ($(curl -fsS "${LOCAL_ORIGIN}/health" 2>/dev/null || echo 'health unreachable'))"
  else
    echo "mcp-server: STOPPED"
  fi

  if tmux has-session -t "$TUNNEL_SESSION" 2>/dev/null; then
    local url
    url="$(get_tunnel_url || true)"
    if is_named_tunnel; then
      local state="connecting"
      if tmux capture-pane -J -pt "$TUNNEL_SESSION" -S -1000 2>/dev/null | grep -q 'Registered tunnel connection'; then
        state="connected"
      fi
      echo "mcp-tunnel: RUNNING (named: ${TUNNEL_NAME}, ${state}, ${url:-PUBLIC_URL unset})"
    else
      echo "mcp-tunnel: RUNNING (${url:-URL pending})"
    fi
  else
    echo "mcp-tunnel: STOPPED"
  fi
}

show_url() {
  ensure_files
  local url
  url="$(get_tunnel_url || true)"
  if [ -z "$url" ]; then
    echo "Error: '$TUNNEL_SESSION' is not running or has no active URL. Run: $0 start" >&2
    exit 1
  fi
  print_connector_info "$url"
}

case "$CMD" in
  start)
    start_bridge
    ;;
  stop)
    stop_bridge
    ;;
  reload-server)
    reload_server_only
    ;;
  restart)
    stop_bridge
    sleep 1
    start_bridge
    ;;
  rotate-token)
    generate_token
    echo "Rotated secret token at $TOKEN_FILE (chmod 600)."
    if tmux has-session -t "$SERVER_SESSION" 2>/dev/null; then
      reload_server_only
    fi
    if tmux has-session -t "$TUNNEL_SESSION" 2>/dev/null; then
      show_url
    fi
    ;;
  status)
    show_status
    ;;
  url)
    show_url
    ;;
  -h|--help|help)
    echo "Usage: $0 [start|stop|restart|reload-server|status|url|rotate-token] [--copy]"
    ;;
  *)
    echo "Unknown command: $CMD" >&2
    echo "Usage: $0 [start|stop|restart|reload-server|status|url|rotate-token] [--copy]" >&2
    exit 1
    ;;
esac
