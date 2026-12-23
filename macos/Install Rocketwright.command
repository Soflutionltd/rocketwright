#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
cd "$HOME"
exec "$here/Rocketwright/bin/node" "$here/install.mjs" "$@"
