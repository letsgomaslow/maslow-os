# Upstream Omarchy catch-up plan

Status: plan only, written 2026-12-26. Nothing has been merged. This file covers the one-off catch-up from the September 1 fork point and the weekly sync that follows it. Path classes come from the machine-readable `downstream-paths` block in [`DOWNSTREAM.md`](../DOWNSTREAM.md).

## Where we are

| Fact | Value |
|---|---|
| Fork point (merge-base of `origin/main` and `upstream/quattro`) | `7eca64e26`, 2026-09-01, Omarchy PR #8859 |
| `origin/main` | `f33617952` (PR #29), 467 commits past the fork point, 440 of them non-merge Maslow commits |
| `upstream/quattro` at planning time | `f0e89dbf1`, 2026-12-27 |
| Backlog | 3,475 upstream commits in 2,397 first-parent merges (about 140 upstream PRs a week) |
| `origin/quattro` | still at the fork point, 3,475 behind `upstream/quattro` |
| `origin/maslow` | 0 commits not in `main`, 452 behind `main` (`main` became the product branch in `44f66db5b`) |
| Direct merge of all of `upstream/quattro` into `main` | 148 conflicted paths (`git merge-tree`) |
| Upstream files changed since the fork | 6,470 (mostly translations: `default/i18n/` and `manual/<lang>/`) |
| Paths changed on both sides | 179 |
| Upstream migrations added since the fork | 387, plus 15 existing ones edited |

An earlier isolated evaluation (`origin/codex/omarchy-quattro-20261017`, merge `68cada27f`, correction `ace9571a8`, handoff [`docs/handoffs/2026-10-17-quattro-candidate.md`](handoffs/2026-10-17-quattro-candidate.md)) merged upstream up to `cce8b1c97` and resolved 65 conflicts. It was never merged into `main`, but its resolutions are the best reference for batches 1 to 3, so `cce8b1c97` is a batch boundary.

Upstream also publishes releases from release branches that leave `quattro` (`v4.5.0` branched at backlog commit 1,004, `v4.6.x` at 2,461; `v4.6.3` carries 196 fix commits of its own). This plan follows the owner's decision to track `quattro`; release tags are only used as boundaries.

## How the batches were cut

1. Walk `git rev-list --first-parent --reverse 7eca64e26..upstream/quattro`. Each batch ends on a first-parent commit, so every batch boundary is a state upstream itself had, and each batch is one `git merge` of that commit.
2. Hard cuts at `cce8b1c97` (prior candidate pin), `v4.5.0-rc1` (`03ff1eff3`) and `v4.6.0-rc1` (`745271ccd`). Between hard cuts, split evenly into batches of about 250 commits. Result: 15 batches of 159 to 250 commits.
3. For each batch: count commits and first-parent merges, list `git diff --name-only <start> <end>`, classify each path with the `downstream-paths` block (first match wins; risky is a separate flag), intersect with the paths Maslow changed since the fork (`git diff --name-only 7eca64e26 origin/main`), and run `git merge-tree --write-tree --name-only origin/main <end>` for the cumulative conflict count if `main` were merged straight to that point.

"Direct-merge conflicts" is cumulative: it is what merging `main` straight to the batch end would conflict on. The `+new` part is the number of conflicting paths that batch adds. The real count per batch PR will be lower once earlier batches are resolved, and higher where an earlier resolution is touched again.

## Batch table

| # | Upstream range | Dates | Commits | PRs | Files: maslow-owned / shared / upstream | Risky: boot-chain / migrations | Paths changed on both sides | Direct-merge conflicts (cumulative, +new) | Risk |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `7eca64e26..c737c4975` | 2026-09-02 – 2026-09-23 | 233 | 97 | 16 / 50 / 263 | 18 / 24 | 62 | 25 (+25) | **high** |
| 2 | `c737c4975..402128b6a` | 2026-09-23 – 2026-10-07 | 232 | 96 | 10 / 55 / 345 | 14 / 24 | 61 | 36 (+11) | **medium** |
| 3 | `402128b6a..cce8b1c97` (prior pin) | 2026-10-07 – 2026-10-17 | 232 | 193 | 18 / 88 / 3590 | 41 / 54 | 101 | 69 (+33) | **high** |
| 4 | `cce8b1c97..03ff1eff3` (v4.5.0-rc1) | 2026-10-17 – 2026-10-20 | 159 | 42 | 5 / 22 / 154 | 6 / 14 | 26 | 69 (+0) | **medium** |
| 5 | `03ff1eff3..ede3567fa` | 2026-10-20 – 2026-10-30 | 250 | 200 | 20 / 64 / 2218 | 26 / 13 | 79 | 85 (+16) | **high** |
| 6 | `ede3567fa..831efec5d` | 2026-10-30 – 2026-11-10 | 250 | 217 | 13 / 46 / 1286 | 26 / 32 | 58 | 91 (+6) | **medium** |
| 7 | `831efec5d..8cb0ead65` | 2026-11-10 – 2026-11-16 | 249 | 175 | 9 / 57 / 1470 | 13 / 37 | 53 | 99 (+8) | **medium** |
| 8 | `8cb0ead65..d432d4897` | 2026-11-16 – 2026-11-22 | 250 | 194 | 16 / 79 / 2618 | 30 / 45 | 84 | 110 (+11) | **high** |
| 9 | `d432d4897..745271ccd` (v4.6.0-rc1) | 2026-11-22 – 2026-11-27 | 249 | 232 | 16 / 51 / 1563 | 43 / 38 | 63 | 119 (+9) | **high** |
| 10 | `745271ccd..687475eb0` | 2026-11-27 – 2026-11-30 | 229 | 218 | 29 / 50 / 1549 | 65 / 41 | 72 | 134 (+15) | **high** |
| 11 | `687475eb0..aad0bdf31` | 2026-11-30 – 2026-12-04 | 228 | 228 | 10 / 36 / 1244 | 51 / 57 | 42 | 135 (+1) | **high** |
| 12 | `aad0bdf31..6a6f6a0a4` | 2026-12-04 – 2026-12-14 | 248 | 159 | 12 / 124 / 5556 | 55 / 37 | 80 | 151 (+16) | **high** |
| 13 | `6a6f6a0a4..b67e36d6a` | 2026-12-14 – 2026-12-17 | 211 | 99 | 6 / 20 / 479 | 16 / 9 | 24 | 151 (+0) | **medium** |
| 14 | `b67e36d6a..f51fcf444` | 2026-12-17 – 2026-12-23 | 227 | 102 | 7 / 29 / 776 | 10 / 17 | 27 | 151 (+0) | **medium** |
| 15 | `f51fcf444..f0e89dbf1` | 2026-12-24 – 2026-12-27 | 228 | 145 | 5 / 50 / 1827 | 14 / 8 | 33 | 148 (-3) | **medium** |

Totals: 3,475 commits, 2,397 first-parent merges. Batch 15 ends at the planning-time tip; whatever upstream adds before batch 15 is merged goes into the first weekly sync, not into a 16th batch.

Risk rubric: **high** means the batch changes the boot chain, login or session architecture on installed machines (bootloader, kernel, initramfs, display manager, user session), runs a migration that does, or rewrites a Maslow-owned surface such as onboarding or the updater. **medium** means it touches Maslow-owned updater, package or onboarding files, or adds conflicts, without an architecture change. No batch is low: every one of them touches the updater, the package lists or migrations.

## What is in each batch, and why it got its label

1. **high.** Migration `1789325478` makes `linux-omarchy` the default kernel and the first Limine entry on every existing install, which changes boot-entry order. It also brings updater, keyring and pacman-channel changes (`omarchy-update*`, `omarchy-refresh-pacman`, `omarchy-channel-set`, all Maslow-owned because of the runtime package hold), changes the package lists, and is the first contact with conflicts (25 real ones; this count is exact because no earlier batch exists).
2. **medium.** Update inhibitor identity (#9467), the Elsewhen move (#13429), and a no-animations mode that is on by default in VMs (#13550). That mode overlaps Maslow's Reduced Motion toggle, so keep one switch and record which one. Also first-run and provisioning edits (`omarchy-provision-*`, Maslow-owned).
3. **high.** Omarchy in 50 languages (#15326, about 3,500 translation files with visible "Omarchy" strings), omarchy-mac convergence (#14431, which touches the MacBook target), NVIDIA N1x support with boot migrations, the restructured pacman channels (`default/pacman/pacman-{edge,rc,stable}.conf`, which must agree with the Maslow channel and hold), a Qt 6.12 palette change, and #9639 background intros at boot. #9639 widens use of the `owe` background-intro video path, which hangs the 2012 MacBook's GPU (see `docs/maslow-development.md`). It is also the first batch carrying upstream workflows (`i18n-check`, `i18n-sync`) and `default/limine/limine.conf` edits. Start from the resolutions in merge `68cada27f`.
4. **medium.** A small batch ending at v4.5.0-rc1: `mkinitcpio` vconsole, factory-reset Limine hash tests (factory reset is Maslow-owned), and `omarchy-refresh-pacman`. It adds no new conflicts, so it is a good first checkpoint into `main`.
5. **high.** Every coding agent and provider in the agents panel and default agent (#14040), which collides with Maslow's AI onboarding (`omarchy-setup-ai*`, `omarchy-agent-*`, the `maslow-ai-setup` plugin). First-run `welcome`, `wifi` and `setup-agent` are Maslow-owned. Upstream deletes and merges whole test files (#16302, #16334, #16337), so Maslow-patched tests may come back as modify/delete conflicts. Also `mkinitcpio` hook changes, `omarchy-kernel`, and the `test.yml` workflow.
6. **medium.** Encrypted hibernation, sshd and security functions, hardware-specific boot fixes (ASUS and Qualcomm; gated by hardware checks, so verify the gates), and `omarchy_compression` in `mkinitcpio`.
7. **medium.** App icons become an icon set chosen apart from the theme (#18879), Yaru icons are dropped (#18461), and Chrome becomes the default browser (#18240). Check `themes/maslow-*/icons.theme` and the browser policy Maslow patched. Also an update lock and a new pacman key.
8. **high.** Updater overhaul (`omarchy-update-lock`, `-requires-free-space`, `-analyze-logs`, `-pkg-prune`, `-mise`, `-restart`) on top of Maslow's hold and download retry. One launcher per agent harness (#19245) and an agents panel rework (#19693), which overlap Maslow onboarding again. Region-picked launchers and themes (#19657), which may override Maslow's default theme. The manual refresh (#19465) collides with the Maslow-rebranded manual.
9. **high.** Systemd-boot as a boot backend with snapshot boot and restore (#19667, `default/boot/**`, `omarchy-boot-*`, new pacman hooks that rebuild the initramfs). Coding agents installed as packages instead of mise tools (#19917), which changes what `omarchy-setup-ai-tool` installs. Theme backgrounds move to the `omarchy-themes-backgrounds` package (#20097), so the Maslow themes and `maslow-os-pkgs` must follow. Ends at v4.6.0-rc1.
10. **high, the riskiest batch.** #20404 replaces Plymouth with the Omarchy boot splash and SDDM with greetd. Migration `1795834060` switches every installed machine's display manager and rebuilds the initramfs on update. Maslow's branded Plymouth and SDDM themes (29 Maslow-owned files in this batch) stop being used, so Maslow branding has to move to `default/splash/` and the greetd greeter. New packages (`sway`, `seatd`, `wlroots0.20`, `greetd`) are needed in `maslow-os-pkgs` and the ISO's offline mirror.
11. **high.** Secure Boot (CA certificates, `omarchy-security-secure-boot`, Type 1 publishing in #21201), TPM, boot partitions, recovery fixes for the systemd-boot switch (#21140), Limine snapshot sync turned off where Limine is not the active loader (migration `1796346000`), a legacy-Mac update check, and most of upstream's CI: `actions.lock`, `dependabot.yml`, `ci-qemu-image.yml` (pushes to `ghcr.io/omacom`) and `i18n-sync.yml` (scheduled, `contents: write`, pushes branches).
12. **high.** #22226 replaces uwsm with a native systemd user session. `AGENTS.md` assumes uwsm sets `$OMARCHY_PATH`, and Voice and Hub run as user units, so this is the most likely batch to break Hub, Voice and Hands at login. Also security commands regathered under `omarchy security` (#21459), LUKS-TPM2, a disk recovery key step in first-run (first-run is Maslow-owned), fast boot with a native DRM splash and slim initramfs, a manual rewrite (#21698, which collides with the Maslow manual) and about 5,000 translation files.
13. **medium.** Updater and channel edits, `omarchy-boot-cmdline`, `omarchy-update-memory`. No new conflicts.
14. **medium.** Keyring WKD sync, channel and pacman refresh, hardware boot fixes. No new conflicts.
15. **medium.** Shell features: a window list, menu bar and desktop icons (#24956), themeable cursors (#24343), screensavers (#20822, which touches Maslow's screensaver sizing), and installing from the menu without sudo or a terminal (#24513, a privilege-model change to review against the AGENTS privilege rules). Also Omarchy Cloud (#23428) and greetd login install changes.

Paths that conflict again and again (number of batches that touch a path Maslow also changed): `default/omarchy/omarchy-menu.jsonc` 15, `default/hypr/bindings/utilities.lua`, `docs/file-layout.md`, `install/hardware/all.sh` and `test/shell.d/default-agent-test.sh` 14 each, `bin/omarchy`, `bin/omarchy-agent`, `bin/omarchy-provision-owner`, `install/omarchy-base.packages`, `shell/shell.qml` and `test/cli` 13 each, and `bin/omarchy-update` 12. Turn on `rerere` (below) so that each of these is resolved once.

## Order to merge

Batches go strictly in order, 1 to 15. Each batch is one merge of an upstream first-parent commit, and later batches contain earlier ones, so they cannot be reordered or skipped. Promote `maslow` into `main` at four checkpoints instead of after every batch:

| Checkpoint | After batch | Upstream state | Why here |
|---|---|---|---|
| A | 4 | v4.5.0-rc1 | Prior candidate's ground covered; no boot architecture change yet |
| B | 8 | before systemd-boot | Last state with Limine-only boot, Plymouth, SDDM and uwsm |
| C | 11 | after systemd-boot, greetd, Secure Boot | The boot and login replacement as one tested unit |
| D | 15 | planning-time tip | Then switch to the weekly sync |

Make the boot and login decisions below before starting batch 9. Batches 9 and 10 are each built as one PR with two merge commits: first up to the parent of the architecture PR (`c3108ac42^1` in batch 9, `d0190471d^1` in batch 10), then the architecture PR itself (`c3108ac42` in 9, `d0190471d` in 10) through the batch end. The reviewer can then read the boot and login change on its own.

## Before batch 1 (owner actions; automation cannot do these)

1. **Bring `origin/maslow` up to `main`.** It is 452 commits behind and has nothing of its own. A fast-forward of `maslow` to `main` is a push to a protected branch, so it is the owner's to make.
2. **Stop upstream workflows from running in `letsgomaslow/maslow-os` before `origin/quattro` is fast-forwarded.** `test.yml` and `ci-qemu-image.yml` run on push to `quattro`. `ci-qemu-image.yml` (weekly) and `i18n-sync.yml` (daily, `contents: write`, force-pushes a branch) are scheduled, and scheduled workflows run from the default branch as soon as they reach `main`. Either set Actions to allow only `maslow.yml` and the sync workflow, or disable those workflows in the repository settings. Then delete or neutralize them in the batch that brings them (3, 5 and 11), and record that in the patch inventory.
3. **Decide the boot and login direction for batches 9 to 12:** keep Limine or allow systemd-boot as an opt-in, keep the Maslow-branded SDDM or move the branding to the greetd greeter and the new splash, and adopt the native systemd user session. The upstream migration in batch 10 switches the display manager by itself. Keeping SDDM therefore means overriding or neutralizing migration `1795834060` in a Maslow commit, which is itself a high-risk choice.
4. **Line up the sibling repositories.** New and renamed packages (batches 3, 9, 10 and 12) need `maslow-os-pkgs` recipes. Installer and bootloader changes need `maslow-os-iso`. The runtime hold in `01-maslow-runtime-hold.hook` must allow the new runtime split (`omarchy-settings` ships the splash and greeter).
5. **Brand policy for translations.** `default/i18n/` and `manual/<lang>/` arrive with "Omarchy" in visible strings. They are upstream-owned in the map. Decide whether `test/maslow-visible-brand` allowlists them, Maslow overrides the product name in the i18n layer, or the catalogs are rebranded mechanically.

## How each batch PR is built

Work in a separate worktree from `maslow`, never in a shared checkout. Light git on the 2012 MacBook (no full clones); the heavy steps run in CI or a cloud runner.

```bash
N=05; END=ede3567fa                       # from the batch table
git fetch origin && git fetch upstream quattro
git worktree add -b sync/upstream-$N ../maslow-os-wt-sync-$N origin/maslow
cd ../maslow-os-wt-sync-$N
git config rerere.enabled true             # reuse resolutions across batches
git merge --no-ff --no-edit "$END"         # one merge commit per batch (two for 9 and 10)
git diff --name-only --diff-filter=U       # the conflict list for the PR body
```

Resolve conflicts by class (from the `downstream-paths` block):

- **maslow-owned**: keep Maslow's version, then port the upstream change into it on purpose if it is wanted, for example a security fix in `omarchy-update`. Never take upstream's version wholesale. Upstream deleting a Maslow-owned path is a review item, never an automatic delete.
- **shared**: take upstream's version and re-apply the Maslow hunk. The Maslow intent of each shared file is listed in the patch inventory. `applications/*.desktop` stays deleted.
- **upstream-owned**: take upstream's version unchanged (`git checkout --theirs`).
- **risky**: list each new migration in the PR body with one line on what it does on a Maslow machine: runs everywhere, hardware-gated (state the gate), or a no-op for Maslow. Name every change to the boot chain, kernel, initramfs, pacman configuration or packages.

For batches 1 to 3, compare each resolution with `git show 68cada27f -- <path>` and `ace9571a8`.

Open the PR with `gh pr create --repo letsgomaslow/maslow-os --base maslow --head sync/upstream-$N`. Always pass `--repo` (see `AGENTS.md`) and check that the returned URL's owner is `letsgomaslow`. The PR body carries the batch row, the conflict list with how each one was resolved, the migration table and the test results.

## How each batch is tested

Every batch:

1. Static checks: `git diff --check`, `bash -n` on changed shell scripts, a JSON or JSONC parse of the menu and manifests, `lua` syntax on the `default/hypr/**` and `config/hypr/**` files that changed.
2. CI: `.github/workflows/maslow.yml` (`test/maslow-brand` and `test/all` with the `maslow-os-pkgs` and `maslow-os-iso` fixtures) must be green on the merge commit. Record failures that already fail on plain upstream at the same commit separately from new ones. In the earlier evaluation plain upstream itself failed 19 of 450 shell test files, so a red suite is not automatically a Maslow regression.
3. Brand: `test/maslow-visible-brand` and the brand allowlist (`branding/visible-brand-allowlist.tsv`, `branding/upstream-touchpoints.tsv`).
4. Ownership check: rerun the classifier against the merge result, and confirm that no maslow-owned file changed without a line about it in the PR body.

Also, for **medium** and **high** batches:

5. Installed-system check in a headless QEMU/TCG VM (the method in `AGENTS.md`): install the previous checkpoint's image or overlay, build the batch's runtime packages, run the supported `omarchy update`, reboot, and confirm boot, login, Hub's six sections, Voice's three views and agent readiness. The update has to run the migrations, so this is the only test of the 387 upstream migrations.
6. Visual check of whatever the batch changed: bar, menu, login, splash, themes (Docker + headless Weston + Quickshell).

Also, for **high** batches:

7. Run the boot-chain checks twice, from a fresh install and from an update: entry order and default entry, snapshot boot, rollback to the pre-update snapshot, LUKS unlock and factory reset.
8. Hardware: the MacBookPro10,1 (GPU hang path, pstate switch, trackpad) and the Lenovo target before the checkpoint reaches `main`. Do not use the kiosks (`img-kiosk-nyc`, `img-kiosk-pa`) as test machines. A kiosk takes a Maslow release only once it reaches `main` and a person is on site, because batch 1's kernel migration and batch 10's display-manager migration both change what a kiosk boots into.

## After the catch-up: weekly sync

Planned file: `.github/workflows/upstream-sync.yml` (already listed as maslow-owned). It is not written yet, and it needs repository secrets and branch-protection settings that only the owner can set.

What a run does:

1. Fast-forward `origin/quattro` to `upstream/quattro` (fast-forward only).
2. Create `sync/weekly-YYYYMMDD` from `maslow` and merge the new `quattro` tip into it.
3. Classify every changed path with the `downstream-paths` block, list new migrations, run `maslow.yml` on the PR, and ask an AI reviewer (for example `anthropics/claude-code-action` with a fixed prompt that returns `{"risk": "low|medium|high", "reasons": [...]}`) to grade the diff.
4. Open the PR into `maslow` with all of that in the body. Auto-merge only when the gates in `DOWNSTREAM.md` all pass: conflict-free, CI green, no maslow-owned or risky path, AI risk `low`. Otherwise label it `needs-owner`.
5. Never merge into `main`, `stable` or `quattro`, and never submit anything to `omacom/omarchy`.

What to expect, measured on this backlog with the map above:

- None of the 17 backlog weeks would have passed the whole-week gate. Upstream merges about 140 PRs a week, and every week touched a maslow-owned or risky path.
- Per upstream PR, 1,683 of 2,397 (70%) touch no maslow-owned or risky path. 448 are blocked only by the risky list (mostly migrations and updater files), and 266 touch maslow-owned paths.
- Even with migrations, updater, CI, package-list and test paths taken off the hard-block list, every week still had between 2 and 48 PRs that touch a maslow-owned or boot path. The median run of safe PRs between two blocked ones is 4.

So, as the gates are written, a weekly whole-tip merge will almost always wait for the owner. The automation mostly saves the work of preparing and testing the merge, and the owner still reviews one PR a week. Two ways to get real auto-merges, both owner decisions:

- **PR train:** each run auto-merges the longest safe prefix of upstream first-parent merges (up to just before the first blocked PR), then opens one `needs-owner` PR for the rest of the week. Git ancestry forces this order, so the safe prefix is often short.
- **Softer gate:** let the AI reviewer, instead of the path list, decide hardware-gated migrations and updater edits. The hard block then covers only maslow-owned paths, boot, kernel, initramfs, `/etc/kernel/cmdline`, Limine and `mkinitcpio`.

## Open decisions for the owner

1. Boot and login direction for batches 9 to 12 (Limine or systemd-boot, SDDM or greetd, uwsm or a native session) and what happens to Maslow's Plymouth and SDDM branding.
2. Brand policy for the upstream translations.
3. Disable upstream workflows before `origin/quattro` moves.
4. Fast-forward `origin/maslow` to `main`.
5. Weekly sync: whole-tip with owner review, PR train, or softer gate. Also whether `maslow` to `main` stays a reviewed PR (recommended).
6. Secrets and settings for the sync workflow: an AI reviewer key, and a token that can push `quattro` and open PRs.
