#!/bin/sh
# H19: run the kiosk.hands-overlay QML against stub Quickshell modules, offscreen.
# Nothing maps on the panel (QT_QPA_PLATFORM=offscreen, no Quickshell, no Wayland).
# The plugin is copied to a temp dir and its Quickshell-only lines (imports,
# layer-shell properties) are swapped for the stubs in ./stubs; everything else
# is the plugin's own code. Needs qt6-declarative's qmltestrunner (installed).
#   sh kiosk/hands/test/overlay-qml/run.sh          (about 13 s per test file)
# NO_SHELL_IPC=1 runs them against a qs.Commons without IpcRegistry and ShellIpc, as a shell
# older than upstream quattro has (maslow-os main): the overlay must still load and work. The
# orb bridge test is skipped there, since the bridge is found only through the registry.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
plugin=${HANDS_OVERLAY_DIR:-$here/../../ui}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -r "$here/stubs" "$work/"
if [ -n "${NO_SHELL_IPC:-}" ]; then
  sed -i -E '/^(singleton )?(IpcRegistry|ShellIpc) /d' "$work/stubs/qmldir"
  rm -f "$work/stubs/IpcRegistry.qml" "$work/stubs/ShellIpc.qml"
fi
cp "$here"/tst_*.qml "$work/"
# the engine fixtures (tst_orb_bridge.qml reads them with XMLHttpRequest)
cp "$here"/../fixtures/ui-*.jsonl "$work/"
cp -r "$plugin" "$work/plugin"
cd "$work/plugin"
for f in Service.qml HandsLink.qml VoiceGeometry.qml PointerLayer.qml $(ls OrbBridge.qml 2>/dev/null); do
  sed -i -E '/^import Quickshell/d; /^import qs\.Commons$/d; s#^import qs\.Commons as Commons#import "../stubs" as Commons#' "$f"
  sed -i '0,/^import QtQuick$/s##import QtQuick\nimport "../stubs"#' "$f"
done
sed -i -E '/anchors \{ top: true; right: true; bottom: true; left: true \}/d; /exclusionMode:/d; /WlrLayershell\./d' Service.qml PointerLayer.qml
sed -i -E 's/^    id: win$/    id: win\n    objectName: "win"/; s/^      id: bar$/      id: bar\n      objectName: "bar"/' Service.qml
sed -i 's/^Item {$/Item {\n  property alias linkObj: link\n  property alias winObj: win\n  property alias pointersObj: pointers\n  property alias geoObj: geo/' Service.qml
cd "$work"
# Every tst_*.qml in this directory runs, one qmltestrunner each (a fresh Bus per file).
# ONLY=<tst_name.qml> runs just that one. SHOT_DIR=<dir> keeps the screenshots (shot-*.png).
status=0
for t in tst_*.qml; do
  if [ -n "${ONLY:-}" ] && [ "$t" != "$ONLY" ]; then continue; fi
  if [ -n "${NO_SHELL_IPC:-}" ] && [ "$t" = "tst_orb_bridge.qml" ]; then echo "== $t (skipped: NO_SHELL_IPC)"; continue; fi
  echo "== $t"
  QML_XHR_ALLOW_FILE_READ=1 QT_QPA_PLATFORM=offscreen /usr/lib/qt6/bin/qmltestrunner -input "$t" || status=1
done
if [ -n "${SHOT_DIR:-}" ]; then cp shot-*.png "$SHOT_DIR/" 2>/dev/null || true; fi
exit $status
