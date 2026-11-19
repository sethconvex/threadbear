#!/bin/bash
# Runs the GPUI app with Mike's desktop fixes patched in as he lands them,
# without a rebuild or a restart where it can:
#
#   desktop/scripts/hotpatch.sh start    # from now on, and at every login
#   desktop/scripts/hotpatch.sh stop     # back to the installed app
#   desktop/scripts/hotpatch.sh status
#   desktop/scripts/hotpatch.sh run      # what start's launch agent runs
#
# The app runs from a checkout of its own (~/Library/Caches/Threadbear/
# hotpatch/src, branch `hotpatch`: Mike's main with this script and the app's
# `hotpatch` feature on top) under `dx serve --hot-patch`. dx (the Dioxus CLI,
# `cargo install dioxus-cli@0.7.10`) built it, watches its source, and when a
# file changes compiles only the changed functions and sends them to the
# running app, where GPUI's subsecond support swaps them in and draws every
# window again (vendor/gpui-pre/src/hot_reload.rs). A patch takes seconds.
#
# Every 30 seconds this fetches Mike's main (the `upstream` remote) and, when
# it has moved, merges it in. hotpatch-classify.mjs says whether the change
# can go in as a patch: a change to a function can, a change to a struct's
# fields, a trait, a static, a Cargo file, the vendored crates or the
# Objective-C can't, as the running app's memory has the old shapes. Those
# wait until the Mac has been left alone for a couple of minutes, and then
# dx is started again: it builds the app (a debug build, a minute or two
# when only the app's own crates changed) and opens it in place of the old.
#
# The installed app (~/Applications/Threadbear GPUI.app) is quit while this
# runs, and opened again by `stop`. The live one is a debug build: it sends
# nothing to Sentry, keeps no log of its own, and doesn't update itself. It
# borrows the installed app's web helper, for the pages in replies.
#
# Logs: ~/Library/Logs/Threadbear/hotpatch (follow.log says what came in and
# how; dx.log is dx's own).
set -uo pipefail

CHECKOUT="${THREADBEAR_HOTPATCH_CHECKOUT:-$HOME/Library/Caches/Threadbear/hotpatch/src}"
REMOTE="${THREADBEAR_HOTPATCH_REMOTE:-upstream}"
EVERY="${THREADBEAR_HOTPATCH_EVERY:-30}"
# A nightly with the Cranelift backend (rustup toolchain install <it>
# --component rustc-codegen-cranelift-preview). Pinned to the nightly stable 1.100 branched from: 18 Nov's nightly
# crashed compiling pathfinder_geometry (an abi_check ICE), and 1 Nov's
# found an async-drop cycle in gpui's scheduler.
TOOLCHAIN="${THREADBEAR_HOTPATCH_TOOLCHAIN:-nightly-2026-09-26}"
IDLE_FOR_RESTART="${THREADBEAR_HOTPATCH_IDLE:-120}"
LOGS="$HOME/Library/Logs/Threadbear/hotpatch"
INSTALLED="$HOME/Applications/Threadbear GPUI.app"
LABEL="com.threadbear.hotpatch"
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
DX_ARGS=(--macos -p threadbear-gpui --bin threadbear-gpui --features hotpatch --profile hotpatch)
SCRIPT="$CHECKOUT/desktop/scripts/hotpatch.sh"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
# Node, for the classifier: nvm's newest, when it isn't on PATH already.
if ! command -v node >/dev/null; then
  node_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)"
  [ -n "$node_bin" ] && export PATH="$node_bin:$PATH"
fi
mkdir -p "$LOGS"

say() { echo "$(date '+%F %T') $*" >> "$LOGS/follow.log"; }
notify() {
  local text="${1//\"/\'}"
  /usr/bin/osascript -e "display notification \"$text\" with title \"Threadbear live\"" >/dev/null 2>&1 || true
}
g() { git -C "$CHECKOUT" "$@"; }

installed_pids() { pgrep -f "^$INSTALLED/Contents/MacOS/threadbear-gpui" || true; }
idle_seconds() { ioreg -c IOHIDSystem | awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }'; }

