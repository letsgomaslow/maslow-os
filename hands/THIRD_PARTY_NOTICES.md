# Third-party notices

Maslow Hands is written for this kiosk. Where code or a closely followed design
was taken from another project, its licence notice is kept below. Append an
entry per source; do not overwrite earlier ones.

Format per entry: project, URL or local source, licence, files in this tree that
use it, and the full copyright and licence notice.

## airglide

- Source: airglide (scratch clone, commit 6f4d35b336a0e71707e3e335dca7c6b1edd54aac),
  `Sources/Airglide/ReviewPolicy.swift`
- Licence: MIT
- Used in: `lib/risk/categories.mjs` (consequence category names; the outbound,
  deletion, financial and setting label keyword lists, adapted and extended),
  `lib/risk/policy.mjs` (target fingerprint idea: re-check the control before
  acting). No Swift code was copied; the lists were re-typed as JavaScript data.

```
MIT License

Copyright (c) 2026 Airglide contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## mcp-remote 0.19.0 (optional external program, wave 2)

- **What:** `mcp-remote` by Glen Maddern (github.com/geelen/mcp-remote), **MIT**, version **0.19.0**
  pinned (npm integrity `sha512-AUXj8NK0hNhpJRICZaWaHl6O7pbg7TnwMJi3viQuZAlKdmXfsfCgtJWhO+uHzmFcydOTBX8ltkI0G2VfulOZaw==`).
- **How it is used:** not part of Hands and not vendored. `laptop/hands-bridge-install` installs it on
  request, per user, into `~/.local/share/maslow-hands/bridges/mcp-remote-0.19.0` with
  `npm ci --ignore-scripts` from the committed `laptop/bridge/package-lock.json`, checks mcp-remote's
  integrity and the hash of every installed file (`laptop/bridge/TREE.sha256`), and records it in
  `INSTALLED`. The engine runs it as a separate process over stdio for the Canva and Miro connectors
  (design/WAVE2.md §4.2), and re-checks the file hash before it does; the engine itself keeps zero npm
  dependencies. `--remove` deletes it.
- **Its dependencies**, pinned by exact version and sha512 in the lockfile, all **MIT** (checked from
  the lockfile's `license` fields on 2026-12-21), each in its own `node_modules/<name>/` folder with
  its licence: `open` 10.2.0 (Sindre Sorhus; its bundled `xdg-open` has its execute bit removed by the
  installer), `undici` 7.30.5 (the Node.js project), `strict-url-sanitise` 0.0.1, `default-browser`
  5.5.1, `default-browser-id` 5.0.1, `bundle-name` 4.1.1, `run-applescript` 7.1.0, `define-lazy-prop`
  3.0.0, `is-docker` 3.0.0, `is-inside-container` 1.0.0, `is-wsl` 3.1.1 and `wsl-utils` 0.1.0.
- **No code from it is copied into Hands.**

## Maslow Voice 0.1.5-47 orb panel (wave 3, laptops only)

- Source: the installed package `maslow-voice` 0.1.5-47,
  `/usr/share/maslow/plugins/maslow.voice/0.1.5-47/Panel.qml` (plugin manifest: `"license": "MIT"`;
  package licence file `/usr/share/licenses/maslow-voice/LICENSE`, reproduced below)
- Licence: MIT
- Used in: `voice-patch/orb/originals/Panel.qml` (the stock copy, kept so `revert` never needs
  pacman) and `voice-patch/orb/panel.patch` (a small change to it); `voice-patch/orb/OrbStage.qml`
  and `OrbPrefs.js` are ours. Applied only on laptops by `laptop/voice`, never on a kiosk.

```
Copyright (c) David Heinemeier Hansson

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
