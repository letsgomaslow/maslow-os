import QtQuick

// Do mode, working: a transparent full-screen catcher. The visitor's first
// touch pauses Hands and does not reach the page (ux.md §5.6). Service.qml
// puts it in the input mask only while it is wanted, for at most 120 s at a
// time (DESIGN.md §7 rule 3), and never over the reserved rects.
Item {
  id: catcher
  // Only while it is in the input mask; otherwise a tap on the bar that no
  // button takes must not fall through to here.
  property bool active: false
  signal interrupted()

  MouseArea {
    anchors.fill: parent
    enabled: catcher.active
    // Touch is synthesized to mouse; react on press, the same frame.
    onPressed: function(m) { m.accepted = true; catcher.interrupted() }
  }
}
