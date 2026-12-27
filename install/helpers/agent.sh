# Shared agent metadata and installation behavior for Maslow-managed entry points.

omarchy_agent_resolve() {
  OMARCHY_AGENT_SYSTEM_PACKAGE=""
  case "${1:-}" in
  pi) OMARCHY_AGENT_ID="pi"; OMARCHY_AGENT_NAME="Pi"; OMARCHY_AGENT_PACKAGE="pi" ;;
  omp | oh-my-pi) OMARCHY_AGENT_ID="omp"; OMARCHY_AGENT_NAME="Oh My Pi"; OMARCHY_AGENT_PACKAGE="github:can1357/oh-my-pi" ;;
  opencode | open-code) OMARCHY_AGENT_ID="opencode"; OMARCHY_AGENT_NAME="OpenCode"; OMARCHY_AGENT_PACKAGE="opencode" ;;
  ori | openrouter) OMARCHY_AGENT_ID="ori"; OMARCHY_AGENT_NAME="Ori"; OMARCHY_AGENT_PACKAGE="github:OpenRouterLabs/ori-releases" ;;
  claude | claude-code) OMARCHY_AGENT_ID="claude"; OMARCHY_AGENT_NAME="Claude Code"; OMARCHY_AGENT_PACKAGE="claude" ;;
  codex) OMARCHY_AGENT_ID="codex"; OMARCHY_AGENT_NAME="Codex"; OMARCHY_AGENT_PACKAGE="codex" ;;
  crush) OMARCHY_AGENT_ID="crush"; OMARCHY_AGENT_NAME="Crush"; OMARCHY_AGENT_PACKAGE="crush" ;;
  grok) OMARCHY_AGENT_ID="grok"; OMARCHY_AGENT_NAME="Grok"; OMARCHY_AGENT_PACKAGE="npm:@xai-official/grok" ;;
  agy | antigravity | antigravity-cli | gemini | gemini-cli) OMARCHY_AGENT_ID="agy"; OMARCHY_AGENT_NAME="Antigravity"; OMARCHY_AGENT_PACKAGE="antigravity-cli" ;;
  hermes) OMARCHY_AGENT_ID="hermes"; OMARCHY_AGENT_NAME="Hermes"; OMARCHY_AGENT_PACKAGE="hermes" ;;
  copilot | github-copilot) OMARCHY_AGENT_ID="copilot"; OMARCHY_AGENT_NAME="GitHub Copilot"; OMARCHY_AGENT_PACKAGE="copilot" ;;
  # Agents the engine added later; it installs them as packages through
  # omarchy-install-ai-cli. Listed here so Maslow's permission confirmation
  # covers their autonomous launch modes too.
  openclaw) OMARCHY_AGENT_ID="openclaw"; OMARCHY_AGENT_NAME="OpenClaw"; OMARCHY_AGENT_PACKAGE="openclaw" ;;
  cursor | cursor-agent) OMARCHY_AGENT_ID="cursor-agent"; OMARCHY_AGENT_NAME="Cursor CLI"; OMARCHY_AGENT_PACKAGE="cursor-cli" ;;
  muse | muse-code | musecode) OMARCHY_AGENT_ID="muse"; OMARCHY_AGENT_NAME="Muse Code"; OMARCHY_AGENT_PACKAGE="muse" ;;
  kimi | kimi-code) OMARCHY_AGENT_ID="kimi"; OMARCHY_AGENT_NAME="Kimi"; OMARCHY_AGENT_PACKAGE="kimi" ;;
  qwen | qwen-code) OMARCHY_AGENT_ID="qwen"; OMARCHY_AGENT_NAME="Qwen Code"; OMARCHY_AGENT_PACKAGE="qwen" ;;
  dsh | deepseek | deepseek-harness) OMARCHY_AGENT_ID="dsh"; OMARCHY_AGENT_NAME="DeepSeek Harness"; OMARCHY_AGENT_PACKAGE="dsh" ;;
  mcode | minimax-code | minimax) OMARCHY_AGENT_ID="mcode"; OMARCHY_AGENT_NAME="MiniMax Code"; OMARCHY_AGENT_PACKAGE="mcode" ;;
  freebuff) OMARCHY_AGENT_ID="freebuff"; OMARCHY_AGENT_NAME="Freebuff"; OMARCHY_AGENT_PACKAGE="freebuff" ;;
  kilo | kilocode | kilo-code) OMARCHY_AGENT_ID="kilo"; OMARCHY_AGENT_NAME="Kilo"; OMARCHY_AGENT_PACKAGE="kilo" ;;
  devin | devin-cli) OMARCHY_AGENT_ID="devin"; OMARCHY_AGENT_NAME="Devin CLI"; OMARCHY_AGENT_PACKAGE="devin" ;;
  amp | ampcode) OMARCHY_AGENT_ID="amp"; OMARCHY_AGENT_NAME="Amp"; OMARCHY_AGENT_PACKAGE="amp" ;;
  *) return 1 ;;
  esac
  case "$OMARCHY_AGENT_ID" in
  codex) OMARCHY_AGENT_SYSTEM_PACKAGE="openai-codex-bin" ;;
  claude) OMARCHY_AGENT_SYSTEM_PACKAGE="claude-code" ;;
  hermes) OMARCHY_AGENT_SYSTEM_PACKAGE="hermes-agent" ;;
  esac
}

