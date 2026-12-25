import QtQuick
import Quickshell
import Quickshell.Wayland
import "Protocol.js" as P

// Maslow Hands pointer layers (kiosk/hands/design/WAVE2.md §6): one
// click-through layer window per screen, each drawing the Drop (Fingertip) and
// the press marks when the engine's point is on that screen. The main overlay
// window (Service.qml) keeps the bar, card, catcher and guide ring.
//
// Each window has namespace `maslow-hands-pointer`, layer Overlay, no keyboard
// focus and an EMPTY input mask: it never takes a touch or a click, so it is
// never in the engine's way either (lib/access/modes.mjs skips it in
// checkPoint and in coverRects). It is unmapped whenever the overlay is not
// shown, and draws nothing while the engine takes a screenshot (ui.shot).
//
// Points with a `monitor` are monitor-local logical px on that screen; no
// monitor means the main screen (the Chrome route). The Drop reaches out of
// the orb on the main screen; on any other screen it grows and shrinks in
// place, since the orb is not there.
Item {
  id: pointerLayer

  property Tokens tk
  property var ui: P.emptyUi()
  // The overlay is up (connected, a run on, not on workspace 1, not silent).
  property bool shown: false
  // Name of the screen the main window is on ('' = unknown: the first screen).
  property string mainName: ""
  // The orb on the main screen, main-screen px (VoiceGeometry.orbRect).
  property var orbRect: null

  readonly property var screens: P.screensFrom(Quickshell.screens, mainName)
  readonly property var windows: variants.instances
  // Where the Drop is now ('' = nowhere): for the IPC status and the tests.
  property string activeScreen: ""

  Component {
    id: pressMark
    PressMark { }
  }

  Variants {
    id: variants
    model: Quickshell.screens

    delegate: Component {
      PanelWindow {
        id: pw
        required property var modelData
        screen: modelData
        readonly property string screenName: modelData && typeof modelData.name === "string" ? modelData.name : ""
        readonly property var info: P.screenNamed(pointerLayer.screens, screenName)
        property alias tip: dropTip
        property alias marks: markLayer
        // Presses drawn on this screen (tests and the IPC status).
        property int pressCount: 0

        visible: pointerLayer.shown
        anchors { top: true; right: true; bottom: true; left: true }
        color: "transparent"
        exclusionMode: ExclusionMode.Ignore
        WlrLayershell.layer: WlrLayer.Overlay
        WlrLayershell.namespace: "maslow-hands-pointer"
        WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
        // Empty: no input region at all, every touch and click goes through.
        mask: Region { }

        // Bottom to top: press marks, pointer. Both hide for the screenshot.
        Item { id: markLayer; anchors.fill: parent; visible: !pointerLayer.ui.shot }

        Fingertip {
          id: dropTip
          visible: !pointerLayer.ui.shot && opacity > 0.001
          tk: pointerLayer.tk
          onLanded: function(x, y) {
            pw.pressCount += 1
            pressMark.createObject(markLayer, { tk: pointerLayer.tk, x: x, y: y })
          }
        }
      }
    }
  }

  function each(fn) {
    var ws = variants.instances
    var n = ws ? ws.length : 0
    for (var i = 0; i < n; i++) if (ws[i]) fn(ws[i])
  }

  function windowOn(name) {
    var found = null
    if (!name) return null
    each(function(w) { if (!found && w.screenName === name) found = w })
    return found
  }

  /** The tip on a screen by name, or null (tests). */
  function tipOn(name) {
    var w = windowOn(name)
    return w ? w.tip : null
  }

  function setState(guide, waiting, paused) {
    each(function(w) { w.tip.guide = guide; w.tip.waiting = waiting; w.tip.paused = paused })
  }

  function hideAll() {
    each(function(w) { w.tip.hide() })
    activeScreen = ""
  }

  function freezeAll() {
    each(function(w) { if (w.tip.shown) w.tip.freeze() })
  }

  /** Back into the orb on the main screen; elsewhere shrink where it is. */
  function sendHome(w) {
    if (!w.tip.shown) return
    if (w.info && w.info.main && orbRect) {
      var back = P.orbEdge(orbRect, w.tip.x, w.tip.y, P.ORB_HELD)
      w.tip.returnTo(back.x, back.y)
    } else {
      w.tip.returnTo(w.tip.x, w.tip.y)
    }
  }

  function goHome() {
    each(sendHome)
    activeScreen = ""
  }

  /**
   * Drive every screen's Drop from a snapshot. `frozen`: a pause is on or was
   * asked for, so a shown Drop stays where it is.
   */
  function sync(ui, frozen) {
    var on = P.pointerScreen(ui, screens)
    // A visible cursor on a monitor no screen has (unplugged, not yet listed): draw it nowhere.
    var lost = !on && !!ui && ui.mode !== "guide" && !!ui.cursor && ui.cursor.visible
    if (on || lost) activeScreen = on
    each(function(w) {
      var goal = P.pointerGoalOn(ui, w.info)
      if (!goal) {
        // The Drop moved to another screen (or to none): this one lets go of it.
        if (lost || (on && on !== w.screenName)) sendHome(w)
        return
      }
      if (frozen) { if (w.tip.shown) w.tip.freeze(); return }
      if (!w.tip.shown) {
        if (w.info && w.info.main && orbRect) {
          var e = P.orbEdge(orbRect, goal.x, goal.y, P.ORB_HELD)
          w.tip.reachFrom(e.x, e.y, goal.x, goal.y, goal.mirrored)
        } else {
          w.tip.reachFrom(goal.x, goal.y, goal.x, goal.y, goal.mirrored)
        }
        return
      }
      if (goal.x !== w.tip.destX || goal.y !== w.tip.destY) w.tip.goTo(goal.x, goal.y, goal.mirrored)
    })
  }

  /** A press the engine made: drawn on the screen it names ('' = main), nowhere if unknown. */
  function press(x, y, monitor) {
    var w = windowOn(P.screenFor(monitor || "", screens))
    if (w) w.tip.press(x, y)
  }
}
