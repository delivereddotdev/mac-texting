import { LAUNCH_AGENT, LAUNCH_AGENT_PLIST, LAUNCH_AGENT_SOURCE, onMini, PM2, PM2_VERSION, ROOT, TAILSCALE } from "./mini.ts";

await onMini(`set -e
test -x /opt/homebrew/bin/brew || { echo "Homebrew is missing. Install it from https://brew.sh first."; exit 1; }
test -x /Users/demo/.local/share/vite-plus/bin/node || { echo "Vite+ is missing. Install it from https://viteplus.dev first."; exit 1; }
test -x ${TAILSCALE} || { echo "Tailscale.app is missing."; exit 1; }
if ! test -x /opt/homebrew/bin/imsg; then
  brew tap steipete/tap
  brew trust --formula steipete/tap/imsg
  brew install steipete/tap/imsg
fi
echo "imsg $(imsg --version)"
if [ "$(${PM2} --version 2>/dev/null)" != "${PM2_VERSION}" ]; then
  npm install --global --prefix /Users/demo/.local pm2@${PM2_VERSION}
fi
echo "pm2 $(${PM2} --version)"
mkdir -p ${ROOT}/bin ${ROOT}/data ${ROOT}/releases
chmod 700 ${ROOT}/data
echo "install folder ${ROOT}"
if test -f ~/.secrets && grep -q '^OPENROUTER_API_KEY=' ~/.secrets; then
  chmod 600 ~/.secrets
  echo "~/.secrets holds OPENROUTER_API_KEY"
else
  echo "~/.secrets has no OPENROUTER_API_KEY line yet. The service runs without AI until it does."
fi`);

const plistText = await Bun.file(LAUNCH_AGENT_SOURCE).text();

await onMini(`set -e
plist=${LAUNCH_AGENT_PLIST}
cat > "$plist.next" <<'PLIST'
${plistText}PLIST
if cmp -s "$plist.next" "$plist" && launchctl print "$LAUNCHD_DOMAIN/${LAUNCH_AGENT}" >/dev/null 2>&1; then
  rm "$plist.next"
  echo "pm2's launch agent is already the repo's copy and loaded"
  exit 0
fi
launchctl bootout "$LAUNCHD_DOMAIN/${LAUNCH_AGENT}" 2>/dev/null || true
pkill -f "God Daemon" || true
mv "$plist.next" "$plist"
launchctl bootstrap "$LAUNCHD_DOMAIN" "$plist"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if launchctl print "$LAUNCHD_DOMAIN/${LAUNCH_AGENT}" | grep -q "state = running"; then
    echo "pm2's launch agent installed and running"
    exit 0
  fi
  sleep 1
done
echo "pm2's launch agent did not start. See ~/.pm2/launchd.log"
exit 1`);
