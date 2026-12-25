import QtQuick
QtObject {
  id: f
  property string path
  property bool watchChanges
  property bool printErrors
  signal loaded()
  signal loadFailed(var e)
  signal fileChanged()
  function text() { return Bus.files[path] }
  // A missing file fails with FileViewError.FileNotFound (2), as Quickshell's does.
  function reload() { if (Bus.files[path] !== undefined) loaded(); else loadFailed(2) }
  Component.onCompleted: Qt.callLater(reload)
  // Quickshell's FileView loads again when its path changes.
  onPathChanged: Qt.callLater(reload)
  // A test that replaces Bus.files (Bus.files = {...}) is a change on disk for every view.
  property Connections watcher: Connections {
    target: Bus
    function onFilesChanged() { if (f.watchChanges) f.fileChanged() }
  }
}
