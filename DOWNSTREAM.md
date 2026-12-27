# Maslow OS downstream maintenance

Maslow OS is a downstream distribution based on Omarchy. This file is the maintained inventory of intentional downstream changes, and the path ownership map that upstream syncs (by hand or by automation) read before merging anything from Omarchy.

## Branch model

- `upstream/quattro` is the source of upstream truth.
- `origin/quattro` is kept identical to `upstream/quattro` with fast-forward-only updates.
- `origin/maslow` is the downstream integration branch.
- `origin/main` is the public product branch and the repository default.
- Sync upstream by fast-forwarding `quattro`, merge `quattro` into `maslow`, then merge `maslow` into `main` through a reviewed pull request. Never rebase or force-push `maslow` or `main`.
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

## Path ownership map

Every path in the repository falls in exactly one ownership class. The first class whose globs match wins, in the order listed; a path that matches nothing is **upstream-owned**. The `risky` list is an independent flag on top of the class: a path can be shared and risky at the same time.

- **maslow-owned** — Maslow added the path, or Maslow's version is the product (identity, onboarding, updater, package set). Any upstream change to it needs owner review; Maslow's side wins unless the owner says otherwise.
- **shared** — an upstream file Maslow patched. Take upstream's change and keep the Maslow hunk. A clean textual merge plus green tests is enough for automation; a conflict always goes to review.
- **upstream-owned** — Maslow has not changed it. Upstream's version is taken as-is.
- **risky** — boot chain, kernel, initramfs, bootloader, disk encryption, secure boot, snapshots, the package set, migrations and CI. A mistake here can leave an installed machine unbootable or run code on every user's machine at update time, so automation never merges a change that touches one of these, whatever its class.

How the map was built: `git diff --name-status 7eca64e26 origin/main` (the September 1 fork point against `main` at `f33617952`; 440 non-merge downstream commits, 616 added, 193 modified and 11 deleted paths), cross-checked against this inventory, `AGENTS.md` and `docs/maslow-development.md`. The risky list comes from the current `upstream/quattro` tree. Re-run that diff after each sync and add any new downstream path here in the same pull request.

The block below is the machine-readable form. Syntax: `[class]` starts a section, one glob per line, `#` starts a comment, `*` matches within one path segment, `**` matches across segments, and `**/` at the start also matches zero directories. The upstream sync workflow and `docs/upstream-catchup-plan.md` read this block; keep its fence label `downstream-paths`.