DX_PID=""
SHOWN=""
start_dx() {
  # The installed app stays until the live one is up (keep_live_in_front):
  # a first build on a new toolchain takes ten minutes.
  SHOWN=""
  # A copy dx opened before, which no dx sends patches to any more.
  pkill -TERM -f "/target/dx/threadbear-gpui/.*/threadbear-gpui$" 2>/dev/null
  # dx's first build has to link the app itself, to learn how, so it clears
  # cargo's record that the app is built. dx 0.7.10 looks for that record
  # where cargo kept it before Rust 1.94's build-dir layout
  # (target/<triple>/<profile>/build/<crate>/<hash>/fingerprint now), finds
  # nothing, and the build fails with "Missing linker args for fat link".
  rm -rf "$CHECKOUT"/desktop/target/*/hotpatch/build/threadbear-gpui/*/fingerprint
  # Started from a thread (by hand), the app would otherwise sign in to the
  # runner as that thread.
  # Nightly, for the Cranelift backend the hotpatch profile names.
  (cd "$CHECKOUT/desktop/gpui" && exec env -u THREADBEAR_THREAD_ID -u THREADBEAR_THREAD_KEY -u THREADBARE_THREAD_ID -u THREADBARE_THREAD_KEY \
    RUSTUP_TOOLCHAIN="$TOOLCHAIN" dx serve "${DX_ARGS[@]}" --hot-patch --interactive false --open false) >> "$LOGS/dx.log" 2>&1 &
  DX_PID=$!
  say "dx serve started ($DX_PID) at $(g rev-parse --short HEAD)"
}
stop_dx() {
  [ -n "$DX_PID" ] || return 0
  kill -TERM "$DX_PID" 2>/dev/null
  for _ in $(seq 1 50); do kill -0 "$DX_PID" 2>/dev/null || break; sleep 0.2; done
  kill -KILL "$DX_PID" 2>/dev/null
  # dx's app, if dx left it behind.
  pkill -f "/target/dx/threadbear-gpui/.*/threadbear-gpui$" 2>/dev/null
  DX_PID=""
}

# What dx's bundle lacks: the web runtime's helper processes beside the
# app's binary (gpui/src/web_runtime.rs), as dx builds only the app, and the
# icon, so the Dock shows Threadbear's. Both the installed app's.
give_bundle_extras() {
  local helper="$INSTALLED/Contents/MacOS/threadbear-web-helper" icon="$INSTALLED/Contents/Resources/threadbear.icns"
  find "$CHECKOUT/desktop/target/dx/threadbear-gpui" -path '*.app/Contents' -type d 2>/dev/null | while read -r dir; do
    [ -x "$helper" ] && [ ! -x "$dir/MacOS/threadbear-web-helper" ] && cp "$helper" "$dir/MacOS/threadbear-web-helper"
    [ -f "$icon" ] && [ ! -f "$dir/Resources/threadbear.icns" ] && mkdir -p "$dir/Resources" && cp "$icon" "$dir/Resources/threadbear.icns"
  done
}

# The copy dx started, the only one it sends patches to.
live_pid() { [ -n "$DX_PID" ] && pgrep -P "$DX_PID" -f "threadbear-gpui$" | head -1; }
# AppKit's activate, through JavaScript for Automation: no Apple Events, so
# no permission prompt (System Events asked for one).
front() { /usr/bin/osascript -l JavaScript -e "ObjC.import('AppKit'); \$.NSRunningApplication.runningApplicationWithProcessIdentifier($1).activateWithOptions(3)" >/dev/null 2>&1; }

# dx opens the app behind whatever's in front, and with no sign it's
# Threadbear it looked as if the app had gone (Seth, 18 Nov: "I had to
# relaunch threadbear"). So a new copy is brought to the front, by its pid:
# `open` on the bundle started a second copy, which no patch reached (Seth
# saw no change). The installed app, or any other copy, opened while this
# one runs, is quit for it.
keep_live_in_front() {
  local pid; pid="$(live_pid)"
  if [ -z "$pid" ]; then
    # It was up and has gone: quit, or its window closed, and dx doesn't
    # open it again by itself. dx is started again, which does.
    if [ -n "$SHOWN" ]; then
      say "the live app went away; starting it again"
      stop_dx
      start_dx
    fi
    return 0
  fi
  if [ "$pid" != "$SHOWN" ]; then
    SHOWN="$pid"
    front "$pid"
  fi
  local others; others="$(installed_pids; pgrep -f "/target/dx/threadbear-gpui/.*/threadbear-gpui$" | grep -vx "$pid")"
  if [ -n "$others" ]; then
    for p in $others; do kill -TERM "$p" 2>/dev/null; done
    front "$pid"
    say "the installed app was opened; quit it for the live one"
    notify "Threadbear is running live from Mike's main. To go back: desktop/scripts/hotpatch.sh stop"
  fi
}

# Takes in one of Mike's commits. Cargo.lock is the one file that clashes
# with this branch's own change often; Mike's is taken and cargo puts this
# branch's few crates back.
merge_one() {
  local sha="$1"
  if g merge --no-edit -q "$sha" >/dev/null 2>&1; then return 0; fi
  local clashes
  clashes="$(g diff --name-only --diff-filter=U)"
  if [ "$clashes" = "desktop/Cargo.lock" ]; then
    g checkout --theirs desktop/Cargo.lock && (cd "$CHECKOUT/desktop" && cargo metadata --format-version 1 >/dev/null 2>&1) && g add desktop/Cargo.lock && g commit --no-edit -q && return 0
  fi
  g merge --abort 2>/dev/null
  say "couldn't take in $(g log -1 --format='%h %s' "$sha"): it clashes with this branch in $(echo "$clashes" | tr '\n' ' ')"
  notify "Couldn't take in Mike's $(g log -1 --format=%h "$sha"): it clashes with the live branch. See follow.log."
  return 1
}

