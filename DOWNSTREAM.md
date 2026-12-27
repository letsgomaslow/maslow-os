# Maslow OS downstream maintenance

Maslow OS is a downstream distribution based on Omarchy. This file is the maintained inventory of intentional downstream changes.

## Branch model

- `upstream/quattro` is the source of upstream truth.
- `origin/quattro` is kept identical to `upstream/quattro` with fast-forward-only updates.
- `origin/maslow` is the downstream integration branch.
- `origin/main` is the public product branch and the repository default.
- Sync upstream by fast-forwarding `quattro`, merge `quattro` into `maslow`, then merge `maslow` into `main` through a reviewed pull request. Never rebase or force-push `maslow` or `main`.
- The mirror, sync branches and sync pull requests are automated by `.github/workflows/upstream-sync.yml`; see [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md). It auto-merges only conflict-free, CI-green batches that touch no `risky`, `owned` or `shared` path below.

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
2. First-party `maslow-dark` and `maslow-light` themes plus deterministic brand artwork.
3. Maslow bootloader, Plymouth, SDDM, session, first-run, menu, About, and generated editor-theme labels.
4. Persistent Reduced Motion toggle and instant theme-background application.
5. Brand, accessibility, compatibility, and generated-asset validation.
6. Downstream package metadata and x86_64 installer wiring in sibling repositories.
7. Factory-reset ESP resolution for UUID, label, partition UUID, and partition label sources.

## Release policy

The ARM64 UTM image is development-only and must not be redistributed without provenance and license verification. Public binaries require Maslow-controlled signing keys, checksums, package infrastructure, clean-install validation, update validation, and a tested rollback path.

## Upstream paths map

The upstream sync automation (`.github/workflows/upstream-sync.yml`, documented in [docs/upstream-sync-automation.md](docs/upstream-sync-automation.md)) reads the fenced `maslow-paths` block below to classify every file an upstream batch touches. Keep it current when Maslow takes ownership of a new area. Each line is `<class> <pattern>`; patterns are repository-relative, `*` matches inside one path segment and `**` matches any number of segments.

Classes, highest precedence first:

- `risky`: boot, kernel, initramfs, bootloader, login manager, package manager, update pipeline, migrations, and CI. A mistake here can leave an installed machine unbootable or unable to update. Never auto-merged.
- `owned`: Maslow-owned product areas. Upstream should never touch these; if it does, a person decides. Never auto-merged. Files Maslow added since the last sync are also treated as `owned` automatically.
- `shared`: upstream files Maslow has deliberately changed (branding, menus, first run, docs). Merges cleanly most of the time but needs a person to check the Maslow change survived. Never auto-merged. Upstream files Maslow has modified since the last sync are also treated as `shared` automatically.
- everything else is `upstream`: Maslow carries it unchanged. A batch that touches only `upstream` files, merges without conflicts and passes CI is eligible for auto-merge.

```maslow-paths
# Boot, kernel, initramfs, bootloader and disk unlock
risky   default/boot/**
risky   default/limine/**
risky   default/initcpio/**
risky   default/plymouth/**
risky   default/snapper/**
risky   etc/limine-entry-tool.d/**
risky   etc/mkinitcpio.conf.d/**
risky   etc/plymouth/**
risky   etc/sddm.conf.d/**
risky   etc/sudoers.d/**
risky   etc/security/**
risky   **/*limine*
risky   **/*mkinitcpio*
risky   **/*initcpio*
risky   **/*kernel*
risky   **/*plymouth*
risky   **/*secure-boot*
risky   **/*luks*
risky   **/*tpm*
risky   **/*snapper*
risky   **/*hibernation*
# Login manager and installer login/boot steps
risky   default/sddm/**
risky   install/login/**
risky   install/post-install/**
# Package manager, update pipeline and migrations
risky   default/libalpm/**
risky   default/pacman/**
risky   **/*pacman*
risky   bin/omarchy-update*
risky   bin/omarchy-migrate*
risky   migrations/**
# CI, workflow and repository policy files
risky   .github/**

# Maslow-owned product areas
owned   DOWNSTREAM.md
owned   NOTICE
owned   maslow-version
owned   hub-interface-version
owned   voice/**
owned   free_ai/**
owned   branding/**
owned   themes/maslow-*/**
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
owned   docs/images/maslow-*
owned   plans/ai-image-acceptance.md
owned   agents/skills/voice-development.md
owned   default/agents/skills/maslow-os/**
owned   bin/maslow
owned   bin/omarchy-setup-ai*
owned   bin/omarchy-install-voice
owned   bin/omarchy-launch-voice
owned   bin/omarchy-setup-voice-browser
owned   bin/omarchy-launch-hub
owned   bin/omarchy-agent-default-set
owned   bin/omarchy-agent-install
owned   bin/omarchy-agent-status
owned   bin/omarchy-agent-trust
owned   bin/omarchy-accessibility-sync
owned   bin/omarchy-branding-product
owned   bin/omarchy-trackpad-*
owned   bin/omarchy-hw-macbookpro10-1*
owned   shell/plugins/maslow-*/**
owned   shell/plugins/panels/trackpad/**
owned   shell/Commons/Contrast.js
owned   default/hypr/toggles/reduced-motion.lua
owned   default/hypr/trackpad-settings.lua
owned   default/systemd/user/maslow-*
owned   default/udev/macbookpro10-1*
owned   install/hardware/apple/fix-macbookpro10-1-pstate.sh
owned   install/user/accessibility.sh
owned   install/user/maslow-*
owned   install/user/first-run/maslow-*
owned   install/provisioning/maslow-*
owned   test/maslow-*
owned   test/shell.d/maslow-*
owned   test/acceptance.d/preinstalled-ai-test.sh

# Upstream files carrying deliberate Maslow changes
shared  README.md
shared  AGENTS.md
shared  CLAUDE.md
shared  LICENSE
shared  install/user/first-run/**
shared  default/omarchy/omarchy-menu.jsonc
shared  default/hypr/bindings/**
shared  default/chromium/**
shared  default/fonts/omarchy/**
shared  shell/shell.qml
shared  shell/Commons/**
shared  shell/plugins/menu/**
shared  shell/plugins/bar/**
shared  shell/plugins/panels/**
```
