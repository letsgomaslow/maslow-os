import QtQuick
import QtTest
import "stubs"
import "plugin"

// ORB-HORIZON §4 and §12.4 (lane G4): the overlay's orb bridge, offscreen, against the stub
// Quickshell modules in ./stubs (run.sh). Nothing maps, no engine, no file is touched.
//   1. discovery: the bridge sits in a disabled IpcRegistry entry no IPC call can reach
//   2. inert: with no orb attached, every line of test/fixtures/ui-*.jsonl gives the same bar,
//      mask and visibility as with an orb attached that claims nothing, and today's numbers
//   3. ops: the exact request each op puts on the wire; refusals send nothing
//   4. claims: only question / result / stopped / failed; confirm and paused never
//   5. the keep-clear rect is subtracted last; the bar sits beside the orb on a desktop only,
//      and only then in G3's compact layout (HandsBar.beside, judge G4 F1)
//   6. a pause the engine does not take lets go of the freeze (judge G4 F4)
Item {
  id: top
  width: 540; height: 960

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
  function slot() {
    var hs = IpcRegistry.handlers
    for (var i = 0; i < hs.length; i++) if (hs[i] && hs[i].target === "kiosk.hands-overlay/orb-bridge") return hs[i]
    return null
  }
  function bridge() { var s = slot(); return s ? s.bridge : null }
  function last() { return Bus.sent.length ? JSON.parse(Bus.sent[Bus.sent.length - 1]) : null }
  function barItem() { return svc.winObj.children ? findBar(svc.winObj) : null }
  function findBar(item) {
    if (!item) return null
    if (item.objectName === "bar") return item
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) { var r = findBar(kids[i]); if (r) return r }
    return null
  }
  /** What the overlay shows and takes input on, as plain data. */
  function snapshot() {
    var b = barItem()
    // the bar's height animates to its target (Behavior): compare settled geometry
    tc.tryVerify(function() { return b.height === b.targetHeight }, 1000, "bar settled")
    var regions = svc.winObj.mask.regions
    var rs = []
    for (var i = 0; i < regions.length; i++) {
      var r = regions[i]
      var nested = []
      for (var j = 0; j < r.regions.length; j++) nested.push([r.regions[j].x, r.regions[j].y, r.regions[j].width, r.regions[j].height])
      rs.push({ item: r.item === null ? null : (r.item === b ? "bar" : "other"), x: r.x, y: r.y, w: r.width, h: r.height,
                op: r.intersection, nested: nested })
    }
    return JSON.stringify({ shown: svc.winObj.visible, bar: [b.x, b.y, b.width, b.height, b.visible], card: svc.shownCard ? svc.shownCard.kind : "",
                            catcher: svc.catcherOn, regions: rs })
  }
  function readLines(name) {
    var xhr = new XMLHttpRequest()
    xhr.open("GET", Qt.resolvedUrl(name), false)
    xhr.send()
    return xhr.responseText.split("\n").filter(function(l) { return l.trim().length > 0 })
  }

  SignalSpy { id: replies; signalName: "reply" }

  TestCase {
    id: tc
    name: "orb_bridge"
    when: windowShown

    property bool subscribed: false
    function connect() {
      if (!subscribed) tryVerify(function() { return Bus.sent.length > 0 }, 7000, "the overlay subscribes")
      subscribed = true
      // a (re)subscribe reply: the engine restarts seq
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { ui: true, seq: 0 }, id: "sub" }))
      top.seq = 0
      verify(svc.linkObj.connected, "connected")
    }
    function detach() {
      var br = top.bridge()
      br.orbAttached = false
      br.orbClaims = []
      br.orbRect = null
      wait(10)
    }
    function init() {
      Bus.workspace = 4
      Bus.kbShown = false
      connect()
      detach()
      svc.linkObj.fixture = false
      top.ui({ run: null, mode: null, phase: "idle" })
      wait(10)
      Bus.sent = []
    }
    function feed(o) { top.ui(o); wait(20) }

    function test_1_discovery() {
      var s = top.slot()
      verify(s !== null, "the bridge is in the handler list")
      compare(s.enabled, false, "a disabled entry")
      compare(IpcRegistry.handlerFor("kiosk.hands-overlay/orb-bridge"), null, "handlerFor never returns it")
      compare(IpcRegistry.call("kiosk.hands-overlay/orb-bridge", "typedStart", ["open quotes"]).ran, false, "IPC cannot reach it")
      compare(IpcRegistry.call("kiosk.hands-overlay/orb-bridge", "bridge", []).ran, false)
      var br = top.bridge()
      compare(br.api, 1)
      compare(typeof br.typedStart, "function")
      compare(typeof br.answerConfirm, "undefined", "no way to answer a confirm")
      compare(br.orbAttached, false, "nothing attached until an orb says so")
      compare(br.profile, "", "voice.json is not read while no orb is attached")
      compare(Bus.sent.length, 0, "discovery sends nothing")
    }

    function test_2_inert_with_every_fixture() {
      var files = ["ui-do-confirm.jsonl", "ui-guide.jsonl", "ui-paused.jsonl", "ui-question.jsonl"]
      var br = top.bridge()
      var lines = 0
      for (var f = 0; f < files.length; f++) {
        connect()
        var ls = top.readLines(files[f])
        verify(ls.length > 0, files[f])
        for (var i = 0; i < ls.length; i++) {
          Bus.feed(ls[i])
          wait(30)
          // an answered Allow card lingers 300 ms with its answer: compare once it has gone
          if (svc.flash !== null) wait(400)
          var before = top.snapshot()
          var b = top.barItem()
          // today's numbers, whatever the line
          compare(b.x, 16, files[f] + ":" + i)
          compare(b.width, 540 - 32)
          compare(b.y, Math.round(960 * 0.7) - b.height)
          compare(svc.orbClaimed, "", "nothing claimed")
          compare(svc.winObj.mask.regions.length, 6, "six regions, as before")
          compare(svc.winObj.mask.regions[5].regions[0].width, 0, "the keep-clear region is empty")
          // an orb that attaches but claims nothing (and is a kiosk) changes nothing
          br.orbAttached = true
          wait(10)
          compare(top.snapshot(), before, files[f] + ":" + i + " attached, no claims")
          br.orbAttached = false
          wait(10)
          compare(top.snapshot(), before, files[f] + ":" + i + " detached again")
          lines += 1
        }
      }
      verify(lines >= 30, "every fixture line (" + lines + ")")
      compare(Bus.sent.filter(function(l) { var o = JSON.parse(l); return o.op === "start" || o.op === "steer" }).length, 0)
    }

    function test_3_ops_on_the_wire() {
      var br = top.bridge()
      replies.target = br
      replies.clear()
      // typed start: only when no run is on; trimmed; Do; surface orb; stamps no `by`
      var r = br.typedStart("  open the quotes  ")
      compare(r.ok, true)
      var m = top.last()
      compare(m.op, "start"); compare(m.goal, "open the quotes"); compare(m.mode, "do")
      compare(m.origin.by, "typed"); compare(m.origin.surface, "orb")
      verify(m.by === undefined)
      compare(m.id, r.id)
      // the engine's reply comes back as `reply`, with the run
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { run: "r-0f1e2d3c", mode: "do" }, id: r.id }))
      compare(replies.count, 1)
      compare(replies.signalArguments[0][0].ok, true)
      compare(replies.signalArguments[0][0].run, "r-0f1e2d3c")
      // a reply that is not ours is not passed on
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: {}, id: 9999 }))
      compare(replies.count, 1)

      var n = Bus.sent.length
      compare(br.typedStart("").code, "EMPTY")
      compare(br.typedStart("   ").code, "EMPTY")
      var long = ""; for (var i = 0; i < 2001; i++) long += "x"
      compare(br.typedStart(long).code, "TOO_LONG")
      feed({ phase: "working", step: { n: 1, say: "Opening" } })
      compare(br.typedStart("another").code, "BUSY", "a run is on")
      compare(Bus.sent.length, n, "refusals send nothing")

      // steer while the run is on; by typed only
      r = br.steer(" the second one ")
      compare(r.ok, true)
      m = top.last()
      compare(m.op, "steer"); compare(m.run, "r-0f1e2d3c"); compare(m.text, "the second one"); compare(m.by, "typed")
      var s501 = ""; for (i = 0; i < 501; i++) s501 += "y"
      compare(br.steer(s501).code, "TOO_LONG")
      // an engine refusal comes back with its code and message
      Bus.feed(JSON.stringify({ v: 1, ok: false, error: { code: "STEER_FULL", message: "instructions are already waiting" }, id: r.id }))
      var rr = replies.signalArguments[replies.count - 1][0]
      compare(rr.ok, false); compare(rr.code, "STEER_FULL"); compare(rr.message, "instructions are already waiting")

      // pause freezes the Drop as the overlay's own catcher does; resume; stop (no takeover)
      r = br.pause()
      compare(r.ok, true); compare(top.last().op, "pause"); compare(top.last().run, "r-0f1e2d3c")
      verify(svc.pauseSentAt > 0, "the Drop freezes")
      feed({ phase: "paused", card: { kind: "paused", by: "touch", expires_at: Date.now() + 30000 } })
      r = br.resume()
      compare(r.ok, true); compare(top.last().op, "resume")
      r = br.stop()
      compare(r.ok, true); m = top.last()
      compare(m.op, "stop"); verify(m.reason === undefined, "never a takeover")
      compare(svc.stoppingRun, "r-0f1e2d3c")

      // a question: only that card's id and one of its options; never a nonce, never a confirm
      feed({ phase: "waiting", card: { kind: "question", id: "q1", title: "Which one?", options: [{ id: "o1", text: "Acme" }, { id: "o2", text: "Acme, Austin" }], expires_at: Date.now() + 60000 } })
      r = br.answerQuestion("q1", "o2")
      compare(r.ok, true)
      m = top.last()
      compare(m.op, "answer"); compare(m.question, "q1"); compare(m.option, "o2")
      verify(m.nonce === undefined && m.allow === undefined && m.by === undefined)
      n = Bus.sent.length
      compare(br.answerQuestion("q9", "o1").code, "NO_CARD")
      compare(br.answerQuestion("q1", "o9").code, "NO_OPTION")
      feed({ phase: "waiting", card: { kind: "confirm", id: "c1", nonce: "0123456789abcdef0123456789abcdef", title: "Confirm the quote?", detail: "", category: "confirm", expires_at: Date.now() + 45000 } })
      compare(br.answerQuestion("c1", "o1").code, "NO_CARD", "a confirm is never answered here")
      compare(Bus.sent.length, n)

      // fixture mode or a silent engine: not connected, nothing sent
      feed({ run: null, mode: null, phase: "idle" })
      svc.linkObj.fixture = true
      compare(br.connected, false)
      compare(br.typedStart("x").code, "NOT_CONNECTED")
      compare(br.pause().code, "NOT_CONNECTED")
      svc.linkObj.fixture = false
      svc.silent = true
      compare(br.connected, false, "the silence watchdog disconnects the bridge too")
      compare(br.typedStart("x").code, "NOT_CONNECTED")
      svc.silent = false
      compare(Bus.sent.length, n)
      compare(br.pause().code, "NO_RUN", "idle: nothing to pause")
      compare(br.steer("x").code, "NO_RUN")
    }

    function test_4_claims() {
      var br = top.bridge()
      var b = top.barItem()
      var q = { kind: "question", id: "q2", title: "Which one?", options: [{ id: "o1", text: "A" }, { id: "o2", text: "B" }], expires_at: Date.now() + 60000 }
      var confirm = { kind: "confirm", id: "c2", nonce: "0123456789abcdef0123456789abcdef", title: "Send it?", detail: "", category: "outboundSend", expires_at: Date.now() + 45000 }
      br.orbAttached = true
      br.orbClaims = ["question", "result", "stopped", "failed", "confirm", "paused"]
      feed({ phase: "waiting", card: q })
      compare(svc.orbClaimed, "question")
      compare(b.visible, false, "the orb draws the question")
      compare(svc.winObj.mask.regions[0].item, null, "and the bar takes no input")
      feed({ phase: "waiting", card: confirm })
      compare(svc.orbClaimed, "", "a confirm is never claimed")
      compare(b.visible, true)
      compare(svc.winObj.mask.regions[0].item, b)
      verify(top.find(svc.winObj, "text", "Send it?"), "the Allow card stays the overlay's")
      feed({ phase: "paused", card: { kind: "paused", by: "touch", expires_at: Date.now() + 30000 } })
      compare(svc.orbClaimed, "", "paused is never claimed")
      compare(b.visible, true)
      feed({ phase: "working", card: null, step: { n: 2, say: "Typing" } })
      compare(b.visible, true, "the step bar is the overlay's")
      feed({ phase: "done", card: null, result: { ok: true, say: "Done.", outcome: "done", steps: 2 } })
      compare(svc.orbClaimed, "result"); compare(b.visible, false)
      feed({ run: "r-11111111", phase: "stopped", result: { ok: false, say: "Stopped.", outcome: "stopped", steps: 1 } })
      compare(svc.orbClaimed, "stopped"); compare(b.visible, false)
      feed({ run: "r-22222222", phase: "stopped", result: { ok: false, say: "I couldn't do that.", outcome: "failed", steps: 0 } })
      compare(svc.orbClaimed, "failed"); compare(b.visible, false)
      feed({ run: "r-33333333", phase: "stopped", result: { ok: false, say: "x" } })
      compare(svc.orbClaimed, "failed", "an old engine: not ok reads as failed")
      // after: stay leaves the result line to the overlay
      br.orbClaims = ["question", "stopped", "failed"]
      feed({ run: "r-44444444", phase: "done", result: { ok: true, say: "Done.", outcome: "done", steps: 2 } })
      compare(svc.orbClaimed, ""); compare(b.visible, true)
      verify(top.find(svc.winObj, "text", "Done."))
      // claims count only while attached and connected
      br.orbClaims = ["result"]
      feed({ run: "r-55555555", phase: "done", result: { ok: true, say: "Done.", outcome: "done", steps: 2 } })
      compare(b.visible, false)
      svc.silent = true
      compare(svc.orbClaimed, "", "the watchdog clears the claims")
      svc.silent = false
      br.orbAttached = false
      wait(10)
      compare(svc.orbClaimed, ""); compare(b.visible, true, "detached: the overlay's own cards come back")
    }

    function test_5_keep_clear_and_beside() {
      var br = top.bridge()
      var b = top.barItem()
      var regions = svc.winObj.mask.regions
      feed({ phase: "working", step: { n: 1, say: "Opening" } })
      compare(b.beside, false, "no orb: the bar keeps its own layout")
      br.orbRect = { x: 100, y: 200, w: 300, h: 400 }
      wait(10)
      compare(regions[5].regions[0].width, 0, "not attached: the rect is ignored")
      br.orbAttached = true
      wait(10)
      var k = svc.winObj.mask.regions[5].regions[0]
      compare([k.x, k.y, k.width, k.height], [100, 200, 300, 400], "subtracted with the orb hole, the last region")
      compare(svc.winObj.mask.regions[5].intersection, Intersection.Subtract)
      compare(svc.winObj.mask.regions.length, 6)
      br.orbRect = { x: -50, y: 900, w: 200, h: 300 }
      wait(10)
      k = svc.winObj.mask.regions[5].regions[0]
      compare([k.x, k.y, k.width, k.height], [0, 900, 150, 60], "kept on the screen")
      br.orbRect = null
      wait(10)
      compare(svc.winObj.mask.regions[5].regions[0].width, 0)

      // voice.json says desktop: the bar sits right-aligned to the docked orb, 12 px above it
      var vj = "/nonexistent-run/maslow-hands/voice.json"
      var files = {}; files[vj] = JSON.stringify({ voice: "on", profile: "desktop", orbFullscreen: true })
      Bus.files = files
      br.orbAttached = false
      wait(10)
      br.orbAttached = true
      tryCompare(br, "profile", "desktop")
      compare(b.beside, true, "desktop, attached, connected: G3's compact step line")
      var orb = svc.geoObj.orbRect
      var bw = Math.min(420, 540 - 32)
      tryCompare(b, "width", bw)
      compare(b.x, Math.round(Math.max(16, Math.min(orb.x + orb.w - bw, 540 - 16 - bw))))
      compare(b.y, Math.round(Math.max(16, orb.y - 12 - b.height)))
      verify(b.y + b.height <= orb.y - 11, "above the orb")
      // judge G3-F6: beside the orb only the step line takes input, not the see-through plate
      var r0 = svc.winObj.mask.regions[0]
      compare(r0.item, null, "the see-through plate is not in the mask")
      var line = r0.regions[0]
      tryVerify(function() { return line.width > 0 }, 1000, "the step line is")
      verify(Math.abs(line.x + line.width - (b.x + b.width)) <= 1, "right-aligned with the bar")
      verify(Math.abs(line.y - (b.y + b.height - 44)) <= 1, "at the bar's foot: " + line.y)
      verify(line.height >= 44 && line.height <= 45)
      verify(line.width < b.width, "only as wide as the line: " + line.width)
      compare(r0.regions[1].width, 0, "no card")
      compare(svc.winObj.mask.regions.length, 6, "still six regions")
      // the engine goes quiet (or the link drops): the bar goes back where it always was, as it always was
      svc.silent = true
      compare(b.beside, false, "not connected: not beside")
      tryCompare(b, "x", 16)
      compare(svc.winObj.mask.regions[0].item, b, "not beside: the whole bar, as always")
      compare(svc.winObj.mask.regions[0].regions[0].width, 0)
      svc.silent = false
      compare(b.beside, true)
      // kiosk: where it always was
      files = {}; files[vj] = JSON.stringify({ voice: "on", profile: "kiosk", orbFullscreen: false })
      Bus.files = files
      tryCompare(br, "profile", "kiosk")
      compare(b.beside, false, "kiosk profile: never beside")
      tryCompare(b, "x", 16)
      compare(b.width, 508)
      compare(b.y, Math.round(960 * 0.7) - b.height)
      // detached: voice.json is let go
      br.orbAttached = false
      tryCompare(br, "profile", "")
      compare(b.x, 16)
      compare(b.beside, false, "detached: not beside")
      Bus.files = {}
    }

    function test_6_pause_not_taken_lets_go() {
      var br = top.bridge()
      replies.target = br
      replies.clear()
      // a card waits on the person: the engine would not pause, so nothing goes and nothing freezes
      feed({ phase: "waiting", card: { kind: "question", id: "q6", title: "Which one?", options: [{ id: "o1", text: "A" }], expires_at: Date.now() + 60000 } })
      var n = Bus.sent.length
      compare(br.pause().code, "WAITING")
      compare(Bus.sent.length, n, "nothing sent")
      compare(svc.pauseSentAt, 0, "the Drop does not freeze")
      feed({ phase: "paused", card: { kind: "paused", by: "touch", expires_at: Date.now() + 30000 } })
      compare(br.pause().code, "PAUSED")
      compare(Bus.sent.length, n)

      // the orb pauses while Hands works, and the engine refuses it (input in flight)
      feed({ phase: "working", card: null, step: { n: 2, say: "Typing" } })
      var r = br.pause()
      compare(r.ok, true)
      verify(svc.pauseSentAt > 0, "frozen while the pause is on its way")
      Bus.feed(JSON.stringify({ v: 1, ok: false, error: { code: "NOT_ALLOWED", message: "input in flight" }, id: r.id }))
      compare(replies.signalArguments[replies.count - 1][0].op, "pause", "the reply names its op")
      compare(replies.signalArguments[replies.count - 1][0].code, "NOT_ALLOWED")
      compare(svc.pauseSentAt, 0, "refused: the freeze lets go")
      // so the overlay's own touch-to-pause works again
      n = Bus.sent.length
      svc.interrupt()
      compare(Bus.sent.length, n + 1, "the overlay's catcher can pause again")
      var m = top.last()
      compare(m.op, "pause")
      verify(svc.pauseSentAt > 0)
      // the overlay's own pause not taken either ({state: waiting}, no phase change): lets go too
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { state: "waiting" }, id: m.id }))
      compare(svc.pauseSentAt, 0)

      // a pause the engine took keeps the freeze until the phase changes, as before
      r = br.pause()
      Bus.feed(JSON.stringify({ v: 1, ok: true, result: { state: "paused" }, id: r.id }))
      verify(svc.pauseSentAt > 0, "taken: still frozen until the paused phase arrives")
      n = Bus.sent.length
      svc.interrupt()
      compare(Bus.sent.length, n, "no second pause meanwhile")
      feed({ phase: "paused", card: { kind: "paused", by: "touch", expires_at: Date.now() + 30000 } })
      compare(svc.pauseSentAt, 0, "the phase changed")
      // a reply for some other request never touches the freeze
      feed({ phase: "working", card: null, step: { n: 3, say: "Saving" } })
      r = br.pause()
      Bus.feed(JSON.stringify({ v: 1, ok: false, error: { code: "X", message: "" }, id: 424242 }))
      verify(svc.pauseSentAt > 0, "not the pause's reply")
    }
  }
}
