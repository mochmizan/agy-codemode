#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_SRC="$REPO_DIR/plugin"
PLUGINS_DIR="${HOME}/.gemini/config/plugins"
TARGET_LINK="${PLUGINS_DIR}/agy-codemode"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node (>=22.0.0) is required." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22.0.0 is required (found $(node -v))." >&2
  exit 1
fi

mkdir -p "$PLUGINS_DIR"
ln -sfn "$PLUGIN_SRC" "$TARGET_LINK"
echo "Linked $TARGET_LINK -> $PLUGIN_SRC"

echo ""
node "$PLUGIN_SRC/bin/agy-codemode.mjs" doctor

echo ""
echo "Next steps:"
echo "  1. Run: node \"$PLUGIN_SRC/bin/agy-codemode.mjs\" discover"
echo "  2. Run: node \"$PLUGIN_SRC/bin/agy-codemode.mjs\" sync"
echo "  3. Reload Antigravity (or start a new conversation) to activate agy-codemode."
