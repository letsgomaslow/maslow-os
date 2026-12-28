import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import Quickshell.Hyprland
import qs.Commons as Commons
import "Protocol.js" as P

// DEVELOPMENT. Maslow Hands overlay (kiosk/hands/DESIGN.md §7, design/ux.md,
// design/pointer.md). Shows Hands' pointer (the "Drop"), the target
// highlight, the Hands bar with Stop and the mode badge, and the Allow/Cancel
// card, all driven by `ui` snapshots and `press` events on hands.sock.
// Wave 2 (design/WAVE2.md §6): the Drop and the press marks are drawn by
// PointerLayer.qml, one click-through layer per screen, so they show on the
// monitor Hands works on. This window keeps the bar, card, catcher and ring.
//
// Panel safety (DESIGN.md §7, these win over ux.md):
// 1. The input mask always leaves the maintenance corner, the presenter
//    corner, the glass keyboard (while shown) and the orb free: they are
//    subtracted last, after everything else is added.
// 2. If the engine goes silent for 6 s while a run is on, the window unmaps.
// 3. The touch catcher is in the mask for at most 120 s at a time.
// 4. Nothing shows while workspace 1 (the kiosk app) is focused (on the desktop profile, with
//    the kiosk flag known absent, workspace 1 is an ordinary workspace).
// 5. Card buttons ignore taps for 600 ms after the card appears.
// 6. All text is PlainText; card wording comes only from the engine.
// 7. Answers carry the card nonce; the engine stamps by:"touch".
// The window has no keyboard focus, ever, and is unmapped when idle.
//
// Remote recovery if the panel stops taking touches (ID is this plugin's id: maslow.hands when
// packaged, kiosk.hands-overlay as the kiosk user plugin; see pluginId below):
//   omarchy-shell shell setPluginEnabled ID false
// Development check without an engine:
//   omarchy-shell ID fixture '<ui json>'   (then: clear)
//
// ORB-HORIZON §4 (lane G4): a patched Voice orb (laptops only, never this kiosk) may attach
// through OrbBridge.qml, in-process only. Until it does (`orbAttached`), nothing below changes:
// it may then claim the question card and the result line (never Allow, never Paused), ask for
// its centred stage area to be left out of the mask, and on a desktop the bar sits beside it.
//
// Hold-to-talk (kiosk/hands/laptop/HUB-PLAN-2026-12-24.md §4 Phase 4.5, MicButton.qml): only on
// the desktop profile (status.json access.profile), only while the Omarchy kiosk flag is known to
// be absent and status.speech.enabled is on. Then the window also maps while Hands is idle, with
// only the 64 px mic in the mask; the reserved rects are still subtracted last. On a kiosk the mic
// never shows, status.json is not read and everything below is exactly as before.
//
// The orb is the voice (owner, 2026-12-27): while a patched orb is attached the mic never shows; the
// orb's tap starts, pauses or ends Hands Live through OrbBridge (desktop only), and the
// confirmation card below still shows.
//
// Hands Live (kiosk/hands/lib/speech/WIRING.md 6): when status.speech.live is there (the engine
// has the realtime voice on this computer), a tap on the mic sends {op:"live"} start, pause or
// resume, a double tap `end` (or stops the task while the session is off), and a hold is
// push-to-talk only while the session is off. While status.speech.pending_confirm is set, a plain
// text card shows what a spoken yes would do ("Say yes or no"); it has no buttons and takes no
// input, and goes at its expires_at. The bar, its Stop and "working" follow the run (`ui`), never
// the voice.
Item {
  id: root

  // This plugin's id, from the directory the shell loaded it from (Protocol.js pluginIdFor):
  // maslow.hands packaged, kiosk.hands-overlay on a kiosk (and for any other directory name).
  // The IPC target and the orb bridge's registry entry are named after it.
  readonly property string pluginId: P.pluginIdFor(Qt.resolvedUrl("."))

  // The screen's logical size (540 x 960 on this panel); the unmapped window's
  // own size is a placeholder until it maps.
  readonly property real sw: win.screen && win.screen.width > 0 ? win.screen.width : (win.width > 0 ? win.width : 540)
  readonly property real sh: win.screen && win.screen.height > 0 ? win.screen.height : (win.height > 0 ? win.height : 960)

  Tokens {
    id: tokens
    hand: Commons.Color.accent
    reducedMotion: geo.reducedMotion
  }

  VoiceGeometry {
    id: geo
    screenWidth: root.sw
    screenHeight: root.sh
  }

  ReservedRects {
    id: corners
    screenWidth: root.sw
  }

  HandsLink {
    id: link
    hello: P.hello(P.DEFAULT_GLIDE_MS, root.sw, root.sh, P.reservedFor(root.sw, root.sh, geo.orbRect), tokens.reducedMotion)
    // Deferred to the end of this event so every binding on link.ui (shown,
    // catcherWanted, the bar) has its new value when sync() reads them.
    onUiChanged: Qt.callLater(root.sync)
    onPressed: function(x, y, monitor) { root.onPress(x, y, monitor) }
    onReplied: function(r) {
      if (r.id === root.listenReqId) { root.listenReplied(r); return }
      if (r.id === root.liveReqId) { root.liveReplied(r); return }
      if (!r.ok) root.cardLocked = false
      root.pauseReplied(r)
      orbBridge.takeReply(r)
    }
  }

  // --- the orb bridge (ORB-HORIZON §4), inert until a patched orb attaches ---------
  OrbBridge {
    id: orbBridge
    hands: link
    silent: root.silent
    liveState: root.liveState
    desktop: root.statusProfile === "desktop" && root.kioskFlag === false
    onSent: function(req) {
      if (req.op === "pause") { root.pauseSentAt = Date.now(); root.pauseReqId = req.id; pointers.freezeAll() }
      else if (req.op === "stop") root.stoppingRun = req.run
    }
  }
  // Found by the orb in the shell's handler list. Disabled, under its own target: IpcRegistry.call()
  // and handlerFor() skip it and qs ipc never sees it, so no other process can reach the bridge.
  // (A property on the IPC handler below would do the same job but makes quickshell warn about a
  // type it cannot send over IPC, on every load.)
  readonly property QtObject orbSlot: QtObject {
    readonly property bool enabled: false
    readonly property string target: P.orbBridgeTarget(root.pluginId)
    readonly property QtObject bridge: orbBridge
  }
  // qs.Commons IpcRegistry and ShellIpc exist only in newer shells (upstream quattro, and the
  // installed candidate). A shell without them must still load this overlay: Allow/Cancel is
  // touch-only and lives here. So the registry is used only when it is there (shellIpc()), and the
  // development IPC below is a plain IpcHandler, which qs ipc reaches on every shell.
  function shellIpc() {
    var r = Commons.IpcRegistry
    return r && typeof r.register === "function" && typeof r.call === "function" ? r : null
  }
  Component.onCompleted: {
    var r = shellIpc()
    if (r) { r.register(root.orbSlot); r.register(devIpc) }
  }
  Component.onDestruction: {
    var r = shellIpc()
    if (r) { r.unregister(devIpc); r.unregister(root.orbSlot) }
  }

  readonly property bool orbLinked: orbBridge.orbAttached && orbBridge.connected
  readonly property var orbClaims: orbLinked ? P.cleanClaims(orbBridge.orbClaims) : []
  /** The overlay card or result line the orb draws instead right now ('' = none: draw as before). */
  readonly property string orbClaimed: P.claimedKind(ui, shownCard, orbClaims)
  readonly property var orbKeepClear: orbLinked ? P.keepClearRect(orbBridge.orbRect, sw, sh) : null
  /** Desktop with a patched orb: the bar sits beside the docked orb (§5.3); else where it always was. */
  readonly property bool orbBeside: orbLinked && orbBridge.profile === "desktop"
  readonly property var barRect: P.barPlace(sw, sh, bar.height, orbBeside, geo.orbRect)

  readonly property var ui: link.ui
  readonly property bool live: link.connected || link.fixture

  // Workspace 1 is the kiosk app: never draw there. Unknown counts as 1.
  readonly property int workspace: Hyprland.focusedMonitor && Hyprland.focusedMonitor.activeWorkspace
                                   ? Hyprland.focusedMonitor.activeWorkspace.id : 1

  // --- silence watchdog (rule 2) -------------------------------------------
  property bool silent: false
  Timer {
    interval: 500; repeat: true
    running: root.live && root.ui.phase !== "idle" && !link.fixture
    onTriggered: root.silent = Date.now() - link.lastMessageAt > P.UI_SILENCE_MS
    onRunningChanged: if (!running) root.silent = false
  }
  Connections {
    target: link
    function onLastMessageAtChanged() { root.silent = false }
  }

  // --- result hold, Close ---------------------------------------------------
  readonly property string resultKey: (ui.phase === "done" || ui.phase === "stopped") ? (ui.run || "") + ":" + ui.phase : ""
  property string dismissedKey: ""
  property bool fading: false
  Timer {
    id: resultTimer
    onTriggered: { root.fading = true; fadeTimer.restart() }
  }
  Timer {
    id: fadeTimer
    interval: tokens.reducedMotion ? 1 : 200
    onTriggered: { root.dismissedKey = root.resultKey; root.fading = false }
  }
  onResultKeyChanged: {
    fading = false
    fadeTimer.stop()
    if (resultKey.length) {
      resultTimer.interval = P.resultHoldMs(ui.result)
      resultTimer.restart()
    } else {
      resultTimer.stop()
    }
  }

  readonly property bool shown: live && ui.phase !== "idle" && !silent && !P.workspaceHides(workspace, statusProfile, kioskFlag)
                                && !(resultKey.length && dismissedKey === resultKey)
  onShownChanged: {
    if (!shown) {
      pointers.hideAll()
      catcherSince = 0
    } else {
      cardShownAt = Date.now()
      Qt.callLater(root.sync)
    }
  }

  // --- the touch catcher (rule 3) -------------------------------------------
  property real catcherSince: 0
  property bool catcherCapped: false
  property real pauseSentAt: 0
  readonly property bool catcherWanted: shown && P.catcherWanted(ui)
  readonly property bool catcherOn: catcherWanted && !catcherCapped
  onCatcherWantedChanged: {
    catcherCapped = false
    if (catcherWanted) { catcherSince = Date.now(); capTimer.restart() } else capTimer.stop()
  }
  property string lastPhase: "idle"
  Timer {
    id: capTimer
    interval: P.CATCHER_CAP_MS
    onTriggered: root.catcherCapped = true
  }

  function interrupt() {
    if (!ui.run || pauseSentAt > 0) return
    pointers.freezeAll()
    pauseSentAt = Date.now()
    var req = P.pause(ui.run)
    if (link.send(req)) pauseReqId = req.id
  }
  /** The id of the pause on its way (the overlay's own or the orb's), -1 = none. */
  property int pauseReqId: -1
  /**
   * The engine's reply to that pause. Refused (input in flight) or not taken (a card is waiting:
   * {state: "waiting"}, no phase change): let go of the freeze, so the Drop moves again and the
   * next touch can pause. A pause it took keeps the freeze until the phase changes, as before.
   */
  function pauseReplied(r) {
    if (!r || r.id !== pauseReqId) return
    pauseReqId = -1
    var took = r.ok === true && !!r.result && r.result.state === "paused"
    if (took || ui.phase === "paused") return
    pauseSentAt = 0
    Qt.callLater(root.sync)
  }

  // --- cards ----------------------------------------------------------------
  property var shownCard: null
  property var flash: null
  property real cardShownAt: 0
  property bool cardLocked: false
  Timer {
    id: linger
    interval: 300
    onTriggered: { root.shownCard = null; root.flash = null }
  }
  // If the engine never answers a tap (lost reply), let the buttons work again.
  Timer {
    id: unlock
    interval: 3000
    onTriggered: root.cardLocked = false
  }

  function syncCard() {
    var c = ui.card
    if (c) {
      if (!shownCard || shownCard.id !== c.id || shownCard.kind !== c.kind) {
        linger.stop()
        flash = null
        cardLocked = false
        cardShownAt = Date.now()
      }
      shownCard = c
      return
    }
    if (linger.running) return
    if (shownCard && shownCard.kind === "confirm" && ui.answered && ui.answered.id === shownCard.id && !flash) {
      flash = ui.answered
      linger.restart()
      return
    }
    shownCard = null
    flash = null
    cardLocked = false
  }

  function answer(allow) {
    var req = P.answerConfirm(ui.run, shownCard, allow)
    if (req && link.send(req)) { cardLocked = true; unlock.restart() }
  }
  function answerOption(id) {
    var req = P.answerQuestion(ui.run, shownCard, id)
    if (req && link.send(req)) { cardLocked = true; unlock.restart() }
  }

  // --- stop -------------------------------------------------------------------
  property string stoppingRun: ""
  function stopRun(takeover) {
    if (!ui.run) return
    if (link.send(P.stop(ui.run, takeover))) stoppingRun = ui.run
    if (takeover) pointers.freezeAll()
  }

  // --- hold-to-talk (hub plan §4 Phase 4; desktop profile only) ---------------------------
  // The Omarchy kiosk toggle flag: while it exists this is a kiosk, whatever any settings say.
  // Unknown (not read yet, or unreadable) counts as set.
  property bool kioskFlag: true
  FileView {
    id: kioskFlagFile
    path: geo.stateHome() + "/omarchy/toggles/kiosk"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: root.kioskFlag = true
    onLoadFailed: function(error) { root.kioskFlag = error !== FileViewError.FileNotFound }
  }
  Timer {
    interval: root.kioskFlag ? 30000 : 3000; repeat: true; running: true
    onTriggered: kioskFlagFile.reload()
  }

  // status.json (profile, speech): read only once the kiosk flag is known to be absent.
  property string statusProfile: ""
  property var statusSpeech: null
  function takeStatus(text) {
    var s = P.statusFrom(text)
    if (s === null) return               // half a file or not JSON: keep the last good one
    statusProfile = s.profile
    statusSpeech = s.speech
  }
  FileView {
    id: statusFile
    path: !root.kioskFlag && link.runtimeDir.length ? link.runtimeDir + "/maslow-hands/status.json" : ""
    watchChanges: path.length > 0
    printErrors: false
    onFileChanged: reload()
    onLoaded: root.takeStatus(text())
    onLoadFailed: function(error) { if (error === FileViewError.FileNotFound) { root.statusProfile = ""; root.statusSpeech = null } }
  }
  onKioskFlagChanged: if (kioskFlag) { statusProfile = ""; statusSpeech = null }
  Timer {
    interval: 2000; repeat: true
    running: !root.kioskFlag && link.connected
    onTriggered: if (statusFile.path.length) statusFile.reload()
  }

  /** The engine's speech block: the live one on `ui` when it sends one, else status.json's. */
  readonly property var speech: ui.speech ? ui.speech : statusSpeech
  /** The voice is on here (desktop profile, kiosk flag absent, speech on, the engine talking to us). */
  readonly property bool speechShown: link.connected && !link.fixture && !silent
                                      && P.micAllowed(statusProfile, kioskFlag, speech)
  /**
   * Never while an Allow/Cancel card asks (that answer is touch-only, on the card), and never while a
   * patched orb that starts Hands Live is attached: the orb is the voice then (owner, 2026-12-27), its
   * tap starts the session. An older orb (attached, no orbStartsLive) leaves the mic where it was.
   */
  readonly property bool micShown: speechShown && !(orbBridge.orbAttached && orbBridge.orbStartsLive)
                                   && !(shownCard && shownCard.kind === "confirm")
  /** The bar draws and is in the mask, as it always was, unless the window is up for the mic alone. */
  readonly property bool barOn: shown || !micShown

  property bool listening: false        // a start went out and no stop or cancel yet
  property int listenReqId: -1
  property string micError: ""
  function micStart() {
    if (!micShown || listening) return
    var req = P.listen("start")
    if (!link.send(req)) return
    listening = true
    listenReqId = req.id
    micError = ""
    listenCap.restart()
  }
  function micEnd(action) {
    if (!listening) return
    listening = false
    listenCap.stop()
    var req = P.listen(action)
    if (link.send(req)) listenReqId = req.id
  }
  function listenReplied(r) {
    listenReqId = -1
    if (r.ok) return
    listening = false
    listenCap.stop()
    // A refused start ends the hold on the button too, so the line shows why at once
    // (not "Listening…" until the finger lifts).
    micButton.release()
    micError = r.error && r.error.code ? r.error.code : "refused"
    micLineTimer.restart()
  }
  onMicShownChanged: if (!micShown) { micEnd("cancel"); micError = "" }
  // A hold the engine has already ended (its cap) is let go here too.
  Timer {
    id: listenCap
    interval: P.MIC_HOLD_CAP_MS
    onTriggered: root.micEnd("stop")
  }

  // --- Hands Live (WIRING.md 6) ------------------------------------------------------
  /** status.speech.live, '' when the engine has no Hands Live here (hold-to-talk only). */
  readonly property string liveState: P.liveState(speech)
  readonly property bool liveMode: liveState !== ""
  property int liveReqId: -1
  function liveSend(action) {
    var req = P.live(action)
    if (!req || !link.send(req)) return
    liveReqId = req.id
    micError = ""
  }
  function micTap() {
    var a = P.liveTapAction(liveState)
    if (a) liveSend(a)
  }
  function micDoubleTap() {
    var req = P.liveDoubleTap(liveState, ui)
    if (!req || !link.send(req)) return
    if (req.op === "live") { liveReqId = req.id; micError = "" }
    else if (req.op === "stop") stoppingRun = req.run
  }
  function liveReplied(r) {
    liveReqId = -1
    if (r.ok) return
    micError = r.error && r.error.code ? r.error.code : "refused"
    micLineTimer.restart()
  }
  // the card's clock: engine ms (the same wall clock), ticking only while a confirmation waits
  property real nowMs: Date.now()
  Timer {
    interval: 1000; repeat: true; triggeredOnStart: true
    running: root.speechShown && !!root.speech && !!root.speech.pending_confirm
    onTriggered: root.nowMs = Date.now()
  }
  // Also with the orb attached (no mic): the spoken yes is the same, so is what it would do.
  readonly property var confirmCard: root.speechShown ? P.confirmCard(root.speech, root.nowMs) : null

  // "Heard: …" and an error show for a while after they change, then the line goes.
  readonly property string speechKey: speech ? speech.state + "|" + (speech.heard || "") + "|" + (speech.error || "") + "|" + (speech.live || "") : ""
  property bool micLineFresh: false
  // Newer word from the engine replaces a refusal we showed.
  onSpeechKeyChanged: { micError = ""; micLineFresh = speechKey.length > 0; micLineTimer.restart() }
  Timer {
    id: micLineTimer
    interval: P.MIC_LINE_HOLD_MS
    onTriggered: { root.micLineFresh = false; root.micError = "" }
  }

  // --- pointer ------------------------------------------------------------------
  property string pointerRun: ""

  function sync() {
    if (ui.phase !== lastPhase) {
      lastPhase = ui.phase
      pauseSentAt = 0
      pauseReqId = -1
      catcherCapped = false
      if (catcherWanted) { catcherSince = Date.now(); capTimer.restart() }
    }
    if (stoppingRun !== "" && stoppingRun !== ui.run) stoppingRun = ""
    syncCard()

    pointers.setState(ui.mode === "guide", !!ui.card && ui.card.kind === "confirm", ui.phase === "paused")

    if ((ui.run || "") !== pointerRun) {
      if (pointerRun !== "" && ui.run) pointers.hideAll()   // a different run: drop the old pointer at once
      pointerRun = ui.run || ""
    }
    if (!shown) return

    var ending = ui.phase === "done" || ui.phase === "stopped" || ui.phase === "idle"
    if (ending) { pointers.goHome(); return }
    pointers.sync(ui, ui.phase === "paused" || (pauseSentAt > 0 && ui.phase !== "paused"))
  }

  function onPress(x, y, monitor) {
    if (!shown || ui.mode !== "do") return
    // drawn by the pointer layer of the screen the press is on ('' = main)
    pointers.press(x, y, monitor)
  }

  // --- pointer layers, one per screen (wave 2 §6) -------------------------------------
  PointerLayer {
    id: pointers
    tk: tokens
    ui: root.ui
    shown: root.shown
    mainName: win.screen && typeof win.screen.name === "string" ? win.screen.name : ""
    orbRect: geo.orbRect
    // A screen came or went, or the main window moved: place the Drop again.
    onScreensChanged: if (root.shown) Qt.callLater(root.sync)
  }

  // Tell the engine where it must not scroll targets to, when the orb moves.
  onSwChanged: reservedTimer.restart()
  Connections {
    target: geo
    function onOrbRectChanged() { reservedTimer.restart() }
  }
  Timer {
    id: reservedTimer
    interval: 300
    onTriggered: link.sendReserved(P.reservedFor(root.sw, root.sh, geo.orbRect))
  }

  // --- the Voice orb's areas (2026-12-28) ---------------------------------------------
  // The patched orb's layer is full-screen and mostly see-through; the orb puts what of it it draws
  // and takes input in on the bridge (orbAreas). Passed to the engine as `ui {voice}` so Hands'
  // press check refuses only that: on a desktop only (the bridge's desktop gate: status.json
  // desktop, the kiosk flag known absent), only while the orb's report is fresh, again every
  // VOICE_AREAS_REPEAT_MS. Anything else is said once as null, and the engine keeps the whole
  // layer covering (as it does with no word at all).
  property string voiceSentText: "null"
  property real voiceSentAt: 0
  function voiceAreasNow() {
    if (!orbBridge.orbAttached || orbBridge.desktop !== true) return null
    if (Date.now() - orbBridge.orbAreasAt > P.VOICE_AREAS_STALE_MS) return null
    return P.cleanVoiceAreas(orbBridge.orbAreas)
  }
  function sendVoice() {
    if (!link.connected) return
    var a = voiceAreasNow()
    var t = JSON.stringify(a)
    var now = Date.now()
    if (t === voiceSentText && (a === null || now - voiceSentAt < P.VOICE_AREAS_REPEAT_MS)) return
    if (link.send(P.voiceNotice(a))) { voiceSentText = t; voiceSentAt = now }
  }
  Connections {
    target: orbBridge
    function onOrbAreasChanged() { root.sendVoice() }
    function onOrbAttachedChanged() { root.sendVoice() }
    function onDesktopChanged() { root.sendVoice() }
  }
  // A new engine connection starts with no areas (runs.mjs overlayDefaults).
  Connections {
    target: link
    function onConnectedChanged() { root.voiceSentText = "null"; root.sendVoice() }
  }
  Timer {
    interval: 250; repeat: true
    running: link.connected && (orbBridge.orbAreas !== null || root.voiceSentText !== "null")
    onTriggered: root.sendVoice()
  }

  // --- glass keyboard rect --------------------------------------------------------
  property var kbState: null
  property bool kbShown: true    // until known: keep the keyboard reachable
  readonly property var kbRect: P.keyboardRect(kbState, sw, sh)
  FileView {
    path: Quickshell.env("HOME") + "/.local/state/kiosk/glass-keyboard.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: { try { root.kbState = JSON.parse(text()) } catch (e) { root.kbState = null } }
    onLoadFailed: root.kbState = null
  }
  function pollKeyboard() {
    var s = null
    try {
      var reg = shellIpc()
      var r = reg ? reg.call("kiosk.keyboard", "status", []) : null
      if (r && r.ran) s = JSON.parse(r.output)
    } catch (e) {
      s = null
    }
    // Unknown: keep its saved rect clear anyway (the keyboard must stay usable).
    kbShown = s ? s.shown === true : true
    if (s && typeof s.size === "number") {
      var st = kbState ? JSON.parse(JSON.stringify(kbState)) : {}
      if (st.size !== s.size) { st.size = s.size; kbState = st }
    }
  }
  Timer {
    interval: 1000; repeat: true; running: root.shown || root.micShown; triggeredOnStart: true
    onTriggered: root.pollKeyboard()
  }

  // --- IPC (development checks) ----------------------------------------------------
  // An IpcHandler (qs ipc), also put in the shell's IpcRegistry when it has one (as ShellIpc does)
  // so omarchy-shell answers it over the shell's own socket there.
  IpcHandler {
    id: devIpc
    target: root.pluginId
    function fixture(json: string): string { return link.applyFixture(json) }
    function clear(): void { link.clearFixture() }
    function status(): string {
      return JSON.stringify({ connected: link.connected, fixture: link.fixture, error: link.lastError,
                              phase: root.ui.phase, mode: root.ui.mode, shown: root.shown, silent: root.silent,
                              workspace: root.workspace, catcher: root.catcherOn, keyboard: root.kbShown,
                              reducedMotion: tokens.reducedMotion, mic: root.micShown, live: root.liveState,
                              confirmCard: root.confirmCard !== null,
                              screens: pointers.screens, pointer: pointers.activeScreen })
    }
  }

  // --- the window --------------------------------------------------------------------
  PanelWindow {
    id: win
    visible: root.shown || root.micShown || root.confirmCard !== null
    anchors { top: true; right: true; bottom: true; left: true }
    color: "transparent"
    exclusionMode: ExclusionMode.Ignore
    WlrLayershell.layer: WlrLayer.Overlay
    WlrLayershell.namespace: "maslow-hands"
    WlrLayershell.keyboardFocus: WlrKeyboardFocus.None

    // Added first, subtracted last: the reserved rects always win.
    mask: Region {
      Region {
        item: root.barOn && root.orbClaimed === "" ? bar.maskItem : null
        // Beside the docked orb the bar is see-through: only its step line and card take input
        // (HandsBar maskLine / maskCard, empty otherwise; judge G3-F6).
        Region {
          x: bar.x + bar.maskLine.x; y: bar.y + bar.maskLine.y
          width: root.barOn && root.orbClaimed === "" ? bar.maskLine.width : 0
          height: root.barOn && root.orbClaimed === "" ? bar.maskLine.height : 0
        }
        Region {
          x: bar.x + bar.maskCard.x; y: bar.y + bar.maskCard.y
          width: root.barOn && root.orbClaimed === "" ? bar.maskCard.width : 0
          height: root.barOn && root.orbClaimed === "" ? bar.maskCard.height : 0
        }
        // hold-to-talk: the mic button only, only while it shows (desktop profile)
        Region {
          x: micButton.x; y: micButton.y
          width: root.micShown ? micButton.width : 0
          height: root.micShown ? micButton.height : 0
        }
      }
      Region { item: root.catcherOn ? catcher : null }
      Region {
        intersection: Intersection.Subtract
        x: corners.maintenance.x; y: corners.maintenance.y
        width: corners.maintenance.w; height: corners.maintenance.h
      }
      Region {
        intersection: Intersection.Subtract
        x: corners.presenter.x; y: corners.presenter.y
        width: corners.presenter.w; height: corners.presenter.h
      }
      Region {
        intersection: Intersection.Subtract
        x: root.kbRect.x; y: root.kbRect.y
        width: root.kbShown ? root.kbRect.w : 0; height: root.kbShown ? root.kbRect.h : 0
      }
      Region {
        intersection: Intersection.Subtract
        x: geo.orbHole.x; y: geo.orbHole.y; width: geo.orbHole.w; height: geo.orbHole.h
        // ORB-HORIZON §4.2: the orb's centre card stays reachable (empty unless a patched orb asks)
        Region {
          x: root.orbKeepClear ? root.orbKeepClear.x : 0
          y: root.orbKeepClear ? root.orbKeepClear.y : 0
          width: root.orbKeepClear ? root.orbKeepClear.w : 0
          height: root.orbKeepClear ? root.orbKeepClear.h : 0
        }
      }
    }

    // Bottom to top: catcher, guide ring, bar/card. The Drop and the press
    // marks are on the pointer layers (PointerLayer.qml).
    TouchCatcher {
      id: catcher
      anchors.fill: parent
      active: root.catcherOn
      onInterrupted: root.interrupt()
    }

    GuideRing {
      anchors.fill: parent
      tk: tokens
      screenWidth: root.sw
      screenHeight: root.sh
      hole: geo.orbHole
      target: root.shown && root.ui.mode === "guide" && root.ui.phase !== "done" && root.ui.phase !== "stopped" ? root.ui.target : null
    }

    HandsBar {
      id: bar
      tk: tokens
      x: root.barRect.x
      width: root.barRect.w
      y: root.barRect.y
      // G3's compact step line and 300 px card, only where the bar sits beside the docked orb
      beside: root.orbBeside
      visible: root.barOn && root.orbClaimed === ""
      ui: root.ui
      card: root.shownCard
      flash: root.flash
      guardUntil: root.cardShownAt + P.CARD_TAP_GUARD_MS
      cardLocked: root.cardLocked
      stopping: root.stoppingRun !== "" && root.stoppingRun === root.ui.run
                && root.ui.phase !== "done" && root.ui.phase !== "stopped"
      opacity: root.fading ? 0 : 1
      Behavior on opacity { NumberAnimation { duration: tokens.reducedMotion ? 0 : 200 } }

      onStopTapped: root.stopRun(false)
      onCloseTapped: root.dismissedKey = root.resultKey
      onAllow: root.answer(true)
      onCancel: root.answer(false)
      onKeepGoing: { if (link.send(P.resume(root.ui.run))) { root.cardLocked = true; unlock.restart() } }
      onTakeOver: root.stopRun(true)
      onOption: function(id) { root.answerOption(id) }
    }

    // Above the catcher and the bar: a hold while Do acts steers the run, it does not pause it.
    MicButton {
      id: micButton
      tk: tokens
      readonly property var place: P.micPlace(root.barRect, bar.height, root.sw, root.sh)
      x: place.x
      y: place.y
      visible: root.micShown
      enabled: root.micShown
      listening: root.listening
      liveMode: root.liveMode
      holdTalks: P.holdTalks(root.liveState)
      liveOn: root.liveState === "live" || root.liveState === "rotating"
      line: root.micShown ? P.micLineLive(root.speech, micButton.holding || root.listening, root.micError, root.micLineFresh) : ""
      lineMaxWidth: Math.min(420, root.sw - x - width - 8 - 16)
      onStarted: root.micStart()
      onStopped: root.micEnd("stop")
      onCancelled: root.micEnd("cancel")
      onTapped: root.micTap()
      onDoubleTapped: root.micDoubleTap()
    }

    // Hands Live's confirmation (review 4 #2): what a spoken yes would do, as plain text. No
    // buttons and not in the input mask: the yes is the person's speech, nothing here can give it.
    Rectangle {
      id: confirmPlate
      objectName: "liveConfirmCard"
      visible: root.confirmCard !== null
      // never over the bar and its Stop (voice-wire review #7)
      readonly property var place: P.confirmPlace(micButton.place, root.barRect, bar.height, width, height, root.sw, root.sh)
      x: place.x
      y: place.y
      width: Math.min(420, root.sw - 32)
      height: confirmCol.implicitHeight + 28
      radius: 14
      color: tokens.navy
      border.width: 1.5
      border.color: tokens.rule
      Column {
        id: confirmCol
        x: 14; y: 14
        width: confirmPlate.width - 28
        spacing: 6
        Text {
          objectName: "liveConfirmSummary"
          width: parent.width
          textFormat: Text.PlainText
          wrapMode: Text.Wrap
          maximumLineCount: 6
          elide: Text.ElideRight
          text: root.confirmCard ? root.confirmCard.summary : ""
          color: tokens.white
          font.family: tokens.font; font.pixelSize: 15; font.weight: Font.DemiBold
        }
        Text {
          width: parent.width
          textFormat: Text.PlainText
          text: "Say yes or no"
          color: tokens.white
          opacity: 0.8
          font.family: tokens.font; font.pixelSize: 13
        }
      }
    }
  }
}
