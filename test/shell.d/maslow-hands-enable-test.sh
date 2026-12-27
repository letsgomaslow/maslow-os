#!/bin/bash
# First run (and the migration for existing installs) turns Maslow Hands on
# through Hub's own setup when maslow-hands is installed, once per user.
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
if [[ " $* " == *" $HANDS_TEST_FAIL "* ]]; then
  printf '{"ok":false,"error":{"code":"KIT_PRESENT","message":"Remove the old test install first."}}\n'
  exit 1
fi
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
[[ $(cat "$work/calls") == $'--json hands setup\n--json hands on' ]] ||
  fail "enable runs Hub's hands setup, then hands on" "$(cat "$work/calls")"
pass "first run turns Hands on through Hub's setup and on"

run_enable "maslow-hub" "maslow-hubctl" || fail "enable without maslow-hands is not a failure"
[[ ! -s $work/calls ]] || fail "enable does nothing without maslow-hands"
run_enable "maslow-hands" "" || fail "enable without Hub is not a failure"
[[ ! -s $work/calls ]] || fail "enable does nothing without maslow-hubctl"
pass "nothing happens without maslow-hands or Hub"

mkdir -p "$work/home/.local/state/maslow-hands"
printf '{}\n' > "$work/home/.local/state/maslow-hands/settings.json"
run_enable "maslow-hands" "maslow-hubctl" || fail "a set-up user is not a failure"
[[ ! -s $work/calls ]] || fail "existing Hands settings are left alone"
rm -rf "$work/home/.local/state/maslow-hands"
pass "a user whose Hands settings exist is left as they are"

if HANDS_TEST_FAIL=setup run_enable "maslow-hands" "maslow-hubctl"; then
  fail "a refused setup is reported as a failure"
fi
[[ $(cat "$work/calls") == "--json hands setup" ]] || fail "a refused setup does not turn Hands on"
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
grep -qxF maslow-hands "$ROOT/install/omarchy-base.packages" || fail "maslow-hands is in the base packages"
pass "a fresh install carries maslow-hands and turns it on at first run"
