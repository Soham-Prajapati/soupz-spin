#!/bin/bash
# Soupz Spin — native-messaging bridge installer.
#
# The two things that break a native-messaging install, every time:
#
#   1. The host manifest's `path` is not executable, or its shebang resolves to
#      a `node` that is not on Chrome's PATH. Chrome is launched by launchd from
#      Finder with PATH=/usr/bin:/bin:/usr/sbin:/sbin — Homebrew's /opt/homebrew
#      /bin is NOT on it, so `#!/usr/bin/env node` fails silently and the port
#      closes with "Native host has exited". This script writes a launcher with
#      the absolute node path baked in.
#
#   2. `allowed_origins` does not contain the extension's actual ID. Chrome
#      normally derives an unpacked extension's ID from its absolute directory
#      path, so it changes when the folder moves. This installer derives that ID
#      and also accepts the ID shown by chrome://extensions when necessary.
#
# Usage:
#   ./native/install.sh                         install / reinstall
#   ./native/install.sh --extension-id <id>    allow an ID (repeat for Chrome + Arc)
#   ./native/install.sh --check                 verify an existing install
#   ./native/install.sh --uninstall

set -euo pipefail

NATIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(cd "$NATIVE_DIR/.." && pwd)"
HOST_NAME="com.soupz.spin"
LAUNCHER="$NATIVE_DIR/spin-host"
DATA_DIR="$HOME/Music/SoupzSpin"

# Every Chromium-family browser that might load this extension.
# Arc keeps its profile one level deeper ("User Data") than the others.
BROWSER_DIRS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"
  "$HOME/Library/Application Support/Arc/User Data/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
)

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; }
info() { printf '    %s\n' "$1"; }

# --- Extension ID -----------------------------------------------------------
# Chrome: first 16 bytes of SHA-256(absolute path), hex, then 0-9a-f -> a-p.
path_id() {
  printf '%s' "$1" | shasum -a 256 | cut -c1-32 | tr '0-9a-f' 'a-p'
}
PATH_ID="$(path_id "$EXT_DIR")"
EXTENSION_IDS=()

while [ "${1:-}" = "--extension-id" ]; do
  candidate="${2:-}"
  if ! [[ "$candidate" =~ ^[a-p]{32}$ ]]; then
    bad "extension ID must be the 32-letter ID shown by chrome://extensions"
    exit 2
  fi
  EXTENSION_IDS+=("$candidate")
  shift 2
done
EXTENSION_IDS+=("$PATH_ID")
EXTENSION_ID="${EXTENSION_IDS[0]}"

# ---------------------------------------------------------------------------

do_uninstall() {
  bold "Uninstalling $HOST_NAME"
  for d in "${BROWSER_DIRS[@]}"; do
    if [ -f "$d/$HOST_NAME.json" ]; then rm -f "$d/$HOST_NAME.json"; ok "removed $d/$HOST_NAME.json"; fi
  done
  rm -f "$LAUNCHER"
  for p in "$HOME/SwiftBarPlugins/spin.5s.mjs" "$HOME/Library/Application Support/SwiftBar/Plugins/spin.5s.mjs"; do
    [ -f "$p" ] && rm -f "$p" && ok "removed $p"
  done
  info "Left alone: $DATA_DIR (your listening data)"
  exit 0
}

do_check() {
  bold "Soupz Spin bridge — check"
  local fail=0

  if command -v node >/dev/null 2>&1; then ok "node: $(command -v node) ($(node --version))"
  else bad "node not found on PATH"; fail=1; fi

  if [ -x "$LAUNCHER" ]; then ok "launcher executable: $LAUNCHER"
  else bad "launcher missing or not executable: $LAUNCHER"; fail=1; fi

  local found=0
  for d in "${BROWSER_DIRS[@]}"; do
    if [ -f "$d/$HOST_NAME.json" ]; then
      found=1
      ok "manifest: $d/$HOST_NAME.json"
      local mpath
      mpath="$(node -e 'const fs=require("fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).path||"")' "$d/$HOST_NAME.json" 2>/dev/null || echo '')"
      if [ "$mpath" = "$LAUNCHER" ]; then ok "  path matches launcher"
      else bad "  path is '$mpath', expected '$LAUNCHER'"; fail=1; fi
      for extension_id in "${EXTENSION_IDS[@]}"; do
        if grep -q "$extension_id" "$d/$HOST_NAME.json"; then ok "  allows extension ID $extension_id"
        else bad "  does NOT allow $extension_id"; fail=1; fi
      done
    elif [ -d "$(dirname "$d")" ]; then
      # Same browser-present test the installer uses: profile exists, so this
      # browser would be covered by an install run but currently is not.
      bad "browser present but no manifest: $d/$HOST_NAME.json"; fail=1
    fi
  done
  [ "$found" = 1 ] || { bad "no host manifest installed for any browser"; fail=1; }

  if [ -f "$EXT_DIR/manifest.json" ] && grep -q '"nativeMessaging"' "$EXT_DIR/manifest.json"; then
    ok "extension requests the nativeMessaging permission"
  else bad "extension manifest is missing the nativeMessaging permission"; fail=1; fi

  if [ -f "$DATA_DIR/now-playing.json" ]; then
    ok "state file exists: $DATA_DIR/now-playing.json"
    local state_summary
    state_summary="$(node -e 'const s=require(process.argv[1]);console.log(`  ${s.connected?"connected":"not connected"} · ${s.title||"(nothing)"} — ${s.artist||""} · age ${Math.round((Date.now()-(s.updatedAt||0))/1000)}s`)' "$DATA_DIR/now-playing.json" 2>/dev/null || true)"
    if [ -n "$state_summary" ]; then info "$state_summary"; else bad "state file unreadable"; fail=1; fi
  else
    bad "no state file yet — load the extension and play something"
    fail=1
  fi

  local sbdir=""
  for d in "$HOME/SwiftBarPlugins" "$HOME/Library/Application Support/SwiftBar/Plugins"; do
    [ -d "$d" ] && sbdir="$d" && break
  done
  if [ -n "$sbdir" ] && [ -x "$sbdir/spin.5s.mjs" ]; then
    ok "SwiftBar plugin: $sbdir/spin.5s.mjs"
    local installed_shebang
    local check_node
    installed_shebang="$(head -n 1 "$sbdir/spin.5s.mjs")"
    check_node="$(command -v node)"
    check_node="$(cd "$(dirname "$check_node")" && pwd)/$(basename "$check_node")"
    if [ "$installed_shebang" = "#!$check_node" ] && cmp -s <(tail -n +2 "$NATIVE_DIR/spin.5s.mjs") <(tail -n +2 "$sbdir/spin.5s.mjs"); then
      ok "  deployed plugin matches in-repo source"
    else
      bad "  deployed plugin is stale — rerun ./native/install.sh"
      fail=1
    fi
  else bad "SwiftBar plugin not installed"; fail=1; fi

  echo
  if [ "$fail" = 0 ]; then bold "OK"; else bold "Problems above — rerun ./native/install.sh"; fi
  exit "$fail"
}

