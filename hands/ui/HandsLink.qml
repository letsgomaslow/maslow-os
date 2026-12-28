import QtQuick
import Quickshell
import Quickshell.Io
import "Protocol.js" as P

// The overlay's one connection to the Hands engine
// ($XDG_RUNTIME_DIR/maslow-hands/hands.sock, JSON lines, "v":1).
//
// It subscribes with {run:"*", ui:true, hello} (DESIGN.md §3.1, §3.4). Only
// this connection can answer a confirm by touch, and only with the card's
// nonce. It stamps nothing: the engine sets by:"touch" itself. A missing
// socket means the engine is off; it retries after 1 s, 2 s, 5 s, then every
// 5 s, and never starts the engine.
//
// `fixture(json)` feeds a snapshot without an engine (development checks over
// omarchy-shell IPC). It is refused whenever the engine link is up, and any
// engine message ends it: while a fixture shows, Stop and Allow/Cancel send
// nothing and the silence watchdog is off, so a fixture must never stand in
// front of a live run.
Item {
  id: link

  readonly property string runtimeDir: Quickshell.env("XDG_RUNTIME_DIR") || ""
  property string path: runtimeDir.length ? runtimeDir + "/maslow-hands/hands.sock" : ""
  property var hello: ({})

  property var ui: P.emptyUi()
  property bool connected: false     // holds the ui role
  property bool fixture: false
  property real lastMessageAt: 0
  property string lastError: ""
  property int attempt: 0
  property int nextId: 1

  signal pressed(real x, real y, string monitor)
  signal replied(var reply)

  readonly property var backoff: [1000, 2000, 5000]

  Socket {
    id: sock
    path: link.path
    connected: false
    parser: SplitParser {
      onRead: function(data) { link.onLine(data) }
    }
    onConnectionStateChanged: {
      if (sock.connected) {
        link.lastMessageAt = Date.now()
        sock.write(P.encode(P.subscribe(link.hello)))
        sock.flush()
      } else {
        link.dropped()
      }
    }
    onError: function(e) { link.dropped() }
  }

  Timer {
    id: retry
    repeat: false
    onTriggered: link.connect()
  }

  function connect() {
    if (!path.length) return
    sock.connected = false
    sock.connected = true
  }

  function dropped() {
    if (connected || ui.phase !== "idle") {
      connected = false
      if (!fixture) ui = P.emptyUi()
    }
    connected = false
    retry.interval = backoff[Math.min(attempt, backoff.length - 1)]
    attempt += 1
    if (!retry.running) retry.start()
  }

  function onLine(line) {
    var msg = P.parseLine(String(line))
    if (msg === null) return
    lastMessageAt = Date.now()
    var c = P.classify(msg, connected && !fixture ? ui.seq : -1)
    if (c.kind === "reply") {
      if (c.id === "sub") {
        if (c.ok && c.result.ui === true) {
          connected = true
          fixture = false
          attempt = 0
          lastError = ""
          ui = P.emptyUi()   // a fresh engine restarts seq; the snapshot follows
        } else {
          // UI_TAKEN or NOT_OVERLAY: back off and try again later.
          lastError = c.error ? c.error.code : "refused"
          connected = false
          sock.connected = false
        }
        return
      }
      if (!c.ok) lastError = c.error ? c.error.code : ""
      replied(c)
      return
    }
    if (!connected) return
    // The engine is talking: a fixture never stays in front of it.
    if (fixture) {
      fixture = false
      if (c.kind !== "ui") ui = P.emptyUi()
    }
    if (c.kind === "ui") ui = c.ui
    else if (c.kind === "press") pressed(c.x, c.y, c.monitor || "")
  }

  /** Send one request; false when there is no engine role (or in fixture mode). */
  function send(obj) {
    if (!obj || fixture || !connected) return false
    obj.id = nextId++
    sock.write(P.encode(obj))
    sock.flush()
    return true
  }

  function applyFixture(json) {
    if (connected) return "refused: the engine is connected (turn Hands off first)"
    var msg = P.parseLine(String(json))
    if (msg === null) return "not JSON"
    var c = P.classify(msg, -1)
    if (c.kind === "ui") {
      fixture = true
      lastMessageAt = Date.now()
      ui = c.ui
      return "ok"
    }
    if (c.kind === "press" && fixture) { pressed(c.x, c.y, c.monitor || ""); return "ok" }
    return "ignored"
  }

  function clearFixture() {
    if (!fixture) return
    fixture = false
    ui = P.emptyUi()
  }

  // Keep the overlay's reserved rects current on the engine.
  function sendReserved(rects) { return send(P.reservedNotice(rects)) }

  Component.onCompleted: connect()
  Component.onDestruction: { retry.stop(); sock.connected = false }
}
