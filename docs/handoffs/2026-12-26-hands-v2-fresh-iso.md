# Maslow Hands v2 in Maslow AI-OS and the fresh-ISO path — December 26, 2026

## Current state and evidence boundary

Branch `hands-v2` (from `hands-v1`) brings the Hands v2 engine into `hands/` and wires a fresh install so Hands is the primary assistant with Voice hidden but reachable. Everything here is **source and source-test evidence** on the development machine: the Hands test files ran one at a time, the overlay's offscreen QML tests ran in both shell variants, and the focused shell tests ran. No package, ISO, VM installation, native installation or visual check was made. Nothing was merged, published or released; no PR was opened. The code pin for packaging is `6aaa22454d722260f5f6b1d9d7878389a48750fa` (the last commit that touches `hands/`); this handoff and the index entry are the documentation commit after it.

## Directly observed facts

- Source: `maslow-hands-test` (img-kiosk-nyc-config) branch `hands-hub-v1` at `604eaf6`. The previous sync (`8dd226d7d`) came from `9f7474e`. Between them, 14 commits touch shipped paths (`kiosk/hands/{bin,lib,config,test}`); the other 26 are eval-only and stay out.
- After the sync, `bin/`, `lib/` and `config/` under `hands/` are byte-identical to `kiosk/hands/` except for the excluded files (`lib/eval-driver.mjs`, `lib/providers/dev-script.mjs`, `bin/hands-fixture-sock.mjs`, `config/evals-summary.json`). Test files differ only where `hands-v1` already adapted them (paths, unit name) plus the two adaptations below.
- Overlay drift: `omarchy/plugins/kiosk.hands-overlay` has no change since `db28e21`, which `hands-v1` already carries. The only differences go the other way: `hands/ui` has the two-id code (`Protocol.js` `pluginIdFor`/`orbBridgeTarget`, `Service.qml` `pluginId`, `OrbBridge.qml` comment) and the manifest, which the kiosk copy lacks. So nothing came from the kiosk overlay this time. The installed `/usr/share/maslow/plugins/maslow.hands/0.1.0/maslow.hands` (maslow-hands 0.1.0-5) is byte-identical to `hands/ui` at `hands-v1`.
- `config/evals-summary.json`: no engine file reads it. Hub's `hands evals` (`maslow-hub` `hands-v2` `helper/hands.py` `EVALS_SUMMARY_PATH`, next to `MODEL_CATALOG_PATH = <helper>/../config/model-catalog.json`) reads Hub's own `config/evals-summary.json`, which `maslow-hub` `hands-v2` ships (`b61a690`) byte-identical to the kiosk copy, as is its `config/model-catalog.json`. Decision: keep `evals-summary.json` out of `hands/`; the catalog test's eval check runs only where the file exists (skipped here).
- `maslow-hub` `hands-v2` `44c0265` `helper/hands.py` is byte-identical to `kiosk/hands/hub/hands.py` at `604eaf6`. It runs the engine's `bin/hands-kb` (`add-url`, `add-file`, `list`, `remove`) and the new `bin/hands-prefs` with `--json`, so Hub 2.1 at that commit needs a `maslow-hands` built from this branch, not from `8dd226d7d`.
- `run_command` runs `/usr/bin/bwrap`; without it, it refuses ("commands need bubblewrap (bwrap), which is not installed"). The `maslow-os-pkgs` `hands-v1` recipe (`2dbc847`, maslow-hands 0.1.0-5) does not depend on `bubblewrap`. bubblewrap 0.13.1-1 is installed on this machine.
- Shell dependency: this repository's `shell/Commons/qmldir` has Border, Color, Style and Util only. `IpcRegistry` and `ShellIpc` come from upstream `quattro` (`c231097df`, later `796e169ab`) and are in the installed `/usr/share/omarchy/shell/Commons` of this machine's candidate runtime. With the `hands-v1` overlay and a `qs.Commons` without them, `qmltestrunner` fails at compile: `Service.qml:467,3: ShellIpc is not a type`. A missing singleton read through the namespace (`Commons.IpcRegistry`) is not null in Qt 6.12, but has no `register`.
- The shell enables a packaged `maslow.*` plugin unless it is in `disabledPlugins` (`shell/services/PluginRegistry.qml` `isEnabled`), so a fresh install loads the `maslow.hands` overlay without any shell.json change.
- Hub `hands-v2` accepts `{"page":"hands"}` in its summon payload (`ui/Panel.qml:360`); Hub `main` ignores an unknown page and opens its default (`ui/Panel.qml:324`). Hub reads `/usr/share/omarchy/hub-interface-version` only as `minRuntimeInterface` (updater.py). It stays `1`.
- Hub's `hands setup` refuses kiosks (`DESKTOP_ONLY`) and the laptop test kit (`KIT_PRESENT`), writes desktop settings only when there are none, enables `maslow-hands.service` and turns the overlay on; `hands on` creates `~/.local/state/maslow-hands/enabled` and starts the unit. Hub's `features.voice` default is off (`helper/hubctl.py` `FEATURE_DEFAULTS`).
- ISO (`letsgomaslow/maslow-os-iso`, read through the GitHub API): `maslow` `builder/local-packages.sh` lists only `maslow-curated-plugins` among Maslow packages; `codex/iso-blockers-20261017` also lists `maslow-hub` and `maslow-voice` and passes `MASLOW_HUB_SRC`, `MASLOW_VOICE_SRC` and `MASLOW_RUNTIME_ARCHIVE` to makepkg. Packages in `omarchy-base.packages` that are not local are fetched by `pacman -Syw` from the online repositories, and a local package's external dependencies are added to the mirror from its `.PKGINFO` (`omarchy_local_dependencies`).

