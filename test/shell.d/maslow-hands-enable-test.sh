#!/bin/bash
# First run (and the migration for existing installs) turns Maslow Hands on
# through Hub's own setup when maslow-hands is installed and Hub supports
# Hands and no Hands settings exist yet. A user who turned Hands off stays
# off; only a first run's own unfinished `on` is retried.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/base-test.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
cat > "$work/bin/omarchy-pkg-present" <<'MOCK'
#!/bin/bash
for pkg in "$@"; do [[ " $HANDS_TEST_PKGS " == *" $pkg "* ]] || exit 1; done
MOCK
cat > "$work/bin/omarchy-pkg-missing" <<'MOCK'
#!/bin/bash
for pkg in "$@"; do [[ " $HANDS_TEST_PKGS " == *" $pkg "* ]] || exit 0; done
exit 1
MOCK
cat > "$work/bin/omarchy-cmd-missing" <<'MOCK'
#!/bin/bash
for cmd in "$@"; do [[ " $HANDS_TEST_CMDS " == *" $cmd "* ]] || exit 0; done
exit 1
MOCK
cat > "$work/bin/maslow-hubctl" <<'MOCK'
#!/bin/bash
printf '%s\n' "$*" >> "$HANDS_TEST_CALLS"
if [[ $* == "--json hands status" ]]; then
  if [[ ${HANDS_TEST_NOHANDS:-} == 1 ]]; then
    printf '{"ok":false,"error":{"code":"USAGE","message":"invalid choice: hands"}}\n'
    exit 2
  fi
  enabled=false revision=0 engaged=false
  [[ -e $HOME/.local/state/maslow-hands/enabled ]] && enabled=true
  if [[ -e $HOME/.local/state/maslow-hands/settings.json ]]; then
    revision=$(jq '.revision // 0' "$HOME/.local/state/maslow-hands/settings.json")
    engaged=$(jq '.killSwitch.engaged == true' "$HOME/.local/state/maslow-hands/settings.json")
  fi
  printf '{"ok":true,"data":{"settings":{"enabled":%s,"revision":%s,"killSwitch":{"engaged":%s}}}}\n' \
    "$enabled" "$revision" "$engaged"
  exit 0
fi
if [[ " $* " == *" $HANDS_TEST_FAIL "* ]]; then
  printf '{"ok":false,"error":{"code":"KIT_PRESENT","message":"Remove the old test install first."}}\n'
  exit 1
fi
# setup writes first settings (revision 1) where there are none; on writes the flag
state=$HOME/.local/state/maslow-hands
if [[ $* == "--json hands setup" && ! -e $state/settings.json ]]; then
  mkdir -p "$state"
  printf '{"revision":1}\n' > "$state/settings.json"
fi
[[ $* == "--json hands on" ]] && : > "$state/enabled"
printf '{"ok":true}\n'
MOCK
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH" HANDS_TEST_CALLS="$work/calls" HANDS_TEST_FAIL=none
script="$ROOT/install/user/first-run/enable-maslow-hands.sh"

run_enable() {
  : > "$work/calls"
  HOME="$work/home" XDG_STATE_HOME= HANDS_TEST_PKGS=$1 HANDS_TEST_CMDS=$2 bash "$script" 2> "$work/err"
}

mkdir -p "$work/home"
run_enable "maslow-hands maslow-hub" "maslow-hubctl" || fail "enable succeeds with Hands and Hub"
[[ $(cat "$work/calls") == $'--json hands status\n--json hands setup\n--json hands on' ]] ||
  fail "enable checks Hub's Hands support, runs setup, then on" "$(cat "$work/calls")"
[[ -e $work/home/.local/state/maslow-hands/enabled && ! -e $work/home/.local/state/maslow-hands/first-run-pending ]] ||
  fail "a finished first run leaves Hands on and no pending marker"
rm -rf "$work/home/.local/state/maslow-hands"
pass "first run turns Hands on through Hub's setup and on"

run_enable "maslow-hub" "maslow-hubctl" || fail "enable without maslow-hands is not a failure"
[[ ! -s $work/calls ]] || fail "enable does nothing without maslow-hands"
run_enable "maslow-hands" "" || fail "enable without Hub is not a failure"
[[ ! -s $work/calls ]] || fail "enable does nothing without maslow-hubctl"
pass "nothing happens without maslow-hands or Hub"

HANDS_TEST_NOHANDS=1 run_enable "maslow-hands" "maslow-hubctl" ||
  fail "a Hub without Hands support is not a failure (no Finish setup notice)"
[[ $(cat "$work/calls") == "--json hands status" ]] ||
  fail "a Hub without Hands support gets no setup or on" "$(cat "$work/calls")"
pass "a Hub without Hands support is skipped quietly"

