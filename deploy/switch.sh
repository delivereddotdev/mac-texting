#!/bin/sh
set -eu
release="$1"
root="$HOME/.local/share/mac-texting"
apps_dir="$HOME/Applications"
app_dest="$apps_dir/MacTexting.app"
incoming="$root/incoming/$release"
pm2="$HOME/.local/bin/pm2"

cd "$incoming"
shasum -a 256 -c SHA256SUMS
codesign --verify --deep --strict MacTexting.app
codesign --verify --strict mac-calendar
test -d content/prompt
test -d content/knowledge

trap '' HUP INT TERM PIPE
"$pm2" delete mac-texting >/dev/null 2>&1 || true
mkdir -p "$root/bin" "$root/data" "$root/releases" "$apps_dir"
mv content "$root/releases/$release"
ln -s "releases/$release" "$root/content.next"
mv -h "$root/content.next" "$root/content"
rm -rf "$app_dest"
mv MacTexting.app "$app_dest"
mv mac-calendar "$root/bin/mac-calendar"
mv ecosystem.config.cjs "$root/ecosystem.config.cjs"
"$pm2" start "$root/ecosystem.config.cjs"
"$pm2" save
find "$root/releases" -mindepth 1 -maxdepth 1 ! -name "$release" -exec rm -rf {} +
cd "$root"
rm -rf "$root/incoming"
echo "switched to $release"
