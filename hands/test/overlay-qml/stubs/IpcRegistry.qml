pragma Singleton
import QtQuick
// Stub of qs.Commons IpcRegistry: `call` answers the glass keyboard's status from Bus; the handler
// list, register/unregister and handlerFor behave as the shell's (handlerFor skips disabled entries).
QtObject {
  property var handlers: []
  function register(h) { if (handlers.indexOf(h) === -1) handlers.push(h) }
  function unregister(h) { var i = handlers.indexOf(h); if (i !== -1) handlers.splice(i, 1) }
  function handlerFor(target) {
    for (var i = 0; i < handlers.length; i++) {
      var h = handlers[i]
      if (h && h.enabled && h.target === target) return h
    }
    return null
  }
  function call(t, m, a) {
    if (t === "kiosk.keyboard" && m === "status") return { ran: true, output: JSON.stringify({ shown: Bus.kbShown, size: 1 }) }
    var h = handlerFor(t)
    if (!h || typeof h[m] !== "function") return { ran: false }
    return { ran: true, output: String(h[m].apply(h, a)) }
  }
}
