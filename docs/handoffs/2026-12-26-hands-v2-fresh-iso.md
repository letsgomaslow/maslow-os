# Maslow Hands v2 in Maslow AI-OS and the fresh-ISO path — December 26, 2026

## Current state and evidence boundary

Branch `hands-v2` (from `hands-v1`) brings the Hands v2 engine into `hands/` and wires a fresh install so Hands is the primary assistant with Voice hidden but reachable. Everything here is **source and source-test evidence** on the development machine: the Hands test files ran one at a time, the overlay's offscreen QML tests ran in both shell variants, and the focused shell tests ran. No package, ISO, VM installation, native installation or visual check was made, and Hands Live was not heard on real audio from this tree. Nothing was merged, published or released; no PR was opened. The code pin for packaging is `b34687ee2a40f757b1272bbfa897d86778c85a05` (the last commit touching `hands/`, after the Hands Live sync; it touches `hands/README.md`); this handoff and the index entry are documentation commits after it. The previous pin was `7bee467ea`.

**Update, later on December 26: Hands Live and the lean Hub ship in this release (owner decision).** The final review of the voice wire said READY. `hands/` was synced again from `maslow-hands-test` `hands-hub-v1` `4b465de` (Hands Live, the realtime voice layer); see "Hands Live (voice)" below. Hub is pinned to maslow-hub `hands-v2` `00e9c369e79e67ea4b4b3c7b947d09886094876d` (the lean Hub `b1404a1` plus the `ENGINE_UPDATE_NEEDED` sync), whose `helper/hands.py` is byte-identical to `kiosk/hands/hub/hands.py` at `4b465de`.

## Directly observed facts

### Hands Live sync (pin `b34687ee2`)

- Source: `maslow-hands-test` `hands-hub-v1` at `4b465de`. Since the previous sync source `604eaf6`, 48 commits; the ones touching shipped paths are the Hands Live commits (`29195be` … `662823c` from `hands-v2-voice`, merged in `bbb85b5`, then `b09d9b3` … `4b465de`). Left out as before: `eval/` (`eval/arms/L.mjs`, `V.mjs`, `eval/voice/live-scenarios.json`), `voice-patch/` (orb changes), `hub/` (Hub's copy is maslow-hub `helper/hands.py`), `laptop/` and the other dev-only paths, plus `lib/eval-driver.mjs`, `lib/providers/dev-script.mjs`, `bin/hands-fixture-sock.mjs` and `config/evals-summary.json`.
- After the sync, `bin/`, `lib/` and `config/` under `hands/` are byte-identical to `kiosk/hands/` at `4b465de` except for those four excluded files (`diff -rq`). New: `lib/speech/{live,realtime,duplex,describe,guards,notes,numwords}.mjs`, `lib/speech/WIRING.md`, `config/pipewire/60-maslow-aec.conf`.
- Overlay: `omarchy/plugins/kiosk.hands-overlay` changes from `b09d9b3`, `ffffe97`, `3a081f4` and `5cf308a` applied to `hands/ui` cleanly. `hands/ui` still differs from the kiosk copy only by the two-id code, the manifest and the `shellIpc()` guard with a plain `IpcHandler`; no new `IpcRegistry`/`ShellIpc` use came in.
- Test adaptations: `live-wiring.test.mjs` checks the Hub helper's `speechLive` test only where `hub/hands.py` exists (not in this tree); `overlay-qml/tst_live.qml` skips its orb-bridge case in `NO_SHELL_IPC=1` mode, where the bridge cannot be found (as `tst_orb_bridge.qml` is skipped there). `overlay-protocol.test.mjs` got the two new tests after the hold-to-talk test (the kiosk hunk's context differs here).
- maslow-hub `hands-v2` `00e9c36` `helper/hands.py` is byte-identical to `kiosk/hands/hub/hands.py` at `4b465de` (`cmp`) and contains the `speechLive` check. Hub `release/version.json` stays `2.1.0`, `helperInterface` 2; `helper/hubctl.py` `FEATURE_DEFAULTS = {"voice": False, "lean": True}`.

