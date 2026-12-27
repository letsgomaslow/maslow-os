# Start Here: Active Maslow Hub and Voice Work

- For the October 18 MacBook continuation, read [native development handoff](docs/handoffs/2026-10-18-macbook-native-development.md), [MacBook source setup](docs/macbook-development.md), and the candidate source manifest on runtime main. The user reports successful installation with unspecified remaining issues; do not invent native passes or symptoms. Main documentation and experimental candidate code have different purposes. Claude reads the same rules through root `CLAUDE.md`; preserve its `@AGENTS.md` import.
- Read [the repository map and Lenovo development setup](docs/lenovo-development.md) before locating dependent repos. Voice is owned by this repo at `voice/`; Hub, Connect, packages, ISO and public releases have separate repositories. Keep source clones outside installed runtime paths and inspect the shipped Voice baseline separately from unpublished integration.
- Read [development status, backlog, and lessons](docs/maslow-development.md), then its dated evidence handoffs before implementation. This is the single current progress index; do not infer completion from chat summaries.
- Run `git status --short --branch`, `git log -5 --oneline`, and `git worktree list` before editing. Rediscover active worktrees from Git and the development index; historical feature-branch names are not checkout instructions. Hub source has its own repository. Runtime and Hub product branches are `main`; packages and ISO use `maslow`. Installed acceptance, source integration and publication are separate facts.
- Preserve the accepted [Hub 2 baseline](docs/hub-2-baseline.md): prototype-aligned six-section UI, official MASLOW | AI-OS logo and Manrope. Do not restore the rejected old-Hub presentation or change the standalone Voice UI/audio, provider/security boundaries, Connect gates or paused Craft scope while maintaining Hub. Read the baseline for exact tested revisions and proof limits.
- At session close, update the index and relevant handoff with commits, exact artifact evidence, tests/failures/skips, remaining gates, and one next action. Never store secrets, raw private logs, or ISO files in Git. Commit only scoped files; do not merge or publish without authorization.
- Use at most two independent workers with disjoint ownership when useful. Route bounded inventory/docs to Luna, ordinary implementation to Terra, updater/migrations to Sol, and security/final integration review to Astra when those models are available and authorized. Report only routing actually used. Prefer compact cursor-based status; avoid full transcript reads and unchanged polling commentary.
- Fast visual work uses Docker + headless Weston + real Quickshell/software rendering and inspected PNGs. Installed-system proof uses headless QEMU/TCG with CIDATA, SSH, and QMP screenshots/OCR; Lenovo remains the prior hardware acceptance target; the user-reported 2012 Retina MacBook installation is a separate native development target. USB is the installation medium. No UTM. Reuse installed overlays; rebuild media only for baseline/install changes or release checkpoints.
- For documentation-only changes, check links, referenced revisions, staged scope, and `git diff --check`; do not rerun unchanged builds or acceptance suites.

# Task Guides

Deeper instructions for specific kinds of work live in `agents/skills/`. Read the
matching guide before starting:

