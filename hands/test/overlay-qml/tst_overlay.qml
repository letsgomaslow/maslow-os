import QtQuick
import QtTest
import "stubs"
import "plugin"

Item {
  id: top
  width: 540; height: 960
  Rectangle { anchors.fill: parent; color: "#FFFFFF" }
  Rectangle { x: 0; y: 280; width: 540; height: 40; color: "#F2F4F7" }
  Rectangle { x: 264; y: 368; width: 96; height: 40; radius: 6; color: "#714B67"
    Text { anchors.centerIn: parent; text: "Save"; color: "white"; font.pixelSize: 16 } }

  Service { id: svc }

  property int seq: 0
  function ui(o) {
    seq += 1
    var base = { v: 1, type: "ui", seq: seq, run: "r-0f1e2d3c", mode: "do", phase: "working", step: null, cursor: null,
                 target: null, card: null, result: null, answered: null, actingAs: null }
    for (var k in o) base[k] = o[k]
    Bus.feed(JSON.stringify(base))
  }
  function find(item, prop, value) {
    if (!item) return null
    if (item[prop] === value && item.visible !== false) return item
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) { var r = find(kids[i], prop, value); if (r) return r }
    return null
  }
  function mainTip() { return svc.pointersObj.tipOn("eDP-1") }
  function win(name) { return svc.pointersObj.windowOn(name) }
  function sentOps() { return Bus.sent.map(function(l) { return JSON.parse(l) }) }
  function shot(name) { var img = tc.grabImage(top); img.save(Qt.resolvedUrl("shot-" + name + ".png").toString().replace("file://", "")) }

  TestCase {
    id: tc
    name: "overlay"
    when: windowShown

    function feed(o) { top.ui(o); wait(20) }
    function test_flow() {
      // connects and subscribes as the ui role, with a hello
      tryVerify(function() { return Bus.sent.length > 0 }, 3000)
      var sub = JSON.parse(Bus.sent[0])
      compare(sub.op, "subscribe"); compare(sub.ui, true); compare(sub.run, "*"); compare(sub.id, "sub")
      compare(sub.hello.glide_ms, 400)
      verify(!svc.linkObj.connected)
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      verify(svc.linkObj.connected)
      verify(!svc.winObj.visible, "idle: unmapped")

      // working, Do: bar shows, catcher in mask; pointer reaches out
      feed({ step: { n: 1, say: "Tapping Save" }, phase: "reaching", cursor: { x: 312, y: 388, visible: true }, target: { x: 264, y: 368, w: 96, h: 40, label: "Tapping Save" } })
      verify(svc.winObj.visible)
      verify(top.mainTip().shown)
      var regions = svc.winObj.mask.regions
      compare(regions.length, 6)
      verify(regions[1].item !== null, "catcher in the mask while Do acts")
      compare(regions[2].intersection, Intersection.Subtract)
      compare(regions[2].width, 56); compare(regions[2].y, 26)
      compare(regions[3].x, 476); compare(regions[3].width, 64)
      compare(regions[4].width > 300, true, "keyboard subtracted while shown")
      Bus.feed(JSON.stringify({ v: 1, type: "press", run: "r-0f1e2d3c", x: 312, y: 388 }))
      wait(700)
      fuzzyCompare(top.mainTip().x, 312, 0.5); fuzzyCompare(top.mainTip().y, 388, 0.5)
      shot("do-working")

      // a touch on the page pauses (catcher), the pointer freezes
      Bus.sent = []
      feed({ step: { n: 2, say: "Typing the email" }, phase: "working", cursor: { x: 100, y: 500, visible: true }, target: null })
      wait(100)
      mouseClick(top, 200, 200)
      var ops = sentOps()
      compare(ops.length, 1); compare(ops[0].op, "pause"); compare(ops[0].run, "r-0f1e2d3c")
      verify(ops[0].by === undefined, "stamps nothing")
      var frozenX = top.mainTip().x
      wait(600)
      compare(top.mainTip().x, frozenX, "frozen where it was")
      feed({ phase: "paused", card: { kind: "paused", by: "touch", expires_at: Date.now() + 30000 }, cursor: { x: 100, y: 500, visible: true } })
      verify(svc.winObj.mask.regions[1].item === null, "catcher out while the card asks")
      wait(700)
      shot("paused")
      var keep = find(top, "text", "Keep going")
      verify(keep)
      Bus.sent = []
      mouseClick(keep)
      compare(sentOps()[0].op, "resume")
      feed({ phase: "working", card: null, cursor: { x: 100, y: 500, visible: true } })
      wait(600)
      fuzzyCompare(top.mainTip().x, 100, 0.5)

      // confirm: tap guard, then Allow echoes the nonce
      var nonce = "00112233445566778899aabbccddeeff"
      feed({ phase: "waiting", step: { n: 3, say: "Tapping Save" }, cursor: { x: 312, y: 388, visible: true },
           card: { kind: "confirm", id: "c1", nonce: nonce, title: "Save customer Ana Ruiz?", detail: "Contacts › Ana Ruiz",
                   category: "recordWrite", confirmBy: "touch_only", expires_at: Date.now() + 45000 } })
      wait(50)
      var allow = find(top, "text", "Allow")
      verify(allow)
      Bus.sent = []
      mouseClick(allow)
      compare(Bus.sent.length, 0, "tap in the first 600 ms is dropped")
      wait(700)
      shot("confirm")
      mouseClick(allow)
      ops = sentOps()
      compare(ops.length, 1)
      compare(ops[0].op, "answer"); compare(ops[0].confirm, "c1"); compare(ops[0].nonce, nonce); compare(ops[0].allow, true)
      verify(ops[0].by === undefined)
      mouseClick(allow)

      compare(Bus.sent.length, 1, "locked after one tap")
      feed({ phase: "working", card: null, answered: { id: "c1", allow: true, by: "touch" }, cursor: { x: 312, y: 388, visible: true } })
      verify(find(top, "text", "Allowed") !== null, "answer flash")
      wait(400)

      // guide mode: ring and parked pointer, no catcher
      feed({ mode: "guide", phase: "waiting", answered: null, step: { n: 4, say: "Showing you Save" }, cursor: { x: 312, y: 388, visible: true },
           target: { x: 264, y: 368, w: 96, h: 40, label: "Tap Save" } })
      verify(svc.winObj.mask.regions[1].item === null)
      wait(700)
      shot("guide")

      // Stop: right third of the bar
      var bar = findChild(svc.winObj, "bar")
      Bus.sent = []
      mouseClick(bar, bar.width - 40, bar.height - 20)
      ops = sentOps()
      compare(ops[0].op, "stop"); verify(ops[0].reason === undefined)
      feed({ phase: "stopped", result: { ok: false, say: "Stopped. Nothing was saved." }, target: null })
      wait(600)
      shot("stopped")
      verify(!top.mainTip().shown, "pointer went back into the orb")
      var close = find(top, "text", "Close")
      mouseClick(close)
      verify(!svc.winObj.visible, "Close hides the result")

      // workspace 1 hides everything; silence unmaps
      feed({ run: "r-11111111", mode: "do", phase: "working", result: null, cursor: null })
      verify(svc.winObj.visible)
      Bus.workspace = 1
      verify(!svc.winObj.visible, "hidden on workspace 1")
      Bus.workspace = 4
      verify(svc.winObj.visible)
      wait(6800)
      verify(!svc.winObj.visible, "silent engine: unmapped")
      feed({ phase: "working" })
      verify(svc.winObj.visible, "back on the next ui")

      // reply errors and stale snapshots
      var before = svc.linkObj.ui.seq
      Bus.feed(JSON.stringify({ v: 1, type: "ui", seq: 1, run: "r-11111111", mode: "do", phase: "done", result: { ok: true, say: "x" } }))
      compare(svc.linkObj.ui.seq, before, "stale seq ignored")

      // fixtures: refused while the engine link is up
      var fx = JSON.stringify({ v: 1, type: "ui", seq: 900, run: "r-22222222", mode: "do", phase: "working" })
      verify(svc.linkObj.applyFixture(fx).indexOf("refused") === 0, "no fixture over a connected engine")
      verify(!svc.linkObj.fixture)
      // engine gone: a fixture may show; the engine's return ends it, and its seq-1 snapshots are not dropped
      Bus.engineUp = false
      Bus.socket.connected = false
      tryVerify(function() { return !svc.linkObj.connected }, 2000)
      compare(svc.linkObj.applyFixture(fx), "ok")
      verify(svc.linkObj.fixture)
      verify(!svc.linkObj.send({ v: 1, op: "stop", run: "r-22222222" }), "a fixture sends nothing")
      Bus.sent = []
      Bus.engineUp = true
      tryVerify(function() { return Bus.sent.length > 0 }, 7000)
      compare(JSON.parse(Bus.sent[0]).op, "subscribe")
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      verify(svc.linkObj.connected)
      verify(!svc.linkObj.fixture, "the engine's subscribe reply ends the fixture")
      Bus.feed(JSON.stringify({ v: 1, type: "ui", seq: 1, run: "r-33333333", mode: "do", phase: "working" }))
      compare(svc.linkObj.ui.seq, 1, "a fresh engine's seq 1 is shown")
      compare(svc.linkObj.ui.run, "r-33333333")
      verify(svc.linkObj.send({ v: 1, op: "stop", run: "r-33333333" }), "Stop sends again")
    }

    // wave 2 §6: one click-through pointer layer per screen; the Drop and the press marks
    // show on the screen the engine names, and nowhere while it takes a screenshot.
    function test_multimon() {
      if (!svc.linkObj.connected) {
        tryVerify(function() { return Bus.sent.length > 0 }, 7000)
        Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      }
      verify(svc.linkObj.connected)
      Bus.workspace = 4
      Bus.screens = [{ name: "eDP-1", width: 540, height: 960 }, { name: "HDMI-A-1", width: 1920, height: 1080 }]
      wait(20)
      var layers = svc.pointersObj
      compare(layers.windows.length, 2, "a pointer layer per screen")
      compare(layers.screens.length, 2)
      verify(layers.screens[0].main && !layers.screens[1].main, "the main window's screen is main")
      var main = top.win("eDP-1"), ext = top.win("HDMI-A-1")
      verify(main && ext)
      // input masks are empty: no region, no item, no area
      for (var i = 0; i < layers.windows.length; i++) {
        var m = layers.windows[i].mask
        verify(m !== null && m !== undefined, "has a mask")
        compare(m.regions.length, 0, "mask has no sub-regions")
        verify(m.item === null, "mask covers no item")
        compare(m.width, 0); compare(m.height, 0)
      }

      // the Drop on the external monitor only (monitor-local px)
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, step: { n: 1, say: "Clicking Export" },
             cursor: { x: 1500, y: 600, visible: true, monitor: "HDMI-A-1" } })
      verify(main.visible && ext.visible, "pointer layers map with the overlay")
      wait(600)
      verify(ext.tip.shown, "Drop on HDMI-A-1")
      verify(!main.tip.shown, "not on the main screen")
      fuzzyCompare(ext.tip.x, 1500, 0.5); fuzzyCompare(ext.tip.y, 600, 0.5)
      verify(!ext.tip.mirrored, "mirrored against its own width (1920), not the main 540")
      compare(layers.activeScreen, "HDMI-A-1")

      // press marks per screen
      var p0 = main.pressCount, p1 = ext.pressCount
      Bus.feed(JSON.stringify({ v: 1, type: "press", run: "r-44444444", x: 1500, y: 600, monitor: "HDMI-A-1" }))
      tryVerify(function() { return ext.pressCount === p1 + 1 }, 1000)
      compare(main.pressCount, p0, "no mark on the other screen")
      Bus.feed(JSON.stringify({ v: 1, type: "press", run: "r-44444444", x: 100, y: 100, monitor: "eDP-1" }))
      tryVerify(function() { return main.pressCount === p0 + 1 }, 1000)
      Bus.feed(JSON.stringify({ v: 1, type: "press", run: "r-44444444", x: 100, y: 120 }))
      tryVerify(function() { return main.pressCount === p0 + 2 }, 1000, "no monitor: the main screen")
      Bus.feed(JSON.stringify({ v: 1, type: "press", run: "r-44444444", x: 100, y: 120, monitor: "DP-9" }))
      wait(100)
      compare(main.pressCount, p0 + 2, "an unknown monitor is drawn nowhere")
      compare(ext.pressCount, p1 + 1)

      // the Drop moves to the main screen: the external one lets go
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, cursor: { x: 300, y: 400, visible: true, monitor: "eDP-1" } })
      wait(700)
      verify(main.tip.shown, "now on eDP-1")
      verify(!ext.tip.shown, "gone from HDMI-A-1")
      fuzzyCompare(main.tip.x, 300, 0.5)
      // no monitor (Chrome route): the main screen
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, cursor: { x: 320, y: 420, visible: true } })
      wait(600)
      fuzzyCompare(main.tip.x, 320, 0.5)
      verify(!ext.tip.shown)

      // a screenshot: nothing drawn on any screen
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, shot: true, cursor: { x: 1500, y: 600, visible: true, monitor: "HDMI-A-1" } })
      for (var j = 0; j < layers.windows.length; j++) {
        verify(!layers.windows[j].tip.visible, "Drop hidden for the shot")
        verify(!layers.windows[j].marks.visible, "marks hidden for the shot")
      }
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, shot: false, cursor: { x: 1500, y: 600, visible: true, monitor: "HDMI-A-1" } })
      wait(700)
      verify(ext.tip.shown && ext.tip.visible, "back after the shot, on HDMI-A-1")
      verify(!main.tip.shown)

      // an unknown monitor: the Drop is nowhere
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, cursor: { x: 10, y: 10, visible: true, monitor: "DP-9" } })
      wait(500)
      verify(!ext.tip.shown && !main.tip.shown, "unknown monitor: no Drop")

      // guide parks on the main screen only
      feed({ run: "r-44444444", mode: "guide", phase: "waiting", cursor: null, target: { x: 264, y: 368, w: 96, h: 40, label: "Tap Save" } })
      wait(700)
      verify(main.tip.shown && main.tip.guide, "guide pointer on the main screen")
      verify(!ext.tip.shown)

      // workspace 1 hides every layer; the run's end sends the Drop home
      Bus.workspace = 1
      verify(!main.visible && !ext.visible, "pointer layers unmapped on workspace 1")
      Bus.workspace = 4
      feed({ run: "r-44444444", mode: "do", phase: "working", catcher: false, target: null, cursor: { x: 1500, y: 600, visible: true, monitor: "HDMI-A-1" } })
      wait(600)
      verify(ext.tip.shown)
      feed({ run: "r-44444444", mode: "do", phase: "done", result: { ok: true, say: "Done." }, cursor: null })
      wait(600)
      verify(!ext.tip.shown && !main.tip.shown, "home at the end of the run")

      // back to one screen
      Bus.screens = [{ name: "eDP-1", width: 540, height: 960 }]
      wait(20)
      compare(layers.windows.length, 1)
    }

    // wave 2 (WAVE2.md §6, §2.2): the chip shows the preset's label, and "Using saved steps" while
    // a saved procedure drives the run; both are fixed or engine-checked words.
    function test_wave2_chip() {
      if (!svc.linkObj.connected) {
        tryVerify(function() { return Bus.sent.length > 0 }, 7000)
        Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      }
      Bus.workspace = 4
      feed({ run: "r-55555555", mode: "do", phase: "working", step: { n: 1, say: "Saved step 1 of 2" },
             access: { mode: "browser", app: null, presetLabel: "Browser only" }, replay: { n: 1, of: 2 } })
      verify(top.find(svc.winObj, "text", "Using saved steps \u00b7 Browser only"), "replay line with the preset chip")
      feed({ run: "r-55555555", mode: "do", phase: "working", step: { n: 2, say: "Thinking" },
             access: { mode: "browser", app: null, presetLabel: "Visitors, show only" }, replay: null })
      verify(top.find(svc.winObj, "text", "Visitors, show only"), "the preset label alone")
      feed({ run: "r-55555555", mode: "do", phase: "working", access: { mode: "browser", app: null, presetLabel: "x".repeat(33) }, replay: null })
      verify(top.find(svc.winObj, "text", "Browser only"), "a label over 32 characters falls back to the access words")
      feed({ run: "r-55555555", mode: "do", phase: "done", result: { ok: true, say: "Done." }, cursor: null, replay: null })
    }

    // wave 3 (WAVE3.md §1.6, §2.2): an added instruction shows while it waits; the answer shows
    // under the result line, plain text, and the bar grows for it
    function test_wave3_answer_and_steer() {
      if (!svc.linkObj.connected) {
        tryVerify(function() { return Bus.sent.length > 0 }, 7000)
        Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      }
      Bus.workspace = 4
      feed({ run: "r-66666666", mode: "do", phase: "working", step: { n: 2, say: "Typing the title" }, steer: { pending: 1 } })
      verify(top.find(svc.winObj, "text", "Using your new instruction"), "the steer note replaces the step line")
      feed({ run: "r-66666666", mode: "do", phase: "working", step: { n: 3, say: "Typing the email" }, steer: null })
      verify(top.find(svc.winObj, "text", "Typing the email"), "back to the step line once the brain read it")
      var answer = "The quote total is 1,240 dollars, due on the 15th, for 12 chairs."
      feed({ run: "r-66666666", mode: "do", phase: "done", result: { ok: true, say: "Here it is", answer: "<b>" + answer + "</b>" }, cursor: null })
      verify(top.find(svc.winObj, "text", "<b>" + answer + "</b>"), "the answer shows as plain text")
      verify(top.find(svc.winObj, "text", "Here it is"), "say stays the short line")
      var bar = top.find(svc.winObj, "objectName", "bar")
      tryVerify(function() { return bar.height === 216 }, 2000, "the bar grows for the answer")
      feed({ run: "r-66666666", mode: "do", phase: "done", result: { ok: true, say: "Done." }, cursor: null })
      tryVerify(function() { return bar.height === 120 }, 2000)
    }

    // wave 3 (WAVE3.md §4.2): the orb patch draws the orb bigger; the overlay reads the same size
    // from $XDG_STATE_HOME/maslow-hands/orb.json, so its orb rect, mask hole and reserved rects match.
    function setFile(path, text) {
      var files = {}
      for (var k in Bus.files) files[k] = Bus.files[k]
      if (text === undefined) delete files[path]
      else files[path] = text
      Bus.files = files
      wait(30)
    }
    function test_wave3_orb_scale() {
      var geo = svc.geoObj
      var orbJson = "/nonexistent-home/.local/state/maslow-hands/orb.json"
      var manifest = "/usr/share/maslow/plugins/maslow.voice/manifest.json"
      var stagePath = "/usr/share/maslow/plugins/maslow.voice/0.1.5-47/OrbStage.qml"
      compare(geo.orbScale, 1, "no orb.json: size 1")
      compare(geo.orbRect.w, 104)
      // judge O1-3: a stock orb (no orb patch) ignores orb.json, so the overlay matches the real orb
      setFile(manifest, JSON.stringify({ id: "maslow.voice", entryPoints: { panel: "0.1.5-47/Panel.qml" } }))
      geo.checkOrbPatch()
      compare(geo.orbPatched, false, "stock Voice")
      setFile(orbJson, JSON.stringify({ v: 1, scale: 2, view: "side", updatedAt: "2026-12-22T12:00:00Z" }))
      compare(geo.savedScale, 2)
      compare(geo.orbScale, 1, "stock orb: drawn at size 1 whatever orb.json says")
      compare(geo.orbRect.w, 104)
      setFile(stagePath, "import QtQuick\nItem {}\n")
      geo.checkOrbPatch()
      compare(geo.orbPatched, false, "an OrbStage.qml without the marker is not the patch")
      setFile(stagePath, "// maslow-hands orb-patch (kiosk/hands/design/WAVE3.md §4)\nItem {}\n")
      geo.checkOrbPatch()
      compare(geo.orbPatched, true, "the orb patch beside the panel Voice loads")
      setFile(orbJson, JSON.stringify({ v: 1, scale: 1.5, view: "side", updatedAt: "2026-12-22T12:00:00Z" }))
      compare(geo.orbScale, 1.5)
      compare(geo.orbRect.w, 148, "88 x 1.5 + 16")
      compare(geo.orbRect.x, 540 - 148 - 20)
      compare(geo.orbHole.w, 164)
      var regions = svc.winObj.mask.regions
      var hole = regions[regions.length - 1]
      compare(hole.width, 164, "the mask's orb hole follows the size")
      compare(hole.x, geo.orbHole.x)
      // the engine hears the new reserved rects (300 ms debounce)
      Bus.sent = []
      tryVerify(function() {
        return Bus.sent.some(function(l) { var o = JSON.parse(l); return o.op === "ui" && o.reserved && o.reserved[1].w === 164 })
      }, 2000, "reserved rects resent with the bigger orb hole")
      setFile(orbJson, "{half a file")
      compare(geo.orbScale, 1.5, "an unreadable file keeps the last good size")
      setFile(orbJson, JSON.stringify({ scale: 40 }))
      compare(geo.orbScale, 2.5, "clamped to 2.5")
      setFile(orbJson, undefined)
      compare(geo.orbScale, 1, "file removed (Hub reset): size 1")
      compare(geo.orbRect.w, 104)
      setFile(orbJson, JSON.stringify({ scale: 2 }))
      compare(geo.orbScale, 2)
      setFile(manifest, JSON.stringify({ entryPoints: { panel: "0.1.6-1/Panel.qml" } }))
      geo.checkOrbPatch()
      compare(geo.orbPatched, false, "Voice updated to a directory without the patch")
      compare(geo.orbScale, 1)
      setFile(orbJson, undefined)
      setFile(manifest, undefined)
      setFile(stagePath, undefined)
    }
  }
}
