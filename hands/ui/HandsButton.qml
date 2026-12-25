import QtQuick

// A 56+ px touch button. variant: "primary" (orange fill, navy text; the one
// primary action on a card), "outline" (2 px white border) or "option" (an
// outline row with left-aligned text, for question cards).
//
// Tap guard (DESIGN.md §7 rule 5): a press that began before `guardUntil`
// (epoch ms) is ignored, which covers both "600 ms after the card maps" and
// "a press that began before the card appeared".
Item {
  id: b

  property Tokens tk
  property string text: ""
  property string variant: "outline"
  property string icon: ""           // "stop" draws a 14 px square before the text
  property real guardUntil: 0
  property bool locked: false        // after a tap, until the engine answers
  property bool down: false          // forced pressed look (answered flash)
  property bool interactive: true
  property int fontSize: 22
  readonly property bool pressed: area.pressed

  signal activated()

  implicitHeight: 64
  implicitWidth: 112

  Accessible.role: Accessible.Button
  Accessible.name: text

  readonly property color navy: tk ? tk.navy : "#121D35"
  readonly property color white: tk ? tk.white : "#FFFFFF"
  readonly property color primary: tk ? tk.primary : "#F2A23A"
  readonly property color primaryDown: tk ? tk.primaryDown : "#C9831F"
  readonly property bool shownDown: down || area.pressed

  Rectangle {
    id: face
    anchors.fill: parent
    radius: 8
    color: b.variant === "primary" ? (b.shownDown ? b.primaryDown : b.primary)
                                    : (b.down ? b.white : "transparent")
    border.width: b.variant === "primary" ? 0 : 2
    border.color: b.white
    scale: area.pressed ? 0.97 : 1
    Behavior on scale { NumberAnimation { duration: b.tk && b.tk.reducedMotion ? 0 : 160; easing.type: Easing.Bezier; easing.bezierCurve: b.tk ? b.tk.out : [0.23, 1, 0.32, 1, 1, 1] } }

    Row {
      id: content
      spacing: 10
      anchors.verticalCenter: parent.verticalCenter
      anchors.horizontalCenter: b.variant === "option" ? undefined : parent.horizontalCenter
      anchors.left: b.variant === "option" ? parent.left : undefined
      anchors.leftMargin: 16

      Rectangle {
        visible: b.icon === "stop"
        anchors.verticalCenter: parent.verticalCenter
        width: 14; height: 14; radius: 2
        color: b.down ? b.navy : b.white
      }
      Text {
        textFormat: Text.PlainText
        text: b.text
        color: b.variant === "primary" || b.down ? b.navy : b.white
        font.family: b.tk ? b.tk.font : "Manrope"
        font.pixelSize: b.variant === "option" ? 18 : b.fontSize
        font.weight: b.variant === "option" ? Font.DemiBold : Font.Bold
        elide: Text.ElideRight
        width: Math.min(implicitWidth, b.width - 32 - (b.icon === "stop" ? 24 : 0))
      }
    }
  }

  MouseArea {
    id: area
    anchors.fill: parent
    enabled: b.interactive && !b.locked
    property real pressAt: 0
    onPressed: pressAt = Date.now()
    onClicked: if (pressAt >= b.guardUntil) b.activated()
  }
}
