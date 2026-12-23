#!/usr/bin/env bash
# First-time Android Termux dependency installer for termux-bridge
# Install Termux and Termux:API from F-Droid or GitHub Releases (not Google Play).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "=== Installing Termux Bridge dependencies ==="
pkg update -y
pkg install -y nodejs-lts git tmux cloudflared curl termux-api openssl-tool

chmod +x "$BRIDGE_DIR/start-bridge.sh" "$BRIDGE_DIR/scripts/install-termux.sh"

if [ ! -f "$BRIDGE_DIR/runners.json" ] && [ -f "$BRIDGE_DIR/runners.example.json" ]; then
  cp "$BRIDGE_DIR/runners.example.json" "$BRIDGE_DIR/runners.json"
fi

echo ""
echo "=== Setup complete ==="
echo "Optional extras:"
echo "  pkg install -y gh       # GitHub CLI"
echo "  pkg install -y ffmpeg   # Inline image/video/audio thumbnails for preview_media"
echo "  pkg install -y python   # Python 3 runner"
echo ""
echo "Start the bridge and copy your Gemini Custom Connector URL:"
echo "  $BRIDGE_DIR/start-bridge.sh start --copy"