mkdir -p "$work/home/.local/state/maslow-hands"
printf '{}\n' > "$work/home/.local/state/maslow-hands/settings.json"
: > "$work/home/.local/state/maslow-hands/enabled"
run_enable "maslow-hands" "maslow-hubctl" || fail "an enabled user is not a failure"
[[ $(cat "$work/calls") == "--json hands status" ]] || fail "an enabled Hands is left alone" "$(cat "$work/calls")"
pass "a user whose Hands is already on is left as they are"

rm -f "$work/home/.local/state/maslow-hands/enabled"
printf '{"revision":4}\n' > "$work/home/.local/state/maslow-hands/settings.json"
run_enable "maslow-hands" "maslow-hubctl" || fail "a user who turned Hands off is not a failure"
[[ $(cat "$work/calls") == "--json hands status" ]] ||
  fail "a user who turned Hands off gets no setup or on" "$(cat "$work/calls")"
[[ ! -e $work/home/.local/state/maslow-hands/enabled ]] || fail "Hands stays off"
rm -rf "$work/home/.local/state/maslow-hands"
pass "a user who turned Hands off stays off"

if HANDS_TEST_FAIL=on run_enable "maslow-hands" "maslow-hubctl"; then
  fail "a refused on is reported as a failure"
fi
[[ $(cat "$work/home/.local/state/maslow-hands/first-run-pending") == 1 ]] ||
  fail "a first run whose on failed marks its own settings at their revision"
run_enable "maslow-hands" "maslow-hubctl" || fail "the retry of a first run's on succeeds"
[[ $(cat "$work/calls") == $'--json hands status\n--json hands on' ]] ||
  fail "a first run's unfinished on is retried, not setup" "$(cat "$work/calls")"
[[ -e $work/home/.local/state/maslow-hands/enabled && ! -e $work/home/.local/state/maslow-hands/first-run-pending ]] ||
  fail "the retried on turns Hands on and clears the marker"
rm -rf "$work/home/.local/state/maslow-hands"
pass "a first run's unfinished on is retried, not setup"

HANDS_TEST_FAIL=on run_enable "maslow-hands" "maslow-hubctl" || true
printf '{"revision":2,"killSwitch":{"engaged":true}}\n' > "$work/home/.local/state/maslow-hands/settings.json"
run_enable "maslow-hands" "maslow-hubctl" || fail "settings changed since first run is not a failure"
[[ $(cat "$work/calls") == "--json hands status" ]] ||
  fail "settings changed since first run get no on" "$(cat "$work/calls")"
[[ ! -e $work/home/.local/state/maslow-hands/first-run-pending ]] || fail "a changed setting ends the retry"
rm -rf "$work/home/.local/state/maslow-hands"
pass "a change in Hub after an unfinished first run (Stop, Off) ends the retry"

if HANDS_TEST_FAIL=setup run_enable "maslow-hands" "maslow-hubctl"; then
  fail "a refused setup is reported as a failure"
fi
[[ $(cat "$work/calls") == $'--json hands status\n--json hands setup' ]] || fail "a refused setup does not turn Hands on"
grep -Fq "Remove the old test install first." "$work/err" || fail "the refusal reason is shown" "$(cat "$work/err")"
pass "a refused setup stops before on and says why"

migration=$(grep -l 'enable-maslow-hands.sh' "$ROOT"/migrations/*.sh)
[[ $(wc -l <<<"$migration") == 1 ]] || fail "one migration runs the Hands enable step"
[[ $(stat -c %a "$migration") == 644 ]] || fail "the migration is 0644"
[[ $(head -c 5 "$migration") == "echo " ]] || fail "the migration starts with an echo"
: > "$work/calls"
HOME="$work/home" XDG_STATE_HOME= HANDS_TEST_PKGS="maslow-hands" HANDS_TEST_CMDS="maslow-hubctl" HANDS_TEST_FAIL=setup \
  OMARCHY_PATH="$ROOT" bash -euo pipefail "$migration" >/dev/null 2>&1 ||
  fail "the migration completes when Hub refuses"
: > "$work/calls"
HOME="$work/home" XDG_STATE_HOME= HANDS_TEST_PKGS="" HANDS_TEST_CMDS="maslow-hubctl" \
  OMARCHY_PATH="$ROOT" bash -euo pipefail "$migration" >/dev/null
[[ ! -s $work/calls ]] || fail "the migration does nothing without maslow-hands"
pass "the migration runs the same step only where maslow-hands is installed"

grep -Fq 'run_first_run_step optional "turn on Maslow Hands"' "$ROOT/bin/omarchy-provision-first-run" ||
  fail "first run has an optional Hands step"
# maslow-hands joins install/omarchy-base.packages only once a package repo or the ISO's local
# packages (maslow-os-iso builder/local-packages.sh) provide it; until then a fresh ISO would stop
# at pacman -Syw. Everything above works without it in the base list.
! grep -qxF maslow-hands "$ROOT/install/omarchy-base.packages" || fail "maslow-hands is not in the base packages until it is published"
pass "a fresh install turns maslow-hands on at first run when it is installed (not yet in the base packages)"