- [`agents/skills/command-metadata.md`](agents/skills/command-metadata.md) - adding or changing commands in `bin/`
- [`agents/skills/install-scripts.md`](agents/skills/install-scripts.md) - working under `install/` or on system/user setup commands
- [`agents/skills/mise-tools.md`](agents/skills/mise-tools.md) - adding a tool to Omarchy, and what Omarchy still uses mise for
- [`agents/skills/shell-dev.md`](agents/skills/shell-dev.md) - editing the Quickshell desktop under `shell/`
- [`agents/skills/icon-font.md`](agents/skills/icon-font.md) - adding branded glyphs to `default/fonts/omarchy/omarchy.ttf`
- [`agents/skills/acceptance-tests.md`](agents/skills/acceptance-tests.md) - writing or running graphical acceptance tests under `test/acceptance.d/`
- [`agents/skills/oligarchy-tests.md`](agents/skills/oligarchy-tests.md) - full omarchy tests that run in qemu to validate behavior
- [`agents/skills/motion.md`](agents/skills/motion.md) - adding or changing any animation or transition in `shell/`
- [`agents/skills/visual-verification.md`](agents/skills/visual-verification.md) - verifying any change with a visual effect in the running UI
- [`agents/skills/migrations.md`](agents/skills/migrations.md) - creating or changing migrations under `migrations/`
- [`agents/skills/voice-development.md`](agents/skills/voice-development.md) - Voice providers, task handoff, dependencies, audio/UI acceptance and credentialed test closeout
- [`agents/skills/audio-tuning.md`](agents/skills/audio-tuning.md) - authoring, measuring, and verifying laptop speaker tunings under `default/audio/tunings/`
- [`agents/skills/snapdragon-power-tuning.md`](agents/skills/snapdragon-power-tuning.md) - tuning active/idle power and deep sleep (`s2idle` / `deep`) on Qualcomm Snapdragon laptops

# Repository Topology

Maslow AI-OS has three coordinated OS repositories plus independently packaged Hub source. They are related stages of one product pipeline, not interchangeable copies:

- `letsgomaslow/maslow-os` (this repository) owns the installed runtime, desktop, commands, themes, product metadata, migrations, and end-user documentation. Its public product branch and default branch is `main`.
- `letsgomaslow/maslow-os-pkgs` owns Arch `PKGBUILD` recipes, package metadata, dependencies, file ownership, and package publication infrastructure. Its downstream product branch is `maslow`.
- `letsgomaslow/maslow-os-iso` owns the bootable x86_64 installer, live environment, installation orchestrator, offline package mirror assembly, and VM acceptance harness. Its downstream product branch is `maslow`.
- `letsgomaslow/maslow-hub` owns Hub UI, onboarding presentation, catalog, and bounded update/helper interfaces. Its source branch is `main`; recipes remain in `maslow-os-pkgs`. Maslow Connect remains separate.

The build flow is `maslow-os source` -> `maslow-os-pkgs package recipes` -> `maslow-os-iso installation media`. The ISO repository consumes explicit checkouts of both preceding repositories for local-source builds; it does not replace either one.

## Change Routing

- Put installed desktop behavior, visible runtime branding, commands, defaults, migrations, and user documentation in `maslow-os`.
- Put package dependencies, package metadata, package file ownership, install hooks, and repository publication behavior in `maslow-os-pkgs`.
- Put boot-menu behavior, live-ISO packages, installer screens, disk orchestration, offline-mirror assembly, and ISO/VM harness behavior in `maslow-os-iso`.
- When a feature crosses boundaries, use separate coordinated commits and pull requests in every affected repository. Do not copy runtime source into the ISO repository or installer logic into the package repository.

## Cross-Repository Release Rules

- `maslow-os` is a fork of the public `omacom/omarchy` project, present as the `upstream` git remote. **Never push a branch, open a pull request, or otherwise submit changes to `omacom/omarchy` or any other upstream Omarchy repository.** Maslow AI-OS has replaced Omarchy's branding, identity, and product surface entirely (see `branding/README.md` and the Hub/Voice product work); anything submitted upstream is wrong by construction and will fail review there. All work stays within the four `letsgomaslow/*` repositories. `gh pr create` defaults to a fork's upstream parent when both remotes exist — always pass `--repo letsgomaslow/<repo>` explicitly, and check the returned URL's owner before treating a PR as correctly opened.
- Never infer that the three repositories use the same default branch. Inspect each downstream remote before branching, opening a pull request, or merging.
- Package recipes that fetch the released Maslow OS source must track `letsgomaslow/maslow-os` branch `main`. A local-source ISO build may use explicit feature-branch checkouts for pre-merge testing, but release evidence must record the exact commit from every checkout.
- Validate coordinated work in dependency order: runtime source first, package recipes second, ISO assembly and end-to-end installation last.
- Before declaring a release candidate, confirm all three working trees are clean, record their exact commits, run each repository's focused tests, and build the ISO from those exact local checkouts.
- Preserve Omarchy-compatible package names, commands, paths, service identifiers, plugin contracts, and update sequencing across repository boundaries.
- Do not publish or describe a stable Maslow package channel until Maslow-owned signing, repository publication, update, and rollback infrastructure is operational and explicitly approved.

