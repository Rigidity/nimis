#!/bin/sh
# Starts the installed Nimis. install-linux.mjs copies this next to the app as nimis-launch, and the
# menu entry runs it. It finishes or undoes an update that was cut off (a crash, a logout, a power
# cut) and explains a missing setup step, rather than leaving nothing happening on a click.
#   nimis-launch                 starts Nimis
#   launch.sh --recover <root>   only recovers; the caller holds update.lock
#   launch.sh --check <root>     only checks what has to be set up once
mode=
case "$1" in --recover|--check) mode=$1; root=$2 ;; *) root=$(dirname "$(readlink -f "$0")") ;; esac
app=$root/app
image=$app/Nimis.AppImage

# An AppImage's own process serves its files for as long as anything from it runs.
running() { ls -l /proc/[0-9]*/exe 2>/dev/null | grep -qF -- " -> $image"; }

# An update keeps the version it replaces in .stage-*/previous.app until the new one has started, and
# notes the new one's inode in .stage-*/candidate. So if either is still here with no updater running:
recover() {
  for stage in "$root"/.stage-*/; do
    stage=${stage%/}
    previous=$stage/previous.app
    [ -d "$stage" ] || continue
    if [ -x "$previous/Nimis.AppImage" ]; then
      if [ ! -x "$image" ]; then
        # Cut off between moving the old version out and the new one in. Only an empty folder gives way.
        mv -T "$previous" "$app" || continue
      elif [ "$(stat -c %d/%i "$app")" = "$(cat "$stage/candidate" 2>/dev/null)" ]; then
        # The new version is in place, but never got as far as starting.
        running && continue
        mv -T "$app" "$stage/unfinished.app" && mv -T "$previous" "$app" || continue
        echo "[nimis] The last update was cut off, so Nimis went back to the version before it." >&2
      fi
    fi
    rm -rf "$stage"
  done
}

# Says what has to be set up once before Nimis can start. It never runs without Chromium's sandbox.
setup_problem() {
  if [ ! -e /dev/fuse ] || ! { [ -u "$(command -v fusermount3)" ] || [ -u "$(command -v fusermount)" ]; }; then
    echo "Nimis needs a one-time setup step. It's an AppImage, which needs FUSE to open. Install it from a terminal, then open Nimis again:"
    echo
    echo "sudo apt install fuse3"
  elif [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ]; then
    echo "Nimis needs a one-time setup step. This system turns off unprivileged user namespaces, which Nimis's security sandbox uses. Turn them on from a terminal, then open Nimis again:"
    echo
    echo "echo kernel.unprivileged_userns_clone=1 | sudo tee /etc/sysctl.d/60-nimis.conf"
    echo "sudo sysctl --system"
  elif [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
    # What AppArmor really applies to this binary, whichever file its profile came from.
    label=$(ELECTRON_RUN_AS_NODE=1 "$image" -p 'require("fs").readFileSync("/proc/self/attr/current", "utf8").trim()' 2>/dev/null)
    [ "$label" = unconfined ] || return 1
    echo "Nimis needs a one-time setup step. AppArmor on this system blocks the user namespaces Nimis's security sandbox uses, until a profile allows them. Install it from a terminal, then open Nimis again:"
    echo
    echo "sudo cp '$app/nimis-electron.apparmor' /etc/apparmor.d/nimis-electron"
    echo "sudo apparmor_parser -r /etc/apparmor.d/nimis-electron"
  else
    return 1
  fi
}

fail() {
  printf '%s\n' "$1" >&2
  # Selectable, so the commands can be copied.
  printf '%s\n' "$1" | zenity --text-info --title=Nimis --width=820 --height=300 2>/dev/null ||
    notify-send Nimis "$1" 2>/dev/null
  exit 1
}

case "$mode" in
  --recover) recover; exit ;;
  --check) ! setup_problem; exit ;;
esac

# If Nimis is running this only brings it forward. Otherwise wait for an update to finish first.
if ! running; then
  exec 9>>"$root/update.lock"
  flock -w 240 9 || fail "A Nimis update hasn't finished. Try again in a few minutes. ~/.nimis/app/launch.log has the details."
  recover
  exec 9>&-
  [ -x "$image" ] || fail "Nimis isn't in $app. Install it again from a checkout with: npm run install:linux"
  problem=$(setup_problem) && fail "$problem"
fi
exec "$image" "$@"
