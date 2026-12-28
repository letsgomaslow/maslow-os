import QtQuick
import QtTest
import "stubs"
import "plugin"

// Hands Live (kiosk/hands/lib/speech/WIRING.md 6): with status.speech.live present the mic takes
// taps: one tap {op:"live"} start / pause / resume by the session's state, a double tap `end`, and
// a hold is push-to-talk only while the session is off. While status.speech.pending_confirm is set
// a plain text card says what a spoken yes would do, with no buttons and out of the input mask.
Item {
  id: top
  width: 540; height: 960
  Rectangle { anchors.fill: parent; color: "#FFFFFF" }

  Service { id: svc }

  readonly property string statusPath: "/nonexistent-run/maslow-hands/status.json"

  function setFile(path, text) {
    var files = {}
    for (var k in Bus.files) files[k] = Bus.files[k]
    if (text === undefined) delete files[path]
    else files[path] = text
    Bus.files = files
  }
  function status(speech) {
    setFile(statusPath, JSON.stringify({ schemaVersion: 1, state: "idle", run: null, access: { mode: "browser", profile: "desktop" }, speech: speech }))
  }
  function speechOn(extra) {
    var s = { enabled: true, state: "idle", heard: null, error: null }
    for (var k in extra) s[k] = extra[k]
    return s
  }
  function ops(op) {
    return Bus.sent.map(function(l) { return JSON.parse(l) }).filter(function(o) { return o.op === op })
  }
  function findChild(item, name) {
    if (!item) return null
    if (item.objectName === name) return item
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) { var r = findChild(kids[i], name); if (r) return r }
    return null
  }

  TestCase {
    id: tc
    name: "live"
    when: windowShown

    property var mic: null
    function connect() {
      if (svc.linkObj.connected) return
      tryVerify(function() { return Bus.sent.length > 0 }, 7000)
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      verify(svc.linkObj.connected)
    }
    function initTestCase() {
      connect()
      mic = top.findChild(svc.winObj, "micFace").parent
      verify(mic)
    }
    function cleanup() {
      top.setFile(top.statusPath, undefined)
      top.setFile("/nonexistent-home/.local/state/omarchy/toggles/kiosk", undefined)
      var b = bridge()
      if (b) { b.orbAttached = false; voiceJson(undefined) }
      wait(400)
      tryVerify(function() { return !svc.kioskFlag }, 1000)
    }
    function tap() { mousePress(mic, 32, 32); mouseRelease(mic, 32, 32) }

    function test_tap_starts_pauses_and_resumes() {
      top.status(top.speechOn({ live: "off" }))
      tryVerify(function() { return svc.micShown && svc.liveMode }, 1000)
      Bus.sent = []
      tap()
      compare(top.ops("live").length, 0, "one tap waits for a second one")
      tryVerify(function() { return top.ops("live").length === 1 }, 1000)
      compare(top.ops("live")[0].action, "start")
      compare(top.ops("listen").length, 0, "a tap is not push-to-talk")

      top.status(top.speechOn({ live: "live" }))
      tryCompare(svc, "liveState", "live", 1000)
      Bus.sent = []
      tap()
      tryVerify(function() { return top.ops("live").length === 1 }, 1000)
      compare(top.ops("live")[0].action, "pause")

      top.status(top.speechOn({ live: "paused" }))
      tryCompare(svc, "liveState", "paused", 1000)
      Bus.sent = []
      tap()
      tryVerify(function() { return top.ops("live").length === 1 }, 1000)
      compare(top.ops("live")[0].action, "resume")
    }

    function test_double_tap_ends() {
      top.status(top.speechOn({ live: "live" }))
      tryCompare(svc, "liveState", "live", 1000)
      Bus.sent = []
      tap()
      wait(60)
      tap()
      compare(top.ops("live").length, 1)
      compare(top.ops("live")[0].action, "end")
      wait(500)
      compare(top.ops("live").length, 1, "no single tap after a double tap")
    }

    function test_hold_talks_while_off_or_live() {
      top.status(top.speechOn({ live: "off" }))
      tryVerify(function() { return svc.micShown && svc.liveState === "off" }, 1000)
      Bus.sent = []
      mousePress(mic, 32, 32)
      wait(600)
      compare(top.ops("listen").length, 1, "a long press is push-to-talk")
      compare(top.ops("listen")[0].action, "start")
      mouseRelease(mic, 32, 32)
      compare(top.ops("listen")[1].action, "stop")
      wait(400)
      compare(top.ops("live").length, 0, "and no tap")

      // voice-wire review #3: a hold while the session is up is push-to-talk into it (`listen`,
      // which the engine routes to live.push), so turn "push" gets audio; in vad mode it cuts the voice off
      for (var st of ["live", "rotating"]) {
        top.status(top.speechOn({ live: st }))
        tryCompare(svc, "liveState", st, 1000)
        Bus.sent = []
        mousePress(mic, 32, 32)
        wait(600)
        compare(top.ops("listen").length, 1, st + ": a hold talks into the session")
        compare(top.ops("listen")[0].action, "start")
        mouseRelease(mic, 32, 32)
        compare(top.ops("listen")[1].action, "stop")
        wait(400)
        compare(top.ops("live").length, 0, st + ": a hold is not a tap")
      }
      // paused or still connecting: a long press is neither a hold nor a tap
      for (var st2 of ["paused", "connecting"]) {
        top.status(top.speechOn({ live: st2 }))
        tryCompare(svc, "liveState", st2, 1000)
        Bus.sent = []
        mousePress(mic, 32, 32)
        wait(600)
        mouseRelease(mic, 32, 32)
        wait(400)
        compare(top.ops("listen").length, 0, st2 + ": no push-to-talk")
        compare(top.ops("live").length, 0, st2 + ": a long press is no tap")
      }
    }

    function test_a_tap_then_a_hold_is_only_the_hold() {
      // voice-wire review #8: the first tap's wait used to fire mid-press (start), then the
      // release counted as another tap (pause)
      top.status(top.speechOn({ live: "off" }))
      tryVerify(function() { return svc.micShown && svc.liveState === "off" }, 1000)
      Bus.sent = []
      tap()
      wait(100)
      mousePress(mic, 32, 32)
      wait(600)
      compare(top.ops("live").length, 0, "no tap fired mid-press")
      compare(top.ops("listen").length, 1, "the press is push-to-talk")
      mouseRelease(mic, 32, 32)
      wait(500)
      compare(top.ops("live").length, 0, "and no tap after it")
      compare(top.ops("listen")[1].action, "stop")
    }

    function bridge() {
      if (typeof IpcRegistry === "undefined") return null
      var hs = IpcRegistry.handlers
      for (var i = 0; i < hs.length; i++) if (hs[i] && hs[i].target === "kiosk.hands-overlay/orb-bridge") return hs[i].bridge
      return null
    }
    function voiceJson(profile) {
      var vj = "/nonexistent-run/maslow-hands/voice.json"
      top.setFile(vj, profile === undefined ? undefined : JSON.stringify({ voice: "on", profile: profile, orbFullscreen: true }))
    }
    function detach(b) { b.orbAttached = false; voiceJson(undefined); wait(20) }

    function test_the_orb_bridge_never_starts_a_session_unless_attached_on_a_desktop() {
      // voice-wire review #2, kept for everything but an attached orb on a desktop: pause, resume or
      // end a session, never open a paid one
      // the bridge is found only through the shell's registry (NO_SHELL_IPC=1 run.sh has none)
      if (typeof IpcRegistry === "undefined") skip("no qs.Commons IpcRegistry (NO_SHELL_IPC)")
      var b = bridge()
      verify(b)
      top.status(top.speechOn({ live: "off" }))
      tryCompare(svc, "liveState", "off", 1000)
      Bus.sent = []
      compare(b.live("start").code, "ORB_NO_START", "no orb attached")
      voiceJson("kiosk")
      b.orbAttached = true
      tryCompare(b, "profile", "kiosk", 1000)
      compare(b.live("start").code, "ORB_NO_START", "voice.json says kiosk")
      compare(top.ops("live").length, 0, "nothing sent")
      top.status(top.speechOn({ live: "live" }))
      tryCompare(svc, "liveState", "live", 1000)
      compare(b.live("pause").ok, true)
      compare(top.ops("live").length, 1)
      compare(top.ops("live")[0].action, "pause")
      compare(b.live("end").ok, true)
      compare(top.ops("live")[1].action, "end")
      detach(b)
    }

    function test_the_attached_orb_starts_hands_live_on_a_desktop() {
      // owner, 2026-12-27: the orb is the voice; its tap starts Hands Live on a desktop
      if (typeof IpcRegistry === "undefined") skip("no qs.Commons IpcRegistry (NO_SHELL_IPC)")
      var b = bridge()
      top.status(top.speechOn({ live: "off" }))
      tryCompare(svc, "liveState", "off", 1000)
      voiceJson("desktop")
      b.orbAttached = true
      tryCompare(b, "profile", "desktop", 1000)
      verify(b.desktop, "status.json desktop, no kiosk flag")
      Bus.sent = []
      var r = b.live("start")
      compare(r.ok, true, "started")
      compare(top.ops("live").length, 1)
      compare(top.ops("live")[0].action, "start")
      compare(top.ops("live")[0].v, 1)
      // the kiosk flag wins at once, whatever voice.json says
      top.setFile("/nonexistent-home/.local/state/omarchy/toggles/kiosk", "")
      tryVerify(function() { return !b.desktop }, 1000, "kiosk flag: not a desktop")
      Bus.sent = []
      // (the flag also drops status.json, so the bridge sees no Hands Live at all)
      compare(b.live("start").ok, false, "kiosk flag: refused")
      compare(top.ops("live").length, 0)
      top.setFile("/nonexistent-home/.local/state/omarchy/toggles/kiosk", undefined)
      tryVerify(function() { return !svc.kioskFlag }, 1000)
      // status.json's kiosk profile refuses too
      top.setFile(top.statusPath, JSON.stringify({ schemaVersion: 1, state: "idle", run: null, access: { mode: "browser", profile: "kiosk" }, speech: top.speechOn({ live: "off" }) }))
      tryVerify(function() { return !b.desktop }, 1000)
      compare(b.live("start").code, "ORB_NO_START", "kiosk profile: refused")
      detach(b)
    }

    function test_no_live_is_hold_to_talk_as_before() {
      top.status(top.speechOn({}))
      tryVerify(function() { return svc.micShown && !svc.liveMode }, 1000)
      Bus.sent = []
      mousePress(mic, 32, 32)
      compare(top.ops("listen").length, 1, "starts on press, the same frame")
      mouseRelease(mic, 32, 32)
      compare(top.ops("listen")[1].action, "stop")
      wait(400)
      compare(top.ops("live").length, 0)
    }

    function test_confirmation_card() {
      var exp = Date.now() + 20000
      top.status(top.speechOn({ live: "live", pending_confirm: { summary: "Just to check: start \"<b>pay</b> invoice\"?", expires_at: exp } }))
      var card = top.findChild(svc.winObj, "liveConfirmCard")
      tryVerify(function() { return card.visible }, 1500)
      var t = top.findChild(card, "liveConfirmSummary")
      compare(t.text, "Just to check: start \"<b>pay</b> invoice\"?")
      compare(t.textFormat, Text.PlainText)
      // gone at expires_at
      top.status(top.speechOn({ live: "live", pending_confirm: { summary: "x", expires_at: Date.now() - 1 } }))
      tryVerify(function() { return !card.visible }, 2500)
      top.status(top.speechOn({ live: "live" }))
      wait(50)
      verify(!card.visible)
    }
  }
}
