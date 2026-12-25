import QtQuick
import QtQuick.Shapes
import "Protocol.js" as P

// Target highlight (ux.md §5.3): a 4 px pink ring with 2 px navy and 1 px
// white outside it, around the target grown by 6 (at least 56 x 56), and a
// navy label plate with the engine's instruction ("Tap Customers").
// Never in the input mask: in Guide mode the visitor's tap reaches the page.
// Appears with opacity 0 -> 1 and scale 1.06 -> 1 over 180 ms; a new target
// fades the old one out over 100 ms first. No pulse, no loop.
Item {
  id: guide

  property Tokens tk
  property var target: null          // {x, y, w, h, label} or null
  property real screenWidth: 540
  property real screenHeight: 960
  property var hole: null            // orb hole, kept clear of the label

  readonly property bool reduced: tk ? tk.reducedMotion : false
  readonly property var easeOut: tk ? tk.out : [0.23, 1, 0.32, 1, 1, 1]
  readonly property string font: tk ? tk.font : "Manrope"

  // What is drawn now (lags `target` by the 100 ms fade-out).
  property var shown: null
  readonly property var ring: shown ? P.ringRect(shown) : null

  function keyOf(t) { return t ? [t.x, t.y, t.w, t.h, t.label].join("|") : "" }

  onTargetChanged: {
    if (keyOf(target) === keyOf(shown)) return
    swap.stop()
    if (!shown || reduced) {
      shown = target
      appear()
      return
    }
    swap.start()
  }

  function appear() {
    if (!shown) { body.opacity = 0; return }
    if (reduced) { body.opacity = 1; body.scale = 1; return }
    body.opacity = 0
    body.scale = 1.06
    enter.restart()
  }

  SequentialAnimation {
    id: swap
    NumberAnimation { target: body; property: "opacity"; to: 0; duration: 100; easing.type: Easing.Bezier; easing.bezierCurve: guide.easeOut }
    ScriptAction { script: { guide.shown = guide.target; guide.appear() } }
  }
  ParallelAnimation {
    id: enter
    NumberAnimation { target: body; property: "opacity"; to: 1; duration: 180; easing.type: Easing.Bezier; easing.bezierCurve: guide.easeOut }
    NumberAnimation { target: body; property: "scale"; to: 1; duration: 180; easing.type: Easing.Bezier; easing.bezierCurve: guide.easeOut }
  }

  Item {
    id: body
    anchors.fill: parent
    opacity: 0
    visible: guide.ring !== null && opacity > 0.01
    transformOrigin: Item.Center

    // Ring: white 1 px, navy 2 px, pink 4 px (outside in).
    Rectangle {
      visible: guide.ring !== null
      x: guide.ring ? guide.ring.x - 3 : 0; y: guide.ring ? guide.ring.y - 3 : 0
      width: guide.ring ? guide.ring.w + 6 : 0; height: guide.ring ? guide.ring.h + 6 : 0
      radius: guide.ring ? guide.ring.radius + 3 : 0
      color: "transparent"; border.width: 1; border.color: "#FFFFFF"
    }
    Rectangle {
      visible: guide.ring !== null
      x: guide.ring ? guide.ring.x - 2 : 0; y: guide.ring ? guide.ring.y - 2 : 0
      width: guide.ring ? guide.ring.w + 4 : 0; height: guide.ring ? guide.ring.h + 4 : 0
      radius: guide.ring ? guide.ring.radius + 2 : 0
      color: "transparent"; border.width: 2; border.color: guide.tk ? guide.tk.navy : "#121D35"
    }
    Rectangle {
      visible: guide.ring !== null
      x: guide.ring ? guide.ring.x : 0; y: guide.ring ? guide.ring.y : 0
      width: guide.ring ? guide.ring.w : 0; height: guide.ring ? guide.ring.h : 0
      radius: guide.ring ? guide.ring.radius : 0
      color: "transparent"; border.width: 4; border.color: guide.tk ? guide.tk.ai : "#EE7BB3"
    }

    // Label plate, above the ring if there is room, else below.
    TextMetrics {
      id: metrics
      font.family: guide.font; font.pixelSize: 20; font.weight: Font.DemiBold
      text: guide.shown ? guide.shown.label : ""
    }
    readonly property real textW: Math.min(300, Math.ceil(metrics.advanceWidth) + 2)
    readonly property var place: guide.ring && label.text.length
                                 ? P.labelPlace(guide.ring, textW + 24, label.implicitHeight + 20, guide.screenWidth, guide.screenHeight, guide.hole,
                                                  P.guidePark(guide.shown, guide.screenWidth, guide.screenHeight).mirrored)
                                 : null

    Rectangle {
      id: plate
      visible: body.place !== null
      x: body.place ? body.place.x : 0
      y: body.place ? body.place.y : 0
      width: body.textW + 24
      height: label.implicitHeight + 20
      radius: 8
      color: guide.tk ? guide.tk.navy : "#121D35"
      border.width: 2; border.color: guide.tk ? guide.tk.rule : "#D9DEE8"
      Text {
        id: label
        x: 12; y: 10
        width: body.textW
        textFormat: Text.PlainText
        text: guide.shown ? guide.shown.label : ""
        color: guide.tk ? guide.tk.white : "#FFFFFF"
        font.family: guide.font; font.pixelSize: 20; font.weight: Font.DemiBold
        lineHeight: 26; lineHeightMode: Text.FixedHeight
        wrapMode: Text.WordWrap; maximumLineCount: 2; elide: Text.ElideRight
      }
    }
    // 12 x 8 tick pointing at the ring.
    Shape {
      visible: body.place !== null
      width: 12; height: 8
      x: guide.ring ? Math.max(plate.x + 10, Math.min(plate.x + plate.width - 22, guide.ring.x + guide.ring.w / 2 - 6)) : 0
      y: body.place && body.place.above ? plate.y + plate.height - 1 : plate.y - 7
      ShapePath {
        strokeColor: "transparent"; strokeWidth: 0
        fillColor: guide.tk ? guide.tk.navy : "#121D35"
        PathSvg { path: body.place && body.place.above ? "M0 0L12 0L6 8Z" : "M0 8L12 8L6 0Z" }
      }
    }
  }
}
