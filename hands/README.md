# Maslow Hands

Maslow Hands is the Maslow AI-OS assistant that works the screen for the person in front of it. Given a goal ("open the quote for Acme and add a 5% discount"), it reads the page or the desktop, shows a pointer and the next step, and either guides the person through it (Guide) or does the steps itself (Do). Anything that sends, pays, deletes or publishes stops at an Allow/Cancel card that only a finger on the overlay can approve. It is driven from Hub (the Hands page and setup) and from its own overlay; Maslow Voice stays installed but hidden, and Hands replaces it as the assistant.

This folder is the packaged copy. The engine is a Node 26 program with no npm dependencies; the overlay is a Quickshell service plugin.

## Layout

| Path | What it is |
| --- | --- |
| `bin/hands.mjs` | The engine and its CLI (`hands.mjs serve` runs the engine; `status`, `start`, `stop` and friends talk to a running one over `$XDG_RUNTIME_DIR/maslow-hands/hands.sock`). |
| `bin/hands` | Kiosk launcher: starts `hands.mjs` on the mise Node 26 with the 128 MB heap cap. The packaged unit calls `/usr/bin/node` directly instead. |
| `bin/hands-atspi`, `bin/hands-desktop-probe`, `bin/hands-kb`, `bin/hands-prefs`, `bin/hands-probe.mjs`, `bin/hands-recipes`, `bin/hands-url-catcher/` | Helpers the engine and Hub run: AT-SPI reader, desktop capability probe, knowledge base (index, and `add-url`/`add-file`/`list`/`remove` for the owner's notes and references), preferences (list, add, remove, accept or refuse what Hands suggests), brain probe, brain model lists and checks, and the `xdg-open` catcher for sign-in links. Hub 2.1 (maslow-hub `hands-v2`) runs `hands-kb` and `hands-prefs` with `--json`. |
| `bin/maslow-handsctl`, `bin/hands-uninstall` | Kiosk only. `maslow-handsctl` is the kiosk's Hub helper wrapper (it loads `kiosk/hands/hub/hands.py`, which is not in this folder; packaged installs use `/usr/bin/maslow-hubctl` from `maslow-hub`). `hands-uninstall` is the kiosk rollback. A package should not install either. |
| `lib/` | The engine: socket server and peer checks (`lib/server/`), the agent loop and tools (`lib/agent/`), Chrome over CDP (`lib/cdp/`), desktop input and AT-SPI (`lib/desktop/`), access modes and the write gate (`lib/access/`), risk and policy rules (`lib/risk/`, `lib/policy/`), brains (`lib/providers/`), connectors and MCP (`lib/connectors/`, `lib/mcpc/`), Connections v1 (`lib/connect/`: Maslow Connect servers in the MCP registry, read-only and dark until Connect's launcher is verified, and the account-read taint), saved steps and the swappable memory backend (`lib/memory/`, `lib/memory/backend.mjs`), speech (`lib/speech/`: push-to-talk, and Hands Live, the realtime voice session in `lib/speech/live.mjs`, documented in `lib/speech/WIRING.md`). On the desktop profile only: `run_command` and `launch_app` (`lib/desktop/commands.mjs`: each command headless in its own transient user scope inside a bubblewrap sandbox with a read-only root and home, writable work folders, `/run` hidden and an allowlisted environment; `launch_app` takes files and https addresses only), knowledge intake (`lib/knowledge/intake.mjs`) and preference memory (`lib/memory/preferences.mjs`). The router (`lib/providers/router.mjs`) gives a desktop the owner audience and its plan brain, and a backup brain when the plan cannot start. `lib/types.md` is the protocol reference. |
| `config/` | Shipped defaults (apps, connectors, model catalog per platform: OpenRouter, Claude Code and Codex rows with Recommended and eval tags, prices, Odoo allowlist). `config/pipewire/60-maslow-aec.conf` is the PipeWire echo-cancel drop-in Hands Live uses for barge-in; nothing installs it (see Hands Live below). `config/evals-summary.json` is development data and is not here: nothing in the engine reads it, and Hub's "Why these models" reads Hub's own copy (maslow-hub `config/`). The engine reads `~/.local/state/maslow-hands/config/` first, then `/usr/share/maslow-hands/defaults/`, then this folder (`lib/paths.mjs configDirs`). |
| `systemd/maslow-hands.service` | The packaged user unit (system Node, tree under `/usr/lib/maslow-hands`, no dev environment). Not enabled by default; Hub's setup enables it, and it stays inert until `~/.local/state/maslow-hands/enabled` exists. |
| `ui/` | The overlay plugin, id `maslow.hands`: the pointer, the Hands bar with Stop, the Allow/Cancel card, the touch catcher and hold-to-talk. |
| `test/` | `node --test` suites for the engine and the overlay's protocol half, plus offscreen QML tests in `test/overlay-qml/`. |
| `THIRD_PARTY_NOTICES.md` | Notices for code and designs taken from other projects. |

## How it is packaged

The `maslow-hands` recipe lives in `letsgomaslow/maslow-os-pkgs`, like every other package; this folder is its source. The paths below are the ones the engine (`lib/paths.mjs`) and Hub's installer (`maslow-hub` `helper/hands_delivery.py`) expect:

- `bin/`, `lib/`, `config/` and `package.json` go to `/usr/lib/maslow-hands/` (leaving out `bin/maslow-handsctl` and `bin/hands-uninstall`). The engine detects a packaged install from that root (`isPackagedInstall`).
- The package ships no mock ERP, so it names no mock-ERP origin either: the recipe drops `devOrigin` from `config/odoo.json` and every loopback origin from `config/apps.json`, and a packaged engine opens `about:blank` (`lib/cdp/launch.mjs` `PACKAGED_DEFAULT_URL`) when a run names no page, where a checkout opens the laptop mock ERP on `http://127.0.0.1:8765/odoo`.
- Defaults a later release wants to override without touching the tree go to `/usr/share/maslow-hands/defaults/`.
- `systemd/maslow-hands.service` goes to `/usr/lib/systemd/user/maslow-hands.service`, with no `.wants` link and no preset.
- `ui/` goes to `/usr/share/maslow/plugins/maslow.hands/<pkgver>/maslow.hands/`, with `maslow.hands/manifest.json` one level up and its entry points prefixed `<pkgver>/maslow.hands/` (QML caches components by URL; the last folder keeps the name `maslow.hands` for `pluginIdFor`). The shell accepts `maslow.*` ids only from `/usr/share/maslow/plugins/<id>/`, the same place `maslow.voice` and `maslow.hub` are installed; user plugins under `~/.config/omarchy/plugins/` may not use them. Hub's setup runs `omarchy-shell shell setPluginEnabled maslow.hands true`.
- `THIRD_PARTY_NOTICES.md` goes to `/usr/share/licenses/maslow-hands/` with the repository `LICENSE`.

The runtime dependency is `nodejs` 26 or newer from `[extra]`; `run_command` also needs `bubblewrap` (`/usr/bin/bwrap`; without it the tool refuses with a clear error), so the recipe should depend on it. The overlay needs Quickshell's Hyprland and Wayland modules and `grim` for screen captures. It uses the shell's `qs.Commons` `IpcRegistry` (and registers its development IPC there, as `ShellIpc` does) only when the shell has it: those come with upstream quattro, which this repository's `shell/Commons` does not have yet, and without them the overlay still loads, with a plain `IpcHandler` for its development IPC and no orb bridge entry (`NO_SHELL_IPC=1 sh test/overlay-qml/run.sh` checks that).

Run the tests from this folder, one file at a time on small machines:

    node --test test/engine.test.mjs
    bash test/overlay-qml/run.sh

## Hands Live (realtime voice)

On the desktop profile, with speech on, the mic button opens a realtime voice session (`lib/speech/live.mjs`; protocol op `live {action: start|pause|resume|end}`, overlay only; `status.speech.live` and `status.speech.pending_confirm`). A tap starts, pauses or resumes it, a double tap ends it (or stops a run when no session is up), and a hold is push-to-talk as before. Starting or changing a task by voice after page text was read needs a short spoken yes, shown on a plain-text confirmation card. A kiosk (kiosk profile, or the Omarchy kiosk flag) never opens a session.

Defaults (`lib/settings.mjs` `LIVE_DEFAULTS`, the `speech.live` block Hub writes): on whenever speech is on; model `openai/gpt-realtime-2.1` through OpenRouter; VAD turns (600 ms of silence), barge-in `auto`; the screen only through the `ask_brain` describe call (`screen: ask_brain`, vision model `anthropic/claude-haiku-5.5`; never for a tainted or ERP run); the realtime socket renewed in place every 25 minutes (`maxSessionMin`, 5 to 28; a hold during the swap stays in the session), the session ended after 3 idle minutes (1 to 4); a daily budget of USD 2 (0 to 50). `status.json` carries `speechLive: true`, and Hub writes `speech.live` only when the engine code on disk has Hands Live (otherwise `ENGINE_UPDATE_NEEDED`: update the package; a restart will not help) and a running engine reads it (otherwise `ENGINE_RESTART_NEEDED`). Numbers are spoken as words, in Live and in push-to-talk replies.

Echo cancellation is optional and not installed by the package: without it Hands Live is half-duplex (no barge-in). To add it, as the desktop user and with no run active (the restart cuts every app's audio for a moment):

    install -Dm644 /usr/lib/maslow-hands/config/pipewire/60-maslow-aec.conf ~/.config/pipewire/pipewire.conf.d/60-maslow-aec.conf
    systemctl --user restart pipewire pipewire-pulse wireplumber

(From a checkout, the file is `hands/config/pipewire/60-maslow-aec.conf`.) It adds the virtual nodes `maslow.aec.source` and `maslow.aec.sink` without making them the defaults; `lib/speech/duplex.mjs` `aecAvailable()` finds them with `pw-dump`. To revert, delete that file and run the same restart.

## Fresh installs: Hands is the assistant

- `install/omarchy-base.packages` lists `maslow-hands` next to `maslow-hub`, so the ISO installs it. The ISO builds it as a local package from the `maslow-os-pkgs` recipe, like `maslow-hub` (`maslow-os-iso` `builder/local-packages.sh`).
- First run (`bin/omarchy-provision-first-run`, optional step "turn on Maslow Hands") runs `install/user/first-run/enable-maslow-hands.sh`: Hub's `maslow-hubctl hands setup` (private state directory, desktop settings, knowledge folders, `maslow-hands.service` enabled, the overlay on), then `maslow-hubctl hands on` (the `~/.local/state/maslow-hands/enabled` flag and the engine started). It does nothing without `maslow-hands` and `maslow-hubctl`, or when the installed Hub does not support Hands (`maslow-hubctl --json hands status` fails; not reported as a failed step). It acts only on a genuinely first run, where no `~/.local/state/maslow-hands/settings.json` exists yet: existing settings are the user's choice, so Hands that is on stays on and Hands turned off in Hub stays off. The one exception is settings the script itself just created (it writes `first-run-pending` next to them, holding their revision) whose `hands on` did not finish: a later run retries only `hands on`, and only while the settings are still at that revision and the kill switch is not engaged; any change in Hub since (Off, Stop, a setting) removes the marker and leaves Hands off. Hub refuses kiosks and the laptop test kit.
- Migration `migrations/1798330752.sh` runs the same step once, when the update carrying it is applied, on installs that already have `maslow-hands` then; it turns Hands on only where no Hands settings exist yet, so a user who turned Hands off stays off. A package installed later does not trigger it; Hub's Hands page turns Hands on in that case.
- Super + H runs `omarchy-launch-assistant`: Hub's Hands page (`omarchy-launch-hub hands`) when `maslow-hands` is installed and the installed Hub supports Hands (`maslow-hubctl --json hands status` succeeds), Voice otherwise. Voice stays installed and reachable: plain Voice from the menu and `omarchy launch voice`, extended Voice on Super + Shift + H. Hub hides Voice by default (`features.voice` off).

## One overlay, two ids

The same `ui/` source runs packaged as `maslow.hands` and on kiosks as the user plugin `kiosk.hands-overlay`. `Service.qml` takes its id from the directory the shell loaded it from (`Protocol.js` `pluginIdFor`): `maslow.hands` there, `kiosk.hands-overlay` for every other directory name. Its development IPC target (`omarchy-shell <id> fixture|clear|status`) and the disabled registry entry a patched Voice orb finds the bridge under (`<id>/orb-bridge`) follow that id. The engine never checks a plugin id: it recognises the overlay by its process (`/usr/bin/quickshell` or `/usr/bin/qs`, `lib/server/runs.mjs` `OVERLAY_EXES`), which is the same for both. Only one overlay holds the role at a time: the first to subscribe gets it and any other is refused with `UI_TAKEN` until that one disconnects (`lib/server/runs.mjs` `subscribe`). Even so, retire the laptop test kit (Hub's retire-kit, or `laptop/uninstall`) before installing the package on a machine that has it: the kit's own `~/.config/systemd/user/maslow-hands.service` shadows the packaged unit.

## Kiosks

The kiosks (NYC, Quakertown) do not use this copy. They run Hands from the `img-kiosk-nyc-config` repository: the engine from `kiosk/hands/` on the mise Node with its own `maslow-hands.service`, and the overlay as the user plugin `omarchy/plugins/kiosk.hands-overlay`, together with the kiosk Hub page, the Voice patch and the development tools left out here (mock ERP, eval, bench, laptop kit). Changes made here should go back to that repository too, and the other way round, until the kiosks move to the package. Hands Live in the overlay came from the kiosk copy (`kiosk.hands-overlay` at img-kiosk-nyc-config `4b465de`). Two overlay changes made here are not in the kiosk copy yet: the two ids (`Protocol.js` `pluginIdFor`, `orbBridgeTarget`) and loading without `IpcRegistry`/`ShellIpc` (`Service.qml` `shellIpc()`).

## License

See [LICENSE](LICENSE).
