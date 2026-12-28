import QtQuick
// Quickshell Variants: one delegate instance per model entry, `modelData` set at creation.
Item {
  id: v
  property var model: []
  default property Component delegate
  property var instances: []
  function rebuild() {
    for (var i = 0; i < instances.length; i++) if (instances[i]) instances[i].destroy()
    var out = []
    var n = model && typeof model.length === "number" ? model.length : 0
    for (var j = 0; j < n; j++) out.push(delegate.createObject(v.parent, { modelData: model[j] }))
    instances = out
  }
  onModelChanged: if (completed) rebuild()
  property bool completed: false
  Component.onCompleted: { completed = true; rebuild() }
}
