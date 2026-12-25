import QtQuick
import "Protocol.js" as P

// The card the Hands bar grows into (ux.md §5.4-5.6, DESIGN.md §3.3, §8.3):
// - confirm: Allow / Cancel. Title and detail come only from the engine's
//   card (risk/policy.cardText); the overlay adds no words of its own about
//   what the step does. Allow echoes the card's nonce (Service.qml).
// - question: up to 3 engine options as neutral rows, else "Say your answer".
// - paused: Keep going / I'll take over.
// No "always allow". Timeout = Cancel, done by the engine.
Item {
  id: card

  property Tokens tk
  property var model: null           // normalized card (Protocol.js)
  property var flash: null           // {allow, by} for 300 ms after an answer
  property real guardUntil: 0
  property bool locked: false
  property real now: Date.now()
  /** ORB-HORIZON §5.3: 300 px beside the docked orb on a desktop: smaller words, 44 px buttons. */
  property bool compact: false
  readonly property real btnH: compact ? 44 : 72

  signal allow()
  signal cancel()
  signal keepGoing()
  signal takeOver()
  signal option(string id)
  signal stop()

  readonly property string kind: model ? model.kind : ""
  readonly property int secondsLeft: model ? P.secondsLeft(model.expiresAt, now) : 0
  readonly property bool fewOptions: kind === "question" && model.options.length > 0 && model.options.length <= 3

  implicitHeight: col.implicitHeight + 32

  readonly property color white: tk ? tk.white : "#FFFFFF"
  readonly property color ink2: tk ? tk.ink2 : "#B5BFD3"
  readonly property string font: tk ? tk.font : "Manrope"

  Timer {
    interval: 1000; repeat: true; running: card.visible && card.model !== null
    triggeredOnStart: true
    onTriggered: card.now = Date.now()
  }

  Column {
    id: col
    x: 16; y: 16
    width: card.width - 32
    spacing: 8

    Text {
      textFormat: Text.PlainText
      text: "Maslow Hands"
      color: card.tk ? card.tk.ai : "#EE7BB3"
      font.family: card.font; font.pixelSize: 16; font.weight: Font.DemiBold
    }

    Text {
      width: parent.width
      textFormat: Text.PlainText
      text: card.kind === "paused" ? "Paused"
          : card.flash ? (card.flash.allow ? "Allowed" : "Cancelled")
          : card.model ? card.model.title : ""
      color: card.white
      font.family: card.font; font.pixelSize: card.compact ? 19 : 26; font.weight: Font.DemiBold
      lineHeight: card.compact ? 25 : 32; lineHeightMode: Text.FixedHeight
      wrapMode: Text.WordWrap; maximumLineCount: 2; elide: Text.ElideRight
    }

    Text {
      width: parent.width
      visible: text.length > 0
      textFormat: Text.PlainText
      text: card.kind === "confirm" ? card.model.detail
          : card.kind === "paused" ? "You touched the screen. Should I keep going, or do you want to take over?"
          : card.kind === "question" && !card.fewOptions ? "Say your answer."
          : ""
      color: card.ink2
      font.family: card.font; font.pixelSize: card.compact ? 15 : 18; font.weight: Font.Medium
      lineHeight: card.compact ? 21 : 26; lineHeightMode: Text.FixedHeight
      wrapMode: Text.WordWrap; maximumLineCount: 2; elide: Text.ElideRight
    }

    Item { width: 1; height: 4 }

    // Confirm: Cancel left, Allow right, same size. Allow is the one orange element.
    Row {
      visible: card.kind === "confirm"
      spacing: 12
      HandsButton {
        tk: card.tk
        width: (col.width - 12) / 2; height: card.btnH
        fontSize: card.compact ? 16 : 22
        text: "Cancel"
        guardUntil: card.guardUntil
        locked: card.locked || card.flash !== null
        down: card.flash !== null && !card.flash.allow
        onActivated: card.cancel()
      }
      HandsButton {
        tk: card.tk
        width: (col.width - 12) / 2; height: card.btnH
        fontSize: card.compact ? 16 : 22
        variant: "primary"
        text: "Allow"
        guardUntil: card.guardUntil
        locked: card.locked || card.flash !== null
        down: card.flash !== null && card.flash.allow
        onActivated: card.allow()
      }
    }

    // Paused: Keep going is the primary action.
    Row {
      visible: card.kind === "paused"
      spacing: 12
      HandsButton {
        tk: card.tk
        width: (col.width - 12) / 2; height: card.btnH
        fontSize: card.compact ? 16 : 22
        text: "I'll take over"
        guardUntil: card.guardUntil
        locked: card.locked
        onActivated: card.takeOver()
      }
      HandsButton {
        tk: card.tk
        width: (col.width - 12) / 2; height: card.btnH
        fontSize: card.compact ? 16 : 22
        variant: "primary"
        text: "Keep going"
        guardUntil: card.guardUntil
        locked: card.locked
        onActivated: card.keepGoing()
      }
    }

    // Question: neutral rows, never orange (no option is "the" primary one).
    Column {
      visible: card.fewOptions
      spacing: 8
      Repeater {
        model: card.fewOptions ? card.model.options : []
        delegate: HandsButton {
          required property var modelData
          tk: card.tk
          width: col.width; height: 56
          variant: "option"
          text: modelData.text
          guardUntil: card.guardUntil
          locked: card.locked
          onActivated: card.option(modelData.id)
        }
      }
    }

    Item {
      visible: card.kind === "question"
      width: col.width; height: card.compact ? 44 : 56
      Text {
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        text: card.fewOptions ? "Or say it." : ""
        color: card.ink2
        font.family: card.font; font.pixelSize: 15; font.weight: Font.Medium
      }
      HandsButton {
        tk: card.tk
        anchors.right: parent.right
        width: card.compact ? 96 : 112; height: card.compact ? 44 : 56
        icon: "stop"
        text: "Stop"
        fontSize: card.compact ? 16 : 18
        guardUntil: card.guardUntil
        locked: card.locked
        onActivated: card.stop()
      }
    }

    // Countdown from the engine's expires_at; text only, no draining bar.
    Text {
      width: parent.width
      visible: card.kind === "confirm" || card.kind === "paused"
      textFormat: Text.PlainText
      text: card.kind === "confirm"
            ? "Cancels by itself in " + card.secondsLeft + " s." + (card.model.confirmBy === "touch_or_voice" ? " You can also say yes or no." : "")
            : card.kind === "paused" ? "Stops by itself in " + card.secondsLeft + " s." : ""
      color: card.ink2
      font.family: card.font; font.pixelSize: 15; font.weight: Font.Medium
      font.features: { "tnum": 1 }
      wrapMode: Text.WordWrap
    }
  }
}
