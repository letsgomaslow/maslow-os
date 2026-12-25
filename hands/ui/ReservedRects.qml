import QtQuick
import "Protocol.js" as P

// Rects the overlay must never take touches in (DESIGN.md §7 rule 1). The
// numbers live in Protocol.js (MAINTENANCE, PRESENTER_*) so the node test sees
// the same values:
// - maintenance corner x 0-56, y 26-82 (kiosk.maintenance/Service.qml);
// - presenter corner: the outer 64 px of its 130 x 130 window at the top
//   right, margin-top 26 (kiosk.presenter/Service.qml), so x w-64..w, y 26-90.
QtObject {
  property real screenWidth: 540
  readonly property var maintenance: P.cornerRects(screenWidth)[0]
  readonly property var presenter: P.cornerRects(screenWidth)[1]
}
