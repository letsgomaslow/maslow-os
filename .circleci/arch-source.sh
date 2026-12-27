#!/bin/bash
# Run the source suite (test/all) in the pinned Arch container the way it runs
# on Maslow OS: Arch's own tools (gawk, ImageMagick 7 `magick`, Lua, Node,
# Python 3.14), a root-owned checkout like the packaged /usr/share/omarchy tree,
# the pinned Voice venv, and an ordinary user with a /run/user/$UID runtime
# directory. Must start as root, in the checkout.
#
#   MASLOW_VOICE_PYTHON  the venv python built from voice/requirements.lock
#   OMARCHY_PKGS_PATH    maslow-os-pkgs fixture checkout
#   OMARCHY_ISO_PATH     maslow-os-iso fixture checkout
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
user=maslowci

# omarchy-plymouth-set only reads assets from a tree whose every directory up
# to / is root-owned and not group- or world-writable (a dev checkout needs an
# /etc/omarchy.conf dev link instead). Check that here so a change to the
# checkout location fails with a clear message, not deep in a test.
directory=$root
while :; do
  read -r owner mode < <(stat -c '%u %a' -- "$directory")
  if (( owner != 0 || (8#$mode & 0022) != 0 )); then
    echo "checkout path $directory is uid $owner mode $mode; it must be root-owned and not group- or world-writable" >&2
    exit 1
  fi
  [[ $directory == / ]] && break
  directory=${directory%/*}
  [[ -n $directory ]] || directory=/
done

if ! id "$user" >/dev/null 2>&1; then
  useradd --create-home --uid 1000 "$user"
fi
uid=$(id -u "$user")
# Subordinate ids, as a Maslow OS user has, for `unshare --map-auto`.
grep -q "^$user:" /etc/subuid 2>/dev/null || usermod --add-subuids 100000-165535 "$user"
grep -q "^$user:" /etc/subgid 2>/dev/null || usermod --add-subgids 100000-165535 "$user"
install -d -m 0700 -o "$user" -g "$user" "/run/user/$uid"

[[ -x ${MASLOW_VOICE_PYTHON:-} ]] || { echo "MASLOW_VOICE_PYTHON is not an executable python" >&2; exit 1; }
setpriv --reuid="$user" --regid="$user" --init-groups test -r "$root/test/all" ||
  { echo "$user cannot reach $root by path" >&2; exit 1; }

bash --version | head -n 1
awk --version | head -n 1
magick -version | head -n 1
lua -v
node --version
python --version
"$MASLOW_VOICE_PYTHON" --version

# CircleCI runs steps on a pseudo-terminal; GitHub Actions does not. Run in a
# new session with no controlling terminal so scripts that wait on /dev/tty
# (omarchy-show-result) behave as they do on GitHub.
exec setpriv --reuid="$user" --regid="$user" --init-groups \
  env -i \
    HOME="/home/$user" USER="$user" LOGNAME="$user" SHELL=/bin/bash \
    LANG=C.UTF-8 TERM=dumb \
    XDG_RUNTIME_DIR="/run/user/$uid" \
    PATH="$root/bin:/usr/local/sbin:/usr/local/bin:/usr/bin" \
    OMARCHY_PATH="$root" \
    OMARCHY_PKGS_PATH="$OMARCHY_PKGS_PATH" \
    OMARCHY_ISO_PATH="$OMARCHY_ISO_PATH" \
    MASLOW_VOICE_PYTHON="$MASLOW_VOICE_PYTHON" \
    CI="${CI:-true}" \
  bash -c 'umask 022
    git config --global --add safe.directory "*"
    cd "$OMARCHY_PATH"
    exec setsid --wait ./test/all </dev/null'