case "${1:-}" in
  --uninstall) do_uninstall ;;
  --check)     do_check ;;
esac

# --- Install ----------------------------------------------------------------

bold "Soupz Spin — native-messaging bridge"
echo

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  bad "node not found. brew install node"
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
ok "node: $NODE_BIN"

mkdir -p "$DATA_DIR"
ok "data folder: $DATA_DIR"

# 1. The launcher. Absolute node path, absolute script path, no PATH lookup.
cat > "$LAUNCHER" <<EOF
#!/bin/sh
# Generated by native/install.sh — do not edit; rerun the installer instead.
# Chrome launches native hosts with a bare PATH, so node is addressed absolutely.
exec "$NODE_BIN" "$NATIVE_DIR/spin-host.mjs" "\$@"
EOF
chmod +x "$LAUNCHER"
ok "launcher: $LAUNCHER"

# 2. The host manifest, for every Chromium-family browser present.
TMP_MANIFEST="$(mktemp)"
sed -e "s|__HOST_LAUNCHER__|$LAUNCHER|" \
    -e "s|__EXTENSION_ID__|$EXTENSION_ID|" \
    "$NATIVE_DIR/$HOST_NAME.json" > "$TMP_MANIFEST"

# If an explicit chrome://extensions ID was supplied, allow the path-derived ID
# too. This keeps a reinstall working after Chrome regenerates an unpacked ID.
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  for (const id of process.argv.slice(2)) {
    const extra = `chrome-extension://${id}/`;
    if (!j.allowed_origins.includes(extra)) j.allowed_origins.push(extra);
  }
  fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n");
' "$TMP_MANIFEST" "${EXTENSION_IDS[@]}"

INSTALLED=0
for d in "${BROWSER_DIRS[@]}"; do
  parent="$(dirname "$d")"
  if [ -d "$parent" ]; then
    mkdir -p "$d"
    cp "$TMP_MANIFEST" "$d/$HOST_NAME.json"
    ok "manifest -> $d/$HOST_NAME.json"
    INSTALLED=$((INSTALLED + 1))
  fi
done
rm -f "$TMP_MANIFEST"
[ "$INSTALLED" -gt 0 ] || { bad "no Chromium-family browser profile found"; exit 1; }

# 3. The SwiftBar plugin. Copied, not symlinked, because the shebang is
#    rewritten to the absolute node path for the same PATH reason as above.
SWIFTBAR_DIR=""
for d in "$HOME/SwiftBarPlugins" "$HOME/Library/Application Support/SwiftBar/Plugins"; do
  [ -d "$d" ] && SWIFTBAR_DIR="$d" && break
done
if [ -n "$SWIFTBAR_DIR" ]; then
  DEST="$SWIFTBAR_DIR/spin.5s.mjs"
  {
    echo "#!$NODE_BIN"
    tail -n +2 "$NATIVE_DIR/spin.5s.mjs"
  } > "$DEST"
  chmod +x "$DEST"
  ok "SwiftBar plugin -> $DEST"
else
  bad "no SwiftBar plugin folder found — skipped"
  info "Set one in SwiftBar's preferences, then rerun this script."
  exit 1
fi

echo
bold "Now load the extension"
cat <<EOF

  1. chrome://extensions  →  Developer mode ON  →  Load unpacked
  2. Pick:  $EXT_DIR
  3. The ID shown should be:

         $EXTENSION_ID

     If Chrome or Arc shows a different ID, rerun (the flag is repeatable):

         ./native/install.sh --extension-id CHROME_ID --extension-id ARC_ID

     Path-derived fallback, also allowed: $PATH_ID

  4. Play something on music.youtube.com, then:

         ./native/install.sh --check
         cat "$DATA_DIR/now-playing.json"

  5. SwiftBar → Refresh all (or restart it) to pick up the new plugin.

If the menu bar stays empty, open the extension's service-worker console from
chrome://extensions and look for "spin: native bridge". Chrome reports host
launch failures there and nowhere else.
EOF
