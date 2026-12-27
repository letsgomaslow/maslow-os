# Maslow preinstalls Codex, Claude Code and Hermes as packages. Retire any
# download-on-launch wrapper an earlier image wrote, so the packaged command
# wins. The other CLI tools are packages upstream now and need nothing here.
source "$OMARCHY_PATH/install/helpers/agent.sh"
omarchy_agent_prepare_packaged codex || true
omarchy_agent_prepare_packaged claude || true
omarchy_agent_prepare_packaged hermes || true