## Source changes

### maslow-os, branch `hands-v2` (from `hands-v1` `8dd226d7d`)

| Commit | What |
| --- | --- |
| `1f9d0b025` | Hands: sync, owner audience on the desktop, desktop default brains, backup brain (source `ac4f271`, `f093019`). |
| `9853643d6` | Hands: sync, model catalog with Claude Code and Codex rows, Recommended and eval tags (source `c5012d2`; `evals-summary.json` out, test check skips without it). |
| `658379eb1` | Hands: sync, `run_command` and `launch_app` on the desktop, bubblewrap sandbox, credentials redacted in the activity log (source `f3b3182`, `62071e2`, `8a967f6`, `b03a92d`, `82a289b`). |
| `2f89d839c` | Hands: sync, knowledge intake, note and reference kinds, `hands-kb add-url/add-file/list/remove` (source `3d1d499`, `5ee076c`; the kb-index test keeps the `hands/knowledge` path). |
| `4b8c32f5b` | Hands: sync, preference memory and knowledge for every desktop task, `bin/hands-prefs` (source `adde99b`, `386a340`). |
| `1cdbfc4cc` | Hands: sync, owner brain directory persists, a failed sign-in check falls back, desktop images on (source `832d5ef`, `8612ce6`). |
| `0d3584eed` | Overlay loads on a shell without `IpcRegistry`/`ShellIpc`: plain `IpcHandler` for the development IPC, the registry only through `shellIpc()`; `NO_SHELL_IPC=1` mode for `test/overlay-qml/run.sh`; a static check in `overlay-protocol.test.mjs`. |
| `35574b392` | `omarchy-launch-hub` accepts `hands`. |
| `7e0660e9a` | Super + H runs the new `omarchy-launch-assistant`: Hub's Hands page when `maslow-hands` and Hub are installed, `omarchy-launch-voice start` otherwise. Still under `omarchy_voice_binding`. Super + Shift + H, the menu and `omarchy launch voice` keep Voice. `test/shell.d/assistant-launch-test.sh`. |
| `421b3e284` | `maslow-hands` in `install/omarchy-base.packages`; optional first-run step `install/user/first-run/enable-maslow-hands.sh` (`maslow-hubctl --json hands setup`, then `hands on`; only with `maslow-hands` and `maslow-hubctl`, only when the user has no Hands settings); migration `1798330752.sh` runs it for existing installs, guarded by `omarchy-pkg-present maslow-hands`, and completes even when Hub refuses. `test/shell.d/maslow-hands-enable-test.sh`. |
| `6aaa22454` | `hands/README.md`. **Packaging pin.** |

`hub-interface-version` is unchanged (not required: the new launcher argument is only a summon payload, and older Hubs ignore it). Upstream `quattro` was not merged.

### Other repositories (unchanged by this session; state at writing)

- `maslow-hands-test` `hands-hub-v1` `604eaf6`: the source. Its `omarchy/plugins/kiosk.hands-overlay` still lacks the two-id code and the `shellIpc()` guard; take both back there (try on NYC, then promote, per its `kiosk/UPDATES.md`).
- `maslow-hub` `hands-v2` `44c0265` (Hub 2.1.0, helperInterface 2, `hands-v2-tests` merged in `3b209df`). `hands-in-hub` is at `1d98673`.
- `maslow-os-pkgs` `hands-v1` `2dbc847`: maslow-hands 0.1.0-5 pinned to `8dd226d7d`, maslow-hub 2.1.0-5 from `hands-in-hub` `1d98673`. Needs the repin below.
- `maslow-releases` `hands-v2` `81c5adf`: `local-release prepare` builds maslow-hands from the archive the recipe pins and bundles it in Hub (docs/local-release.md "Hub 2.x with Hands inside").
- `maslow-os-iso`: no change yet; see the runbook.

