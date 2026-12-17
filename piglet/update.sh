#!/bin/bash
#   ./update.sh               builds Piglet from this repo's main, installs it and opens it
#   ./update.sh --stage REPO  builds it and leaves it ready, for Piglet to switch to when it's idle
#   ./update.sh --swap PID    once Piglet (PID) has quit, puts the ready one in its place and opens it
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
cache="${PIGLET_CACHE:-$HOME/Library/Caches/Piglet}"
app="${PIGLET_APP:-$HOME/Applications/Piglet.app}"
ready="$cache/ready/Piglet.app"
mkdir -p "$cache/ready" "$(dirname "$app")"
if [ -z "${PIGLET_LOCKED:-}" ]; then PIGLET_LOCKED=1 exec lockf -k "$cache/lock" /bin/bash "$0" "$@"; fi

signer() { codesign -d -r- "$1" 2>&1 | sed -n 's/^.*designated => //p'; }

stage() {
  local repo="$1" commit tree src="$cache/src"
  commit="$(git -C "$repo" rev-parse --verify 'main^{commit}')"
  tree="$(git -C "$repo" rev-parse --verify "$commit:piglet")"
  mkdir -p "$src/piglet"
  find "$src/piglet" -mindepth 1 -maxdepth 1 ! -name .build -exec rm -rf {} +
  git -C "$repo" archive "$commit" piglet shared/icons/threadbear.png | tar -x -C "$src"
  PIGLET_REPO="$repo" PIGLET_TREE="$tree" "$src/piglet/build.sh"
  local built="$src/piglet/Piglet.app"
  codesign --verify --strict "$built"
  # macOS ties the mic and calendar permissions to the signer, so another one would lose them.
  if [ -e "$app" ] && [ "$(signer "$built")" != "$(signer "$app")" ]; then echo "Signed by someone else than the installed Piglet" >&2; exit 1; fi
  env -u PIGLET_TEST_HOME "$built/Contents/MacOS/Piglet" --smoke
  rm -rf "$ready"
  mv "$built" "$ready"
}

swap() {
  if [ -n "$1" ]; then while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; fi
  rm -rf "$cache/previous.app"
  if [ -e "$app" ]; then mv "$app" "$cache/previous.app"; fi
  mv "$ready" "$app" || mv "$cache/previous.app" "$app"
  ${PIGLET_OPEN:-open} "$app"
}

case "${1:-}" in
  --stage) stage "$2" ;;
  --swap) swap "$2" ;;
  "")
    stage "$(git -C "$(dirname "$0")" worktree list --porcelain | sed -n '1s/^worktree //p')"
    pid="$(pgrep -f "^$app/Contents/MacOS/Piglet" || true)"
    if [ -n "$pid" ]; then kill $pid; fi
    swap "$pid" ;;
  *) sed -n 2,4p "$0" >&2; exit 2 ;;
esac
