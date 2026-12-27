#!/bin/bash

# Make Maslow Hands the assistant on a fresh install: Hub's Hands setup
# (private state directory, desktop settings, knowledge folders, the user unit
# enabled, the maslow.hands overlay on) and then Hands on (the enabled flag
# ~/.local/state/maslow-hands/enabled, which the unit's ConditionPathExists
# needs, and the engine started). Hub owns those steps (maslow-hubctl hands
# setup|on), so the desktop defaults live in one place.
#
# Also run by a migration for existing installs, so it only acts once per
# user: a machine whose Hands settings already exist was set up through Hub
# (or turned off there) and is left as it is. Kiosks and machines with the
# laptop test kit are refused by Hub's setup (DESKTOP_ONLY, KIT_PRESENT).
# Voice stays installed; Hub hides it by default (features.voice off).

set -euo pipefail

if omarchy-pkg-missing maslow-hands || omarchy-cmd-missing maslow-hubctl; then
  exit 0
fi

state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/maslow-hands"
if [[ -e $state_dir/settings.json || -L $state_dir/settings.json ]]; then
  echo "Maslow Hands is already set up for this user; leaving it as it is."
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

hands_step setup
hands_step on
