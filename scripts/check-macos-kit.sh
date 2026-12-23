#!/bin/bash
# Exercise real client registration without starting agents or using real profiles.
set -euo pipefail
test "$(uname -s)" = Darwin
kit=$(cd "$1" && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/user profile" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
export CODEX_HOME="$HOME/.codex" CLAUDE_CONFIG_DIR="$HOME/.claude" ROCKETWRIGHT_RELAY=off ROCKETWRIGHT_PAIRING=off
mkdir -p "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"
cd "$HOME"
setup="$kit/Install Rocketwright.command"
engine="$HOME/Library/Application Support/Rocketwright/Runtime/current/rocketwright"
"$setup" --claude
test ! -e "$CODEX_HOME/config.toml"
"$setup" --both
"$engine" --version
snapshot() { shasum "$CODEX_HOME/config.toml" "$CLAUDE_CONFIG_DIR/.claude.json"; }
before=$(snapshot)
"$setup" --both
test "$before" = "$(snapshot)"
export HOME="$sandbox/managed"
export CODEX_HOME="$HOME/.codex" CLAUDE_CONFIG_DIR="$HOME/.claude"
mkdir -p "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"
cd "$HOME"
claude mcp add --scope user --transport stdio McpHub -- /usr/bin/false
codex mcp add rocketwright -- /usr/bin/false
before=$(snapshot)
"$setup" --both
test "$before" = "$(snapshot)"
test ! -e "$HOME/Library/Application Support/Rocketwright/Runtime"
