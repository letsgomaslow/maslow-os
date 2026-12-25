import QtQuick

// One-shot ring left where Hands pressed (pointer.md §6): 24 -> 48 px across,
// a 3 px teal ring with 2 px navy each side, opacity 0.9 -> 0 over 260 ms.
// Plays to the end (it is a record of the touch), then destroys itself.
// Reduced motion: static at 40 px for 300 ms, then a 120 ms fade.
// The item's (x, y) is the centre.
Item {
  id: mark

  property Tokens tk
  readonly property bool reduced: tk ? tk.reducedMotion : false
  readonly property var easeOut: tk ? tk.out : [0.23, 1, 0.32, 1, 1, 1]
  property real size: reduced ? 40 : 24

  width: 0
  height: 0
  opacity: 0.9

  Rectangle {
    x: -width / 2; y: -height / 2
    width: mark.size + 4; height: width; radius: width / 2
    color: "transparent"; border.width: 2; border.color: "#121D35"
  }
  Rectangle {
    x: -width / 2; y: -height / 2
    width: mark.size; height: width; radius: width / 2
    color: "transparent"; border.width: 3; border.color: mark.tk ? mark.tk.hand : "#6DC4AD"
  }
  Rectangle {
    x: -width / 2; y: -height / 2
    width: Math.max(0, mark.size - 6); height: width; radius: width / 2
    color: "transparent"; border.width: 2; border.color: "#121D35"
  }

  ParallelAnimation {
    id: grow
    NumberAnimation { target: mark; property: "size"; from: 24; to: 48; duration: 260; easing.type: Easing.Bezier; easing.bezierCurve: mark.easeOut }
    NumberAnimation { target: mark; property: "opacity"; from: 0.9; to: 0; duration: 260; easing.type: Easing.Bezier; easing.bezierCurve: mark.easeOut }
    onFinished: mark.destroy()
  }
  SequentialAnimation {
    id: still
    PauseAnimation { duration: 300 }
    NumberAnimation { target: mark; property: "opacity"; to: 0; duration: 120 }
    onFinished: mark.destroy()
  }

  Component.onCompleted: reduced ? still.start() : grow.start()
}