# Native acceptance and preview guardrails

- Read the current handoffs linked from `docs/maslow-development.md`; the September 5 verified-USB handoff is historical evidence for an older candidate. Preserve each artifact's exact inputs/hash; later documentation commits do not change tested bytes.
- Separate source-test, build/artifact, USB readback, tester-reported native, and directly observed visual evidence. A general "everything works" report is not an itemized AI, recovery, performance, or post-update test log.
- Test fresh app installation before the first `omarchy update`. A manual database repair or update on an existing installation cannot substitute for that gate. Never use standalone `pacman -Sy` to conceal a fresh-install failure.
- Preserve the temporary Maslow runtime package hold and supported `omarchy update` path. Do not bypass the hold, switch channels, or claim a stable signed Maslow channel without separate approval and reviewed packages.
- Keep bundled `omadock` and `tyrsolution.app-launcher` IDs, upstream credits, themes, Git metadata, and update compatibility. Preserve Super+A and existing shortcuts; keep approved Maslow display branding separate from upstream identity.
- Keep Codex, Claude Code, and Hermes installation, configuration, readiness, provider sign-in, and elevated permission consent distinct. Do not treat a preinstalled binary or prototype UI as successful onboarding. Dictation and extra plugin scope remain deferred.
- Treat the Lenovo and separately reported MacBook installation as native acceptance/development targets, not hand-configured product forks. Fix confirmed defects in the owning source repository; do not rebuild this verified ISO solely for the recorded output-ownership cleanup defect.
- Voice drives agents only through its private tmux server and documented boundaries in [`voice/docs/execution.md`](voice/docs/execution.md): never type into a shell, never send "always"/"session" approvals, keep the spoken-answer guard, leave Codex MCP tool dialogs to the window, and keep web jobs in their isolated pre-approved browser profile. Confirm agent delivery and results from the screen or journal, not from keystrokes or log wording.
- Leave unrelated `concepts/` work out of candidate commits unless explicitly scoped and reviewed. Source pushes do not authorize publishing ISOs, packages, credentials, or local build logs.

# Documentation Layout

Three documentation trees, split by genre and audience:

- `agents/skills/` - task procedure ("do this when doing X"), for anyone working on the codebase
- `docs/` - reference on how the system is shaped (file layout, update pipeline, theming, shell architecture), for anyone working on the codebase; skills link here for depth
- `manual/` - end-user documentation for using Omarchy, published; never codebase internals

# Style

- In markdown documents (`plans/`, `docs/`, `manual/`), write full lines — no hard wrapping at 80 columns; break only at structural boundaries like headings and list items
- Two spaces for indentation, no tabs
- Use bash 5 conditionals: use `[[ ]]` for string/file tests and `(( ))` for numeric tests
- In `[[ ]]`, don't quote variables, but do quote string literals when comparing values (e.g., `[[ $branch == "dev" ]]`)
- Prefer `(( ))` over numeric operators inside `[[ ]]` (e.g., `(( count < 50 ))`, not `[[ $count -lt 50 ]]`)
- Prefer a full `if`/`else` conditional for simple two-path control flow; don't rely on `exec` or `exit` in one branch to make following statements unreachable
- For strings/paths with spaces, quote them instead of escaping spaces with `\ ` (e.g., `"$APP_DIR/Disk Usage.desktop"`, not `$APP_DIR/Disk\ Usage.desktop`)
- Shebangs must use `#!/bin/bash` consistently (never `#!/usr/bin/env bash`). A security-sensitive entrypoint may use the exact `#!/bin/bash -p` form only when it must suppress `BASH_ENV` and exported-function startup injection before its first command; that exception must be explained at the boundary and covered by a regression that rejects an ordinary Bash launch with a decoy `-p` argument.
- Scripts under `install/` and `migrations/` may be sourced and intentionally omit shebangs

