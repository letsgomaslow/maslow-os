# Maslow OS downstream maintenance

Maslow OS is a downstream distribution based on Omarchy. This file is the maintained inventory of intentional downstream changes, and the single path ownership map that upstream syncs (by hand or by automation) read before merging anything from Omarchy.

## Branch model

- `upstream/quattro` is the source of upstream truth.
- `origin/quattro` is kept identical to `upstream/quattro` with fast-forward-only updates.
- `origin/maslow` is the downstream integration branch.
- `origin/main` is the public product branch and the repository default.
- Sync upstream by fast-forwarding `quattro`, merge `quattro` into `maslow`, then merge `maslow` into `main` through a reviewed pull request. Never rebase or force-push `maslow` or `main`.
- The mirror, sync branches and sync pull requests are automated by `.github/workflows/upstream-sync.yml`; see [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md). The bot only ever merges into `maslow` (`quattro` -> `maslow`), and only conflict-free, CI-green batches that touch no `risky`, `owned` or `shared` path below. `maslow` -> `main` is always a pull request the bot opens for the owner to review and merge; the bot never merges it and never leaves auto-merge on it.
- Nothing is ever pushed, proposed or submitted to `omacom/omarchy` (see `AGENTS.md`).
- The one-off catch-up from the September 1 fork point is planned in [`docs/upstream-catchup-plan.md`](docs/upstream-catchup-plan.md).

## Compatibility boundary

The following Omarchy interfaces remain unchanged:

- `/usr/bin/omarchy*` commands and routing
- `$OMARCHY_PATH` and `/usr/share/omarchy`
- `~/.config/omarchy` and `~/.local/state/omarchy`
- package and service identifiers
- shell plugin and theme extension contracts

Only curated user-visible product identity is changed. Documentation should describe Maslow OS as “based on Omarchy.”

## Patch inventory

1. Maslow product metadata, README, attribution, and preview version.
2. First-party `maslow-dark`, `maslow-light`, `maslow-platinum` and `maslow-1984` themes plus deterministic brand artwork.
3. Maslow bootloader, Plymouth, SDDM, session, first-run, menu, About, and generated editor-theme labels.
4. Persistent Reduced Motion toggle and instant theme-background application.
5. Brand, accessibility, compatibility, and generated-asset validation.
6. Downstream package metadata and x86_64 installer wiring in sibling repositories.
7. Factory-reset ESP resolution for UUID, label, partition UUID, and partition label sources.
8. Maslow Hub launch and routing (`bin/maslow`, `omarchy-launch-hub`, `hub-interface-version`); Hub source lives in `letsgomaslow/maslow-hub`.
9. Maslow Voice (`voice/`, `omarchy-launch-voice`, `omarchy-install-voice`, `maslow-orca.service`) and the free cloud AI router (`free_ai/`).
10. AI onboarding: `omarchy-setup-ai*`, `omarchy-agent-{install,status,trust,default-set}`, the `maslow-ai-setup` shell plugin, first-run hooks and the `maslow-os` agent skill.
11. Update safety: the runtime package hold (`01-maslow-runtime-hold.hook`, `omarchy-update-runtime-guard`), download retry and the Maslow package channel in the updater commands.
12. Curated defaults: removed Omarchy web-app launchers (`applications/*.desktop`), slimmed preinstalls, curated bar plugins, Super+A launcher binding.
13. MacBookPro10,1 support: nouveau AC/battery pstate switch, udev rule, touchpad detection and the trackpad bar panel.
14. Maslow migrations `1788337736` through `1792530174` (theme artwork, login branding, Limine labels, pstate rule, fstrim timer, trackpad widget).
15. Maslow development records: `docs/maslow-*`, `docs/handoffs/`, `docs/programs/`, hardware setup notes and the `voice-development` task guide.
16. Upstream sync automation: `.github/workflows/upstream-sync.yml`, `.github/scripts/`, this paths map, and `.github/CODEOWNERS` pointing at the Maslow owner.

## Release policy

The ARM64 UTM image is development-only and must not be redistributed without provenance and license verification. Public binaries require Maslow-controlled signing keys, checksums, package infrastructure, clean-install validation, update validation, and a tested rollback path.

## Upstream paths map

This is the **only** paths map. The upstream sync automation (`.github/workflows/upstream-sync.yml`, documented in [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md)) and the one-off catch-up ([docs/upstream-catchup-plan.md](docs/upstream-catchup-plan.md)) both read the fenced `maslow-paths` block below to classify every file an upstream batch touches. Keep it current when Maslow takes ownership of a new area, in the same pull request.