### Earlier sync (pin `7bee467ea`)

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

## Hands Live (voice)

- What it is: on the desktop profile with speech on, the Hands mic opens a realtime voice session (`lib/speech/live.mjs`, documented in `lib/speech/WIRING.md`): op `live {action: start|pause|resume|end}` (overlay only), `status.speech.live` (`off`, `connecting`, `live`, `paused`, `rotating`, `fallback`) and `status.speech.pending_confirm`. Tap starts, pauses or resumes; double tap ends the session (or stops a run when none is up); a hold is push-to-talk, also into a session that is up. After page text, starting or changing a task by voice needs a short spoken yes, shown on a plain-text confirmation card that never covers the bar. The orb bridge may pause, resume or end a session but never start one. The voice never describes the screen of a tainted or ERP run. Numbers are spoken as words (Live and push-to-talk TTS/espeak).
- Kiosks: never. The kiosk profile or the Omarchy kiosk flag keeps live off, and the gate is re-read during a session; Hub refuses `speech.live` writes on a kiosk (`SPEECH_DESKTOP_ONLY`).
- Live voice defaults (`lib/settings.mjs` `LIVE_DEFAULTS`, ranges `LIVE_LIMITS`): `enabled` true (live whenever speech is on, desktop only); `model` `openai/gpt-realtime-2.1` (OpenRouter realtime); `voice` null; `turn` `vad`, `vadSilenceMs` 600 (200–2000); `bargeIn` `auto`; `verbatimNames` true; `screen` `ask_brain`, `visionModel` `anthropic/claude-haiku-5.5`; `maxSessionMin` 25 (5–28: the socket is renewed in place, a rotation); `idleMin` 3 (1–4: the session ends); `dailyBudgetUsd` 2 (0–50).
- Hub: `status.json` carries `speechLive: true`. Hub `hands-v2` `00e9c36` writes `speech.live` only when the engine code on disk knows Hands Live (else `ENGINE_UPDATE_NEEDED`: update the package, a restart will not help) and a running engine reports it (else `ENGINE_RESTART_NEEDED`). Its Hands page has a desktop-only Live voice card (on/off, screen access, realtime model). So Hub `00e9c36` needs a `maslow-hands` built from `b34687ee2` for live voice; with an older engine it refuses the live settings and everything else works.
- **PipeWire echo cancellation (documented, not auto-installed).** The package ships `config/pipewire/60-maslow-aec.conf` at `/usr/lib/maslow-hands/config/pipewire/60-maslow-aec.conf`; no package step, first-run step, migration or Hub action installs it. Without it Hands Live is half-duplex (no barge-in; `lib/speech/duplex.mjs` `aecAvailable()` looks for `maslow.aec.source` with `pw-dump`). To install, as the desktop user, with no Hands run active (the restart cuts every app's audio for a moment):

      install -Dm644 /usr/lib/maslow-hands/config/pipewire/60-maslow-aec.conf ~/.config/pipewire/pipewire.conf.d/60-maslow-aec.conf
      systemctl --user restart pipewire pipewire-pulse wireplumber
      pw-dump | grep -c maslow.aec.source    # 1 or more: present

  It adds `maslow.aec.source` and `maslow.aec.sink` (PipeWire's WebRTC canceller, `libspa-aec-webrtc`) without making them the default source or sink. To revert: `rm ~/.config/pipewire/pipewire.conf.d/60-maslow-aec.conf` and the same restart. The file's own comment names the kiosk path of `WIRING.md` (kept byte-identical); here it is `hands/lib/speech/WIRING.md`.
- Runtime needs: `pw-record`, `pw-cat`, `pw-dump` (pipewire, already pulled by `pipewire-audio`), Node 26's built-in WebSocket; no new package dependency. An OpenRouter key (the same one push-to-talk uses).

## Lean Hub

Owner decision: the lean Hub ships in this release. maslow-hub `hands-v2` was fast-forwarded to `b1404a1` (= `hub-lean-2`) and then gained `00e9c36`. `features.lean` defaults on (`helper/hubctl.py` `FEATURE_DEFAULTS`); in the UI only, Hub hides the Experimental apps button and Craft, the web-app launcher, the Codex and Claude Code install cards (detection and wiring stay), every featured entry but Maslow Connect and Bitwarden guidance, and Langfuse observability; Settings has an Extra apps Show/Hide row. `features set KEY off` turns Voice off only for the `voice` key (`e8d5584`). The setup summary skips lean-hidden tools (`b1404a1`). Hub `hands-v2` `44c0265..00e9c36` also carries the Live voice card (`0c78914`, `ae03556`) and CircleCI (`ce68cb4`, `8afa828`, `b3e9836`, `617c821`).

## Source changes

### maslow-os, branch `hands-v2`: Hands Live sync (after `7bee467ea`)

| Commit | What |
| --- | --- |
| `ddc72dee2` | Hands: sync, Hands Live building blocks: realtime socket, duplex audio, `ask_brain` describe, voice guards, run-event notes, numbers as words (also in push-to-talk TTS/espeak), and `config/pipewire/60-maslow-aec.conf` (source `29195be`, `23805cb`, `c9974da`, `ec3b8bd`, `600dfaa`, `e5f8401`, `c9facc3`, `5cc765a`, `14a730a`, `6027116`, `87ad9a2`, `d156692`, `4b2cccc`, `b09d9b3`). |
| `38bf4b1b6` | Hands: sync, the session controller `lib/speech/live.mjs` and `WIRING.md` wired into the engine, protocol (`live` op), runs, settings (`speech.live`) and status (`speechLive`, `speech.live`, `pending_confirm`) (source `c9974da` … `662823c`, `b09d9b3`, `3a081f4`, `2afaf92`, `480087e`, `3757ba3`, `c9d15a8`, `fbd53d9`, `3841f23`, `4b465de`; the test's Hub-helper check runs only where `hub/hands.py` exists). |
| `a1c94216f` | Hands overlay: Hands Live from `kiosk.hands-overlay` (source `b09d9b3`, `ffffe97`, `3a081f4`, `5cf308a`), keeping the two ids and the `IpcRegistry`/`ShellIpc` guard; `tst_live.qml` skips its orb-bridge case under `NO_SHELL_IPC=1`. |
| `b34687ee2` | `hands/README.md`: Hands Live, its defaults, Hub's gate and the drop-in steps. **Packaging pin.** |

CircleCI commits by another agent (`fe81ee68c` … `62b88b105`) sit between `7bee467ea` and these; they touch neither `hands/` nor `docs/`.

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
| `7e0660e9a` | Super + H runs the new `omarchy-launch-assistant`: Hub's Hands page when `maslow-hands` and Hub are installed, `omarchy-launch-voice start` otherwise. Still under `omarchy_voice_binding`. The menu and `omarchy launch voice` keep plain Voice; Super + Shift + H is extended Voice. `test/shell.d/assistant-launch-test.sh`. |
| `421b3e284` | `maslow-hands` in `install/omarchy-base.packages`; optional first-run step `install/user/first-run/enable-maslow-hands.sh` (`maslow-hubctl --json hands setup`, then `hands on`; only with `maslow-hands` and `maslow-hubctl`, only when the user has no Hands settings); migration `1798330752.sh` runs it for existing installs, guarded by `omarchy-pkg-present maslow-hands`, and completes even when Hub refuses. `test/shell.d/maslow-hands-enable-test.sh`. |
| `6aaa22454` | `hands/README.md`. (Previous packaging pin.) |
| `7bee467ea` | Review fixes: `omarchy-launch-assistant` and `enable-maslow-hands.sh` first check that the installed Hub supports Hands (`maslow-hubctl --json hands status` succeeds); a Hub without it keeps Super + H on Voice and first run reports no failed step (no "Finish Maslow OS setup" notice). The enable step skips only a user whose Hands is on (`settings.json`, the enabled flag, Hub's status `settings.enabled`); with settings but no flag it retries only `hands on`. Migration comment corrected (it runs once, at update time). Docs: Super + Shift + H is extended Voice; plain Voice is in the menu and `omarchy launch voice` (`utilities.lua` comment, `hands/README.md`, `README.md`). (Previous packaging pin.) |

`hub-interface-version` is unchanged (not required: the new launcher argument is only a summon payload, and older Hubs ignore it). Upstream `quattro` was not merged.

### Other repositories (state at writing)

- `maslow-os-pkgs` `hands-v2`: maslow-hands 0.1.0-6 (unreleased) repinned to `b34687ee2` with the archive SHA-256 below, and the maslow-hub 2.1.0-6 recipe comment repinned to maslow-hub `hands-v2` `00e9c36` (the commit after this handoff's push; see `git -C maslow-os-pkgs log hands-v2`).
- `maslow-hub` `hands-v2` `00e9c36` (lean Hub `b1404a1` + `ENGINE_UPDATE_NEEDED`).
- `maslow-hands-test` `hands-hub-v1` `4b465de`: the source of the Hands Live sync.

Earlier state (at the `7bee467ea` pin):


- `maslow-hands-test` `hands-hub-v1` `604eaf6`: the source. Its `omarchy/plugins/kiosk.hands-overlay` still lacks the two-id code and the `shellIpc()` guard; take both back there (try on NYC, then promote, per its `kiosk/UPDATES.md`).
- `maslow-hub` `hands-v2` `44c0265` (Hub 2.1.0, helperInterface 2, `hands-v2-tests` merged in `3b209df`). `hands-in-hub` is at `1d98673`.
- `maslow-os-pkgs` `hands-v1` `2dbc847`: maslow-hands 0.1.0-5 pinned to `8dd226d7d`, maslow-hub 2.1.0-5 from `hands-in-hub` `1d98673`. Needs the repin below.
- `maslow-releases` `hands-v2` `81c5adf`: `local-release prepare` builds maslow-hands from the archive the recipe pins and bundles it in Hub (docs/local-release.md "Hub 2.x with Hands inside").
- `maslow-os-iso`: no change yet; see the runbook.

## Tests and verification

### At the Hands Live pin (`b34687ee2`)

- Hands engine, every `hands/test/*.test.mjs` run alone with `node --test` (110 files, Node 26.12.0): 1636 tests, 1628 pass, 0 fail, 8 skipped. Same skips as before: `connectors-bridge` 3, `launch` 1, `peers` 1, `wave3-integration` 1, `live` 1 (needs `HANDS_LIVE=1`), `model-catalog` 1. New files: `speech-live` 99/99, `live-wiring` 17/17, `speech-guards` 19/19, `speech-notes` 10/10, `speech-numwords` 11/11, `speech-realtime` 11/11; `overlay-protocol` 29/29 (two new), `speech` 23/23, `release-tree` 3/3.
- Overlay QML (`sh test/overlay-qml/run.sh`, offscreen): bar beside orb 8/8, live 9/9 (new), mic 9/9, orb bridge 8/8, overlay 7/7. With `NO_SHELL_IPC=1`: 8/8, live 8 pass + 1 skip (the orb-bridge case), 9/9, orb bridge skipped, 7/7.
- Not done: a package build, Hands Live on real audio or with the echo-cancel drop-in, the overlay in a real Quickshell.

### At the earlier pin (`7bee467ea`)

- Hands engine, every file in `hands/test/*.test.mjs` run alone with `node --test` (104 files): 1467 tests, 1459 pass, 0 fail, 8 skipped (recounted by the review; `peers` rerun alone: 7 pass, 1 skip). Skips: `connectors-bridge` 3 and `launch` 1 (laptop kit not in this tree), `peers` 1 (`hub/hands.py` not in this tree), `wave3-integration` 1 (Voice not running), `live` 1 (needs `HANDS_LIVE=1`), `model-catalog` 1 (no `evals-summary.json`, by design). Release tree (`release-tree.test.mjs`): 3/3. Overlay protocol: 27/27 (one new). New files: `host-commands` 40/40, `kb-intake` 15/15, `preferences` 17/17, `model-catalog` 3 pass + 1 skip.
- Overlay QML (`sh test/overlay-qml/run.sh`, offscreen): bar beside orb 8/8, mic 9/9, orb bridge 8/8, overlay 7/7. With `NO_SHELL_IPC=1`: 8/8, 9/9, orb bridge skipped, 7/7. The `hands-v1` overlay in `NO_SHELL_IPC=1` mode fails `tst_mic.qml` at compile (`ShellIpc is not a type`).
- Shell tests: `assistant-launch-test.sh` (new) and `maslow-hands-enable-test.sh` (new) pass, and again at `7bee467ea` with the Hub-without-Hands paths (Super + H falls back to Voice; the enable step exits 0 after `hands status` only) and the settings-without-flag retry of `on`; at `7bee467ea` `first-run`, `voice-launch`, `hyprland-binding-conflicts`, `keybindings-menu`, `hyprland-default-config`, `migrate-scope` and `migrate-wrapper` were rerun one at a time and pass; `first-run`, `preinstalls`, `maslow-slim-defaults`, `cups-hardening`, `default-apps`, `preinstalled-agent`, `migrate-scope`, `migrate-notify`, `migrate-wrapper`, `provision-user`, `hyprland-binding-conflicts`, `keybindings-menu`, `voice-launch`, `hyprland-default-config` and the other migration-scanning tests pass. `config`, `snapper` and `unowned-system-paths` fail only on "omarchy-pkgs checkout found", the same environment-only failures recorded on `main` on October 20. `./test/cli` passes. `default/hypr/bindings/utilities.lua` parses with `luac -p` (5.1 and 5.4) and `luajit`; it was not loaded by a running Hyprland (the checkout is not the live config).
- Not done: `./test/all`, a package build, namcap, an ISO, VM or native installation, Super + H in a running session, the overlay in a real Quickshell on a `main` shell.

## Delivery record

- `hands-v2` pushed to `origin` (`letsgomaslow/maslow-os`); the remote tip is the documentation commit after the pin `b34687ee2` (check with `git ls-remote origin hands-v2`; a commit cannot name its own hash). CI: `.github/workflows/maslow.yml` runs only on a push to `main` and on pull requests to `main`, so the branch push started no run (`gh run list --branch hands-v2` is empty, as it is for `hands-v1`); it runs when the owner approves a PR. No PR opened, nothing merged. PRs and merges need the owner's OK.

## Fresh-ISO rebuild runbook

Exact inputs at writing:

- Runtime source (`/omarchy-source`): maslow-os `hands-v2` at `b34687ee2a40f757b1272bbfa897d86778c85a05` or its documentation tip (after review and merge, the merged `main` commit).
- Hands archive: `git -C maslow-os archive --format=tar --prefix=maslow-os/ -o maslow-os-b34687ee2.tar b34687ee2a40f757b1272bbfa897d86778c85a05` (git 2.56), SHA-256 `9780945aabc6728b9ed41d078785273d82c48a3bf1964cedee572a6c715ce932`. (The same command for the previous pin `7bee467ea` still gives `ecb41428…5bea`.)
- Hub source: maslow-hub `hands-v2` `00e9c369e79e67ea4b4b3c7b947d09886094876d` (lean Hub plus `ENGINE_UPDATE_NEEDED`); `git -C maslow-hub archive --format=tar --prefix=maslow-hub/ 00e9c369e79e67ea4b4b3c7b947d09886094876d` gives SHA-256 `d92c7e8f58d8ff5300523611c11f203caa9753ab4757d846e075956837ac3bdb` (the same command for `44c0265` still gives `0bb88329…5ff6`). Hub `b1404a1` or a newer `hands-v2` head also works; `00e9c36` is the one recorded.

Steps, in dependency order:

1. **maslow-os.** Owner reviews `hands-v2`; PR to `main` with `--repo letsgomaslow/maslow-os` once approved. If the merge changes the commit, recompute the archive and its SHA-256 from the merged commit.
2. **maslow-os-pkgs** (new branch from `hands-v1`): `pkgbuilds/maslow-hands` `pkgrel=6`, `_hands_commit=b34687ee2a40f757b1272bbfa897d86778c85a05`, `_hands_archive_sha256=9780945aabc6728b9ed41d078785273d82c48a3bf1964cedee572a6c715ce932`, `bubblewrap` in `depends` (done on maslow-os-pkgs `hands-v2`). `pkgbuilds/maslow-hub` 2.1.0-6 from maslow-hub `hands-v2` `00e9c36`, bundling maslow-hands 0.1.0-6. PR to `maslow` after the owner's OK.
3. **Package checks** (on the built archives): `bsdtar -xOf maslow-hands-0.1.0-6-any.pkg.tar.zst .PKGINFO | grep '^depend'` shows `bubblewrap`; `pacman -Qlp` lists `/usr/lib/maslow-hands/bin/hands-prefs`, `/usr/lib/maslow-hands/lib/desktop/commands.mjs`, `/usr/lib/maslow-hands/lib/knowledge/intake.mjs`, `/usr/lib/maslow-hands/lib/memory/preferences.mjs`, `/usr/lib/maslow-hands/lib/speech/live.mjs`, `/usr/lib/maslow-hands/config/pipewire/60-maslow-aec.conf` (shipped as a file only; nothing under `/etc/pipewire` or `/usr/share/pipewire`), `/usr/lib/systemd/user/maslow-hands.service` and `/usr/share/maslow/plugins/maslow.hands/0.1.0/maslow.hands/Service.qml`, and no `eval-driver`, `dev-script`, `evals-summary.json`, `hands-fixture-sock.mjs`, `maslow-handsctl` or `hands-uninstall`; `/usr/share/maslow-hands/source.json` names the pinned archive and commit; the recipe's `check()` passes; namcap.
4. **Signed channel** (maslow-releases `hands-v2`, docs/local-release.md): `python3 tools/local-release.py verify`; publish the 2.0.3 seed first if the channel still lacks it; then `python3 tools/local-release.py prepare --source-sha 00e9c369e79e67ea4b4b3c7b947d09886094876d --recipe-sha <maslow-os-pkgs commit from step 2> --note "Maslow Hub 2.1.0 (2.1.0-6) with Maslow Hands 0.1.0-6"`; `verify --candidate <run>/candidate`. The **owner** reviews `review.json` (`hands.sourceCommit`, `hands.archiveSha256`, `hands.package.sha256`) and approves its printed `reviewSha256`; then a person runs `publish --candidate <run>/candidate --approve <reviewSha256>` and **the owner types the passphrase** at OpenSSL's prompt (never stored or passed); then `verify`. Rehearse with `--no-push` first if wanted.
5. **maslow-os-iso** (new branch from the branch the last candidate was built from, `codex/iso-blockers-20261017`): add `maslow-hands` to `omarchy_local_packages` in `builder/local-packages.sh`; in `builder/build-omarchy-packages.sh` pass `MASLOW_HANDS_ARCHIVE=/maslow-hands-reviewed.tar` (mount the step 1 archive there, as `/maslow-voice-reviewed.tar` is mounted) and build maslow-hands with `--syncdeps` (its `check()` runs `/usr/bin/node`); `omarchy_local_dependencies` then adds its external dependencies (`nodejs>=26`, `wtype`, `grim`, `python-gobject`, `at-spi2-core`, `iproute2`, `pipewire-audio`, `espeak-ng`, `bubblewrap`, …) to the offline mirror; `check-package-file-overlap.sh` must pass with maslow-hands added. The ISO's Hub build sets no `MASLOW_HANDS_BUNDLE`, so its Hub package carries no Hands bundle there; if a later build sets one, the bundle's opaque files under `/usr/share/maslow-hub/hands/` must not overlap maslow-hands. Keep the Hub build on `MASLOW_HUB_SRC` = maslow-hub `hands-v2` `00e9c36`. Separate PR to `maslow`.
6. **ISO build and acceptance** (other laptop, Docker; this machine is too small): build from the exact checkouts and record every commit and the ISO SHA-256. In the QEMU/TCG harness, before any `omarchy update`: `~/.local/state/omarchy/first-run.log` has "Completed: turn on Maslow Hands"; `systemctl --user is-enabled maslow-hands` is `enabled` and the unit is active; `~/.local/state/maslow-hands/enabled` exists and `settings.json` says `"profile": "desktop"`; `omarchy-shell shell listPlugins` shows `maslow.hands` enabled and the journal has no `ShellIpc is not a type`; Super + H opens Hub on the Hands page; the menu and `omarchy launch voice` still open Voice and Super + Shift + H opens extended Voice; Hub's Voice entry points are hidden and lean is on (`maslow-hubctl --json hands features get` shows `voice: false`, `lean: true`); `~/.local/state/maslow-hands/status.json` has `speechLive: true`; with an OpenRouter key and speech on, a tap on the Hands mic opens a live session (`status.speech.live` goes `connecting` then `live`), and without the drop-in it is half-duplex; after installing the drop-in (Hands Live section) `pw-dump` shows `maslow.aec.source`.

## Remaining gates

- Hands Live has source-test evidence only from this tree: no real-audio session, cost check or echo-cancel run on a fresh install. The drop-in stays a manual step; whether a later release installs it is open (owner).

- Owner OK for every PR (maslow-os `hands-v2` → `main`, maslow-os-pkgs, maslow-hub `hands-v2` → `main`, maslow-releases, maslow-os-iso) and for publishing.
- Upstream `quattro` merge (owner decision). Without it the overlay works, but the orb bridge is not discoverable and `omarchy-shell` reaches the overlay's development IPC through `qs ipc` rather than the shell socket.
- `bubblewrap` in the maslow-hands recipe (runbook step 2 adds it to `depends`; until then nothing guarantees it, though `glycin`, `gnome-desktop` and `webkit2gtk-4.1` pull it in here).
- The Hands node tests are not in CI: `test/all` runs only `test/cli` and `test/shell`, and CI uses Node 22 while Hands needs Node 26. Already so on `hands-v1`. Open: a CI job on Node 26 that runs `hands/test/*.test.mjs` one file at a time.
- Version skew: with a Hub that lacks Hands (for example Hub `main` `8ee94f7`), Super + H now stays on Voice and first run skips Hands quietly; Hands then needs Hub `hands-v2` and a manual `maslow-hubctl hands setup`/`on` (or Hub's Hands page). The migration runs only once, so it does not cover a Hub upgraded later.
- The kiosk copy of the overlay lacks the two-id code and the `shellIpc()` guard.
- No package, ISO, VM or native evidence; no visual check of Super + H.

## Next action

Owner review of maslow-os `hands-v2` at `b34687ee2` (Hands Live) and maslow-hub `hands-v2` `00e9c36` (lean Hub); maslow-os-pkgs `hands-v2` is already repinned to both (runbook step 2), so next is a package build and the checks in step 3 on a machine that can build.
