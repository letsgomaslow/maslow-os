import QtQuick
Rectangle {
  property var screen: null
  property QtObject mask
  width: screen && screen.width > 0 ? screen.width : 540
  height: screen && screen.height > 0 ? screen.height : 960
}
