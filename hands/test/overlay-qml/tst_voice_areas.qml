import QtQuick
import QtTest
import "stubs"
import "plugin"

// 2026-12-28: the patched Voice orb's layer is full-screen and mostly see-through. The orb puts
// the rects it draws and takes input in on the bridge (orbAreas); the overlay passes them to the
// engine as `ui {voice}` (Protocol.js voiceNotice), so Hands' press check refuses only those. Only
// on a desktop (status.json profile desktop, no kiosk flag), only while the orb's report is fresh,
// repeated every VOICE_AREAS_REPEAT_MS; anything else is `voice: null` (the whole layer covers).
Item {
  id: top
  width: 540; height: 960

  Service { id: svc }

  readonly property string statusPath: "/nonexistent-run/maslow-hands/status.json"
  readonly property string kioskPath: "/nonexistent-home/.local/state/omarchy/toggles/kiosk"
  readonly property var areas: ({ monitor: "eDP-1", w: 540, h: 960, rects: [{ x: 420, y: 840, w: 120, h: 120 }] })

  function setFile(path, text) {
    var files = {}
    for (var k in Bus.files) files[k] = Bus.files[k]
    if (text === undefined) delete files[path]
    else files[path] = text
    Bus.files = files
  }
  function status(profile) {
    setFile(statusPath, JSON.stringify({ schemaVersion: 1, state: "working", run: "r-0f1e2d3c", access: { mode: "full_desktop", profile: profile } }))
  }
  function voiceOps() {
    return Bus.sent.map(function(l) { return JSON.parse(l) }).filter(function(o) { return o.op === "ui" && o.voice !== undefined })
  }
  function lastVoice() { var v = voiceOps(); return v.length ? v[v.length - 1] : null }
  function bridge() {
    var hs = IpcRegistry.handlers
    for (var i = 0; i < hs.length; i++) if (hs[i] && hs[i].target === "kiosk.hands-overlay/orb-bridge") return hs[i].bridge
    return null
  }

  // the orb reports every 250 ms while a run is on (OrbStage AREAS_MS)
  property bool orbReporting: false
  Timer {
    interval: 250; repeat: true; running: top.orbReporting
    onTriggered: { var b = top.bridge(); if (b) b.orbAreas = JSON.parse(JSON.stringify(top.areas)) }
  }

  TestCase {
    id: tc
    name: "voice_areas"
    when: windowShown

    function connect() {
      if (svc.linkObj.connected) return
      tryVerify(function() { return Bus.sent.length > 0 }, 7000)
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      verify(svc.linkObj.connected)
    }
    function initTestCase() { connect() }
    function init() {
      top.setFile(top.kioskPath, undefined)
      tryVerify(function() { return !svc.kioskFlag }, 4000)
      top.status("desktop")
      tryCompare(svc, "statusProfile", "desktop", 1000)
    }
    function cleanup() {
      top.orbReporting = false
      var b = top.bridge()
      b.orbAreas = null
      b.orbAttached = false
      wait(400)
      Bus.sent = []
    }

    function test_desktop_passes_fresh_areas_on_and_repeats_them() {
      var b = top.bridge()
      b.orbAttached = true
      tryVerify(function() { return b.desktop }, 1000, "a desktop")
      Bus.sent = []
      top.orbReporting = true
      tryVerify(function() { return top.lastVoice() !== null && top.lastVoice().voice !== null }, 1000, "passed on")
      compare(JSON.stringify(top.lastVoice().voice), JSON.stringify(top.areas))
      compare(top.lastVoice().v, 1)
      compare(top.lastVoice().reserved, undefined, "the reserved rects are their own notice")
      var n = top.voiceOps().length
      wait(400)
      compare(top.voiceOps().length, n, "the same areas are not sent at every report")
      tryVerify(function() { return top.voiceOps().length > n }, 1500, "but repeated every second")
      // the orb stops reporting (stuck, or gone without a word): null, not the last areas forever
      top.orbReporting = false
      tryVerify(function() { return top.lastVoice().voice === null }, 2000, "stale: null")
      n = top.voiceOps().length
      wait(1300)
      compare(top.voiceOps().length, n, "null is said once")
    }

    function test_detach_withdraws() {
      var b = top.bridge()
      b.orbAttached = true
      tryVerify(function() { return b.desktop }, 1000)
      top.orbReporting = true
      tryVerify(function() { return top.lastVoice() !== null && top.lastVoice().voice !== null }, 1000)
      top.orbReporting = false
      b.orbAreas = null
      tryVerify(function() { return top.lastVoice().voice === null }, 500, "unknown: null at once")
      top.orbReporting = true
      tryVerify(function() { return top.lastVoice().voice !== null }, 1000)
      b.orbAttached = false
      tryVerify(function() { return top.lastVoice().voice === null }, 500, "detached: null at once")
    }

    function test_a_kiosk_never_passes_areas_on() {
      var b = top.bridge()
      top.status("kiosk")
      tryCompare(svc, "statusProfile", "kiosk", 1000)
      b.orbAttached = true
      verify(!b.desktop)
      Bus.sent = []
      top.orbReporting = true
      wait(1500)
      compare(top.voiceOps().filter(function(o) { return o.voice !== null }).length, 0, "kiosk profile: nothing")
      // and the kiosk flag wins whatever status.json says
      top.status("desktop")
      top.setFile(top.kioskPath, "")
      tryVerify(function() { return svc.kioskFlag }, 1000)
      Bus.sent = []
      wait(1500)
      compare(top.voiceOps().filter(function(o) { return o.voice !== null }).length, 0, "kiosk flag: nothing")
    }

    function test_malformed_areas_are_not_sent() {
      var b = top.bridge()
      b.orbAttached = true
      tryVerify(function() { return b.desktop }, 1000)
      Bus.sent = []
      b.orbAreas = { monitor: "eDP-1", w: 540, h: 960, rects: "all" }
      wait(600)
      compare(top.voiceOps().filter(function(o) { return o.voice !== null }).length, 0)
    }
  }
}