## Tests and verification

- Hands engine, every file in `hands/test/*.test.mjs` run alone with `node --test` (104 files): 1467 tests, 1458 pass, 0 fail, 9 skipped. Skips: `connectors-bridge` 3 and `launch` 1 (laptop kit not in this tree), `peers` 2 (`hub/` and `hub/hands.py` not in this tree), `wave3-integration` 1 (Voice not running), `live` 1 (needs `HANDS_LIVE=1`), `model-catalog` 1 (no `evals-summary.json`, by design). Release tree (`release-tree.test.mjs`): 3/3. Overlay protocol: 27/27 (one new). New files: `host-commands` 40/40, `kb-intake` 15/15, `preferences` 17/17, `model-catalog` 3 pass + 1 skip.
- Overlay QML (`sh test/overlay-qml/run.sh`, offscreen): bar beside orb 8/8, mic 9/9, orb bridge 8/8, overlay 7/7. With `NO_SHELL_IPC=1`: 8/8, 9/9, orb bridge skipped, 7/7. The `hands-v1` overlay in `NO_SHELL_IPC=1` mode fails `tst_mic.qml` at compile (`ShellIpc is not a type`).
- Shell tests: `assistant-launch-test.sh` (new) and `maslow-hands-enable-test.sh` (new) pass; `first-run`, `preinstalls`, `maslow-slim-defaults`, `cups-hardening`, `default-apps`, `preinstalled-agent`, `migrate-scope`, `migrate-notify`, `migrate-wrapper`, `provision-user`, `hyprland-binding-conflicts`, `keybindings-menu`, `voice-launch`, `hyprland-default-config` and the other migration-scanning tests pass. `config`, `snapper` and `unowned-system-paths` fail only on "omarchy-pkgs checkout found", the same environment-only failures recorded on `main` on October 20. `./test/cli` passes. `default/hypr/bindings/utilities.lua` parses with `luac -p` (5.1 and 5.4) and `luajit`; it was not loaded by a running Hyprland (the checkout is not the live config).
- Not done: `./test/all`, a package build, namcap, an ISO, VM or native installation, Super + H in a running session, the overlay in a real Quickshell on a `main` shell.

## Delivery record

- `hands-v2` pushed to `origin` (`letsgomaslow/maslow-os`) at `b2832564e`. CI: `.github/workflows/maslow.yml` runs only on a push to `main` and on pull requests to `main`, so the branch push started no run (`gh run list --branch hands-v2` is empty, as it is for `hands-v1`); it runs when the owner approves a PR. No PR opened, nothing merged. PRs and merges need the owner's OK.

## Fresh-ISO rebuild runbook

Exact inputs at writing:

- Runtime source (`/omarchy-source`): maslow-os `hands-v2` at `6aaa22454d722260f5f6b1d9d7878389a48750fa` or its documentation tip (after review and merge, the merged `main` commit).
- Hands archive: `git -C maslow-os archive --format=tar --prefix=maslow-os/ -o maslow-os-6aaa22454.tar 6aaa22454d722260f5f6b1d9d7878389a48750fa` (git 2.56), SHA-256 `04627dac8a0ef4e84b55d41e74c1d10ed25b09509667ff80a989739db6e09f77`.
- Hub source: maslow-hub `hands-v2` `44c0265615539ddee1681a55cf9a89b9f0242acf`.

Steps, in dependency order:

