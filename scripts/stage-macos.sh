#!/bin/bash
# Stage the same immutable runtime for ArcCode and the standalone installer.
set -euo pipefail
test "$(uname -s)" = Darwin
case "$1" in
  arm64|aarch64-apple-darwin)
    arch=arm64
    digest=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  x64|x86_64-apple-darwin)
    arch=x64
    digest=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
  *) echo "Unsupported macOS target: $1" >&2; exit 1 ;;
esac
out=$2
mode=${3:-engine}
[[ "$mode" == engine || "$mode" == --installer ]]
[[ ! -e "$out" && ! -L "$out" ]] || { echo "Destination already exists: $out" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
work=$(mktemp -d "$(dirname "$out")/.rocketwright.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
repo=$(cd "$(dirname "$0")/.." && pwd)
engine="$work/output"
if [[ "$mode" == --installer ]]; then
  mkdir "$engine"
  cp "$repo/macos/Install Rocketwright.command" "$repo/macos/install.mjs" "$engine/"
  engine="$engine/Rocketwright"
fi
mkdir -p "$engine/bin" "$work/build"
version=v24.24.0
name=node-$version-darwin-$arch
archive="${ROCKETWRIGHT_NODE_CACHE:-$work}/$name.tar.gz"
if [[ ! -f "$archive" ]]; then
  archive="$work/$name.tar.gz"
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 "https://nodejs.org/dist/$version/$name.tar.gz" -o "$archive"
fi
printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c -
tar -xzf "$archive" -C "$engine" --strip-components 1 "$name/bin/node" "$name/LICENSE"
mv "$engine/LICENSE" "$engine/NODE-LICENSE"
cp "$repo/bin/rocketwright-macos-apps" "$engine/bin/"
cp "$repo/macos/rocketwright" "$repo/LICENSE" "$repo/LICENSE-MIT.txt" "$repo/package.json" "$engine/"
for tool in "$engine/bin/node" "$engine/bin/rocketwright-macos-apps"; do
  lipo "$tool" -verify_arch "${arch/x64/x86_64}"
  codesign --verify "$tool"
done
cp -R "$repo/src" "$repo/extension" "$repo/package.json" "$repo/package-lock.json" "$repo/tsconfig.json" "$work/build/"
mkdir "$work/build/scripts"
cp "$repo/scripts/build-extension.mjs" "$work/build/scripts/"
(
  cd "$work/build"
  flags=(--ignore-scripts --omit=optional --no-audit --no-fund --prefer-offline)
  npm ci "${flags[@]}" --include=dev
  ./node_modules/.bin/tsc --declaration false --sourceMap false
  node scripts/build-extension.mjs
  npm ci "${flags[@]}" --omit=dev --no-bin-links
)
mv "$work/build/dist" "$work/build/extension" "$work/build/node_modules" "$engine/"
mv "$work/output" "$out"
