import QtQuick
import QtQuick.Shapes
import "Protocol.js" as P

// Hold-to-talk (kiosk/hands/laptop/HUB-PLAN-2026-12-24.md §4 Phase 4.5; desktop profile only,
// never on a kiosk). Press: `started`; release on the button: `stopped`; slide more than
// P.MIC_SLOP px off it (or lose the touch): `cancelled`, at once and once. Service.qml turns
// these into {op:"listen"} on the overlay's own engine connection; nothing here sends or types.
//
// This item is the 64 x 64 round button and nothing else takes input: the "Listening…" /
// "Heard: …" line beside it is drawn outside the item and is never in the input mask. It looks
// like the bar's step line: the navy plate, the rule border, white 15 px DemiBold words.
Item {
  id: mic

  property Tokens tk
  /** The words beside the button ('' = no line). Plain text; Protocol.micLine makes them. */
  property string line: ""
  /** The engine is listening for us (Service.qml): the button keeps its pressed look. */
  property bool listening: false
  /** The line's widest size (it ends before the screen edge). */
  property real lineMaxWidth: 360

  /** The finger is on the button and has not slid off. */
  readonly property bool holding: area.live

  signal started()
  signal stopped()
  signal cancelled()

  /** The engine refused the hold (Service.qml): drop the held look now, send nothing more.
   *  The finger may still be down; its release then does nothing. */
  function release() { area.live = false }

  width: P.MIC_SIZE
  height: P.MIC_SIZE

  Accessible.role: Accessible.Button
  Accessible.name: "Hold to talk to Hands"

  readonly property bool lit: holding || listening
  readonly property string font: tk ? tk.font : "Manrope"

  Rectangle {
    id: face
    objectName: "micFace"
    anchors.fill: parent
    radius: width / 2
    color: mic.lit ? (mic.tk ? mic.tk.ai : "#EE7BB3") : (mic.tk ? mic.tk.navy : "#121D35")
    border.width: 2
    border.color: mic.lit ? (mic.tk ? mic.tk.ai : "#EE7BB3") : (mic.tk ? mic.tk.rule : "#D9DEE8")
    scale: mic.holding ? 0.97 : 1
    Behavior on scale { NumberAnimation { duration: mic.tk && mic.tk.reducedMotion ? 0 : 160; easing.type: Easing.Bezier; easing.bezierCurve: mic.tk ? mic.tk.out : [0.23, 1, 0.32, 1, 1, 1] } }

    // A microphone: capsule, cradle, stem and foot (24 x 24 path, drawn at 28 px).
    Shape {
      anchors.centerIn: parent
      width: 24; height: 24
      scale: 28 / 24
      preferredRendererType: Shape.CurveRenderer
      ShapePath {
        strokeColor: mic.lit ? (mic.tk ? mic.tk.navy : "#121D35") : (mic.tk ? mic.tk.white : "#FFFFFF")
        strokeWidth: 2.2; fillColor: "transparent"
        capStyle: ShapePath.RoundCap; joinStyle: ShapePath.RoundJoin
        PathSvg { path: "M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z M6 11a6 6 0 0 0 12 0 M12 17v4 M8.5 21h7" }
      }
    }
  }

  MouseArea {
    id: area
    objectName: "micArea"
    anchors.fill: parent
    // true from the press until the release, a slide off or a lost touch
    property bool live: false
    // Touch is synthesized to mouse; start on press, the same frame.
    onPressed: function(m) { m.accepted = true; live = true; mic.started() }
    onPositionChanged: function(m) {
      if (live && !P.micInside(m.x, m.y, width, height, P.MIC_SLOP)) { live = false; mic.cancelled() }
    }
    onReleased: function(m) {
      if (!live) return
      live = false
      if (P.micInside(m.x, m.y, width, height, P.MIC_SLOP)) mic.stopped()
      else mic.cancelled()
    }
    onCanceled: if (live) { live = false; mic.cancelled() }
    // Hidden or disabled mid-hold: that is a cancel too.
    onEnabledChanged: if (!enabled && live) { live = false; mic.cancelled() }
  }
  onVisibleChanged: if (!visible && area.live) { area.live = false; mic.cancelled() }

  // The line: beside the button, never in the input mask.
  Rectangle {
    id: plate
    objectName: "micLine"
    visible: mic.line.length > 0
    x: mic.width + 8
    anchors.verticalCenter: parent.verticalCenter
    height: 44
    width: Math.max(0, Math.min(mic.lineMaxWidth, 14 + words.implicitWidth + 14))
    radius: 14
    color: mic.tk ? mic.tk.navy : "#121D35"
    border.width: 1.5
    border.color: mic.tk ? mic.tk.rule : "#D9DEE8"
    Text {
      id: words
      objectName: "micWords"
      x: 14
      anchors.verticalCenter: parent.verticalCenter
      width: Math.max(0, plate.width - 28)
      textFormat: Text.PlainText
      text: mic.line
      color: mic.tk ? mic.tk.white : "#FFFFFF"
      font.family: mic.font; font.pixelSize: 15; font.weight: Font.DemiBold
      elide: Text.ElideRight
    }
  }
}