Syntax: each line is `<class> <pattern>`, and `#` starts a comment. Patterns are repository-relative; `*` matches inside one path segment, `**` matches any number of segments, and a leading `**/` also matches zero directories. A pattern like `**/*kernel*` matches only the **last** segment, so every keyword below is listed twice: `**/*kw*` for file names and `**/*kw*/**` for anything under a directory whose name contains it.

Classes, highest precedence first (the first class that matches wins, so a path listed under two classes gets the stricter one):

- `risky`: boot chain, kernel, initramfs, bootloader, splash, login manager and PAM, disk encryption, TPM, Secure Boot, snapshots, system services, package manager and package lists, the update pipeline, migrations, and CI. A mistake here can leave an installed machine unbootable, locked out or unable to update, or runs code on every machine at update time. Never auto-merged.
- `owned`: Maslow-owned product areas (identity, Hub, Voice, onboarding, first run, updater, package set, Maslow docs and tests). Upstream should never touch these; if it does, a person decides and Maslow's side wins unless the owner says otherwise. Never auto-merged. Files Maslow added since the last sync are also treated as `owned` automatically.
- `shared`: upstream files Maslow has deliberately changed (branding, menus, curated defaults, docs). Take upstream's change and keep the Maslow hunk; a person checks the Maslow change survived. Never auto-merged. Upstream files Maslow has modified or deleted since the last sync are also treated as `shared` automatically.
- everything else is `upstream`: Maslow carries it unchanged. A batch that touches only `upstream` files, merges without conflicts and passes CI is the only kind the bot may merge, and only into `maslow`.

How the owned and shared lists were built: `git diff --name-status 7eca64e26 origin/main` (the September 1 fork point against `main` at `f33617952`), cross-checked against the patch inventory, `AGENTS.md` and `docs/maslow-development.md`. The risky list was checked against the whole `upstream/quattro` tree with `check-map --upstream upstream/quattro --boot-report`, which prints any boot-looking path still classed `upstream`. Re-run both after each sync.

