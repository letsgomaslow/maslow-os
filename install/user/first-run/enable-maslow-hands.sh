#!/bin/bash

# Make Maslow Hands the assistant on a fresh install: Hub's Hands setup
# (private state directory, desktop settings, knowledge folders, the user unit
# enabled, the maslow.hands overlay on) and then Hands on (the enabled flag
# ~/.local/state/maslow-hands/enabled, which the unit's ConditionPathExists
# needs, and the engine started). Hub owns those steps (maslow-hubctl hands
# setup|on), so the desktop defaults live in one place.
#
# Only a Hub that supports Hands is asked: `maslow-hubctl --json hands status`
# must succeed. An older Hub without the hands command is not a failure (no
# "Finish setup" notice); Super + H then stays on Voice.
#
# Also run by a migration for existing installs. Only a genuinely first run
# turns Hands on: no settings.json means setup and then on. Existing settings
# are the user's choice and are left as they are (on, or turned off in Hub),
# with one exception: settings this script itself created, marked by
# first-run-pending next to them, whose `on` did not finish. Then only `on` is
# retried, and only while the settings are still at the revision the marker
# recorded and the kill switch is not engaged (any change in Hub since, such
# as Off or Stop, is a choice and ends the retry). Kiosks and
# machines with the laptop test kit are refused by Hub's setup (DESKTOP_ONLY,
# KIT_PRESENT). Voice stays installed; Hub hides it by default (features.voice
# off).

set -euo pipefail

if omarchy-pkg-missing maslow-hands || omarchy-cmd-missing maslow-hubctl; then
  exit 0
fi

if ! status=$(maslow-hubctl --json hands status 2>/dev/null); then
  echo "The installed Maslow Hub does not support Hands yet; leaving Voice as the assistant."
  exit 0
fi

state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/maslow-hands"
pending=$state_dir/first-run-pending
has_settings() { [[ -e $state_dir/settings.json || -L $state_dir/settings.json ]]; }

if has_settings && [[ -e $state_dir/enabled ]] &&
  jq -e '.data.settings.enabled == true' <<<"$status" >/dev/null 2>&1; then
  rm -f "$pending"
  echo "Maslow Hands is already on for this user; leaving it as it is."
  exit 0
fi

hands_step() {
  local output
  if output=$(maslow-hubctl --json hands "$@" 2>&1); then
    return 0
  fi
  echo "Maslow Hands was not turned on (hands $*): $(jq -r '.error.message // empty' <<<"$output" 2>/dev/null || true)" >&2
  echo "Turn it on later from Maslow Hub, Hands." >&2
  return 1
}

# The revision the settings are at now (Hub's status reports the same field)
settings_revision() {
  jq -er '.revision | numbers' "$state_dir/settings.json" 2>/dev/null
}

if has_settings; then
  if [[ ! -f $pending || -L $pending ]]; then
    echo "Maslow Hands is set up and turned off for this user; leaving it off."
    exit 0
  fi
  if ! jq -e --argjson at "$(<"$pending")" \
    '.data.settings.revision == $at and .data.settings.killSwitch.engaged != true' <<<"$status" >/dev/null 2>&1; then
    rm -f "$pending"
    echo "Maslow Hands settings changed since first run; leaving Hands off."
    exit 0
  fi
else
  setup_ok=1
  hands_step setup || setup_ok=0
  # Settings that appeared just now are ours, not a choice: mark them so a
  # failed `on` can be retried. A refused setup writes none.
  if has_settings && revision=$(settings_revision); then
    printf '%s\n' "$revision" > "$pending"
  fi
  (( setup_ok )) || exit 1
fi
hands_step on
rm -f "$pending"
