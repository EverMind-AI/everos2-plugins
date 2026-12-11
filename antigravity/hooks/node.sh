#!/bin/sh
# Runs one hook script with Node.js.
#
#   sh hooks/node.sh <script in hooks/scripts> < hook input
#   sh hooks/node.sh ../../mcp.js       (the MCP bridge, from .mcp.json)
#
# A host runs a hook with the PATH it was started with. Started from a desktop
# app or an IDE, that PATH lacks the node a version manager (fnm, nvm, volta,
# mise, asdf) adds in the shell's rc file, and `node script.js` failed with
# "node: command not found" on every hook.
#
# A node on PATH is used as it is, unchecked, so a host that found node before
# runs the same one. Only without one are the usual install places looked at,
# keeping the first Node 20 or later. The MCP bridge is started through here
# too, so the memory tools find the same node the hooks do.
# With no node at all this exits 0 and the session start says memory is off:
# a missing runtime must not show up as a hook error on every prompt.
#
# On Windows this runs under Git Bash (Claude Code's hook shell there); $OS is
# Windows_NT and the places looked at are Windows ones.
# Only shell builtins are used before node is found: the PATH may hold nothing.

# $0 is this file as the hook command names it; on Windows the host may write
# its path with backslashes.
case $0 in
  */* | *\\*) here=${0%[/\\]*} ;;
  *) here=. ;;
esac
script="$here/scripts/$1"

if command -v node >/dev/null 2>&1; then
  exec node "$script"
fi

found=""

# Node 20 or later: what the scripts are written for.
qualifies() {
  [ -f "$1" ] && [ -x "$1" ] || return 1
  version=$("$1" --version 2>/dev/null) || return 1
  version=${version#v}
  major=${version%%.*}
  case $major in '' | *[!0-9]*) return 1 ;; esac
  [ "$major" -ge 20 ]
}
try() {
  [ -z "$found" ] && qualifies "$1" && found=$1
  return 0
}

if [ "$OS" = Windows_NT ]; then
  for dir in "$NVM_SYMLINK" "$PROGRAMFILES/nodejs" "$LOCALAPPDATA/Volta/bin" "$USERPROFILE/scoop/shims"; do
    [ -n "$dir" ] || continue
    if command -v cygpath >/dev/null 2>&1; then dir=$(cygpath -u "$dir"); fi
    try "$dir/node.exe"
  done
else
  try "${FNM_DIR:-$HOME/.local/share/fnm}/aliases/default/bin/node"
  try "$HOME/Library/Application Support/fnm/aliases/default/bin/node"
  try "$HOME/.fnm/aliases/default/bin/node"
  try "${VOLTA_HOME:-$HOME/.volta}/bin/node"
  # name order puts the newest last (v18, v20, v22): keep the last that qualifies
  newest=""
  for candidate in "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin/node; do
    qualifies "$candidate" && newest=$candidate
  done
  try "$newest"
  try "${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims/node"
  try "${ASDF_DATA_DIR:-$HOME/.asdf}/shims/node"
  try /opt/homebrew/bin/node
  try /usr/local/bin/node
fi

if [ -n "$found" ]; then
  EVEROS_PLUGIN_NODE_OFF_PATH=$found
  export EVEROS_PLUGIN_NODE_OFF_PATH
  exec "$found" "$script"
fi

if [ "$1" = session-start.js ]; then
  printf '%s\n' '{"systemMessage":"EverOS: no Node.js 20 or later on the PATH this host was started with, nor where version managers keep it. Memory is off. Install Node.js 20+, or start the host from a terminal where `node` works."}'
fi
exit 0