omarchy_agent_package_path() {
  omarchy_agent_system_command_path "$OMARCHY_AGENT_ID"
}

omarchy_agent_system_command_path() {
  printf '/usr/bin/%s' "$1"
}

omarchy_agent_is_packaged() {
  [[ -n $OMARCHY_AGENT_SYSTEM_PACKAGE ]] &&
    omarchy-pkg-present "$OMARCHY_AGENT_SYSTEM_PACKAGE" &&
    [[ -f $(omarchy_agent_package_path) && -x $(omarchy_agent_package_path) ]]
}

omarchy_agent_package_on_path() {
  local resolved
  resolved=$(type -P "$OMARCHY_AGENT_ID") || return 1
  [[ $resolved -ef $(omarchy_agent_package_path) ]]
}

omarchy_agent_desktop_installed() {
  [[ $OMARCHY_AGENT_ID == "hermes" ]] && omarchy-pkg-present hermes-desktop
}

omarchy_agent_desktop_runtime_path() {
  printf '%s/.local/bin/hermes' "$HOME"
}

omarchy_agent_desktop_runtime_claimed() {
  local runtime
  [[ $OMARCHY_AGENT_ID == "hermes" ]] || return 1
  runtime=$(omarchy_agent_desktop_runtime_path)
  [[ -f $HOME/.hermes/hermes-agent/.hermes-bootstrap-complete ]] || return 1
  [[ -f $runtime && -x $runtime ]] || return 1
  grep -qF "$HOME/.hermes" "$runtime"
}

omarchy_agent_desktop_runtime_on_path() {
  local resolved runtime
  runtime=$(omarchy_agent_desktop_runtime_path)
  resolved=$(type -P hermes) || return 1
  [[ $resolved -ef $runtime ]]
}

omarchy_agent_hermes_command_capable() {
  local command_path=$1 help
  [[ -f $command_path && -x $command_path ]] || return 1
  timeout 15 "$command_path" --version >/dev/null 2>&1 || return 1
  help=$(timeout 15 "$command_path" chat --help 2>/dev/null) || return 1
  grep -qF -- '--oneshot' <<<"$help"
}

omarchy_agent_desktop_runtime_ready() {
  local runtime
  omarchy_agent_desktop_installed || return 1
  [[ -x $(omarchy_agent_system_command_path hermes-desktop) ]] || return 1
  omarchy_agent_desktop_runtime_claimed || return 1
  omarchy_agent_desktop_runtime_on_path || return 1
  runtime=$(omarchy_agent_desktop_runtime_path)
  omarchy_agent_hermes_command_capable "$runtime"
}

omarchy_agent_runtime_owner() {
  local resolved

  if omarchy_agent_desktop_installed; then
    printf '%s' "desktop"
  elif omarchy_agent_is_packaged; then
    if omarchy_agent_package_on_path; then
      printf '%s' "packaged"
    elif resolved=$(type -P "$OMARCHY_AGENT_ID"); then
      printf '%s' "foreign"
    else
      printf '%s' "packaged"
    fi
  elif resolved=$(type -P "$OMARCHY_AGENT_ID"); then
    printf '%s' "foreign"
  else
    printf '%s' "none"
  fi
}

omarchy_agent_runtime_state() {
  local owner runtime
  owner=$(omarchy_agent_runtime_owner)

  case "$owner" in
  desktop)
    runtime=$(omarchy_agent_desktop_runtime_path)
    if [[ ! -x $(omarchy_agent_system_command_path hermes-desktop) ]]; then
      printf '%s' "attention"
    elif [[ ! -e $HOME/.hermes/hermes-agent/.hermes-bootstrap-complete && ! -e $runtime && ! -L $runtime ]]; then
      # Missing bootstrap artifacts do not establish active preparation.
      printf '%s' "attention"
    elif omarchy_agent_desktop_runtime_ready; then
      printf '%s' "ready"
    else
      printf '%s' "attention"
    fi
    ;;
  packaged)
    if omarchy_agent_package_on_path; then
      printf '%s' "ready"
    else
      printf '%s' "attention"
    fi
    ;;
  foreign) printf '%s' "attention" ;;
  none) printf '%s' "none" ;;
  esac
}