subject() { g log -1 --format=%s "$1"; }

run() {
  [ -d "$CHECKOUT/.git" ] || [ -f "$CHECKOUT/.git" ] || { say "no checkout at $CHECKOUT"; exit 2; }
  command -v dx >/dev/null || { say "dx isn't installed: cargo install dioxus-cli@0.7.10 --locked"; exit 2; }
  trap 'stop_dx; exit 0' TERM INT
  start_dx
  local waiting="" failed="" next_look=0
  while true; do
    if ! kill -0 "$DX_PID" 2>/dev/null; then
      say "dx serve went away; starting it again"
      sleep 5
      start_dx
    fi
    give_bundle_extras
    keep_live_in_front
    local now; now=$(date +%s)
    if [ "$now" -ge "$next_look" ]; then
      next_look=$((now + EVERY))
      g fetch -q "$REMOTE" main 2>>"$LOGS/follow.log" || say "fetch from $REMOTE failed"
      # Mike's main as it is now, in one step: it fast-forwards to merges of
      # his thread branches, so stepping back through it lands in those
      # branches, which clash with each other.
      local tip; tip="$(g rev-parse -q --verify "$REMOTE/main^{commit}")"
      if [ -z "$waiting" ] && [ -n "$tip" ] && [ "$tip" != "$failed" ] && ! g merge-base --is-ancestor "$tip" HEAD; then
        local base kind what
        base="$(g merge-base HEAD "$tip")"
        kind="$(node "$CHECKOUT/desktop/scripts/hotpatch-classify.mjs" "$CHECKOUT" "$base" "$tip" 2>>"$LOGS/follow.log")"
        what="$(g rev-list --count --no-merges "$base..$tip") of Mike's commits, the last \"$(g log -1 --no-merges --format=%s "$base..$tip")\""
        case "$kind" in
          none)
            merge_one "$tip" || failed="$tip" ;;
          patch)
            if merge_one "$tip"; then
              say "patching in $what"
              notify "Patched in: $(g log -1 --no-merges --format=%s "$base..$tip")"
            else
              failed="$tip"
            fi ;;
          restart*)
            waiting="$tip"
            say "$what needs a restart (${kind#restart: }); waiting for the Mac to be left alone" ;;
          *)
            say "couldn't classify $what: $kind"; failed="$tip" ;;
        esac
      fi
    fi
    if [ -n "$waiting" ] && [ "$(idle_seconds)" -ge "$IDLE_FOR_RESTART" ]; then
      # Mike's latest, then a fresh build: nothing is patched over memory
      # with the old shapes.
      stop_dx
      local tip; tip="$(g rev-parse -q --verify "$REMOTE/main^{commit}")"
      local base; base="$(g merge-base HEAD "$tip")"
      if merge_one "$tip"; then
        say "restarting on $(g rev-parse --short HEAD)"
        notify "Restarting on Mike's latest: $(g log -1 --no-merges --format=%s "$base..$tip")"
      else
        failed="$tip"
      fi
      waiting=""
      start_dx
    fi
    sleep 2
  done
}

case "${1:-}" in
  run) run ;;
  start)
    mkdir -p "$(dirname "$AGENT")"
    cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$LABEL</string>
    <key>ProgramArguments</key>
    <array><string>/bin/bash</string><string>$SCRIPT</string><string>run</string></array>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ProcessType</key><string>Interactive</string>
    <key>StandardOutPath</key><string>$LOGS/agent.log</string>
    <key>StandardErrorPath</key><string>$LOGS/agent.log</string>
</dict>
</plist>
PLIST
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    launchctl bootstrap "gui/$(id -u)" "$AGENT" && echo "Started. The live app opens once dx has built it; follow it in $LOGS/follow.log." ;;
  stop)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    rm -f "$AGENT"
    pkill -f "/target/dx/threadbear-gpui/.*/threadbear-gpui$" 2>/dev/null
    open "$INSTALLED"
    echo "Stopped; the installed app is back." ;;
  status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then echo "Running."; else echo "Not running."; fi
    echo "Live branch at $(g log -1 --format='%h %s'), $(g rev-list --count HEAD.."$REMOTE/main" 2>/dev/null || echo '?') of Mike's commits not in yet."
    tail -8 "$LOGS/follow.log" 2>/dev/null ;;
  -h|--help|"") awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0" ;;
  *) echo "Unknown command: $1" >&2; exit 2 ;;
esac