1. **maslow-os.** Owner reviews `hands-v2`; PR to `main` with `--repo letsgomaslow/maslow-os` once approved. If the merge changes the commit, recompute the archive and its SHA-256 from the merged commit.
2. **maslow-os-pkgs** (new branch from `hands-v1`): `pkgbuilds/maslow-hands` `pkgrel=6`, `_hands_commit=6aaa22454d722260f5f6b1d9d7878389a48750fa`, `_hands_archive_sha256=04627dac8a0ef4e84b55d41e74c1d10ed25b09509667ff80a989739db6e09f77`, add `bubblewrap` to `depends`. `pkgbuilds/maslow-hub` 2.1.0-6 from maslow-hub `hands-v2` `44c0265`, bundling maslow-hands 0.1.0-6. PR to `maslow` after the owner's OK.
3. **Package checks** (on the built archives): `bsdtar -xOf maslow-hands-0.1.0-6-any.pkg.tar.zst .PKGINFO | grep '^depend'` shows `bubblewrap`; `pacman -Qlp` lists `/usr/lib/maslow-hands/bin/hands-prefs`, `/usr/lib/maslow-hands/lib/desktop/commands.mjs`, `/usr/lib/maslow-hands/lib/knowledge/intake.mjs`, `/usr/lib/maslow-hands/lib/memory/preferences.mjs`, `/usr/lib/systemd/user/maslow-hands.service` and `/usr/share/maslow/plugins/maslow.hands/0.1.0/maslow.hands/Service.qml`, and no `eval-driver`, `dev-script`, `evals-summary.json`, `hands-fixture-sock.mjs`, `maslow-handsctl` or `hands-uninstall`; `/usr/share/maslow-hands/source.json` names the pinned archive and commit; the recipe's `check()` passes; namcap.
4. **Signed channel** (maslow-releases `hands-v2`, docs/local-release.md): `python3 tools/local-release.py verify`; publish the 2.0.3 seed first if the channel still lacks it; then `python3 tools/local-release.py prepare --source-sha 44c0265615539ddee1681a55cf9a89b9f0242acf --recipe-sha <maslow-os-pkgs commit from step 2> --note "Maslow Hub 2.1.0 (2.1.0-6) with Maslow Hands 0.1.0-6"`; `verify --candidate <run>/candidate`. The **owner** reviews `review.json` (`hands.sourceCommit`, `hands.archiveSha256`, `hands.package.sha256`) and approves its printed `reviewSha256`; then a person runs `publish --candidate <run>/candidate --approve <reviewSha256>` and **the owner types the passphrase** at OpenSSL's prompt (never stored or passed); then `verify`. Rehearse with `--no-push` first if wanted.
5. **maslow-os-iso** (new branch from the branch the last candidate was built from, `codex/iso-blockers-20261017`): add `maslow-hands` to `omarchy_local_packages` in `builder/local-packages.sh`; in `builder/build-omarchy-packages.sh` pass `MASLOW_HANDS_ARCHIVE=/maslow-hands-reviewed.tar` (mount the step 1 archive there, as `/maslow-voice-reviewed.tar` is mounted) and build maslow-hands with `--syncdeps` (its `check()` runs `/usr/bin/node`); `omarchy_local_dependencies` then adds its external dependencies (`nodejs>=26`, `wtype`, `grim`, `python-gobject`, `at-spi2-core`, `iproute2`, `pipewire-audio`, `espeak-ng`, `bubblewrap`, …) to the offline mirror; `check-package-file-overlap.sh` must pass with Hub's bundle (opaque files under `/usr/share/maslow-hub/hands/`). Keep the Hub build on `MASLOW_HUB_SRC` = maslow-hub `hands-v2` `44c0265`. Separate PR to `maslow`.
6. **ISO build and acceptance** (other laptop, Docker; this machine is too small): build from the exact checkouts and record every commit and the ISO SHA-256. In the QEMU/TCG harness, before any `omarchy update`: `~/.local/state/omarchy/first-run.log` has "Completed: turn on Maslow Hands"; `systemctl --user is-enabled maslow-hands` is `enabled` and the unit is active; `~/.local/state/maslow-hands/enabled` exists and `settings.json` says `"profile": "desktop"`; `omarchy-shell shell listPlugins` shows `maslow.hands` enabled and the journal has no `ShellIpc is not a type`; Super + H opens Hub on the Hands page; Super + Shift + H and the menu still open Voice; Hub's Voice entry points are hidden (`maslow-hubctl --json hands features get`).

## Remaining gates

- Owner OK for every PR (maslow-os `hands-v2` → `main`, maslow-os-pkgs, maslow-hub `hands-v2` → `main`, maslow-releases, maslow-os-iso) and for publishing.
- Upstream `quattro` merge (owner decision). Without it the overlay works, but the orb bridge is not discoverable and `omarchy-shell` reaches the overlay's development IPC through `qs ipc` rather than the shell socket.
- `bubblewrap` in the maslow-hands recipe.
- The kiosk copy of the overlay lacks the two-id code and the `shellIpc()` guard.
- No package, ISO, VM or native evidence; no visual check of Super + H.

## Next action

Owner review of maslow-os `hands-v2`, then repin `maslow-os-pkgs` maslow-hands to `6aaa22454` with `bubblewrap` (runbook step 2).
