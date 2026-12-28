import QtQuick
import Quickshell
import Quickshell.Io
import "Protocol.js" as P

// Where the Voice orb is and whether Voice asks for reduced motion, read
// (never written) from ~/.local/state/maslow-voice/settings.json. The orb
// rect uses Voice's own orbPixel formula with the conversation diameter
// (88), because Hands keeps a conversation open (ux.md §3).
//
// Wave 3 (kiosk/hands/design/WAVE3.md §4.2): the orb patch can draw the orb
// bigger. Its size is read (never written) from
// $XDG_STATE_HOME/maslow-hands/orb.json, so the orb rect, the hole in the
// mask and the pointer's start match the orb on screen. A file that cannot be
// read keeps the last good size; no file at all is size 1. While Hands works
// the orb sits at its side position (the full-screen orb docks), so the side
// rect is the only one the overlay needs.
//
// The size only applies where the orb patch is installed (judge finding O1-3): on a
// stock orb (the NYC kiosk, by design) orb.json is ignored and the size is 1. The
// patch is found the way the shell finds Voice's panel: manifest.json entryPoints.panel,
// then OrbStage.qml with the patch marker beside it. Read once when the overlay loads,
// not watched: voice-patch/orb apply and revert reload all shell plugins together, so
// what is read here is what Voice loaded.
Item {
  id: geo

  property real screenWidth: 540
  property real screenHeight: 960
  property var settings: null
  /** The size saved in orb.json (last good value). */
  property real savedScale: 1
  property string voicePluginDir: P.VOICE_PLUGIN_DIR
  property bool orbPatched: false
  /** The size the orb is drawn at: orb.json's on a patched orb, else 1. */
  readonly property real orbScale: orbPatched ? savedScale : 1

  readonly property var orbRect: P.orbRect(settings, screenWidth, screenHeight, P.ORB_HELD, orbScale)
  readonly property var orbHole: P.orbHole(orbRect)
  readonly property bool reducedMotion: settings !== null && settings.reduced_motion === true

  function stateHome() {
    var x = Quickshell.env("XDG_STATE_HOME")
    return x && x.charAt(0) === "/" ? x : Quickshell.env("HOME") + "/.local/state"
  }

  FileView {
    path: Quickshell.env("HOME") + "/.local/state/maslow-voice/settings.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      try {
        var s = JSON.parse(text())
        geo.settings = s !== null && typeof s === "object" ? s : null
      } catch (e) {
        geo.settings = null
      }
    }
    onLoadFailed: geo.settings = null
  }

  FileView {
    path: geo.stateHome() + "/maslow-hands/orb.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      var s = P.orbScaleFrom(text())
      if (s !== null) geo.savedScale = s
    }
    // Missing (never resized): size 1. Any other failure keeps the last good size.
    onLoadFailed: function(error) { if (error === FileViewError.FileNotFound) geo.savedScale = 1 }
  }

  /** Look for the orb patch again (tests; the plugin reload does it in the shell). */
  function checkOrbPatch() { voiceManifest.reload() }

  FileView {
    id: voiceManifest
    path: geo.voicePluginDir + "/manifest.json"
    printErrors: false
    onLoaded: {
      var dir = P.voiceEntryDir(text())
      if (dir === null) { geo.orbPatched = false; return }
      orbStageFile.path = geo.voicePluginDir + "/" + dir + "/OrbStage.qml"
      orbStageFile.reload()
    }
    onLoadFailed: geo.orbPatched = false
  }
  FileView {
    id: orbStageFile
    printErrors: false
    onLoaded: geo.orbPatched = P.orbPatchMarked(text())
    onLoadFailed: geo.orbPatched = false
  }
}
