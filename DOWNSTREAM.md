# Maslow OS downstream maintenance

Maslow OS is a downstream distribution based on Omarchy. This file is the maintained inventory of intentional downstream changes, and the single path ownership map that upstream syncs (by hand or by automation) read before merging anything from Omarchy.

## Branch model

- `upstream/quattro` is the source of upstream truth.
- `origin/quattro` is kept identical to `upstream/quattro` with fast-forward-only updates.
- `origin/maslow` is the downstream integration branch.
- `origin/main` is the public product branch and the repository default.
- Sync upstream by fast-forwarding `quattro`, merge `quattro` into `maslow`, then merge `maslow` into `main` through a reviewed pull request. Never rebase or force-push `maslow` or `main`.
- The mirror, sync branches and sync pull requests are automated by the `upstream-sync` workflow in `.circleci/config.yml` (CircleCI scheduled triggers on `main`); see [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md). The bot only ever merges into `maslow` (`quattro` -> `maslow`), and only conflict-free, CI-green batches that touch no `risky`, `owned` or `shared` path below. `maslow` -> `main` is always a pull request the bot opens for the owner to review and merge; the bot never merges it and never leaves auto-merge on it.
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
16. Upstream sync automation: `.circleci/config.yml` (CI and the scheduled sync tasks), `.github/scripts/`, this paths map, and `.github/CODEOWNERS` pointing at the Maslow owner.

## Release policy

The ARM64 UTM image is development-only and must not be redistributed without provenance and license verification. Public binaries require Maslow-controlled signing keys, checksums, package infrastructure, clean-install validation, update validation, and a tested rollback path.

## Upstream paths map

This is the **only** paths map. The upstream sync automation (`.circleci/config.yml` and `.github/scripts/upstream_sync.py`, documented in [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md)) and the one-off catch-up ([docs/upstream-catchup-plan.md](docs/upstream-catchup-plan.md)) both read the fenced `maslow-paths` block below to classify every file an upstream batch touches. Keep it current when Maslow takes ownership of a new area, in the same pull request.

Syntax: each line is `<class> <pattern>`, and `#` starts a comment. Patterns are repository-relative; `*` matches inside one path segment, `**` matches any number of segments, and a leading `**/` also matches zero directories. A pattern like `**/*kernel*` matches only the **last** segment, so every keyword below is listed twice: `**/*kw*` for file names and `**/*kw*/**` for anything under a directory whose name contains it.

Classes, highest precedence first (the first class that matches wins, so a path listed under two classes gets the stricter one):

- `risky`: boot chain, kernel, initramfs, bootloader, splash, login manager and PAM, disk encryption, TPM, Secure Boot, snapshots, system services, the desktop session units and first-boot provisioning, tmpfiles and udev rules, kernel modules, package manager and package lists, the update pipeline, migrations, and CI. A mistake here can leave an installed machine unbootable, locked out or unable to update, or runs code on every machine at update time. Never auto-merged.
- `owned`: Maslow-owned product areas (identity, Hub, Voice, onboarding, first run, updater, package set, Maslow docs and tests). Upstream should never touch these; if it does, a person decides and Maslow's side wins unless the owner says otherwise. Never auto-merged. Files Maslow added since the last sync are also treated as `owned` automatically.
- `shared`: upstream files Maslow has deliberately changed (branding, menus, curated defaults, docs). Take upstream's change and keep the Maslow hunk; a person checks the Maslow change survived. Never auto-merged. Upstream files Maslow has modified or deleted since the last sync are also treated as `shared` automatically.
- everything else is `upstream`: Maslow carries it unchanged. A batch that touches only `upstream` files, merges without conflicts and passes CI is the only kind the bot may merge, and only into `maslow`.