# Fresh users use the packaged binary directly. On re-finalization, retire only
# the exact lazy wrapper generated by omarchy-mise-install; never custom files.
omarchy_agent_prepare_packaged() {
  local wrapper backup_dir
  omarchy_agent_resolve "$1" || return 1
  if ! omarchy_agent_is_packaged; then
    echo "$OMARCHY_AGENT_NAME package is unavailable; no download-on-launch wrapper was created." >&2
    return 1
  fi
  wrapper="$HOME/.local/bin/$OMARCHY_AGENT_ID"
  if [[ ! -e $wrapper && ! -L $wrapper ]]; then
    return 0
  fi
  # Hermes has a different legacy installer and may be desktop-owned. Preserve
  # those launchers for explicit review instead of guessing their ownership.
  if [[ $OMARCHY_AGENT_ID != "hermes" && -f $wrapper && ! -L $wrapper ]] && cmp -s "$wrapper" <(printf '%s\n' \
    '#!/bin/bash' \
    'export MISE_MINIMUM_RELEASE_AGE=0' \
    "mise use -g --quiet \"$OMARCHY_AGENT_PACKAGE\" || exit 1" \
    "exec mise x \"$OMARCHY_AGENT_PACKAGE\" -- \"$OMARCHY_AGENT_ID\" \"\$@\""); then
    backup_dir="$HOME/.local/state/maslow-os/agent-wrapper-backups"
    mkdir -p "$backup_dir" || return 1
    chmod 0700 "$backup_dir" || return 1
    backup_dir=$(mktemp -d "$backup_dir/$OMARCHY_AGENT_ID.XXXXXX") || return 1
    mv -- "$wrapper" "$backup_dir/$OMARCHY_AGENT_ID" || return 1
    echo "Saved the old $OMARCHY_AGENT_NAME download wrapper to $backup_dir/$OMARCHY_AGENT_ID; the packaged command is now available."
  else
    echo "Preserved $wrapper; this user command may override the packaged $OMARCHY_AGENT_NAME." >&2
  fi
}

omarchy_agent_launch_mode() {
  case "$1" in
  opencode) printf '%s' "opencode:--auto" ;;
  agy) printf '%s' "agy:--dangerously-skip-permissions" ;;
  copilot) printf '%s' "copilot:--allow-all" ;;
  crush) printf '%s' "crush:--yolo" ;;
  claude) printf '%s' "claude:--permission-mode=auto" ;;
  grok) printf '%s' "grok:--permission-mode=bypassPermissions" ;;
  codex) printf '%s' "codex:--approve-for-me" ;;
  hermes) printf '%s' "hermes:--yolo" ;;
  omp) printf '%s' "omp:--auto-approve" ;;
  ori) printf '%s' "ori:code" ;;
  pi) printf '%s' "pi:interactive" ;;
  openclaw) printf '%s' "openclaw:--tui" ;;
  cursor-agent) printf '%s' "cursor-agent:--yolo --trust" ;;
  muse) printf '%s' "muse:--approval-mode=never" ;;
  kimi) printf '%s' "kimi:--yolo" ;;
  qwen) printf '%s' "qwen:--yolo" ;;
  dsh) printf '%s' "dsh:DSH_PERMISSION_MODE=danger-full-access" ;;
  mcode) printf '%s' "mcode:interactive" ;;
  freebuff) printf '%s' "freebuff:interactive" ;;
  kilo) printf '%s' "kilo:--auto" ;;
  devin) printf '%s' "devin:--permission-mode=dangerous" ;;
  amp) printf '%s' "amp:--dangerously-allow-all" ;;
  *) return 1 ;;
  esac
}

omarchy_agent_is_installed() {
  if omarchy_agent_desktop_installed; then
    omarchy_agent_desktop_runtime_ready
  elif omarchy_agent_is_packaged; then
    # Bare command launches must reach the same binary we checked. Preserve
    # user overrides, but never report them as verified packaged readiness.
    omarchy_agent_package_on_path
  elif [[ $OMARCHY_AGENT_ID == "hermes" ]]; then
    omarchy-install-hermes-cli --check
  else
    mise where "$OMARCHY_AGENT_PACKAGE" &>/dev/null
  fi
}

omarchy_agent_install_only() {
  if omarchy_agent_is_packaged; then
    if omarchy_agent_package_on_path; then
      return 0
    else
      echo "$OMARCHY_AGENT_NAME is packaged, but another command shadows it on PATH. Resolve the override before continuing." >&2
      return 1
    fi
  elif [[ $OMARCHY_AGENT_ID == "hermes" ]]; then
    omarchy-install-hermes-cli --now
  else
    mise use -g "$OMARCHY_AGENT_PACKAGE"
  fi
}
