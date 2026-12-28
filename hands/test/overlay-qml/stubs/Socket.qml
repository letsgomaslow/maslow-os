import QtQuick
QtObject {
  id: s
  property string path
  property bool connected: false
  property QtObject parser
  signal connectionStateChanged()
  signal error(var e)
  function write(t) { var a = Bus.sent.slice(); a.push(String(t)); Bus.sent = a }
  function flush() {}
  onConnectedChanged: {
    if (!connected) { connectionStateChanged(); return }
    if (Bus.engineUp) connectionStateChanged()
    else { error(0) }
  }
  Component.onCompleted: Bus.socket = s
}
