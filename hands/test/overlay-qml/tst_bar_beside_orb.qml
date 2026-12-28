import QtQuick
import QtTest
import "plugin"
import "plugin/Protocol.js" as P

// ORB-HORIZON §5.3, §12.3 (lane G3): the Hands bar beside the docked orb.
//
// 1. With `beside` off (every stock orb, the NYC kiosk, a kiosk profile) the bar and its card are
//    exactly what they were before this wave: for every fixture below, at the kiosk's width and a
//    desktop's, the geometry, visibility and words of every item hash to the values recorded from
//    the pre-wave HandsBar.qml / DecisionCard.qml (commit 6f91dd0) on this machine's fonts.
// 2. With `beside` on (a desktop with a patched orb attached; Service.qml places the bar with
//    Protocol.barPlace): a 44 px step line, right-aligned, "Step N" / "N of M", the step words
//    and Stop; an Allow, Paused or question card right-aligned above it, 300 px wide, 8 px gap.
Item {
  id: top
  width: 1920; height: 1080

  Tokens { id: tk; reducedMotion: true }

  // A docked desktop orb (88 px + 16, inset 20) and the bar placed as Service.qml does.
  readonly property var orb: ({ x: 1920 - 104 - 20, y: 1080 - 104 - 20, w: 104, h: 104 })
  property bool besideOn: false
  readonly property var place: P.barPlace(top.width, top.height, bar.height, besideOn, orb)

  Rectangle { anchors.fill: parent; color: "#FFFFFF" }
  // What is under the bar (the app): counts the taps the bar lets through.
  MouseArea { id: under; anchors.fill: parent; property int taps: 0; onClicked: taps++ }
  Rectangle { x: orb.x + 8; y: orb.y + 8; width: 88; height: 88; radius: 44; color: "#6DC4AD" }

  HandsBar {
    id: bar
    tk: tk
    beside: top.besideOn
    x: top.besideOn ? top.place.x : 16
    width: top.besideOn ? top.place.w : top.barWidth
    y: top.besideOn ? top.place.y : P.barBottom(top.height) - height
    property int stops: 0
    onStopTapped: stops++
  }
  property real barWidth: 508

  function base(o) {
    var u = P.emptyUi()
    u.seq = 1; u.run = "r-0f1e2d3c"; u.mode = "do"; u.phase = "working"
    for (var k in o) u[k] = o[k]
    return u
  }
  readonly property var fixtures: [
    { name: "working", ui: { step: { n: 2, say: "Choosing Acme Corp" } } },
    { name: "reaching", ui: { phase: "reaching" } },
    { name: "long-step", ui: { step: { n: 12, say: "Typing the customer's full delivery address into the second line of the form" } } },
    { name: "paused", ui: { phase: "paused", step: { n: 3, say: "Adding Oak chair" } }, card: { kind: "paused", by: "touch", expiresAt: 0 } },
    { name: "confirm", ui: { phase: "waiting", step: { n: 5, say: "Saving the quote" } }, card: { kind: "confirm", id: "c-1", nonce: "n", title: "Save this quote?", detail: "Acme Corp, 3 oak chairs, $447.00", confirmBy: "touch", expiresAt: 0 } },
    { name: "confirm-voice", ui: { phase: "waiting" }, card: { kind: "confirm", id: "c-2", nonce: "n", title: "Send this email to all 240 customers on the list?", detail: "Subject: Holiday hours", confirmBy: "touch_or_voice", expiresAt: 0 } },
    { name: "question-2", ui: { phase: "waiting" }, card: { kind: "question", id: "q-1", title: "Which Acme do you mean?", options: [{ id: "a", text: "Acme Ltd, Austin" }, { id: "b", text: "Acme Corp, Newark" }], expiresAt: 0 } },
    { name: "question-5", ui: { phase: "waiting" }, card: { kind: "question", id: "q-2", title: "Which one?", options: [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }, { id: "d", text: "D" }, { id: "e", text: "E" }], expiresAt: 0 } },
    { name: "done", ui: { phase: "done", result: { ok: true, say: "Quote S00043 is saved" } } },
    { name: "done-answer", ui: { phase: "done", result: { ok: true, say: "Found it", answer: "Three quotes are open: S00041, S00042 and S00043." } } },
    { name: "stopped", ui: { phase: "stopped", result: { ok: false, say: "Stopped. Nothing was saved." } } },
    { name: "steer", ui: { step: { n: 4, say: "Setting quantity" }, steer: { pending: 1 } } },
    { name: "stopping", ui: { step: { n: 4, say: "Setting quantity" } }, stopping: true },
    { name: "replay", ui: { step: { n: 2, say: "Choosing Acme Corp" }, replay: { n: 2, of: 5 } } },
    { name: "acting-as", ui: { step: { n: 1, say: "Opening Sales" }, actingAs: "Dana", access: { mode: "browser", app: "Odoo" } } }
  ]
  function apply(f) {
    bar.stopping = f.stopping === true
    bar.card = f.card || null
    bar.ui = base(f.ui)
  }

  /**
   * Every item under the bar: path, geometry, visibility, opacity and words, one line each. The
   * items this wave adds (objectName beside* / step*, all hidden unless `beside`) are left out, and
   * the paths count only the others, so the old tree is compared item for item.
   */
  readonly property var added: ["stepLine", "besideCardPlate"]
  function dump(item) {
    var out = []
    function r(v) { return Math.round(v * 2) / 2 }
    function walk(o, path) {
      if (!o || o.x === undefined) return
      var line = path + " " + r(o.x) + "," + r(o.y) + " " + r(o.width) + "x" + r(o.height) + " v" + (o.visible ? 1 : 0)
        + " o" + r(o.opacity) + (typeof o.text === "string" ? " '" + o.text + "'" : "")
      out.push(line)
      var n = 0
      for (var i = 0; i < o.children.length; i++) {
        var c = o.children[i]
        if (top.added.indexOf(c.objectName) >= 0) continue
        walk(c, path + "/" + n++)
      }
    }
    walk(item, "bar")
    return out.join("\n")
  }
  function addedHidden(item) {
    var shown = []
    function walk(o) {
      if (!o || o.x === undefined) return
      if (top.added.indexOf(o.objectName) >= 0 && o.visible) shown.push(o.objectName)
      for (var i = 0; i < o.children.length; i++) walk(o.children[i])
    }
    walk(item)
    return shown
  }

  // Recorded from the pre-wave files (commit 6f91dd0: HandsBar.qml and DecisionCard.qml as they were
  // before lane G3), Qt 6.12.1 offscreen, Manrope, reduced motion; key = fixture@width.
  readonly property var recorded: ({
    "working@508": "1caf3d79bb1c825b219d437dc720cef4",
    "reaching@508": "bc48296e01d2cbe958160a22108cc6c7",
    "long-step@508": "46a035a18f5976885ee10077f6a1767c",
    "paused@508": "5743097a2c1bb57fa134434a79cc131f",
    "confirm@508": "22ab7b69e430bd9b66332b5f03eeb4a0",
    "confirm-voice@508": "8a4a3efa705eeede496caf33ee818532",
    "question-2@508": "3604e3842443d21f38766d898a9a2f3e",
    "question-5@508": "a406ea4feb035662055c534da22a36e6",
    "done@508": "894338be934582ee1850f660c961c139",
    "done-answer@508": "85ff75de47a2905590d7738073db9d62",
    "stopped@508": "a758b7e7d995629ac614979464ba9fde",
    "steer@508": "a90f65c17b8f7535986f87892fcaaf07",
    "stopping@508": "de15504911aba739704c55b3bccc45e0",
    "replay@508": "9db6df51d86c30c1c2952c70428eb532",
    "acting-as@508": "162508d9e597f2bda687480bed4e0325",
    "working@1888": "be3e00e8d6682a270bb169fcde78046a",
    "reaching@1888": "578205dacfabf0c5b71f038aa21e8e18",
    "long-step@1888": "96dd15295ce7935476c942b3e6aaccb3",
    "paused@1888": "9b896bcb649e1dd7065e1893f74d287c",
    "confirm@1888": "20e7124c6353f0977738e36ea885e1e8",
    "confirm-voice@1888": "dbdb4a7c3e8ba58a893ce2d9d6b0ca57",
    "question-2@1888": "465b0e7fe9ab8b9276114541805edcb2",
    "question-5@1888": "e0af209cdea900bdb688007c75f50094",
    "done@1888": "e0f1ca26e607bfe7829ab6b8b491ef2d",
    "done-answer@1888": "c7e39b1d476f21d6c2b97887a16f6b17",
    "stopped@1888": "adc46d17774f3988cc5fbdfc896b6539",
    "steer@1888": "75edc7998d22061f9c2db23892d72854",
    "stopping@1888": "6afd1954da7f736855e2e085275c564a",
    "replay@1888": "fa8dbfc9f2405d38f2c5fc55bd722625",
    "acting-as@1888": "8c1f06372b81e0bdb2cabeed27cfe58e"
  })

  TestCase {
    name: "BarBesideOrb"
    when: windowShown

    function init() {
      top.besideOn = false
      top.barWidth = 508
      bar.stops = 0
      bar.card = null
      bar.stopping = false
      bar.ui = P.emptyUi()
      wait(20)
    }

    function test_1_unchanged_without_an_orb() {
      var missing = [], diff = []
      for (var w of [508, 1888]) {
        top.barWidth = w
        for (var i = 0; i < top.fixtures.length; i++) {
          var f = top.fixtures[i]
          top.apply(f)
          wait(30)
          compare(top.addedHidden(bar), [], f.name + "@" + w + ": nothing new shows")
          var key = f.name + "@" + w
          var h = Qt.md5(top.dump(bar))
          if (top.recorded[key] === undefined) { missing.push(key); console.log("BASELINE " + JSON.stringify(key) + ": " + JSON.stringify(h) + ",") }
          else if (top.recorded[key] !== h) { diff.push(key); console.log("DIFF " + key + "\n" + top.dump(bar)) }
        }
      }
      compare(missing, [], "every fixture has a recorded baseline")
      compare(diff, [], "with no orb beside it the bar is exactly as before")
    }

    function test_2_beside_the_orb_step_line() {
      top.besideOn = true
      top.apply(top.fixtures[0])
      wait(30)
      compare(bar.height, 44, "a 44 px step line")
      compare(bar.width, 420, "Protocol.barPlace: at most 420 wide")
      compare(bar.x + bar.width, top.orb.x + top.orb.w, "right-aligned to the docked orb")
      compare(bar.y + bar.height, top.orb.y - 12, "12 px above it")
      compare(bar.border.width, 0, "the bar itself is see-through")
      var line = findByName(bar, "stepLine")
      verify(line && line.visible)
      compare(line.height, 44)
      compare(line.x + line.width, bar.width, "the line is right-aligned in the bar")
      verify(line.width < bar.width, "and as wide as its words: " + line.width)
      compare(findByName(bar, "stepCount").text, "Step 2")
      compare(findByName(bar, "stepWords").text, "Choosing Acme Corp")
      compare(findByName(bar, "stepWords").textFormat, Text.PlainText)
      var stop = findByName(bar, "stepStop")
      verify(stop.visible)
      var area = findByName(bar, "stepStopArea")
      compare(area.height, 44, "the whole end of the line takes the tap")
      verify(area.width >= 44)
      var p = area.mapToItem(top, area.width / 2, area.height / 2)
      mouseClick(top, p.x, p.y)
      compare(bar.stops, 1, "Stop on the line")
      grabImage(top).save("shot-beside-working.png")

      top.apply(top.fixtures[13])   // replay
      wait(30)
      compare(findByName(bar, "stepCount").text, "2 of 5", "replays count N of M")
      top.apply(top.fixtures[2])    // long words
      wait(30)
      line = findByName(bar, "stepLine")
      compare(line.width, bar.width, "long words: the line fills the bar")
      verify(findByName(bar, "stepWords").truncated, "and the words are cut, not wrapped")
      top.apply(top.fixtures[12])   // stopping
      wait(30)
      compare(findByName(bar, "stepWords").text, "Stopping")
      compare(findByName(bar, "stepCount").visible, false)
    }

    function test_3_beside_the_orb_cards_above_the_line() {
      top.besideOn = true
      for (var name of ["confirm", "paused", "question-2"]) {
        var f = top.fixtures.filter(function(x) { return x.name === name })[0]
        top.apply(f)
        wait(60)
        var card = findCard(bar)
        verify(card && card.visible, name + ": the card shows")
        compare(card.width, 300, name + ": 300 px wide")
        compare(card.x + card.width, bar.width, name + ": right-aligned")
        compare(bar.height - (card.y + card.height), 44 + 8, name + ": 8 px above the 44 px step line")
        var line = findByName(bar, "stepLine")
        verify(line.visible, name + ": the step line stays under it")
        compare(bar.y + bar.height, top.orb.y - 12, name + ": the bottom edge never moves")
        grabImage(top).save("shot-beside-" + name + ".png")
      }
      // Allow's buttons are 44 px (desktop targets) beside the orb, 72 px on the kiosk bar
      top.apply(top.fixtures[4])
      wait(60)
      var allow = findText(findCard(bar), "Allow")
      compare(allow.parent.parent.height, 44)
      top.besideOn = false
      wait(60)
      allow = findText(findCard(bar), "Allow")
      compare(allow.parent.parent.height, 72, "not beside: as before")
    }

    function test_4_kiosk_or_no_orb_keeps_todays_place() {
      top.besideOn = false
      top.barWidth = 508
      top.apply(top.fixtures[0])
      wait(30)
      compare(bar.x, 16)
      compare(bar.height, 80)
      compare(findByName(bar, "stepLine").visible, false)
      compare(bar.border.width, 2)
      verify(Qt.colorEqual(bar.color, tk.navy))
      // Protocol.barPlace with beside false is today's place whatever the orb
      var p = P.barPlace(540, 960, 80, false, top.orb)
      compare(p.x, 16); compare(p.w, 508); compare(p.y, P.barBottom(960) - 80)
    }

    function test_5_result_beside_keeps_its_plate() {
      top.besideOn = true
      top.apply(top.fixtures[9])   // done with an answer (Stay in the app: the overlay's result line)
      wait(30)
      compare(bar.border.width, 2, "a result is drawn on the navy plate, readable over the app")
      verify(Qt.colorEqual(bar.color, tk.navy))
      compare(findByName(bar, "stepLine").visible, false)
      compare(bar.height, 216)
      grabImage(top).save("shot-beside-result.png")
    }

    function findByName(item, name) {
      if (!item) return null
      if (item.objectName === name) return item
      for (var i = 0; i < item.children.length; i++) { var r = findByName(item.children[i], name); if (r) return r }
      return null
    }
    function findCard(item) {
      for (var i = 0; i < item.children.length; i++) {
        var c = item.children[i]
        if (c.hasOwnProperty("compact") && c.hasOwnProperty("guardUntil")) return c
      }
      return null
    }
    // judge G3-F6: beside the orb the see-through part of the bar takes no tap; only the step line
    // and the card are in the mask (HandsBar maskItem / maskLine / maskCard, used by Service.qml).
    function test_6_see_through_plate_takes_no_taps() {
      top.besideOn = false
      top.apply(top.fixtures[0])
      wait(30)
      compare(bar.maskItem, bar, "not beside: the whole bar, as always")
      compare(bar.maskLine.width, 0); compare(bar.maskCard.width, 0)
      under.taps = 0
      mouseClick(top, bar.x + 20, bar.y + bar.height / 2)
      compare(under.taps, 0, "not beside: the plate swallows a tap on the bar")

      top.besideOn = true
      top.apply(top.fixtures[0])
      wait(30)
      compare(bar.maskItem, null, "beside: the plate is not in the mask")
      var line = findByName(bar, "stepLine")
      compare(bar.maskLine.x, Math.floor(line.x)); compare(bar.maskLine.y, Math.floor(line.y))
      compare(bar.maskLine.x + bar.maskLine.width, Math.ceil(line.x + line.width), "whole pixels, rounded outward")
      compare(bar.maskLine.height, 44)
      compare(bar.maskCard.width, 0, "no card")
      verify(line.x > 40, "room left of the line")
      under.taps = 0
      mouseClick(top, bar.x + 20, bar.y + bar.height / 2)
      compare(under.taps, 1, "a click left of the step line reaches what is under the bar")
      verify(!findByName(bar, "plateArea").enabled)

      top.apply(top.fixtures[4])   // confirm: the card above the line
      wait(30)
      var cv = findCard(bar)
      compare(bar.maskCard.x, Math.floor(cv.x)); compare(bar.maskCard.y, Math.floor(cv.y))
      compare(bar.maskCard.width, 300); verify(bar.maskCard.height >= cv.height)
      verify(bar.maskLine.width > 0, "and the step line under it")
      under.taps = 0
      mouseClick(top, bar.x + 20, bar.y + bar.height - 22)
      compare(under.taps, 1, "left of the line, under the card: not taken")

      top.apply(top.fixtures[8])   // done: the result keeps its plate (not see-through)
      wait(30)
      compare(bar.maskItem, bar, "a result beside the orb: the whole plate, as before")
      verify(findByName(bar, "plateArea").enabled)
      top.besideOn = false
    }
    function findText(item, t) {
      if (!item) return null
      if (item.text === t && item.visible && item.hasOwnProperty("textFormat")) return item
      for (var i = 0; i < item.children.length; i++) { var r = findText(item.children[i], t); if (r) return r }
      return null
    }
  }
}