# Command Naming

All commands start with `omarchy-`. Prefixes indicate purpose.

The authoritative list of user-facing command groups lives in `bin/omarchy` in `GROUP_DESCRIPTIONS`. Keep `GROUP_DESCRIPTIONS` updated when adding a new command prefix users are meant to browse to.

A group whose commands are all `# omarchy:hidden=true` gets no entry. That table drives the top-level group listing on its own, so an entry there advertises the group even when every command in it is hidden. `apply-` and `provision-` are deliberately absent for that reason; both still route, and `omarchy <group>` still prints a group header without one.

Common prefixes include:

- `cmd-` - check if commands exist, misc utility commands
- `capture-` - screenshots, screen recordings, and other capture tools
- `pkg-` - package management helpers
- `hw-` - hardware detection (return exit codes for use in conditionals)
- `refresh-` - copy default config to user's `~/.config/`
- `restart-` - restart a component
- `launch-` - open applications
- `install-` - install optional software
- `setup-` - interactive setup wizards
- `toggle-` - toggle features on/off
- `theme-` - theme management
- `update-` - update components

Do not maintain a second exhaustive prefix list here. Consult
`GROUP_DESCRIPTIONS` when selecting or checking a command group so this
guidance does not drift from the router.

# Runtime Environment

- `$OMARCHY_PATH` is set by the environment bootstrap loaded by `omarchy-system-session` and is always available to Omarchy runtime code.
- Commands in `bin/` and Quickshell QML should rely on `$OMARCHY_PATH` / `Quickshell.env("OMARCHY_PATH")`; do not derive fallback paths from `HOME`, `Quickshell.shellDir`, or re-export/default `OMARCHY_PATH` manually.

# Platforms

Omarchy runs on x86 and aarch64 (ARM). A platform name is the CPU architecture, then a hardware family only when that family needs handling of its own:

- `x86` - every x86_64 machine
- `aarch64` - every ARM machine without a family of its own (Raspberry Pis and ARM VMs today)
- `aarch64-apple` - Apple Silicon Macs
- `aarch64-qualcomm` - Snapdragon laptops
- `aarch64-n1x` - NVIDIA N1x laptops
- `aarch64-gb10` - NVIDIA GB10 desktops (DGX Spark, ASUS Ascent GX10)

A new family is named `aarch64-<family>` (e.g. `aarch64-qualcomm`, `aarch64-n1x`) and is added only once it needs code of its own, so `aarch64*` always means ARM. `omarchy-hw-platform` prints the most specific name. Use these exact names wherever a platform is named: package lists, pacman template directories, image manifests, dispatch registration, tests and docs. Never introduce `generic`, `arm64`, `apple-silicon` or other spellings; the old `apple-silicon`, `generic-aarch64` and `generic` are read only for compatibility with older image builders.

Ask a helper; don't read `uname -m` or the device tree in feature code:

- `omarchy-hw-x86` / `omarchy-hw-aarch64` - the CPU architecture. Use them for binary and ABI availability: a package with no aarch64 build, an x86 guest VM, multilib.
- `omarchy-hw-aarch64-apple`, `omarchy-hw-aarch64-qualcomm`, `omarchy-hw-aarch64-n1x`, `omarchy-hw-aarch64-gb10` (one per family) - built on `omarchy-hw-platform`, image-build aware. Use them for hardware behaviour that the whole family shares; a single model's quirks stay behind `omarchy-hw-match` on its DMI name, or behind `omarchy-hw-match-device-tree` on its device-tree compatible string where models share a DMI name. `omarchy-hw-apple-silicon` and `omarchy-hw-n1x` are hidden aliases kept for the omarchy-mac packages and older N1x images; don't use them in new code.