```maslow-paths
# ---------------------------------------------------------------- risky
# Keywords, matched both as a file name and as any directory name.
risky   **/*boot*
risky   **/*boot*/**
risky   **/*limine*
risky   **/*limine*/**
risky   **/*mkinitcpio*
risky   **/*mkinitcpio*/**
risky   **/*initcpio*
risky   **/*initcpio*/**
risky   **/*initramfs*
risky   **/*initramfs*/**
risky   **/*kernel*
risky   **/*kernel*/**
risky   **/*cmdline*
risky   **/*cmdline*/**
risky   **/*dtb*
risky   **/*dtb*/**
risky   **/*uki*
risky   **/*uki*/**
risky   **/*plymouth*
risky   **/*plymouth*/**
risky   **/*splash*
risky   **/*splash*/**
risky   **/*greetd*
risky   **/*greetd*/**
risky   **/*greeter*
risky   **/*greeter*/**
risky   **/*sddm*
risky   **/*sddm*/**
risky   **/pam.d/**
risky   **/*.pam
risky   **/*-pam
risky   **/*secure-boot*
risky   **/*secure-boot*/**
risky   **/*sbctl*
risky   **/*luks*
risky   **/*luks*/**
risky   **/*crypt*
risky   **/*crypt*/**
risky   **/*tpm*
risky   **/*tpm*/**
risky   **/*snapper*
risky   **/*snapper*/**
risky   **/*snapshot*
risky   **/*snapshot*/**
risky   **/*hibernat*
risky   **/*hibernat*/**
risky   **/*security*
risky   **/*security*/**
risky   **/sudoers.d/**
risky   **/*pacman*
risky   **/*pacman*/**
risky   **/*libalpm*
risky   **/*libalpm*/**
risky   **/*migrat*
risky   **/*migrat*/**
risky   **/*factory-reset*
risky   **/*factory-reset*/**
risky   **/*-pam.*
# Boot, kernel and system directories
risky   default/boot/**
risky   default/limine/**
risky   default/initcpio/**
risky   default/plymouth/**
risky   default/splash/**
risky   default/snapper/**
risky   default/sddm/**
risky   default/libalpm/**
risky   default/pacman/**
risky   default/systemd/system/**
risky   default/systemd/system-sleep/**
risky   default/polkit/**
risky   shell/plugins/polkit/**
risky   etc/kernel/**
risky   etc/limine-entry-tool.d/**
risky   etc/mkinitcpio.conf.d/**
risky   etc/initcpio/**
risky   etc/plymouth/**
risky   etc/sddm.conf.d/**
risky   etc/pam.d/**
risky   etc/security/**
risky   etc/sudoers.d/**
risky   etc/modprobe.d/**
risky   etc/sysctl.d/**
risky   etc/systemd/system/**
risky   etc/systemd/system.conf.d/**
risky   etc/systemd/logind.conf.d/**
# Installer steps that touch login, boot and hardware boot paths
risky   install/login/**
risky   install/post-install/**
risky   install/hardware/qualcomm/**
risky   install/hardware/**/*firmware*
risky   install/config/snapper.sh
# Boot, provisioning and security commands
risky   bin/omarchy-boot-*
risky   bin/omarchy-provision-next-boot
risky   bin/omarchy-kernel*
risky   bin/omarchy-refresh-limine
risky   bin/omarchy-plymouth-set
risky   bin/omarchy-luks-*
risky   bin/omarchy-hibernation-*
risky   bin/omarchy-security-*
risky   bin/omarchy-setup-security-*
risky   bin/omarchy-hw-tpm2
risky   bin/omarchy-system-factory-reset
# Updater, package channel and package lists
risky   bin/omarchy-update*
risky   bin/omarchy-refresh-pacman
risky   bin/omarchy-channel-set
risky   bin/omarchy-pkg-*
risky   bin/omarchy-reinstall-pkgs
risky   **/*.packages
risky   install/omarchy-base.packages
risky   install/omarchy-other.packages
# Migrations run once on every installed machine at update time
risky   migrations/**
# CI and repository policy: upstream workflows would run inside letsgomaslow
risky   .github/**

# ---------------------------------------------------------------- owned
# Product identity and repository front matter
owned   DOWNSTREAM.md
owned   NOTICE
owned   README.md
owned   AGENTS.md
owned   CLAUDE.md
owned   maslow-version
owned   hub-interface-version
owned   icon.png
owned   icon.txt
owned   logo.svg
owned   logo.txt
owned   branding/**
owned   themes/maslow-*/**
owned   etc/fastfetch/config.jsonc
owned   default/wayland-sessions/omarchy.desktop
owned   default/fonts/omarchy/**
owned   default/themed/claude.json.tpl
# Hub, Voice, free cloud AI
owned   voice/**
owned   free_ai/**
owned   bin/maslow
owned   bin/*maslow*
owned   bin/omarchy-launch-hub
owned   bin/omarchy-launch-voice
owned   bin/omarchy-install-voice
owned   bin/omarchy-setup-voice-browser
owned   default/systemd/user/maslow-*
# AI onboarding, provisioning and first run
owned   bin/omarchy-setup-ai*
owned   bin/omarchy-setup-finish
owned   bin/omarchy-agent-default-set
owned   bin/omarchy-agent-install
owned   bin/omarchy-agent-status
owned   bin/omarchy-agent-trust
owned   bin/omarchy-accessibility-sync
owned   bin/omarchy-branding-product
owned   bin/omarchy-show-result
owned   bin/omarchy-provision-first-run
owned   bin/omarchy-provision-owner
owned   bin/omarchy-provision-user
owned   install/helpers/agent.sh
owned   install/provisioning/maslow-*
owned   install/provisioning/setup-form.sh
owned   install/user/accessibility.sh
owned   install/user/maslow-*
owned   install/user/first-run/**
owned   shell/plugins/maslow-*/**
owned   default/agents/skills/maslow-os/**
# Updater (also risky above, which wins) and the runtime hold
owned   bin/omarchy-update
owned   bin/omarchy-update-runtime-guard
owned   default/libalpm/hooks/01-maslow-runtime-hold.hook
# Hardware and accessibility features
owned   bin/omarchy-hw-macbookpro10-1*
owned   bin/omarchy-trackpad-*
owned   bin/omarchy-debug-performance
owned   default/udev/macbookpro10-1*
owned   install/hardware/apple/fix-macbookpro10-1-pstate.sh
owned   default/hypr/toggles/reduced-motion.lua
owned   default/hypr/trackpad-settings.lua
owned   shell/plugins/panels/trackpad/**
owned   shell/Commons/Contrast.js
# Maslow tests
owned   test/maslow-*
owned   test/shell.d/maslow-*
owned   test/shell.d/setup-ai-*
owned   test/shell.d/voice-launch-test.sh
owned   test/shell.d/contrast-test.sh
owned   test/shell.d/curated-plugin-defaults-test.sh
owned   test/shell.d/factory-reset-device-spec-test.sh
owned   test/shell.d/fstrim-timer-migration-test.sh
owned   test/shell.d/hw-touchpad-test.sh
owned   test/shell.d/launch-screensaver-sizing-test.sh
owned   test/shell.d/macbookpro10-1-pstate-test.sh
owned   test/shell.d/performance-baseline-test.sh
owned   test/shell.d/preinstalled-agent-test.sh
owned   test/shell.d/provision-owner-bootloader-test.sh
owned   test/shell.d/trackpad-test.sh
owned   test/shell.d/update-download-retry-test.sh
owned   test/shell.d/update-runtime-hold-test.sh
owned   test/acceptance.d/preinstalled-ai-test.sh
# Maslow development records and plans
owned   agents/skills/voice-development.md
owned   docs/programs/**
owned   docs/handoffs/**
owned   docs/maslow-*
owned   docs/hub-*
owned   docs/lenovo-*
owned   docs/macbook-*
owned   docs/ai-onboarding-*
owned   docs/ota-update-workflow.md
owned   docs/performance-baseline.md
owned   docs/upstream-sync-automation.md
owned   docs/upstream-catchup-plan.md
owned   docs/images/maslow-*
owned   plans/ai-image-acceptance.md

# ---------------------------------------------------------------- shared
# Repository front matter Maslow edits
shared  LICENSE
# Router, agents and launchers Maslow patched
shared  bin/omarchy
shared  bin/omarchy-agent
shared  bin/omarchy-agent-crash
shared  bin/omarchy-default-agent
shared  bin/omarchy-dev-link
shared  bin/omarchy-hw-touchpad
shared  bin/omarchy-install-ai-hermes
shared  bin/omarchy-install-browser
shared  bin/omarchy-install-preinstalls
shared  bin/omarchy-remove-preinstalls
shared  bin/omarchy-launch-floating-terminal-with-presentation
shared  bin/omarchy-launch-screensaver
shared  bin/omarchy-plugin-list
shared  bin/omarchy-plugin-remove
shared  bin/omarchy-plugin-update
shared  bin/omarchy-plugin-validate
shared  bin/omarchy-show-done
shared  bin/omarchy-theme-set
shared  bin/omarchy-theme-set-obsidian
shared  bin/omarchy-theme-set-vscode
shared  bin/omarchy-windows-vm
# Curated defaults (Maslow deleted the web-app launchers; keep them deleted)
shared  applications/*.desktop
shared  default/applications/mimeapps.list
shared  default/bash/aliases
shared  default/chromium/**
shared  default/omarchy/omarchy-menu.jsonc
shared  default/themed/shell.toml.tpl
shared  default/systemd/user/omarchy-migrate-notify.service
shared  config/hypr/bindings.lua
shared  config/omarchy/shell.json
shared  default/hypr/apps/omarchy-shell.lua
shared  default/hypr/apps/windows-vm.lua
shared  default/hypr/bindings/**
shared  default/hypr/toggles.lua
# Installer steps Maslow patched
shared  install/config/browser-policy.sh
shared  install/config/enable-services.sh
shared  install/config/theme-system.sh
shared  install/hardware/all.sh
shared  install/hardware/fix-bcm43xx.sh
shared  install/user/all.sh
shared  install/user/chromium.sh
shared  install/user/mise.sh
shared  install/user/theme.sh
# Shell (Quickshell) files Maslow patched
shared  shell/shell.qml
shared  shell/Commons/**
shared  shell/Ui/ToggleSwitch.qml
shared  shell/services/PluginRegistry.qml
shared  shell/plugins/README.md
shared  shell/plugins/agents/manifest.json
shared  shell/plugins/menu/**
shared  shell/plugins/bar/**
shared  shell/plugins/panels/**
# Reference docs, manual and tests Maslow patched (manual: keep the Maslow naming)
shared  docs/file-layout.md
shared  docs/testing.md
shared  docs/theming.md
shared  docs/update-process.md
shared  manual/*.md
shared  test/cli
shared  test/acceptance.d/apps-test.sh
shared  test/acceptance.d/session-test.sh
shared  test/acceptance.d/system-test.sh
shared  test/shell.d/agents-default-migration-test.sh
shared  test/shell.d/channel-test.sh
shared  test/shell.d/chromium-copy-url-test.sh
shared  test/shell.d/default-agent-test.sh
shared  test/shell.d/default-apps-test.sh
shared  test/shell.d/dev-link-test.sh
shared  test/shell.d/first-run-test.sh
shared  test/shell.d/fixtures/plugin-registry/shell.qml
shared  test/shell.d/floating-terminal-test.sh
shared  test/shell.d/hermes-cli-test.sh
shared  test/shell.d/launch-about-test.sh
shared  test/shell.d/menu-test.sh
shared  test/shell.d/plugins-test.sh
shared  test/shell.d/provision-user-test.sh
shared  test/shell.d/provisioning-groups-test.sh
shared  test/shell.d/update-available-test.sh
shared  test/shell.d/update-disk-space-test.sh
shared  test/shell.d/user-theme-test.sh
shared  test/shell.d/voice-test.sh
shared  test/shell.d/windows-vm-test.sh
```
