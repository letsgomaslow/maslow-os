import QtQuick

// Design tokens (kiosk/hands/design/ux.md §2). Only these colours appear.
// `hand` is bound to the theme accent by Service.qml, as the orb is.
QtObject {
  readonly property color navy: "#121D35"
  readonly property color white: "#FFFFFF"
  readonly property color ink2: "#B5BFD3"
  readonly property color rule: "#D9DEE8"
  property color hand: "#6DC4AD"
  readonly property color ai: "#EE7BB3"
  readonly property color primary: "#F2A23A"
  readonly property color primaryDown: "#C9831F"
  readonly property color ok: "#4FD08E"
  readonly property color bad: "#FF8A9E"
  readonly property string font: "Manrope"

  // Easing.Bezier curves: [x1, y1, x2, y2, 1, 1]
  readonly property var out: [0.23, 1, 0.32, 1, 1, 1]
  readonly property var inOut: [0.645, 0.045, 0.355, 1, 1, 1]

  // Voice's reduced_motion setting: every movement becomes instant.
  property bool reducedMotion: false
  function ms(d) { return reducedMotion ? 0 : d }
}