```downstream-paths
[maslow-owned]
# Product identity and repository front matter
DOWNSTREAM.md
NOTICE
README.md
AGENTS.md
CLAUDE.md
maslow-version
hub-interface-version
icon.png
icon.txt
logo.svg
logo.txt
.github/SECURITY.md
.github/workflows/maslow.yml
.github/workflows/upstream-sync.yml
branding/**
themes/maslow-*/**
etc/fastfetch/config.jsonc
default/plymouth/**
default/sddm/omarchy/**
default/wayland-sessions/omarchy.desktop
default/limine/limine.conf
etc/limine-entry-tool.d/omarchy-defaults.conf
default/fonts/omarchy/**
default/themed/claude.json.tpl
# Hub, Voice, Hands, free cloud AI
voice/**
free_ai/**
hands/**
bin/maslow
bin/*maslow*
bin/omarchy-launch-hub
bin/omarchy-launch-voice
bin/omarchy-install-voice
bin/omarchy-setup-voice-browser
default/systemd/user/maslow-*
# AI onboarding and first run
bin/omarchy-setup-ai
bin/omarchy-setup-ai-*
bin/omarchy-setup-finish
bin/omarchy-agent-default-set
bin/omarchy-agent-install
bin/omarchy-agent-status
bin/omarchy-agent-trust
bin/omarchy-accessibility-sync
bin/omarchy-branding-product
bin/omarchy-show-result
bin/omarchy-provision-first-run
bin/omarchy-provision-owner
bin/omarchy-provision-user
install/helpers/agent.sh
install/provisioning/maslow-*
install/provisioning/setup-form.sh
install/user/accessibility.sh
install/user/maslow-*
install/user/first-run/**
shell/plugins/maslow-*/**
default/agents/skills/maslow-os/**
# Updater, package channel and package set
bin/omarchy-update
bin/omarchy-update-available
bin/omarchy-update-confirm
bin/omarchy-update-system-pkgs
bin/omarchy-update-runtime-guard
bin/omarchy-refresh-pacman
bin/omarchy-channel-set
bin/omarchy-reinstall-pkgs
bin/omarchy-pkg-available
bin/omarchy-system-factory-reset
default/libalpm/hooks/01-maslow-runtime-hold.hook
install/omarchy-base.packages
install/omarchy-other.packages
# Hardware and accessibility features
bin/omarchy-hw-macbookpro10-1*
bin/omarchy-trackpad-*
bin/omarchy-debug-performance
default/udev/macbookpro10-1-pstate.rules
install/hardware/apple/fix-macbookpro10-1-pstate.sh
default/hypr/toggles/reduced-motion.lua
default/hypr/trackpad-settings.lua
shell/plugins/panels/trackpad/**
shell/Commons/Contrast.js
# Maslow migrations (upstream must never touch these)
migrations/1788337736.sh
migrations/1788356638.sh
migrations/1788365928.sh
migrations/1788395901.sh
migrations/1792349584.sh
migrations/1792410764.sh
migrations/1792530174.sh
# Maslow tests
test/maslow-*
test/shell.d/maslow-*
test/shell.d/setup-ai-*
test/shell.d/voice-launch-test.sh
test/shell.d/contrast-test.sh
test/shell.d/curated-plugin-defaults-test.sh
test/shell.d/factory-reset-device-spec-test.sh
test/shell.d/fstrim-timer-migration-test.sh
test/shell.d/hw-touchpad-test.sh
test/shell.d/launch-screensaver-sizing-test.sh
test/shell.d/macbookpro10-1-pstate-test.sh
test/shell.d/performance-baseline-test.sh
test/shell.d/preinstalled-agent-test.sh
test/shell.d/provision-owner-bootloader-test.sh
test/shell.d/trackpad-test.sh
test/shell.d/update-download-retry-test.sh
test/shell.d/update-runtime-hold-test.sh
test/acceptance.d/preinstalled-ai-test.sh
# Maslow development records and plans
agents/skills/voice-development.md
docs/maslow-*
docs/handoffs/**
docs/programs/**
docs/hub-2-baseline.md
docs/lenovo-*
docs/macbook-*
docs/ai-onboarding-*
docs/ota-update-workflow.md
docs/performance-baseline.md
docs/upstream-catchup-plan.md
docs/images/maslow-*
plans/ai-image-acceptance.md

[shared]
# Router, agents and launchers Maslow patched
bin/omarchy
bin/omarchy-agent
bin/omarchy-agent-crash
bin/omarchy-default-agent
bin/omarchy-dev-link
bin/omarchy-hw-touchpad
bin/omarchy-install-ai-hermes
bin/omarchy-install-browser
bin/omarchy-install-preinstalls
bin/omarchy-remove-preinstalls
bin/omarchy-launch-floating-terminal-with-presentation
bin/omarchy-launch-screensaver
bin/omarchy-migrate-notify
bin/omarchy-plugin-list
bin/omarchy-plugin-remove
bin/omarchy-plugin-update
bin/omarchy-plugin-validate
bin/omarchy-plymouth-set
bin/omarchy-show-done
bin/omarchy-theme-set
bin/omarchy-theme-set-obsidian
bin/omarchy-theme-set-vscode
bin/omarchy-windows-vm
# Curated defaults (Maslow deleted the web-app launchers; keep them deleted)
applications/*.desktop
default/applications/mimeapps.list
default/bash/aliases
default/chromium/extensions/*/manifest.json
default/chromium/native-messaging-hosts/*.json
default/omarchy/omarchy-menu.jsonc
default/themed/shell.toml.tpl
default/systemd/user/omarchy-migrate-notify.service
config/hypr/bindings.lua
config/omarchy/shell.json
default/hypr/apps/omarchy-shell.lua
default/hypr/apps/windows-vm.lua
default/hypr/bindings/applications.lua
default/hypr/bindings/utilities.lua
default/hypr/toggles.lua
# Installer steps Maslow patched
install/config/browser-policy.sh
install/config/enable-services.sh
install/config/theme-system.sh
install/hardware/all.sh
install/hardware/fix-bcm43xx.sh
install/user/all.sh
install/user/chromium.sh
install/user/mise.sh
install/user/theme.sh
# Shell (Quickshell) files Maslow patched
shell/shell.qml
shell/Commons/Color.qml
shell/Commons/Style.qml
shell/Ui/ToggleSwitch.qml
shell/services/PluginRegistry.qml
shell/plugins/README.md
shell/plugins/agents/manifest.json
shell/plugins/bar/widgets/SystemUpdate.*
shell/plugins/menu/**
shell/plugins/panels/dropbox/manifest.json
shell/plugins/panels/tailscale/manifest.json
# Reference docs, manual and tests Maslow patched (manual: keep the Maslow naming)
docs/file-layout.md
docs/testing.md
docs/theming.md
docs/update-process.md
manual/*.md
test/cli
test/acceptance.d/apps-test.sh
test/acceptance.d/session-test.sh
test/acceptance.d/system-test.sh
test/shell.d/agents-default-migration-test.sh
test/shell.d/channel-test.sh
test/shell.d/chromium-copy-url-test.sh
test/shell.d/default-agent-test.sh
test/shell.d/default-apps-test.sh
test/shell.d/dev-link-test.sh
test/shell.d/first-run-test.sh
test/shell.d/fixtures/plugin-registry/shell.qml
test/shell.d/floating-terminal-test.sh
test/shell.d/hermes-cli-test.sh
test/shell.d/launch-about-test.sh
test/shell.d/limine-cmdline-migration-test.sh
test/shell.d/menu-test.sh
test/shell.d/migrate-notify-test.sh
test/shell.d/plugins-test.sh
test/shell.d/plymouth-set-test.sh
test/shell.d/provision-user-test.sh
test/shell.d/provisioning-groups-test.sh
test/shell.d/update-available-test.sh
test/shell.d/update-disk-space-test.sh
test/shell.d/user-theme-test.sh
test/shell.d/voice-test.sh
test/shell.d/windows-vm-test.sh

[risky]
# Boot chain: bootloader, UKI, kernel command line, initramfs, splash
default/boot/**
default/limine/**
default/splash/**
etc/limine-entry-tool.d/**
etc/mkinitcpio.conf.d/**
etc/kernel/**
etc/plymouth/**
etc/systemd/system/plymouth-*
**/*limine*
**/*mkinitcpio*
**/*initcpio*
**/*cmdline*
bin/omarchy-boot-*
bin/omarchy-kernel*
bin/omarchy-refresh-limine
bin/omarchy-update-boot*
bin/omarchy-plymouth-set
bin/omarchy-provision-next-boot
default/plymouth/**
default/libalpm/hooks/**
default/systemd/system/omarchy-boot-*
install/login/**
install/hardware/**/*boot*
# Disk encryption, TPM, secure boot, hibernation, snapshots, factory reset
bin/omarchy-luks-*
bin/omarchy-hibernation-*
bin/omarchy-security-*
bin/omarchy-setup-security-*
bin/omarchy-hw-tpm2
bin/omarchy-system-factory-reset
default/polkit/*tpm*
default/systemd/system/systemd-tpm2-*/**
etc/udev/rules.d/*tpm*
default/snapper/**
etc/systemd/system/snapper-*/**
install/config/snapper.sh
# Updater, package set and pacman configuration
bin/omarchy-update*
bin/omarchy-refresh-pacman
bin/omarchy-channel-set
default/pacman/**
install/omarchy-base.packages
install/omarchy-other.packages
# Migrations run once on every installed machine at update time
migrations/**
# CI: upstream workflows would run inside letsgomaslow with its tokens
.github/**
```

## Upstream sync automation policy

A scheduled workflow (planned in `docs/upstream-catchup-plan.md`, not yet installed) fast-forwards `quattro`, merges it into a sync branch off `maslow` and opens a pull request into `maslow`. It may merge that pull request by itself only when **all** of these hold; otherwise it labels the pull request `needs-owner` and stops:

1. The merge is textually conflict-free.
2. No changed path is maslow-owned or risky in the block above.
3. Every Maslow CI job (`.github/workflows/maslow.yml`) is green on the merge commit.
4. An AI risk review of the diff returns `low`.
5. No upstream workflow file was added or changed (covered by `.github/**` being risky).

`maslow` reaches `main` through a reviewed pull request as before; automation never merges into `main`, `stable` or `quattro`.

## Release policy

The ARM64 UTM image is development-only and must not be redistributed without provenance and license verification. Public binaries require Maslow-controlled signing keys, checksums, package infrastructure, clean-install validation, update validation, and a tested rollback path.
