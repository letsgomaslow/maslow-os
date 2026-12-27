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
# Also run by a migration for existing installs. A user whose Hands is already
# enabled (settings.json, the enabled flag, and Hub reporting it enabled) is
# left as is. Settings without the flag mean an earlier `on` did not finish,
# so only `on` is retried; no settings means setup and then on. Kiosks and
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
has_settings=0
[[ -e $state_dir/settings.json || -L $state_dir/settings.json ]] && has_settings=1
if (( has_settings )) && [[ -e $state_dir/enabled ]] &&
  jq -e '.data.settings.enabled == true' <<<"$status" >/dev/null 2>&1; then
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

(( has_settings )) || hands_step setup
hands_step on