Where platform code lives:

- Packages: `install/omarchy-base.packages` for everyone, `install/omarchy-aarch64.packages` for every ARM machine, `install/omarchy-<platform>.packages` for one family, and base packages with no aarch64 build in `install/omarchy-x86_64-only.packages`. `omarchy-pkg-defaults` composes them. Optional and hardware-specific packages for the ISO offline mirror go in `install/omarchy-other.packages` (or `install/omarchy-other-aarch64.packages` for packages built for aarch64 only, so x86_64 ISO builds never try to resolve them).
- Pacman templates: `default/pacman/` for x86, `default/pacman/<platform>/` for each ARM platform.
- Hardware setup: `install/hardware/<vendor-or-family>/`, gated by a predicate. `install/hardware/apple/` holds Intel Mac quirks; Apple Silicon's own setup ships in the omarchy-mac packages.
- Boot chains Omarchy can't drive generically: a platform package behind `omarchy-lifecycle-dispatch` ([`docs/lifecycle-dispatch.md`](docs/lifecycle-dispatch.md)). Platforms that boot Limine with UKIs like x86 keep the generic path. x86 machines can move to systemd-boot ([`docs/boot.md`](docs/boot.md)): change the kernel command line with `omarchy-boot-cmdline` and rebuild with `omarchy-boot-rebuild`, never with Limine tools directly, so both loaders stay current.

The experience should be the same on every platform. When a package or feature is missing or broken on one, the default is to get it fixed upstream (an aarch64 build, a bug report, a patch to the maintainer) and leave the gap visible meanwhile, not to paper over it. When asked for a platform workaround, say so and propose the upstream fix first. Hiding a menu entry or skipping a package is fine only for things that can't exist there (an x86 guest VM, an x86-only proprietary binary). Alternative packages and platform-only replacements are a last resort, used only when upstream can't or won't fix it, with the reason written next to the code.

# Privileged Commands

- Follow the "Privilege Escalation" section of `default/agents/skills/omarchy/SKILL.md`. It draws the
  `sudo`/`pkexec` line by whether the caller has a terminal to enter a password in, and the repo's
  own scripts follow it.

# Git

- Commits should be atomic: include only one coherent change or fix, and do not mix unrelated work.
- Commit messages should be succinct and describe the change being made.

# Helper Commands

Use these instead of raw shell commands:

- `omarchy-cmd-missing` / `omarchy-cmd-present` - check for commands
- `omarchy-pkg-missing` / `omarchy-pkg-present` - check for packages (don't use these if you can just use `omarchy-pkg-add`/`omarchy-pkg-drop`)
- `omarchy-pkg-add` - install packages from the configured pacman repos, Omarchy's included; use `omarchy-pkg-aur-add` for AUR packages
- `omarchy-pkg-drop` - remove packages; use this instead of raw `pacman -R*`
- `omarchy-notification-send` - send desktop notifications; do not call `notify-send` directly
- `omarchy-hw-asus-rog` - detect ASUS ROG hardware (and similar `hw-*` commands)

Commands installed by Omarchy's default package set are runtime invariants. Invoke them directly; do not add defensive `omarchy-cmd-present` / `omarchy-cmd-missing` checks around them. Use command-presence helpers only for genuinely optional dependencies or code that can run before the default package set is installed.

Exceptions are allowed for migration and package-helper scripts where the helper may not be available yet, where the helper itself is being implemented, or where direct package-manager behavior is required.

# Background Work

- Long-running code (the shell, daemons, watchers) reacts to events instead of polling with a timer. Polling is the last resort, for state with no change signal; [`agents/skills/shell-dev.md`](agents/skills/shell-dev.md) lists the event sources and the push-refresh pattern.
- `test/shell.d/shell-idle-spawn-test.sh` fails when an idle shell starts any process, and other tests hold the router, menu guards and theme switch to budgets; see "Performance guards" in [`docs/testing.md`](docs/testing.md).

# Menu

- The menu definition lives in `default/omarchy/omarchy-menu.jsonc`;
  [`docs/menu.md`](docs/menu.md) covers the schema, guards, and providers.
- Do not add `aliases` to new menu entries. Aliases are reserved for
  established alternate names users already type, kept for compatibility.

# Keybindings

- Default hotkeys follow the planes in [`manual/10-hotkeys.md`](manual/10-hotkeys.md#how-hotkeys-are-laid-out). Pick the plane from what the binding does, never move an existing binding to make room for a new one, and use `Alt` only for a variant of the same binding without it. Hold new and changed bindings in review to the same rules.

# Config Structure

- `config/` - default configs copied to `~/.config/`
- `default/themed/*.tpl` - templates with `{{ variable }}` placeholders for theme colors
- `themes/*/colors.toml` - theme color definitions (accent, background, foreground, red/green/yellow/blue/magenta/cyan and bright_* variants)

# Packaging & System Paths

Files added under `default/` are only copied recursively to `/usr/share/omarchy/default/` as passive templates. Package-owned live system files that apply to every machine — such as systemd units, timers, drop-ins, and unconditional `system-sleep` hooks (`default/systemd/{user,system,system-sleep}/`), initcpio hooks (`default/initcpio/`), and libalpm hooks (`default/libalpm/hooks/`) — are installed explicitly by filename in `omacom/omarchy-pkgs`. Updating [`docs/file-layout.md`](docs/file-layout.md) alone does not install them.

- Whenever a change adds, renames, or removes a package-owned file under `default/` that must land under `/usr/lib/`, `/usr/share/`, or `/etc/` on every installed system, open a companion PR in `omacom/omarchy-pkgs` updating the matching stable and `-dev` PKGBUILDs (`omarchy-settings` + `omarchy-settings-dev` for settings-owned units, sleep/initcpio hooks, and settings libalpm hooks; `omarchy` + `omarchy-dev` for runtime libalpm hooks), bumping `pkgrel` on each (plus `tests/fixtures/settings-source-files` and `tests/settings-runtime-profile.sh` when updating `omarchy-settings`), and link it from the `omarchy` PR.
- Leave hardware-conditional and feature-gated hooks (such as `force-igpu`, `fprintd-resume`, or `keyboard-backlight`, installed on demand by their setup commands) out of `omarchy-settings` so they are not installed globally.
- Directory/glob trees (`bin/omarchy-*`, `config/**`, `default/polkit/*.policy`, and package-owned drop-ins under `etc/**`) are picked up automatically. Upstream-owned paths under `etc/` (such as `etc/security/faillock.conf` or `etc/nsswitch.conf`) are an exception: `omarchy-settings` stages them separately under `/usr/share/omarchy/etc-overrides/` and copies them in its `.install` scriptlet, so new overrides require explicit updates there too. Do not assume a feature is wired up until any required `omarchy-pkgs` PR is also open and tested; see [`docs/file-layout.md`](docs/file-layout.md) for the full repo-to-package map.

# Tests

Run focused automated tests for the area you changed;
[`docs/testing.md`](docs/testing.md) covers how the suites are shaped. Current
test entry points:

- `./test/all` - aggregate runner for CLI and shell tests; it intentionally does not run graphical acceptance tests
- `./test/cli` - CLI routing, command metadata, theme helpers, and safe dispatch coverage
- `./test/shell` - all Omarchy shell tests under `test/shell.d/`

Tests must never open windows on, or take focus from, the desktop someone is using. On a desktop session, everything that needs a compositor runs in a hidden nested Hyprland:

- `./test/all`, `./test/shell` and a test file run directly all do this by themselves.
- Run anything else that opens windows, such as a one-off `quickshell -p` or a command you are trying out, with `./test/headless <command>`.
- Never set `OMARCHY_TEST_USE_LIVE_COMPOSITOR=1` outside a disposable VM. If the nested Hyprland does not start, report that instead of running on the live desktop.

How to run them without wasting runs:

- Run the files for what you changed directly: `bash test/shell.d/<area>-test.sh`. A change inside one plugin or command runs that area's files (and `i18n-test.sh` when catalog strings changed), not `./test/shell`.
- Run `./test/shell` or `./test/all` only when the change reaches shared code (`shell/Commons/`, `base-test.sh`, the runners, a widely used `bin/` helper), and then once, at the end.
- Always write the whole output to a log file and read it from there: `bash test/shell.d/<area>-test.sh >/tmp/<area>.log 2>&1`. Never pipe a test run straight through `grep`, `head` or `tail`: what they drop is gone, and getting it back costs a whole run. `./test/shell` keeps every file's log and prints the directory at the end; read a failure from its log.
- Run a test again only after changing something it covers. Never rerun to see output, to confirm a pass, or in the hope that a failure goes away.
- For a failure in a file you did not touch, run that one file once on the base branch (in a worktree, or with `git stash`). If it fails there too, it was already broken: report it and leave it out of this change.
- Compositor tests share the machine's CPU, GPU and session bus with the desktop, so a busy one can fail a timing budget or `shell-idle-spawn-test.sh`. One that fails in a full run and passes alone is session noise: say so; do not loop on it.

When to add a test. A test earns its place only by catching a regression nothing else would; every one costs a maintainer to read and everyone a slower suite. Before writing one, name the breakage it would catch. If the answer is "someone edits the line I just added", don't write it.

- No test for a small declarative change: a menu row, a config value, a package-list entry, a string, a rename. Those need no test of their own, and certainly not a new file.
- Don't restate the implementation: grepping the source or config for the string you just added, asserting a value equals itself, or re-reading the file you edited to confirm the edit is there.
- A test must fail without your change. Revert the fix, or reason it through, and check that the test goes red for the reason the change exists. One that stays green guards nothing.
- Don't test your own stub. If a fake binary or fixture the test writes provides the behaviour under test, nothing real is tested.
- No change-detectors: snapshots of large output, file lists, or exact counts that break whenever someone adds an unrelated entry.
- Never hardcode translated strings from `default/i18n/` in tests; read expected localized text from the catalog so automated translation syncs never break CI.
- Extend the area's existing test file (`git grep` the command or function under `test/`) rather than adding a new `*-test.sh`, and follow its style.
- Keep tests in proportion to the change. A few lines of change rarely justify more than a few lines of test, and usually none.
- No test for a migration. It runs once and is frozen once it ships; test logic it needs by moving that logic into a `bin/` command.
- Do test real logic: parsing, routing, a guard on hardware without the feature, the edge case a fix handles. A bug fix with logic in it gets the one test that fails on the base branch and passes with the fix.

New Omarchy shell tests should live in `test/shell.d/*-test.sh` so `./test/shell` picks them up automatically. Source `test/shell.d/base-test.sh` for shared root-path discovery, assertions, and Node test helpers.

The graphical acceptance suite runs in a disposable VM, not in the active
development session; see [`agents/skills/acceptance-tests.md`](agents/skills/acceptance-tests.md).

Visual changes must be verified in the running UI in addition to automated
tests; follow [`agents/skills/visual-verification.md`](agents/skills/visual-verification.md).

# Refresh Pattern

To copy a default config to user config with automatic backup:

```bash
omarchy-refresh-config hypr/hyprland.lua
```

This copies `$OMARCHY_PATH/config/hypr/hyprland.lua` to `~/.config/hypr/hyprland.lua`. The argument must be a plain relative path: an absolute path or any `..` segment is rejected before anything is copied. That check is lexical, so a symlink under `~/.config` is still followed and its target rewritten — which is what keeps symlink-managed dotfiles working.
