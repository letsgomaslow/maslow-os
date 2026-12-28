import QtQuick
import QtTest
import "stubs"
import "plugin"

// Hub plan 2026-12-24 §4 Phase 4.5 (contract B, C): the overlay's hold-to-talk mic.
// Desktop profile, kiosk flag absent and speech on: the mic shows (also while Hands is idle, with
// only the mic in the mask); press sends listen start, release stop, sliding off cancel; the line
// beside it comes from status.speech. Any kiosk sign (the flag, profile kiosk, no profile) or
// speech off hides it, and the window stays as it always was.
Item {
  id: top
  width: 540; height: 960
  Rectangle { anchors.fill: parent; color: "#FFFFFF" }

  Service { id: svc }

  readonly property string statusPath: "/nonexistent-run/maslow-hands/status.json"
  readonly property string flagPath: "/nonexistent-home/.local/state/omarchy/toggles/kiosk"

  property int seq: 0
  function ui(o) {
    seq += 1
    var base = { v: 1, type: "ui", seq: seq, run: "r-0f1e2d3c", mode: "do", phase: "working", step: null, cursor: null,
                 target: null, card: null, result: null, answered: null, actingAs: null }
    for (var k in o) base[k] = o[k]
    Bus.feed(JSON.stringify(base))
  }
  function setFile(path, text) {
    var files = {}
    for (var k in Bus.files) files[k] = Bus.files[k]
    if (text === undefined) delete files[path]
    else files[path] = text
    Bus.files = files
  }
  function status(profile, speech) {
    var o = { schemaVersion: 1, state: "idle", run: null, access: { mode: "browser", profile: profile } }
    if (speech !== undefined) o.speech = speech
    setFile(statusPath, JSON.stringify(o))
  }
  function speechOn(extra) {
    var s = { enabled: true, state: "idle", heard: null, error: null }
    for (var k in extra) s[k] = extra[k]
    return s
  }
  function listens() {
    return Bus.sent.map(function(l) { return JSON.parse(l) }).filter(function(o) { return o.op === "listen" })
  }
  function findChild(item, name) {
    if (!item) return null
    if (item.objectName === name) return item
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) { var r = findChild(kids[i], name); if (r) return r }
    return null
  }
  function shot(name) { var img = tc.grabImage(top); img.save(Qt.resolvedUrl("shot-" + name + ".png").toString().replace("file://", "")) }

  TestCase {
    id: tc
    name: "mic"
    when: windowShown

    property var mic: null
    function micRegion() { return svc.winObj.mask.regions[0].regions[2] }
    function line() {
      var l = top.findChild(mic, "micLine")
      return l && l.visible ? top.findChild(l, "micWords").text : ""
    }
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
      top.setFile(top.flagPath, undefined)
      Bus.workspace = 4
      wait(30)
    }

    function test_hidden_unless_desktop_and_speech_on() {
      wait(50)
      verify(!svc.micShown, "no status.json: no mic")
      verify(!svc.winObj.visible, "idle and no mic: unmapped as always")
      compare(micRegion().width, 0)

      top.status("kiosk", speechOn({}))
      wait(30)
      verify(!svc.micShown, "kiosk profile: no mic")
      verify(!svc.winObj.visible)

      top.status("desktop", { enabled: false, state: "idle", heard: null, error: null })
      wait(30)
      verify(!svc.micShown, "speech off: no mic")

      top.status("desktop")
      wait(30)
      verify(!svc.micShown, "no speech block (an older engine): no mic")

      top.status("", speechOn({}))
      wait(30)
      verify(!svc.micShown, "no profile: no mic")

      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000, "desktop, speech on: the mic shows")
      verify(svc.winObj.visible, "the window maps for the mic while Hands is idle")
      verify(mic.visible)
      compare(micRegion().width, 64); compare(micRegion().height, 64)
      compare(micRegion().x, mic.x); compare(micRegion().y, mic.y)
      verify(mic.width >= 56 && mic.height >= 56, "a touch-sized target")
      // only the mic: the bar is hidden and out of the mask while idle
      var bar = top.findChild(svc.winObj, "bar")
      verify(!bar.visible, "no bar while idle")
      verify(svc.winObj.mask.regions[0].item === null, "the bar is not in the mask")
      compare(svc.winObj.mask.regions[0].regions[0].width, 0)
      compare(svc.winObj.mask.regions[0].regions[1].width, 0)
      verify(svc.winObj.mask.regions[1].item === null, "no catcher")
      // below the bar's bottom edge, at its left edge, inside the screen
      compare(mic.x, 16)
      compare(mic.y, Math.round(960 * 0.7) + 12)
      shot("mic-idle")

      // the kiosk flag wins over the profile at once
      top.setFile(top.flagPath, "")
      tryVerify(function() { return !svc.micShown }, 1000, "kiosk flag: no mic")
      verify(!svc.winObj.visible)
      compare(micRegion().width, 0, "out of the mask")
      top.setFile(top.flagPath, undefined)
      tryVerify(function() { return !svc.kioskFlag }, 1000, "flag gone")
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)

      // workspace 1 is an ordinary workspace on a desktop: the mic stays
      Bus.workspace = 1
      wait(20)
      verify(svc.micShown && svc.winObj.visible, "desktop: shown on workspace 1 too")
    }

    function test_hold_release_and_cancel() {
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)
      Bus.sent = []
      // press, release on the button: start then stop
      mousePress(mic, 32, 32)
      var ops = top.listens()
      compare(ops.length, 1); compare(ops[0].action, "start"); compare(ops[0].v, 1)
      verify(ops[0].by === undefined, "stamps nothing: the engine says voice")
      verify(ops[0].text === undefined && ops[0].goal === undefined, "no text from the overlay")
      compare(line(), "Listening…", "the line shows at once")
      verify(svc.listening)
      shot("mic-listening")
      mouseMove(mic, 40, 40, -1, Qt.LeftButton)
      compare(top.listens().length, 1, "moving on the button is still the hold")
      mouseRelease(mic, 40, 40)
      ops = top.listens()
      compare(ops.length, 2); compare(ops[1].action, "stop")
      verify(!svc.listening)

      // the engine works out the words, then says what it heard
      top.status("desktop", speechOn({ state: "transcribing" }))
      tryCompare(tc, "lineNow", "Getting your words…", 1000)
      top.status("desktop", speechOn({ state: "idle", heard: "open the quotes page" }))
      tryCompare(tc, "lineNow", "Heard: open the quotes page", 1000)
      shot("mic-heard")

      // press, slide off: cancel once, the release sends nothing more
      Bus.sent = []
      mousePress(mic, 32, 32)
      mouseMove(mic, 32 + 64 + 40, 32, -1, Qt.LeftButton)
      ops = top.listens()
      compare(ops.length, 2); compare(ops[0].action, "start"); compare(ops[1].action, "cancel")
      mouseRelease(mic, 32 + 64 + 40, 32)
      compare(top.listens().length, 2, "nothing after the cancel")
      verify(!svc.listening)

      // a slide just past the edge (within the slop) still holds
      Bus.sent = []
      mousePress(mic, 32, 32)
      mouseMove(mic, 64 + 10, 32, -1, Qt.LeftButton)
      mouseRelease(mic, 64 + 10, 32)
      ops = top.listens()
      compare(ops.length, 2); compare(ops[1].action, "stop")
    }

    property string lineNow: mic ? line() : ""
    Timer { interval: 20; repeat: true; running: true; onTriggered: tc.lineNow = tc.line() }

    function test_refused_and_errors() {
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)
      Bus.sent = []
      mousePress(mic, 32, 32)
      var start = top.listens()[0]
      Bus.feed(JSON.stringify({ v: 1, id: start.id, ok: false, error: { code: "NO_KEY", message: "no key" } }))
      verify(!svc.listening, "a refused start ends the hold")
      // still held: the reason shows now and the button is no longer lit
      verify(!mic.holding && !mic.lit, "refused: the button lets go of the hold")
      tryCompare(tc, "lineNow", "Connect OpenRouter in Hub to talk to Hands", 1000)
      mouseMove(mic, 40, 40)
      mouseRelease(mic, 32, 32)
      compare(top.listens().length, 1, "no stop after a refused start")
      tryCompare(tc, "lineNow", "Connect OpenRouter in Hub to talk to Hands", 1000)
      verify(line().indexOf("corner") < 0 && line().indexOf("maintenance") < 0, "desktop words")

      top.status("desktop", speechOn({ state: "error", error: "no_mic" }))
      tryCompare(tc, "lineNow", "No microphone found", 1000)
    }

    function test_hidden_mid_hold_cancels() {
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)
      Bus.sent = []
      mousePress(mic, 32, 32)
      compare(top.listens().length, 1)
      top.status("desktop", { enabled: false, state: "idle", heard: null, error: null })
      tryVerify(function() { return !svc.micShown }, 1000)
      var ops = top.listens()
      compare(ops.length, 2); compare(ops[1].action, "cancel", "hidden mid-hold: cancel, once")
      mouseRelease(mic, 32, 32)
      compare(top.listens().length, 2)
    }

    function test_with_a_run() {
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)
      // Do working: the bar shows, the mic stays under it and above the catcher
      top.ui({ run: "r-77777777", mode: "do", phase: "working", step: { n: 1, say: "Opening Quotes" } })
      wait(30)
      var bar = top.findChild(svc.winObj, "bar")
      verify(bar.visible && svc.micShown)
      verify(svc.winObj.mask.regions[0].item === bar, "bar back in the mask")
      verify(svc.winObj.mask.regions[1].item !== null, "catcher on")
      tryVerify(function() { return Math.abs(mic.y - (bar.y + bar.height + 12)) < 1 }, 1000, "under the bar")
      Bus.sent = []
      mousePress(mic, 32, 32)
      var sent = Bus.sent.map(function(l) { return JSON.parse(l) })
      compare(sent.length, 1, "the hold does not pause the run")
      compare(sent[0].op, "listen")
      mouseRelease(mic, 32, 32)
      shot("mic-working")
      // an Allow card: no mic (that answer is touch-only, on the card)
      top.ui({ run: "r-77777777", mode: "do", phase: "waiting",
               card: { kind: "confirm", id: "c1", nonce: "00112233445566778899aabbccddeeff", title: "Save?", detail: "x",
                       category: "recordWrite", confirmBy: "touch_only", expires_at: Date.now() + 45000 } })
      wait(30)
      verify(!svc.micShown, "no mic while Allow/Cancel asks")
      compare(micRegion().width, 0)
      // a speech block pushed on `ui` wins over status.json
      top.ui({ run: "r-77777777", mode: "do", phase: "working", card: null,
               speech: { enabled: true, state: "listening", heard: null, error: null } })
      tryCompare(tc, "lineNow", "Listening…", 1000)
      top.ui({ run: "r-77777777", mode: "do", phase: "done", result: { ok: true, say: "Done." }, speech: null })
      wait(30)
    }

    function test_workspace_one_hides_the_bar_only_on_a_kiosk() {
      top.status("desktop", { enabled: false, state: "idle", heard: null, error: null })
      tryVerify(function() { return !svc.kioskFlag && svc.statusProfile === "desktop" }, 1000)
      Bus.workspace = 1
      top.ui({ run: "r-66666666", mode: "do", phase: "working", step: { n: 1, say: "Opening Quotes" } })
      tryVerify(function() { return svc.shown }, 1000, "desktop: the bar shows on workspace 1")
      verify(svc.winObj.visible)
      // the kiosk flag wins at once
      top.setFile(top.flagPath, "")
      tryVerify(function() { return !svc.shown }, 1000, "kiosk flag: hidden on workspace 1")
      top.setFile(top.flagPath, undefined)
      tryVerify(function() { return !svc.kioskFlag }, 1000, "flag gone")
      top.status("kiosk", { enabled: false, state: "idle", heard: null, error: null })
      wait(30)
      verify(!svc.shown, "kiosk profile: hidden on workspace 1")
      Bus.workspace = 4
      tryVerify(function() { return svc.shown }, 1000, "other workspaces: shown as always")
      top.ui({ run: "r-66666666", mode: "do", phase: "idle", step: null })
      wait(30)
    }

    function test_orb_attached_hides_the_mic() {
      // owner, 2026-12-27: the Maslow Voice orb is the voice; the mic never shows beside it
      // the bridge is found only through the shell's registry (NO_SHELL_IPC=1 run.sh has none)
      if (typeof IpcRegistry === "undefined") skip("no qs.Commons IpcRegistry (NO_SHELL_IPC)")
      var hs = IpcRegistry.handlers, b = null
      for (var i = 0; i < hs.length; i++) if (hs[i] && hs[i].target === "kiosk.hands-overlay/orb-bridge") b = hs[i].bridge
      verify(b)
      top.status("desktop", speechOn({ live: "off" }))
      tryVerify(function() { return svc.micShown }, 1000)
      // an orb patched before it could start Hands Live attaches too: its tap is Voice's, the mic stays
      b.orbAttached = true
      wait(50)
      verify(svc.micShown, "older orb attached: the mic stays")
      verify(mic.visible)
      b.orbStartsLive = true
      tryVerify(function() { return !svc.micShown }, 1000, "orb attached: no mic")
      verify(svc.speechShown, "the voice is still on")
      verify(!mic.visible)
      compare(micRegion().width, 0, "out of the mask")
      verify(!svc.winObj.visible, "idle, no mic: unmapped")
      // Hands Live's spoken-yes card still shows with the orb (it is not the mic's)
      top.status("desktop", speechOn({ live: "live", pending_confirm: { summary: "Just to check: send it?", expires_at: Date.now() + 20000 } }))
      var card = top.findChild(svc.winObj, "liveConfirmCard")
      tryVerify(function() { return card.visible && svc.winObj.visible }, 1500, "the confirmation card maps the window")
      verify(!svc.micShown)
      top.status("desktop", speechOn({ live: "live" }))
      tryVerify(function() { return !card.visible }, 1500)
      // a run on: still no mic
      top.ui({ run: "r-55555555", mode: "do", phase: "working", step: { n: 1, say: "Opening Quotes" } })
      wait(30)
      verify(svc.shown && !svc.micShown, "working: the bar, no mic")
      top.ui({ run: "r-55555555", mode: "do", phase: "idle", step: null })
      // detached: the mic is back
      b.orbAttached = false
      tryVerify(function() { return svc.micShown }, 1000, "orb gone: the mic is back")
      b.orbStartsLive = false
    }

    // sorted last: the engine goes away
    function test_zz_engine_gone() {
      top.status("desktop", speechOn({}))
      tryVerify(function() { return svc.micShown }, 1000)
      Bus.engineUp = false
      Bus.socket.connected = false
      tryVerify(function() { return !svc.micShown }, 2000, "no engine: no mic")
      verify(!svc.winObj.visible)
    }
  }
}
