pragma Singleton
import QtQuick
QtObject {
  property var sent: []
  property var files: ({})
  property var env: ({ HOME: "/nonexistent-home", XDG_RUNTIME_DIR: "/nonexistent-run" })
  property int workspace: 4
  property bool engineUp: true
  property bool kbShown: true
  property QtObject socket: null
  // Quickshell.screens: logical px; the first is where the main window is (its stub screen is null)
  property var screens: [{ name: "eDP-1", width: 540, height: 960 }]
  function feed(line) { socket.parser.read(line) }
}
