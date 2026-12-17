#!/bin/bash
# Manual only. Opens visible windows and changes desktop focus.
# After npm run build, run bash test/incognito-electron.sh [new-screenshot-directory].
# Launch only a disposable test host. Never load the application backend or a provider.
set -eu
cd "$(dirname "$0")/.."
root=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$root"' EXIT
mkdir "$root"/{home,tmp,main,preload,captures}
cp -R out/renderer "$root/"
cp out/preload/incognito.cjs "$root/preload/"
node_modules/.bin/esbuild test/incognito-electron.mjs --platform=node --format=esm --bundle \
  --alias:@shared="$PWD/src/shared" --external:electron --outfile="$root/main/fixture.mjs"

# Chromium's child sandbox cannot nest inside sandbox-exec. Keep the outer OS
# network denial for the entire process tree. This tests interactions, not OS isolation.
env -i HOME="$root/home" CFFIXED_USER_HOME="$root/home" TMPDIR="$root/tmp/" \
  /usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network-outbound)' \
  "$PWD/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" \
  --no-sandbox --disable-background-networking --disable-gpu --user-data-dir="$root/home" "$root/main/fixture.mjs"

if [ "$#" -eq 1 ]; then
  mkdir "$1"
  cp "$root"/captures/*.png "$1/"
fi
