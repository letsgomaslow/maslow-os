import QtQuick
import QtQuick.Shapes
import "Protocol.js" as P

// The Hands pointer: concept A "Drop" (kiosk/hands/design/pointer.md, owner
// decision 2026-12-21). A drop of the orb's own material, 64 x 64 logical,
// hotspot at its tip (6, 6). The item's (x, y) IS the hotspot; the art is
// drawn offset by -6, -6. Drawn with Shape/PathSvg so it follows the theme
// accent live; no MultiEffect, no layer, no shader.
//
// It is never in the input mask: it is drawn, not touchable.
//
// API: reachFrom(ex, ey, x, y, mirror), goTo(x, y, mirror), freeze(),
// returnTo(ex, ey), press(x, y), hide(). State: guide, waiting, paused, mirrored.
Item {
  id: tip

  property Tokens tk
  readonly property bool reduced: tk ? tk.reducedMotion : false
  readonly property var easeOut: tk ? tk.out : [0.23, 1, 0.32, 1, 1, 1]
  readonly property var easeInOut: tk ? tk.inOut : [0.645, 0.045, 0.355, 1, 1, 1]

  property color accent: tk ? tk.hand : "#6DC4AD"
  readonly property color topColor: Qt.tint(accent, Qt.rgba(1, 1, 1, 0.45))    // = VoiceOrb.topColor
  readonly property color bottomColor: Qt.tint(accent, Qt.rgba(0, 0, 0, 0.35)) // = VoiceOrb.bottomColor
  readonly property string dropPath: "M6 6L42.66 15.74A22 22 0 1 1 15.74 42.66Z"
  readonly property string guidePath: "M17.27 17.27L40.6 23.47A14 14 0 1 1 23.47 40.6Z"

  property bool guide: false
  property bool mirrored: false
  property bool waiting: false
  property bool paused: false

  // Logically out of the orb (reached and not yet returned).
  property bool shown: false
  property real destX: 0
  property real destY: 0
  property real glideEndsAt: 0
  property real lifeS: 1
  property real pressS: 1

  // Fired when a press lands (after the glide in flight finishes).
  signal landed(real x, real y)

  width: 0
  height: 0
  opacity: 0
  visible: opacity > 0.001

  // ------------------------------------------------------------ motion

  ParallelAnimation {
    id: glide
    NumberAnimation { id: gx; target: tip; property: "x"; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeInOut }
    NumberAnimation { id: gy; target: tip; property: "y"; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeInOut }
  }

  function startGlide(x, y, ms) {
    glide.stop()
    gx.from = tip.x; gx.to = x; gx.duration = ms
    gy.from = tip.y; gy.to = y; gy.duration = ms
    glideEndsAt = Date.now() + ms
    glide.start()
  }

  // Reach out: grow 0.6 -> 1 and fade in over 320 ms about the hotspot.
  ParallelAnimation {
    id: grow
    NumberAnimation { target: tip; property: "lifeS"; to: 1; duration: 320; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
    NumberAnimation { target: tip; property: "opacity"; to: 1; duration: 320; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
  }

  // Return: absorbed into the orb over the last 120 ms of a 320 ms glide.
  SequentialAnimation {
    id: shrink
    PauseAnimation { duration: 200 }
    ParallelAnimation {
      NumberAnimation { target: tip; property: "lifeS"; to: 0.6; duration: 120; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
      NumberAnimation { target: tip; property: "opacity"; to: 0; duration: 120; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
    }
    ScriptAction { script: { tip.shown = false; tip.lifeS = 1 } }
  }

  // Reduced motion: reach and return are a 120 ms fade in place.
  NumberAnimation {
    id: fade
    target: tip; property: "opacity"; duration: 120
    easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut
    onFinished: if (tip.opacity < 0.01) tip.shown = false
  }

  // Press: compress toward the tip, 0.86 over 90 ms, back over 140 ms.
  SequentialAnimation {
    id: pressAnim
    NumberAnimation { target: tip; property: "pressS"; to: 0.86; duration: 90; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
    NumberAnimation { target: tip; property: "pressS"; to: 1; duration: 140; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut }
  }

  property real pendingPressX: 0
  property real pendingPressY: 0
  Timer {
    id: pressDelay
    repeat: false
    onTriggered: {
      if (!tip.reduced) pressAnim.restart()
      tip.landed(tip.pendingPressX, tip.pendingPressY)
    }
  }

  function stopAll() {
    glide.stop(); grow.stop(); shrink.stop(); fade.stop(); pressAnim.stop(); pressDelay.stop()
  }

  function reachFrom(ex, ey, x, y, mirror) {
    stopAll()
    shown = true
    mirrored = mirror === true
    destX = x; destY = y
    pressS = 1
    if (reduced) {
      tip.x = x; tip.y = y; lifeS = 1
      glideEndsAt = Date.now()
      fade.to = 1; fade.restart()
      return
    }
    tip.x = ex; tip.y = ey
    lifeS = 0.6; opacity = 0
    startGlide(x, y, P.reachMs(P.dist(ex, ey, x, y)))
    grow.start()
  }

  // Retargetable: always starts from the live position. Mirroring is only
  // decided here, at the start of a glide, never mid-flight.
  function goTo(x, y, mirror) {
    if (!shown) return
    destX = x; destY = y
    if (mirror !== undefined) mirrored = mirror === true
    if (reduced) {
      glide.stop()
      tip.x = x; tip.y = y
      glideEndsAt = Date.now()
      return
    }
    var d = P.dist(tip.x, tip.y, x, y)
    if (d < 0.5) { glide.stop(); tip.x = x; tip.y = y; glideEndsAt = Date.now(); return }
    startGlide(x, y, P.glideMs(d))
  }

  // Stop in place the same frame (a visitor touched the page).
  function freeze() {
    glide.stop()
    pressDelay.stop()
    destX = tip.x; destY = tip.y
    glideEndsAt = Date.now()
  }

  function returnTo(ex, ey) {
    if (!shown) return
    stopAll()
    if (reduced) {
      lifeS = 1
      fade.to = 0; fade.restart()
      return
    }
    startGlide(ex, ey, 320)
    shrink.start()
  }

  function hide() {
    stopAll()
    shown = false
    opacity = 0
    lifeS = 1
    pressS = 1
  }

  function press(x, y) {
    pendingPressX = x; pendingPressY = y
    pressDelay.interval = Math.max(1, glideEndsAt - Date.now())
    pressDelay.restart()
  }

  // ------------------------------------------------------------ art

  // Waiting for Allow: the spot marks the exact point it will press.
  Item {
    id: spot
    opacity: tip.waiting ? 1 : 0
    Behavior on opacity { NumberAnimation { duration: tip.reduced ? 0 : 120; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut } }
    Rectangle { x: -9.5; y: -9.5; width: 19; height: 19; radius: 9.5; color: "#FFFFFF" }
    Rectangle { x: -7.5; y: -7.5; width: 15; height: 15; radius: 7.5; color: tip.tk ? tip.tk.navy : "#121D35" }
    Rectangle { x: -5; y: -5; width: 10; height: 10; radius: 5; color: tip.accent }
  }

  // Lifted 7 px off the target (away from the tip) while waiting.
  Item {
    id: lifter
    x: tip.waiting ? (tip.mirrored ? -7 : 7) : 0
    y: tip.waiting ? 7 : 0
    Behavior on x { NumberAnimation { duration: tip.reduced ? 0 : (tip.waiting ? 160 : 120); easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut } }
    Behavior on y { NumberAnimation { duration: tip.reduced ? 0 : (tip.waiting ? 160 : 120); easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut } }

    Item {
      id: art
      x: -6
      y: -6
      width: 64
      height: 64
      // All three scale about the hotspot (6, 6), so their order does not matter.
      transform: [
        Scale { origin.x: 6; origin.y: 6; xScale: tip.mirrored ? -1 : 1 },
        Scale { origin.x: 6; origin.y: 6; xScale: tip.lifeS; yScale: tip.lifeS },
        Scale { origin.x: 6; origin.y: 6; xScale: tip.pressS; yScale: tip.pressS }
      ]

      Shape {
        anchors.fill: parent
        preferredRendererType: Shape.CurveRenderer
        // 2 px white edge outside a 3 px navy band: one of the two always
        // gives at least 4:1 against any flat colour behind it.
        ShapePath {
          strokeColor: "#FFFFFF"; strokeWidth: 10; fillColor: "transparent"; joinStyle: ShapePath.RoundJoin
          PathSvg { path: tip.dropPath }
        }
        ShapePath {
          strokeColor: "#121D35"; strokeWidth: 6; fillColor: "transparent"; joinStyle: ShapePath.RoundJoin
          PathSvg { path: tip.dropPath }
        }
        ShapePath {
          strokeColor: "transparent"; strokeWidth: 0
          fillGradient: LinearGradient {
            x1: 23.1; y1: 17.5; x2: 48.1; y2: 59.3
            GradientStop { position: 0; color: tip.topColor }
            GradientStop { position: 0.32; color: tip.accent }
            GradientStop { position: 1; color: tip.bottomColor }
          }
          PathSvg { path: tip.dropPath }
        }
        ShapePath {
          strokeColor: "transparent"; strokeWidth: 0
          fillGradient: RadialGradient {
            centerX: 28.6; centerY: 25.9; centerRadius: 11.1; focalX: 28.6; focalY: 25.9
            GradientStop { position: 0; color: Qt.rgba(1, 1, 1, 0.28) }
            GradientStop { position: 1; color: Qt.rgba(1, 1, 1, 0) }
          }
          PathSvg { path: tip.dropPath }
        }
      }

      // Guide: hollow interior ("shows, never presses").
      Shape {
        anchors.fill: parent
        preferredRendererType: Shape.CurveRenderer
        opacity: tip.guide ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: tip.reduced ? 0 : 120; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut } }
        ShapePath {
          strokeColor: "transparent"; strokeWidth: 0; fillColor: "#FFFFFF"
          PathSvg { path: tip.guidePath }
        }
      }

      // Paused: the orb's own pause glyph, two navy bars on the body (37, 37).
      Item {
        opacity: tip.paused ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: tip.reduced ? 0 : 100; easing.type: Easing.Bezier; easing.bezierCurve: tip.easeOut } }
        Rectangle { x: 31; y: 30; width: 4; height: 14; radius: 1; color: "#121D35" }
        Rectangle { x: 39; y: 30; width: 4; height: 14; radius: 1; color: "#121D35" }
      }
    }
  }
}
