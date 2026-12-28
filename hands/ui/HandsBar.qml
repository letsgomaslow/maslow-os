import QtQuick
import QtQuick.Shapes
import "Protocol.js" as P

// The Hands bar (ux.md §5.2, §5.7, §5.8): one navy plate at the bottom of the
// reach band with the step and a one-tap Stop, the mode badge (Guide, Do,
// Dry run) and "Acting as" when the run is on the ERP. For Allow/Cancel, a
// question or "Keep going?" it grows upward into DecisionCard; its bottom
// edge never moves. Service.qml positions it (bottom at y 672 on this panel).
//
// ORB-HORIZON §5.3 (lane G3): `beside` is set only on a desktop with a patched Voice orb attached
// (never on this kiosk, never with a stock orb). Then the bar is the step line beside the docked
// orb: 44 px high, right-aligned, "Step N" (or "N of M" when replaying), the step words and Stop;
// an Allow, Paused or question card sits right-aligned above it, 300 px wide, 8 px gap; it fades in
// once the orb has docked (300 ms, then 220 ms). With `beside` false every item is where it always was.
Rectangle {
  id: bar

  property Tokens tk
  property var ui: P.emptyUi()
  property var card: null            // the card on show (may linger 300 ms after an answer)
  property var flash: null
  property real guardUntil: 0
  property bool cardLocked: false
  property bool stopping: false
  /** ORB-HORIZON §5.3: the compact step line beside the docked orb (desktop, patched orb attached). */
  property bool beside: false

  signal stopTapped()
  signal closeTapped()
  signal allow()
  signal cancel()
  signal keepGoing()
  signal takeOver()
  signal option(string id)

  readonly property bool hasResult: (ui.phase === "done" || ui.phase === "stopped") && ui.result !== null
  // wave 3 §2.2: the full answer to a question (up to 60 words) under the short result line
  readonly property string answer: hasResult ? P.answerText(ui) : ""
  // wave 3 §1.6: an instruction the person added is waiting for Hands' next step
  readonly property bool steerWaiting: !hasResult && ui.steer !== null && ui.steer !== undefined && ui.steer.pending > 0
  readonly property bool hasCard: card !== null
  readonly property bool reduced: tk ? tk.reducedMotion : false
  readonly property var easeOut: tk ? tk.out : [0.23, 1, 0.32, 1, 1, 1]
  readonly property string font: tk ? tk.font : "Manrope"

  // The bar is in the input mask whole; its right third is the Stop target.
  readonly property real targetHeight: beside && hasCard ? cardView.implicitHeight + besideGap + stepLineHeight
                                     : beside && !hasResult ? stepLineHeight
                                     : hasCard ? Math.min(360, Math.max(200, cardView.implicitHeight))
                                     : hasResult ? (answer.length ? 216 : 120) : 80
  readonly property real stepLineHeight: 44
  readonly property real besideCardWidth: 300
  readonly property real besideGap: 8
  /** Beside the orb only the step line and the card are drawn; the rest of the bar is see-through. */
  readonly property bool seeThrough: beside && (hasCard || !hasResult)
  /**
   * The input mask, for Service.qml. Not see-through: `maskItem` is the whole bar, as always, and
   * the two rects are empty. See-through (beside the docked orb): no plate, only the step line and
   * the card (this item's coordinates), so the empty part of the bar lets taps through to the app
   * (ORB-HORIZON §5.3; judge G3-F6).
   */
  readonly property Item maskItem: seeThrough ? null : bar
  readonly property rect maskLine: seeThrough && stepLine.visible ? outward(stepLine.x, stepLine.y, stepLine.width, stepLine.height) : Qt.rect(0, 0, 0, 0)
  readonly property rect maskCard: seeThrough && hasCard ? outward(cardView.x, cardView.y, cardView.width, cardView.height) : Qt.rect(0, 0, 0, 0)
  /** Whole pixels, rounded outward (a mask region is in whole pixels). */
  function outward(x, y, w, h) {
    var x0 = Math.floor(x), y0 = Math.floor(y)
    return Qt.rect(x0, y0, Math.ceil(x + w) - x0, Math.ceil(y + h) - y0)
  }

  height: targetHeight
  color: seeThrough ? "transparent" : (tk ? tk.navy : "#121D35")
  radius: 17
  border.width: seeThrough ? 0 : 2
  border.color: tk ? tk.rule : "#D9DEE8"
  clip: true

  Behavior on height {
    NumberAnimation {
      duration: bar.reduced ? 0 : (bar.hasCard ? 220 : 160)
      easing.type: Easing.Bezier; easing.bezierCurve: bar.easeOut
    }
  }

  /** "Step N" for a brain-run (no known total), "N of M" when replaying saved steps (§4.4, §15.4). */
  function stepCount(u) {
    if (!u) return ""
    if (u.replay && u.replay.of > 0) return u.replay.n + " of " + u.replay.of
    return u.step && u.step.n > 0 ? "Step " + u.step.n : ""
  }

  // Beside the orb the step line appears once the orb has docked: 300 ms, then 220 ms out.
  property real lineIn: 1
  readonly property string besideRun: beside && ui.run ? ui.run : ""
  onBesideRunChanged: {
    if (!besideRun.length) return
    if (reduced) { lineIn = 1; return }
    lineIn = 0
    lineAppear.restart()
  }
  SequentialAnimation {
    id: lineAppear
    PauseAnimation { duration: 300 }
    NumberAnimation { target: bar; property: "lineIn"; to: 1; duration: 220; easing.type: Easing.Bezier; easing.bezierCurve: bar.easeOut }
  }

  // The plate swallows taps no button takes (it is in the input mask whole). Beside the orb the
  // see-through plate takes nothing: only the step line and the card are in the mask there.
  MouseArea { objectName: "plateArea"; anchors.fill: parent; enabled: !bar.seeThrough }

  // ---------------------------------------------------------- bar content

  Item {
    id: barContent
    anchors.fill: parent
    opacity: bar.hasCard && !bar.beside ? 0 : 1
    visible: opacity > 0.01
    Behavior on opacity { NumberAnimation { duration: bar.reduced ? 0 : 80 } }

    // Top row: name, mode badge, "Acting as".
    Row {
      id: topRow
      visible: !bar.seeThrough
      x: 16; y: 10
      spacing: 10
      height: 24
      Text {
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        text: "Maslow Hands"
        color: bar.tk ? bar.tk.ai : "#EE7BB3"
        font.family: bar.font; font.pixelSize: 16; font.weight: Font.DemiBold
      }
      Rectangle {
        anchors.verticalCenter: parent.verticalCenter
        visible: badgeText.text.length > 0
        width: badgeText.implicitWidth + 16; height: 22; radius: 8
        color: "transparent"
        border.width: 2
        border.color: bar.ui.mode === "guide" ? (bar.tk ? bar.tk.ai : "#EE7BB3")
                    : bar.ui.mode === "do" ? (bar.tk ? bar.tk.hand : "#6DC4AD")
                    : (bar.tk ? bar.tk.ink2 : "#B5BFD3")
        Text {
          id: badgeText
          anchors.centerIn: parent
          textFormat: Text.PlainText
          text: P.modeLabel(bar.ui.mode)
          color: bar.tk ? bar.tk.white : "#FFFFFF"
          font.family: bar.font; font.pixelSize: 14; font.weight: Font.DemiBold
        }
      }
      // wave 1 access chip: "Browser only", "Presenter", "Whole desktop", and the app while working;
      // wave 2: the preset's label (Protocol.js accessLabel) and "Using saved steps" while a saved
      // procedure drives the run (fixed words, never the procedure's own text)
      Text {
        anchors.verticalCenter: parent.verticalCenter
        visible: text.length > 0 && bar.ui.actingAs === null
        textFormat: Text.PlainText
        text: P.replayLabel(bar.ui)
          ? P.replayLabel(bar.ui) + (P.accessLine(bar.ui) ? " \u00b7 " + P.accessLine(bar.ui) : "")
          : P.accessLine(bar.ui)
        color: bar.tk ? bar.tk.ink2 : "#B5BFD3"
        font.family: bar.font; font.pixelSize: 15; font.weight: Font.Medium
        elide: Text.ElideRight
        width: Math.min(implicitWidth, bar.width - 16 - x - 176)
      }
      Text {
        anchors.verticalCenter: parent.verticalCenter
        visible: bar.ui.actingAs !== null
        textFormat: Text.PlainText
        text: bar.ui.actingAs !== null ? "Acting as " + bar.ui.actingAs : ""
        color: bar.tk ? bar.tk.ink2 : "#B5BFD3"
        font.family: bar.font; font.pixelSize: 15; font.weight: Font.Medium
        elide: Text.ElideRight
        width: Math.min(implicitWidth, bar.width - 16 - x - 176)
      }
    }

    // Working: ringed step number, step text, Stop.
    Item {
      id: working
      visible: !bar.hasResult && !bar.beside
      x: 16; y: 40
      width: bar.width - 32 - 168; height: 32

      Rectangle {
        id: stepRing
        visible: bar.ui.step !== null && !bar.stopping
        anchors.verticalCenter: parent.verticalCenter
        width: 28; height: 28; radius: 14
        color: "transparent"
        border.width: 2; border.color: bar.tk ? bar.tk.hand : "#6DC4AD"
        Text {
          anchors.centerIn: parent
          textFormat: Text.PlainText
          text: bar.ui.step ? String(bar.ui.step.n) : ""
          color: bar.tk ? bar.tk.white : "#FFFFFF"
          font.family: bar.font; font.pixelSize: 16; font.weight: Font.Bold
          font.features: { "tnum": 1 }
        }
      }
      // Swaps without animation: steps change every 1-3 s.
      Text {
        anchors.verticalCenter: parent.verticalCenter
        x: stepRing.visible ? 38 : 0
        width: parent.width - x
        textFormat: Text.PlainText
        text: bar.stopping ? "Stopping"
            : bar.ui.phase === "paused" ? "Paused"
            : bar.steerWaiting ? "Using your new instruction"
            : bar.ui.step && bar.ui.step.say.length ? bar.ui.step.say
            : "Getting ready"
        color: bar.tk ? bar.tk.white : "#FFFFFF"
        font.family: bar.font; font.pixelSize: 22; font.weight: Font.DemiBold
        elide: Text.ElideRight
      }
    }

    // Stop: looks 112 x 64, but the whole right third (168 x 80) takes the tap.
    HandsButton {
      tk: bar.tk
      visible: !bar.hasResult && !bar.beside
      interactive: false
      anchors.right: parent.right; anchors.rightMargin: 8
      anchors.bottom: parent.bottom; anchors.bottomMargin: 8
      width: 112; height: 64
      icon: "stop"
      text: "Stop"
      fontSize: 18
      down: stopArea.pressed
      opacity: bar.stopping ? 0.6 : 1
    }
    MouseArea {
      id: stopArea
      visible: !bar.hasResult && !bar.beside
      enabled: !bar.stopping && !bar.hasCard
      anchors.right: parent.right; anchors.bottom: parent.bottom
      width: 168; height: 80
      onClicked: bar.stopTapped()
    }

    // ORB-HORIZON §5.3: the step line beside the docked orb (desktop, patched orb attached).
    Rectangle {
      id: stepLine
      objectName: "stepLine"
      visible: bar.beside && !bar.hasResult
      anchors.right: parent.right
      anchors.bottom: parent.bottom
      height: bar.stepLineHeight
      // 14 in, the count and the words, 8 before Stop, Stop, 6 in
      width: Math.min(bar.width, 14 + lineRow.implicitWidth + 8 + lineStop.width + 6)
      radius: 14
      color: bar.tk ? bar.tk.navy : "#121D35"
      border.width: 1.5
      border.color: bar.tk ? bar.tk.rule : "#D9DEE8"
      opacity: bar.lineIn
      Row {
        id: lineRow
        x: 14
        anchors.verticalCenter: parent.verticalCenter
        spacing: 8
        Text {
          id: countText
          objectName: "stepCount"
          anchors.verticalCenter: parent.verticalCenter
          visible: text.length > 0
          textFormat: Text.PlainText
          text: bar.stopping ? "" : bar.stepCount(bar.ui)
          color: bar.tk ? bar.tk.ink2 : "#B5BFD3"
          font.family: bar.font; font.pixelSize: 13; font.weight: Font.Bold
          font.features: { "tnum": 1 }
        }
        Text {
          id: lineWords
          objectName: "stepWords"
          anchors.verticalCenter: parent.verticalCenter
          textFormat: Text.PlainText
          text: bar.stopping ? "Stopping"
              : bar.ui.phase === "paused" ? "Paused"
              : bar.steerWaiting ? "Using your new instruction"
              : bar.ui.step && bar.ui.step.say.length ? bar.ui.step.say
              : "Getting ready"
          color: bar.tk ? bar.tk.white : "#FFFFFF"
          font.family: bar.font; font.pixelSize: 15; font.weight: Font.DemiBold
          elide: Text.ElideRight
          width: Math.min(implicitWidth, Math.max(40, bar.width - 14 - 8 - lineStop.width - 6 - (countText.visible ? countText.implicitWidth + 8 : 0)))
        }
      }
      HandsButton {
        id: lineStop
        objectName: "stepStop"
        tk: bar.tk
        interactive: false
        anchors.right: parent.right; anchors.rightMargin: 6
        anchors.verticalCenter: parent.verticalCenter
        width: 100; height: 32
        icon: "stop"
        text: "Stop"
        fontSize: 14
        down: lineStopArea.pressed
        opacity: bar.stopping ? 0.6 : 1
      }
      // The whole right end of the line (44 px high) takes the tap.
      MouseArea {
        id: lineStopArea
        objectName: "stepStopArea"
        enabled: !bar.stopping && !bar.hasCard
        anchors.right: parent.right; anchors.top: parent.top; anchors.bottom: parent.bottom
        width: lineStop.width + 12
        onClicked: bar.stopTapped()
      }
    }

    // Result: Done or Stopped, with the engine's sentence, and Close.
    Item {
      visible: bar.hasResult
      x: 16; y: 40
      width: bar.width - 32 - 104; height: bar.height - 50

      Row {
        id: status
        spacing: 6
        height: 26
        Shape {
          anchors.verticalCenter: parent.verticalCenter
          width: 18; height: 18
          preferredRendererType: Shape.CurveRenderer
          ShapePath {
            strokeColor: bar.ui.result && bar.ui.result.ok ? (bar.tk ? bar.tk.ok : "#4FD08E") : (bar.tk ? bar.tk.bad : "#FF8A9E")
            strokeWidth: 2.5; fillColor: "transparent"
            capStyle: ShapePath.RoundCap; joinStyle: ShapePath.RoundJoin
            PathSvg { path: bar.ui.result && bar.ui.result.ok ? "M3 9.5L7.5 14L15 4.5" : "M9 2L16.5 15.5H1.5Z M9 7V10.5" }
          }
        }
        Text {
          anchors.verticalCenter: parent.verticalCenter
          textFormat: Text.PlainText
          text: bar.ui.result && bar.ui.result.ok ? "Done" : "Stopped"
          color: bar.ui.result && bar.ui.result.ok ? (bar.tk ? bar.tk.ok : "#4FD08E") : (bar.tk ? bar.tk.bad : "#FF8A9E")
          font.family: bar.font; font.pixelSize: 18; font.weight: Font.Bold
        }
      }
      Text {
        id: resultSay
        anchors.top: status.bottom
        width: parent.width
        textFormat: Text.PlainText
        text: bar.ui.result ? bar.ui.result.say : ""
        color: bar.tk ? bar.tk.white : "#FFFFFF"
        font.family: bar.font; font.pixelSize: 18; font.weight: Font.Medium
        lineHeight: 26; lineHeightMode: Text.FixedHeight
        wrapMode: Text.WordWrap; maximumLineCount: bar.answer.length ? 1 : 2; elide: Text.ElideRight
      }
      // wave 3 §2.2: the answer, plain text, at most 4 lines (the engine caps it at 60 words)
      Text {
        visible: bar.answer.length > 0
        anchors.top: resultSay.bottom; anchors.topMargin: 4
        width: parent.width
        textFormat: Text.PlainText
        text: bar.answer
        color: bar.tk ? bar.tk.ink2 : "#B5BFD3"
        font.family: bar.font; font.pixelSize: 16; font.weight: Font.Medium
        lineHeight: 23; lineHeightMode: Text.FixedHeight
        wrapMode: Text.WordWrap; maximumLineCount: 4; elide: Text.ElideRight
      }
    }
    HandsButton {
      tk: bar.tk
      visible: bar.hasResult
      anchors.right: parent.right; anchors.rightMargin: 8
      anchors.bottom: parent.bottom; anchors.bottomMargin: 8
      width: 96; height: 64
      text: "Close"
      fontSize: 18
      onActivated: bar.closeTapped()
    }
  }

  // ---------------------------------------------------------- the card

  // Beside the orb the card has its own plate, right-aligned above the step line.
  Rectangle {
    objectName: "besideCardPlate"
    visible: bar.beside && bar.hasCard
    x: cardView.x; y: cardView.y
    width: cardView.width; height: cardView.height
    radius: 17
    color: bar.tk ? bar.tk.navy : "#121D35"
    border.width: 2
    border.color: bar.tk ? bar.tk.rule : "#D9DEE8"
    opacity: cardView.opacity
  }

  DecisionCard {
    id: cardView
    tk: bar.tk
    compact: bar.beside
    width: bar.beside ? Math.min(bar.besideCardWidth, bar.width) : bar.width
    x: bar.beside ? bar.width - width : 0
    anchors.bottom: parent.bottom
    anchors.bottomMargin: bar.beside ? bar.stepLineHeight + bar.besideGap : 0
    height: implicitHeight
    model: bar.card
    flash: bar.flash
    guardUntil: bar.guardUntil
    locked: bar.cardLocked
    opacity: bar.hasCard ? 1 : 0
    visible: opacity > 0.01
    Behavior on opacity {
      SequentialAnimation {
        PauseAnimation { duration: bar.reduced || !bar.hasCard ? 0 : 100 }
        NumberAnimation { duration: bar.reduced ? 0 : 120 }
      }
    }
    onAllow: bar.allow()
    onCancel: bar.cancel()
    onKeepGoing: bar.keepGoing()
    onTakeOver: bar.takeOver()
    onOption: function(id) { bar.option(id) }
    onStop: bar.stopTapped()
  }
}