How the owned and shared lists were built: `git diff --name-status 7eca64e26 origin/main` (the September 1 fork point against `main` at `f33617952`), cross-checked against the patch inventory, `AGENTS.md` and `docs/maslow-development.md`. The risky list was checked against the whole `upstream/quattro` tree (at `f0e89dbf1`) with `check-map --upstream upstream/quattro --boot-report --content-report --strict`, which fails on any `upstream`-classed file whose name or content looks like boot, login, privilege or package-manager code. CI runs the same command on every push. Re-run both after each sync.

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
# Desktop session start, system and user units, tmpfiles, udev rules, zram/swap
# and kernel modules: a broken change here boots to no app or no desktop.
risky   etc/systemd/user/omarchy-*
risky   etc/systemd/user/omarchy-*/**
risky   etc/tmpfiles.d/**
risky   etc/udev/**
risky   default/systemd/**
risky   bin/omarchy-device-gpu-hybrid
risky   bin/omarchy-n1x-gpu-modules
# Installers that enable system services (firewall, cloud units, app daemons)
risky   install/config/firewall.sh
risky   install/config/cloud.sh
risky   bin/omarchy-apply-app-setup
# Installer steps that touch login, boot and hardware boot paths. Every
# hardware installer is risky: many write /etc/mkinitcpio.conf.d, /etc/kernel
# or limine drop-ins (nvidia.sh, n1x.sh, surface, samsung, apple/fix-t2.sh).
risky   install/login/**
risky   install/post-install/**
risky   install/hardware/**
risky   install/config/snapper.sh
risky   install/config/increase-lockout-limit.sh
risky   install/helpers/image-target.sh
risky   install/provisioning/*.service
risky   install/provisioning/kmscon.sh
risky   install/provisioning/oem.sh
risky   install/helpers/flush-packages.sh
# Disk encryption, login manager, PAM, faillock and sudoers
risky   bin/omarchy-drive-*
risky   bin/omarchy-system-login*
risky   bin/omarchy-apply-lock
risky   bin/omarchy-sudo-*
risky   etc/tmpfiles.d/*sudo*
risky   shell/plugins/lock/**
# Commands that install passwordless sudoers drop-ins or rebuild system config
risky   bin/omarchy-dev-*
risky   bin/omarchy-dns
risky   bin/omarchy-locale-generate
risky   bin/omarchy-locale-session
risky   bin/omarchy-install-chromium-claude
risky   bin/omarchy-theme-set-browser-policy
risky   bin/omarchy-lifecycle-dispatch
risky   bin/omarchy-reinstall-configs
risky   default/settings-runtime-profile
# Platform detection that picks initramfs hooks, a boot-entry mode, hibernate units
risky   bin/omarchy-hw-platform
risky   bin/omarchy-system-tiny
risky   bin/omarchy-system-sleep-*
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
# Theme tool: writes the login splash and credentials to the boot partition
risky   cmd/omarchy-theme/**
risky   bin/omarchy-hw-tpm2
risky   bin/omarchy-system-factory-reset
risky   bin/omarchy-provision-hardware
risky   bin/omarchy-apply-gpu-memory
risky   bin/omarchy-apply-hardware
# Updater, package channel and package lists
risky   bin/omarchy-update*
risky   bin/omarchy-refresh-pacman
risky   bin/omarchy-channel-set
risky   bin/omarchy-channel-current
risky   bin/omarchy-version-channel
risky   bin/omarchy-version-pkgs
risky   bin/omarchy-upgrade-to-quattro
risky   shell/plugins/services/system-update/**
risky   bin/omarchy-pkg-*
risky   bin/omarchy-reinstall-pkgs
risky   **/*.packages
risky   install/omarchy-base.packages
risky   install/omarchy-other.packages
# Migrations run once on every installed machine at update time
risky   migrations/**
# CI and repository policy: upstream CI config would run inside letsgomaslow
risky   .github/**
risky   .circleci/**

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
# Updater (also risky above, which wins: never auto-merged either way) and the runtime hold
owned   bin/omarchy-update
owned   bin/omarchy-update-runtime-guard
owned   default/libalpm/hooks/01-maslow-runtime-hold.hook
# Hardware and accessibility features
owned   bin/omarchy-hw-macbookpro10-1*
owned   bin/omarchy-trackpad-*
owned   bin/omarchy-debug-performance
owned   default/udev/macbookpro10-1*
owned   install/hardware/apple/fix-macbookpro10-1-pstate.sh   # also risky via install/hardware/**, which wins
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

`check-map` (run in CI with `--upstream upstream/quattro --boot-report --content-report --strict`) fails on three things: a map pattern that matches nothing, an `upstream`-classed file whose **name** looks like boot or login code, and an `upstream`-classed file whose **content** mentions `cryptsetup`, `luks`, `mkinitcpio`, `limine`, `/etc/kernel`, `greetd`, `pam.d`, `faillock`, `sudoers`, `/etc/pacman`, `mirrorlist`, `crypttab`, `bootctl`, `efibootmgr` or `sbctl`. When it flags a file, the fix is almost always a new `risky` line above. The block below is the reviewed exception list; keep it short and give each line a reason.

- `stale <pattern>`: a map pattern allowed to match nothing. These are deliberate guards for paths upstream does not ship yet (a directory named after a keyword, `etc/kernel/**`), so a future upstream file there is risky from its first commit.
- `reviewed <glob>`: upstream files a person has read that only **mention** those words: translations, the user manual, docs, agent skill notes, tests (run only in CI, never on a machine), icons and review-bot config. They stay `upstream`.

```maslow-map-allow
# Guards for directories and paths upstream may add later
stale     **/*initramfs*/**
stale     **/*kernel*/**
stale     **/*cmdline*/**
stale     **/*dtb*/**
stale     **/*uki*/**
stale     **/*greeter*/**
stale     **/*secure-boot*/**
stale     **/*sbctl*
stale     **/*luks*/**
stale     **/*crypt*/**
stale     **/*snapshot*/**
stale     **/*libalpm*
stale     **/*factory-reset*/**
stale     etc/kernel/**
# Exists only on the upstream-plan branch
stale     docs/upstream-catchup-plan.md
# Words in prose, translations and names only
reviewed  manual/**
reviewed  docs/**
reviewed  default/i18n/**
reviewed  agents/skills/*.md
reviewed  default/agents/skills/omarchy/*.md
reviewed  icons/**
reviewed  themes/*/icons/*.svg
reviewed  .greptile/**
# Tests run in CI only, never on an installed machine
reviewed  test/**
# A comment that points at the initramfs keyboard list; Hyprland input only
reviewed  default/hypr/input.lua
# A list of launcher entries to hide (limine-snapper-restore is a name)
reviewed  default/omarchy/launcher.hides
# Mentions an existing sudoers drop-in in a comment; installs nothing itself
reviewed  bin/omarchy-agent-account-add
# Resumes an AI agent session, not hibernation
reviewed  bin/omarchy-agent-resume
# Draws the Plymouth shutdown image in the shell; comments and an image path only
reviewed  shell/services/ShutdownCover.qml
```
