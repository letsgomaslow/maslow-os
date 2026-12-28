#!/bin/bash
# Super + H opens Maslow Hands (Hub's Hands page) when maslow-hands is
# installed and the installed Hub supports Hands (hands status answers), and
# Voice otherwise; Hub accepts the hands page.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/base-test.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
for name in omarchy-launch-hub omarchy-launch-voice omarchy-shell; do
  cat > "$work/bin/$name" <<MOCK
#!/bin/bash
printf '%s %s\n' "$name" "\$*" >> "\$ASSISTANT_TEST_CALLS"
MOCK
done
cat > "$work/bin/omarchy-pkg-present" <<'MOCK'
#!/bin/bash
for pkg in "$@"; do [[ " $ASSISTANT_TEST_PKGS " == *" $pkg "* ]] || exit 1; done
MOCK
cat > "$work/bin/omarchy-cmd-present" <<'MOCK'
#!/bin/bash
for cmd in "$@"; do [[ " $ASSISTANT_TEST_CMDS " == *" $cmd "* ]] || exit 1; done
MOCK
cat > "$work/bin/maslow-hubctl" <<'MOCK'
#!/bin/bash
[[ $* == "--json hands status" && ${ASSISTANT_TEST_NOHANDS:-} != 1 ]] && { echo '{"ok":true}'; exit 0; }
echo '{"ok":false}'; exit 2
MOCK
chmod +x "$work/bin/"*
export PATH="$work/bin:$PATH" ASSISTANT_TEST_CALLS="$work/calls"

run_assistant() {
  : > "$work/calls"
  ASSISTANT_TEST_PKGS=$1 ASSISTANT_TEST_CMDS=$2 bash "$ROOT/bin/omarchy-launch-assistant"
  cat "$work/calls"
}

[[ $(run_assistant "maslow-hands maslow-hub" "maslow-hubctl") == "omarchy-launch-hub hands" ]] ||
  fail "assistant opens Hub's Hands page when maslow-hands and Hub are installed"
pass "assistant opens Hub's Hands page when maslow-hands and Hub are installed"

[[ $(ASSISTANT_TEST_NOHANDS=1 run_assistant "maslow-hands maslow-hub" "maslow-hubctl") == "omarchy-launch-voice start" ]] ||
  fail "assistant opens Voice when the installed Hub has no Hands support"
pass "assistant falls back to Voice when Hub cannot show Hands"

[[ $(run_assistant "maslow-hub" "maslow-hubctl") == "omarchy-launch-voice start" ]] ||
  fail "assistant opens Voice without maslow-hands"
[[ $(run_assistant "maslow-hands" "") == "omarchy-launch-voice start" ]] ||
  fail "assistant opens Voice when Hub is missing"
pass "assistant falls back to Voice without maslow-hands or Hub"

if bash "$ROOT/bin/omarchy-launch-assistant" extra 2>/dev/null; then
  fail "assistant rejects arguments"
fi
pass "assistant rejects arguments"

: > "$work/calls"
bash "$ROOT/bin/omarchy-launch-hub" hands
grep -Fqx 'omarchy-shell shell summon maslow.hub {"page":"hands"}' "$work/calls" ||
  fail "omarchy-launch-hub accepts hands" "$(cat "$work/calls")"
if bash "$ROOT/bin/omarchy-launch-hub" nonsense 2>/dev/null; then
  fail "omarchy-launch-hub still rejects unknown pages"
fi
pass "omarchy-launch-hub accepts hands and rejects unknown pages"

utilities="$ROOT/default/hypr/bindings/utilities.lua"
grep -Fq '"SUPER + H", "Maslow assistant", "omarchy-launch-assistant")' "$utilities" ||
  fail "Super + H runs omarchy-launch-assistant"
grep -Fq '"SUPER + SHIFT + H", "Toggle extended Voice", "omarchy-launch-voice extended")' "$utilities" ||
  fail "Super + Shift + H is extended Voice"
pass "Super + H opens the assistant and Super + Shift + H is extended Voice"
