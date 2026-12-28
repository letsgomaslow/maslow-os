import QtQuick
import Quickshell
import Quickshell.Io
import "Protocol.js" as P

// The orb bridge (kiosk/hands/design/ORB-HORIZON.md §4.1, lane G4): the in-process API a patched
// Maslow Voice orb uses to type a request to Hands and follow the run, over the overlay's own
// engine connection (the only one holding the `ui` role). Service.qml creates one and puts it in
// the shell's IpcRegistry under a *disabled* entry (target "<plugin id>/orb-bridge": packaged
// "maslow.hands/orb-bridge", kiosk "kiosk.hands-overlay/orb-bridge"; Protocol.js orbBridgeTarget):
// handlerFor() and IpcRegistry.call() skip disabled entries and `qs ipc` never sees it, so no
// other process can reach these functions. Nothing here is an IPC function on purpose: an answer
// "by touch" from a script would break the touch-only rule.
//
// Inert until a patched orb sets `orbAttached`: with no orb (every stock orb, the NYC kiosk) the
// overlay reads nothing more and draws exactly what it drew before (tst_orb_bridge.qml).
//
// There is no way to answer a confirm here. The Allow card stays the overlay's, answered by touch.
// Typed text is trimmed, bounded and never logged.
QtObject {
  id: bridge

  /** The overlay's HandsLink. */
  property var hands: null
  /** The overlay's silence watchdog has fired (the engine went quiet mid-run). */
  property bool silent: false
  /** Hands Live: status.speech.live from Service.qml, '' when the engine has none here. */
  property string liveState: ""
  /**
   * Service.qml's desktop gate (status.json profile "desktop", the Omarchy kiosk flag known absent):
   * only then may the attached orb start a Hands Live session (owner, 2026-12-27). Never on a kiosk.
   */
  property bool desktop: false

  // ---------------------------------------------------------------- read
  readonly property int api: P.ORB_BRIDGE_API
  readonly property bool connected: !!hands && hands.connected === true && hands.fixture !== true && !silent
  readonly property var ui: hands ? hands.ui : P.emptyUi()
  /** "desktop" | "kiosk" | "" from voice.json; read only while an orb is attached. */
  readonly property string profile: voiceProfile

  // ---------------------------------------------------------------- set by the orb
  property bool orbAttached: false
  /**
   * The attached orb starts Hands Live with a tap (its OrbStage sends live("start")). An orb patched
   * before that attaches all the same but leaves the tap to Voice's own session, so Service.qml hides
   * the mic only when this is set too: an older orb beside a newer overlay keeps the mic.
   */
  property bool orbStartsLive: false
  /** A subset of ["question", "result", "stopped", "failed"]; anything else is dropped. */
  property var orbClaims: []
  /** {x, y, w, h}, the orb's centred stage area to keep clear (screen px), or null. */
  property var orbRect: null
  /**
   * 2026-12-28: what of its full-screen layer the orb draws and takes input in, {monitor, w, h,
   * rects} in that layer's px, or null (unknown). The orb sets it every 250 ms while a Hands run is
   * on; Service.qml passes it to the engine (desktop only, fresh only) for Hands' press check.
   */
  property var orbAreas: null
  /** When orbAreas was last set (Date.now()). */
  property real orbAreasAt: 0
  onOrbAreasChanged: orbAreasAt = Date.now()

  /** The engine's reply to one of the bridge's own ops: {id, ok, op, code?, message?, run?}. */
  signal reply(var r)
  /** A request went out (Service.qml freezes the Drop on pause, marks a stop). */
  signal sent(var req)

  // ---------------------------------------------------------------- ops
  function typedStart(text) {
    if (!connected) return { ok: false, code: "NOT_CONNECTED" }
    if (!P.startable(ui)) return { ok: false, code: "BUSY" }
    var t = P.typedText(text, P.MAX_GOAL_CHARS)
    if (!t.ok) return { ok: false, code: t.code }
    return go(P.typedStart(t.text))
  }

  function steer(text) {
    if (!connected) return { ok: false, code: "NOT_CONNECTED" }
    if (!P.runOn(ui)) return { ok: false, code: "NO_RUN" }
    var t = P.typedText(text, P.STEER_MAX_CHARS)
    if (!t.ok) return { ok: false, code: t.code }
    return go(P.steerTyped(ui.run, t.text))
  }

  /**
   * Only while Hands is acting (reaching or working). While a card waits on the person the engine
   * would not pause anyway ({state: "waiting"}), so nothing is sent: WAITING; already paused: PAUSED.
   */
  function pause() {
    if (connected && P.runOn(ui) && !P.pausable(ui)) return { ok: false, code: ui.phase === "paused" ? "PAUSED" : "WAITING" }
    return runOp(P.pause(ui.run))
  }
  function resume() { return runOp(P.resume(ui.run)) }
  function stop() { return runOp(P.stop(ui.run, false)) }

  /**
   * Hands Live (WIRING.md 6): start, pause, resume or end the session; only where it exists. The orb
   * is the voice on a desktop (owner, 2026-12-27: the orb, never the mic, fronts Hands Live), so an
   * attached orb may start one there. Anywhere else (a kiosk, the kiosk flag set or unknown, voice.json
   * not "desktop") the start is refused as before (voice-wire review #2: ORB_NO_START).
   */
  function live(action) {
    if (!connected) return { ok: false, code: "NOT_CONNECTED" }
    if (liveState === "") return { ok: false, code: "NO_LIVE" }
    if (action === "start" && !(orbAttached && desktop === true && profile === "desktop")) return { ok: false, code: "ORB_NO_START" }
    var req = P.live(action)
    if (!req) return { ok: false, code: "BAD_ACTION" }
    return go(req)
  }

  /** Only a question card on show with that id, and only one of its options. Never a confirm. */
  function answerQuestion(cardId, optionId) {
    if (!connected) return { ok: false, code: "NOT_CONNECTED" }
    var c = ui.card
    if (!c || c.kind !== "question" || c.id !== cardId) return { ok: false, code: "NO_CARD" }
    var req = P.answerQuestion(ui.run, c, optionId)
    if (!req) return { ok: false, code: "NO_OPTION" }
    return go(req)
  }

  function runOp(req) {
    if (!connected) return { ok: false, code: "NOT_CONNECTED" }
    if (!P.runOn(ui) || !req) return { ok: false, code: "NO_RUN" }
    return go(req)
  }

  /** Our request ids still waiting for the engine's reply (so the overlay's own replies are not ours). */
  property var pending: ({})

  function go(req) {
    if (!hands || !hands.send(req)) return { ok: false, code: "NOT_CONNECTED" }
    var p = pending
    p[String(req.id)] = req.op
    pending = p
    sent(req)
    return { ok: true, id: req.id }
  }

  /** Service.qml passes every reply on HandsLink here; only ours become `reply`. */
  function takeReply(c) {
    if (!c || pending[String(c.id)] === undefined) return
    var op = pending[String(c.id)]
    var p = pending
    delete p[String(c.id)]
    pending = p
    var r = { id: c.id, ok: c.ok === true, op: op }
    if (!r.ok) {
      r.code = c.error && c.error.code ? c.error.code : "INTERNAL"
      r.message = c.error && c.error.message ? c.error.message : ""
    } else if (c.result && typeof c.result.run === "string") {
      r.run = c.result.run
    }
    reply(r)
  }

  // A link that drops forgets what it was waiting for.
  onConnectedChanged: if (!connected) pending = ({})

  // ---------------------------------------------------------------- voice.json, only while attached
  property string voiceProfile: ""
  readonly property string voicePath: {
    if (!orbAttached) return ""
    var x = Quickshell.env("XDG_RUNTIME_DIR") || ""
    return x.length ? x + "/maslow-hands/voice.json" : ""
  }
  /** voice.json text → its profile ("desktop" | "kiosk"), else "". */
  function profileOf(t) {
    var o = null
    try { o = JSON.parse(t) } catch (e) { o = null }
    return o && (o.profile === "desktop" || o.profile === "kiosk") ? o.profile : ""
  }
  onVoicePathChanged: if (!voicePath.length) voiceProfile = ""
  property FileView voiceFile: FileView {
    path: bridge.voicePath
    watchChanges: bridge.voicePath.length > 0
    printErrors: false
    onFileChanged: reload()
    onLoaded: bridge.voiceProfile = bridge.profileOf(text())
    onLoadFailed: bridge.voiceProfile = ""
  }
}
