#!/bin/bash
# Launches an isolated VS Code Extension Development Host for this
# extension: its own profile and extensions dir, so it never collides
# with (or silently gets swallowed by) whatever VS Code window you're
# already working in.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE_DIR="${TMPDIR:-/tmp}/vscode-3270-bridge-test-profile"
EXT_DIR="${TMPDIR:-/tmp}/vscode-3270-bridge-test-extensions"
mkdir -p "$PROFILE_DIR" "$EXT_DIR"

code --new-window \
  --user-data-dir="$PROFILE_DIR" \
  --extensions-dir="$EXT_DIR" \
  --extensionDevelopmentPath="$DIR" \
  "$DIR"
