.pragma library
// Maslow Hands overlay: wire protocol and geometry, as plain functions.
//
// Everything the overlay decides from engine data lives here so it can be
// tested without a shell: kiosk/hands/test/overlay-protocol.test.mjs loads
// this file in node and drives it with real engine output. Keep it free of
// QML types (no Qt.*), ES2016 at most, and top-level `var`/`function` only.
//
// Contract: kiosk/hands/DESIGN.md §3.3 (engine -> overlay), §3.4 (overlay ->
// engine) and lib/protocol.mjs. The overlay never stamps `by`; the engine
// does. Answers to a confirm carry the card's nonce and nothing else of ours.

var V = 1
var PHASES = ["idle", "reaching", "working", "waiting", "paused", "done", "stopped"]
var MODES = ["guide", "do", "dry_run"]
var CONFIRM_BY = ["touch_only", "touch_or_voice"]
var ANSWER_BY = ["touch", "voice", "timeout", "cli", "steer"]   // wave 3: a steer cancels an open card
var RUN_ID_RE = /^r-[0-9a-f]{8}$/
var CONFIRM_ID_RE = /^c[0-9]{1,4}$/
var QUESTION_ID_RE = /^q[0-9]{1,4}$/
var OPTION_ID_RE = /^o[0-9]{1,3}$/
var NONCE_RE = /^[0-9a-f]{32}$/
// wave 1 (kiosk/hands/design/WAVE1-FULL-PRODUCT.md §1.4, §3.3): access modes and monitor names
var ACCESS_MODES = ["browser", "presenter", "full_desktop"]
var MONITOR_RE = /^[A-Za-z0-9._-]{1,40}$/
// wave 2 (kiosk/hands/design/WAVE2.md §6, §1.2, §2.2): preset chip and saved-steps line
var PRESET_LABEL_MAX = 32
var REPLAY_LABEL = "Using saved steps"
// wave 3 (kiosk/hands/design/WAVE3.md §0, §2.2, §1.6, §4.2): the run's answer, steering, orb size
var ANSWER_MAX_CHARS = 420
var STEER_MAX_PENDING = 3
var ORB_SCALE_MIN = 0.75
var ORB_SCALE_MAX = 2.5
var ORB_SCALE_STEP = 0.25

// Mirrors lib/protocol.mjs (UI_SILENCE_MS, CATCHER_CAP_S, CARD_TAP_GUARD_MS).
var UI_SILENCE_MS = 6000
var CATCHER_CAP_MS = 120000
var CARD_TAP_GUARD_MS = 600
var DEFAULT_GLIDE_MS = 400
var RESULT_OK_MS = 8000
var RESULT_BAD_MS = 12000
var MAX_LINE = 65536
// ORB-HORIZON §4 (lane G4): the orb bridge. A patched orb types requests and reads the same `ui`.
var RESULT_OUTCOMES = ["done", "failed", "stopped"]   // ui.result.outcome (lib/protocol.mjs UI_RESULT_OUTCOMES)
var MAX_STEPS = 25
var MAX_GOAL_CHARS = 2000
var STEER_MAX_CHARS = 500
var ORB_BRIDGE_API = 1
var ORB_CLAIMABLE = ["question", "result", "stopped", "failed"]   // never confirm, never paused
var ORB_BAR_GAP = 12          // the step line sits this far above the docked orb (desktop)
var ORB_BAR_MAX_W = 420
// Hub plan 2026-12-24 §4 Phase 4 (contract B, C): hold-to-talk on the overlay, desktop profile only.
var SPEECH_STATES = ["idle", "listening", "transcribing", "speaking", "error"]
var LISTEN_ACTIONS = ["start", "stop", "cancel"]
var HEARD_MAX_CHARS = 300
var SPEECH_ERROR_RE = /^[a-z][a-z0-9_]{0,39}$/
var MIC_SIZE = 64             // the touch target, like the bar's Stop (64 px high)
var MIC_GAP = 12              // below the bar's bottom edge
var MIC_SLOP = 16             // a finger may wander this far off the button before the hold cancels
var MIC_LINE_HOLD_MS = 8000   // "Heard: …" and an error stay this long after they change
var MIC_HOLD_CAP_MS = 61000   // the engine caps a recording at speech.maxSeconds (at most 60 s)
// Hands Live (kiosk/hands/lib/speech/live.mjs, WIRING.md 6): the realtime voice session
var LIVE_ACTIONS = ["start", "pause", "resume", "end"]
var LIVE_STATES = ["off", "connecting", "live", "paused", "rotating", "fallback"]
var LIVE_ON_STATES = ["connecting", "live", "paused", "rotating"]
var LIVE_DOUBLE_TAP_MS = 320  // a second tap this soon after the first is a double tap
var LIVE_HOLD_MS = 420        // with Hands Live available, a press this long is a hold (push-to-talk)
var CONFIRM_SUMMARY_MAX = 240 // status.speech.pending_confirm.summary (lib/protocol.mjs PENDING_CONFIRM_MAX)

// Panel geometry (logical px). See ReservedRects.qml for where these come from.
var MAINTENANCE = { x: 0, y: 26, w: 56, h: 56 }
var PRESENTER_W = 64
var PRESENTER_TOP = 26
var MIRROR_EDGE = 58
var ORB_HELD = 88
var ORB_MARGIN = 16
var ORB_PAD = 8
var BAR_BOTTOM_SHARE = 0.7   // 672 on a 960-high panel

function emptyUi() {
  return { seq: -1, run: null, mode: null, phase: "idle", step: null, cursor: null, target: null,
           card: null, result: null, answered: null, actingAs: null,
           access: null, shot: false, catcher: null, replay: null, steer: null, speech: null }
}

function isObj(x) { return x !== null && typeof x === "object" && !Array.isArray(x) }
function num(x) { return typeof x === "number" && isFinite(x) }
function str(x, max) {
  if (typeof x !== "string") return ""
  // Control characters out; the engine already sends safeText, this is a backstop.
  var s = x.replace(/[\u0000-\u001f\u007f]/g, " ")
  return s.length > max ? s.slice(0, max) : s
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }

/** Engine times are epoch ms; accept epoch seconds too (ux.md's examples). */
function expiresMs(v) {
  if (!num(v) || v <= 0) return 0
  return v < 1e12 ? v * 1000 : v
}

function secondsLeft(expMs, nowMs) {
  if (!expMs) return 0
  return Math.max(0, Math.ceil((expMs - nowMs) / 1000))
}

function normalizeCard(c) {
  if (!isObj(c)) return null
  if (c.kind === "confirm") {
    // A confirm without a well-formed id and nonce cannot be answered: show nothing.
    if (typeof c.id !== "string" || !CONFIRM_ID_RE.test(c.id)) return null
    if (typeof c.nonce !== "string" || !NONCE_RE.test(c.nonce)) return null
    return { kind: "confirm", id: c.id, nonce: c.nonce, title: str(c.title, 120), detail: str(c.detail, 160),
             category: str(c.category, 40),
             confirmBy: CONFIRM_BY.indexOf(c.confirmBy) >= 0 ? c.confirmBy : "touch_only",
             expiresAt: expiresMs(c.expires_at) }
  }
  if (c.kind === "question") {
    if (typeof c.id !== "string" || !QUESTION_ID_RE.test(c.id)) return null
    var options = []
    if (Array.isArray(c.options)) {
      for (var i = 0; i < c.options.length && i < 12; i++) {
        var o = c.options[i]
        if (isObj(o) && typeof o.id === "string" && OPTION_ID_RE.test(o.id) && typeof o.text === "string")
          options.push({ id: o.id, text: str(o.text, 60) })
      }
    }
    return { kind: "question", id: c.id, title: str(c.title, 120), options: options, expiresAt: expiresMs(c.expires_at) }
  }
  if (c.kind === "paused")
    return { kind: "paused", by: str(c.by, 20), expiresAt: expiresMs(c.expires_at) }
  return null
}

/**
 * A `ui` event as the overlay uses it, or null when it is not one.
 * Unknown keys are dropped; bad sub-objects become null.
 */
function normalizeUi(m) {
  if (!isObj(m) || m.v !== V || m.type !== "ui") return null
  if (PHASES.indexOf(m.phase) < 0) return null
  if (!num(m.seq)) return null
  var u = emptyUi()
  u.seq = m.seq
  u.phase = m.phase
  u.run = typeof m.run === "string" && RUN_ID_RE.test(m.run) ? m.run : null
  u.mode = MODES.indexOf(m.mode) >= 0 ? m.mode : null
  if (isObj(m.step) && num(m.step.n)) u.step = { n: Math.max(0, Math.round(m.step.n)), say: str(m.step.say, 120) }
  if (isObj(m.cursor) && num(m.cursor.x) && num(m.cursor.y)) {
    u.cursor = { x: m.cursor.x, y: m.cursor.y, visible: m.cursor.visible !== false }
    // desktop route: monitor-local logical px on the named monitor
    if (typeof m.cursor.monitor === "string" && MONITOR_RE.test(m.cursor.monitor)) u.cursor.monitor = m.cursor.monitor
  }
  if (isObj(m.target) && num(m.target.x) && num(m.target.y) && num(m.target.w) && num(m.target.h))
    u.target = { x: m.target.x, y: m.target.y, w: Math.max(0, m.target.w), h: Math.max(0, m.target.h), label: str(m.target.label, 80) }
  u.card = normalizeCard(m.card)
  if (isObj(m.result) && typeof m.result.ok === "boolean") {
    u.result = { ok: m.result.ok, say: str(m.result.say, 160), code: str(m.result.code, 40) }
    // wave 3 §2.2: the answer to a question (up to 60 words); plain text, never markup
    var ans = str(m.result.answer, ANSWER_MAX_CHARS).trim()
    if (ans.length) u.result.answer = ans
    // ORB-HORIZON §4.3: which event ended the run, at which step; writes only if the engine counts them
    if (RESULT_OUTCOMES.indexOf(m.result.outcome) >= 0) u.result.outcome = m.result.outcome
    if (num(m.result.steps) && m.result.steps >= 0 && m.result.steps <= MAX_STEPS && Math.round(m.result.steps) === m.result.steps)
      u.result.steps = m.result.steps
    if (num(m.result.writes) && m.result.writes >= 0 && Math.round(m.result.writes) === m.result.writes)
      u.result.writes = m.result.writes
  }
  if (isObj(m.answered) && typeof m.answered.id === "string")
    u.answered = { id: m.answered.id, allow: m.answered.allow === true, by: ANSWER_BY.indexOf(m.answered.by) >= 0 ? m.answered.by : "" }
  u.actingAs = typeof m.actingAs === "string" && m.actingAs.length ? str(m.actingAs, 40) : null
  if (isObj(m.access) && ACCESS_MODES.indexOf(m.access.mode) >= 0) {
    u.access = { mode: m.access.mode, app: typeof m.access.app === "string" && m.access.app.length ? str(m.access.app, 40) : null }
    // wave 2: the preset's own name for the chip; only a short one, never cut (else today's words)
    var pl = typeof m.access.presetLabel === "string" ? str(m.access.presetLabel, 1000).trim() : ""
    if (pl.length && Array.from(pl).length <= PRESET_LABEL_MAX) u.access.presetLabel = pl
  }
  u.shot = m.shot === true
  u.catcher = m.catcher === false ? false : null
  // wave 2: replaying saved steps, step n of `of`
  if (isObj(m.replay) && num(m.replay.n) && num(m.replay.of) && m.replay.n >= 0 && m.replay.of >= 0)
    u.replay = { n: Math.round(m.replay.n), of: Math.round(m.replay.of) }
  // wave 3 §1.6: instructions typed or said while the run works, still waiting for its next step
  if (isObj(m.steer) && num(m.steer.pending))
    u.steer = { pending: clamp(Math.round(m.steer.pending), 0, STEER_MAX_PENDING) }
  // hub plan Phase 4 (contract C): an engine may also push its speech block on `ui`
  u.speech = normalizeSpeech(m.speech)
  return u
}

function parseLine(line) {
  if (typeof line !== "string" || !line.length || line.length > MAX_LINE) return null
  try { return JSON.parse(line) } catch (e) { return null }
}

/**
 * Sort one decoded message:
 *   {kind:"reply", id, ok, result, error}  a reply to one of our requests
 *   {kind:"ui", ui}                         a newer snapshot (stale seq dropped)
 *   {kind:"press", run, x, y}
 *   {kind:"ignore"}
 */
function classify(msg, lastSeq) {
  if (!isObj(msg) || msg.v !== V) return { kind: "ignore" }
  if (typeof msg.ok === "boolean")
    return { kind: "reply", id: msg.id, ok: msg.ok, result: isObj(msg.result) ? msg.result : {},
             error: isObj(msg.error) ? { code: str(msg.error.code, 40), message: str(msg.error.message, 200) } : null }
  if (msg.type === "ui") {
    var u = normalizeUi(msg)
    if (!u) return { kind: "ignore" }
    if (num(lastSeq) && u.seq <= lastSeq) return { kind: "ignore" }
    return { kind: "ui", ui: u }
  }
  if (msg.type === "press" && num(msg.x) && num(msg.y)) {
    var p = { kind: "press", run: typeof msg.run === "string" ? msg.run : null, x: msg.x, y: msg.y }
    // desktop route: the monitor the press is on (its overlay draws it)
    if (typeof msg.monitor === "string" && MONITOR_RE.test(msg.monitor)) p.monitor = msg.monitor
    return p
  }
  return { kind: "ignore" }
}

// ------------------------------------------------------------- requests

function encode(obj) { return JSON.stringify(obj) + "\n" }

function hello(glideMs, w, h, reserved, reducedMotion) {
  return { glide_ms: glideMs, screen: { w: Math.round(w), h: Math.round(h) }, reserved: reserved || [],
           reduced_motion: reducedMotion === true }
}

function subscribe(helloObj) {
  return { v: V, op: "subscribe", id: "sub", run: "*", ui: true, hello: helloObj }
}

/** Only a confirm card the engine sent (with its nonce) can be answered. */
function answerConfirm(run, card, allow) {
  if (!run || !card || card.kind !== "confirm" || !card.nonce) return null
  return { v: V, op: "answer", run: run, confirm: card.id, nonce: card.nonce, allow: allow === true }
}

function answerQuestion(run, card, optionId) {
  if (!run || !card || card.kind !== "question") return null
  var ok = false
  for (var i = 0; i < card.options.length; i++) if (card.options[i].id === optionId) ok = true
  if (!ok) return null
  return { v: V, op: "answer", run: run, question: card.id, option: optionId }
}

function stop(run, takeover) {
  if (!run) return null
  var o = { v: V, op: "stop", run: run }
  if (takeover) o.reason = "takeover"
  return o
}

function pause(run) { return run ? { v: V, op: "pause", run: run } : null }
function resume(run) { return run ? { v: V, op: "resume", run: run } : null }
function reservedNotice(rects) { return { v: V, op: "ui", reserved: rects } }

// ------------------------------------------------------------- the Voice orb's areas (2026-12-28)
//
// Patched (voice-patch/orb), Maslow Voice's orb layer is full-screen and mostly see-through, so
// Hands' press check refused every press under it. The orb puts on the bridge (orbAreas) the
// rects it draws and takes input in; Service.qml passes them to the engine as `ui {voice}`, on a
// desktop only, only while fresh, repeated every VOICE_AREAS_REPEAT_MS. null means unknown: the
// engine keeps the whole layer covering. The engine's numbers (lib/protocol.mjs; overlay-protocol test):
var MAX_VOICE_RECTS = 16
var VOICE_AREAS_MAX_AGE_MS = 2500
/** Repeat the same areas this often, so the engine's copy stays fresh. */
var VOICE_AREAS_REPEAT_MS = 1000
/** An orb report older than this is not passed on (the orb reports every 250 ms while a run is on). */
var VOICE_AREAS_STALE_MS = 1000

/** The orb's areas as the engine takes them ({monitor, w, h, rects}, rounded), or null. */
function cleanVoiceAreas(a) {
  if (!isObj(a) || typeof a.monitor !== "string" || !MONITOR_RE.test(a.monitor)) return null
  if (!num(a.w) || !num(a.h) || a.w < 1 || a.h < 1 || a.w > 10000 || a.h > 10000) return null
  if (!Array.isArray(a.rects) || a.rects.length > MAX_VOICE_RECTS) return null
  var rs = []
  for (var i = 0; i < a.rects.length; i++) {
    var r = a.rects[i]
    if (!isObj(r) || !num(r.x) || !num(r.y) || !num(r.w) || !num(r.h)) return null
    if (r.w < 0 || r.h < 0 || Math.abs(r.x) > 10000 || Math.abs(r.y) > 10000 || r.w > 10000 || r.h > 10000) return null
    rs.push({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) })
  }
  return { monitor: a.monitor, w: Math.round(a.w), h: Math.round(a.h), rects: rs }
}
function voiceNotice(areas) { return { v: V, op: "ui", voice: areas ? areas : null } }

// ------------------------------------------------------------- hold-to-talk (hub plan §4 Phase 4)
//
// The overlay's mic button sends {op:"listen", action} on its own ui connection; the engine
// records, transcribes and starts or steers the run (by:"voice", stamped by the engine). The
// overlay never stamps `by` and never sends text: it only says start, stop or cancel.

/** A listen request, or null for anything but start, stop or cancel. */
function listen(action) {
  return LISTEN_ACTIONS.indexOf(action) >= 0 ? { v: V, op: "listen", action: action } : null
}

/**
 * The engine's speech block (status.speech, or `ui.speech`) as the overlay uses it, or null.
 * Hands Live adds `live` (only while it is available on this computer: absent = hold-to-talk only)
 * and `pending_confirm` {summary, expires_at} (plain text, a spoken yes would do it).
 */
function normalizeSpeech(s) {
  if (!isObj(s)) return null
  var heard = typeof s.heard === "string" ? str(s.heard, HEARD_MAX_CHARS).trim() : ""
  var out = { enabled: s.enabled === true,
              state: SPEECH_STATES.indexOf(s.state) >= 0 ? s.state : "idle",
              heard: heard.length ? heard : null,
              error: typeof s.error === "string" && SPEECH_ERROR_RE.test(s.error) ? s.error : null }
  if (s.live !== undefined) out.live = LIVE_STATES.indexOf(s.live) >= 0 ? s.live : "off"
  var pc = s.pending_confirm
  if (isObj(pc) && typeof pc.summary === "string" && num(pc.expires_at)) {
    var sum = str(pc.summary, CONFIRM_SUMMARY_MAX).trim()
    if (sum.length) out.pending_confirm = { summary: sum, expires_at: pc.expires_at }
  }
  return out
}

// ------------------------------------------------------------- Hands Live (WIRING.md 6)
//
// With Hands Live available (status.speech.live present), the mic and the orb take taps: a tap
// starts the session, pauses it or resumes it; a double tap ends it, or stops the running task
// (the engine decides: with a task running it stops the task and stays live). A hold is
// push-to-talk only while the session is off. The overlay never says a run is working because the
// voice said so: the bar follows `ui` (the engine's run) as before.

/** A live request, or null for anything but start, pause, resume or end. */
function live(action) {
  return LIVE_ACTIONS.indexOf(action) >= 0 ? { v: V, op: "live", action: action } : null
}

/** status.speech.live, or '' when the engine has no Hands Live here (then: hold-to-talk only). */
function liveState(speech) {
  return isObj(speech) && LIVE_STATES.indexOf(speech.live) >= 0 ? speech.live : ""
}

/** The session holds the mic (connecting, live, paused or rotating). */
function liveOn(state) { return LIVE_ON_STATES.indexOf(state) >= 0 }

/** What one tap asks for: start when off, pause when live, resume when paused ('' = nothing). */
function liveTapAction(state) {
  if (state === "off" || state === "fallback") return "start"
  if (state === "live" || state === "rotating") return "pause"
  if (state === "paused") return "resume"
  return ""
}

/**
 * What a double tap sends: `live end` while the session is on (the engine stops a running task
 * and stays live, or ends the session), else a stop of the running task, else null.
 */
function liveDoubleTap(state, ui) {
  if (liveOn(state)) return live("end")
  if (isObj(ui) && runOn(ui)) return stop(ui.run, false)
  return null
}

/**
 * A hold is push-to-talk while Hands Live is off, fell back or is not here (plain push-to-talk),
 * and while the session is talking (live, rotating): then `listen` feeds the session (engine
 * live.push), which is how `speech.live.turn: "push"` gets audio (voice-wire review #3). Paused or
 * still connecting, a long press does nothing.
 */
function holdTalks(state) { return state === "" || state === "off" || state === "fallback" || state === "live" || state === "rotating" }

/** The line beside the mic for the live session ('' = none). */
function liveLine(speech) {
  var st = liveState(speech)
  if (st === "connecting") return "Connecting…"
  if (st === "live") return "Listening. Tap to pause, double tap to stop"
  if (st === "rotating") return "Listening…"
  if (st === "paused") return "Paused. Tap to talk"
  if (st === "fallback") return isObj(speech) && speech.error === "live_unavailable"
    ? "Live voice is not available. Hold to talk" : ""
  return ""
}

/** The mic's line: the live session's while it is on (or fell back), else hold-to-talk's. */
function micLineLive(speech, held, localError, fresh) {
  var st = liveState(speech)
  if (localError && st !== "") return speechErrorWords(localError)
  if (liveOn(st) || (st === "fallback" && fresh)) return liveLine(speech)
  return micLine(speech, held, localError, fresh)
}

/**
 * The confirmation card (review 4 #2): {summary, secondsLeft} while a spoken start or change waits
 * for the user's yes, null once it expired (`nowMs` on the engine's clock) or when there is none.
 * The summary may hold page text: show it as plain text only, never as markup or a link.
 */
function confirmCard(speech, nowMs) {
  if (!isObj(speech) || !isObj(speech.pending_confirm)) return null
  var pc = speech.pending_confirm
  if (!num(nowMs) || !num(pc.expires_at) || pc.expires_at <= nowMs) return null
  return { summary: pc.summary, secondsLeft: Math.max(0, Math.ceil((pc.expires_at - nowMs) / 1000)) }
}

/**
 * status.json text → {profile, speech}, or null when it is not readable JSON. `profile` is
 * status.access.profile ("desktop" | "kiosk"), '' when the engine does not say.
 */
function statusFrom(text) {
  if (typeof text !== "string" || !text.length || text.length > MAX_LINE) return null
  var o
  try { o = JSON.parse(text) } catch (e) { return null }
  if (!isObj(o)) return null
  var p = isObj(o.access) && (o.access.profile === "desktop" || o.access.profile === "kiosk") ? o.access.profile : ""
  return { profile: p, speech: normalizeSpeech(o.speech) }
}

/**
 * The mic shows only on the desktop profile, with the Omarchy kiosk flag known to be absent
 * (`kioskFlag` false; unknown counts as set) and speech turned on. A kiosk never shows it.
 */
function micAllowed(profile, kioskFlag, speech) {
  return profile === "desktop" && kioskFlag === false && isObj(speech) && speech.enabled === true
}

/**
 * Panel safety rule 4: workspace 1 (the kiosk app) hides the bar. On the desktop profile, with the
 * kiosk flag known to be absent, workspace 1 is an ordinary workspace and hides nothing.
 */
function workspaceHides(workspace, profile, kioskFlag) {
  return workspace === 1 && !(profile === "desktop" && kioskFlag === false)
}

/** A finger at (x, y) on a w x h button still holds it (up to `slop` px outside). */
function micInside(x, y, w, h, slop) {
  var s = num(slop) ? slop : MIC_SLOP
  return num(x) && num(y) && x >= -s && y >= -s && x <= w + s && y <= h + s
}

/** Where the mic goes: at the bar's left edge, MIC_GAP below its bottom edge, on the screen. */
function micPlace(barRect, barH, w, h) {
  var x = isObj(barRect) && num(barRect.x) ? barRect.x : 16
  var y = (isObj(barRect) && num(barRect.y) ? barRect.y : barBottom(h) - barH) + barH + MIC_GAP
  return { x: Math.round(clamp(x, 16, Math.max(16, w - 16 - MIC_SIZE))),
           y: Math.round(clamp(y, 16, Math.max(16, h - 16 - MIC_SIZE))) }
}

/**
 * Where Hands Live's confirmation card goes (voice-wire review #7): never over the bar and its
 * Stop. Below the mic when it fits, else above the bar, else above the mic as before. `mic` is
 * micPlace's {x, y}; the card is cardW x cardH; 16 px from every screen edge.
 */
function confirmPlace(mic, barRect, barH, cardW, cardH, w, h) {
  var mx = isObj(mic) && num(mic.x) ? mic.x : 16
  var my = isObj(mic) && num(mic.y) ? mic.y : 16
  var x = Math.round(clamp(mx, 16, Math.max(16, w - cardW - 16)))
  var below = my + MIC_SIZE + 12
  if (below + cardH <= h - 16) return { x: x, y: below }
  var barY = isObj(barRect) && num(barRect.y) ? barRect.y : my
  if (barY - 12 - cardH >= 16) return { x: x, y: barY - 12 - cardH }
  return { x: x, y: Math.max(16, my - cardH - 12) }
}

/** Short words for a speech error code. Desktop words only: nothing about kiosk corners or menus. */
function speechErrorWords(code) {
  var c = typeof code === "string" ? code.toLowerCase() : ""
  if (c === "no_key") return "Connect OpenRouter in Hub to talk to Hands"
  if (c === "no_mic") return "No microphone found"
  if (c === "stt_failed") return "Could not make out the words. Try again"
  if (c === "too_short") return "Hold the mic while you talk"
  if (c === "live_unavailable") return "Live voice is not available. Hold to talk"
  if (c === "not_allowed") return "Live voice is off on this computer"
  return "Could not listen. Try again"
}

/**
 * The line beside the mic ('' = none). `held`: the button is down right now. `localError`: the
 * engine refused our listen request (its code). `fresh`: the speech state or heard text changed
 * less than MIC_LINE_HOLD_MS ago, so "Heard: …" and an error still show.
 */
function micLine(speech, held, localError, fresh) {
  if (held) return "Listening…"
  if (localError) return speechErrorWords(localError)
  if (!isObj(speech)) return ""
  if (speech.state === "listening") return "Listening…"
  if (speech.state === "transcribing") return "Getting your words…"
  if (!fresh) return ""
  if (speech.state === "error") return speechErrorWords(speech.error || "")
  return speech.heard ? "Heard: " + speech.heard : ""
}

// ------------------------------------------------------------- the orb bridge (ORB-HORIZON §4)

/**
 * Typed text as the bridge takes it: trimmed, control characters out, never cut.
 * {ok:true, text} or {ok:false, code: EMPTY | TOO_LONG}.
 */
function typedText(text, max) {
  var t = typeof text === "string" ? text.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : ""
  if (!t.length) return { ok: false, code: "EMPTY" }
  if (t.length > max) return { ok: false, code: "TOO_LONG" }
  return { ok: true, text: t }
}

/** A request typed on the orb: a Do start from the overlay's connection (surface orb). */
function typedStart(goal) {
  if (typeof goal !== "string" || !goal.length) return null
  return { v: V, op: "start", goal: goal, mode: "do", origin: { by: "typed", surface: "orb" } }
}

/** An instruction typed on the orb while a run is on. The engine checks who; `typed` is the only by. */
function steerTyped(run, text) {
  if (!run || typeof text !== "string" || !text.length) return null
  return { v: V, op: "steer", run: run, text: text, by: "typed" }
}

/** A run is on (the orb may pause, resume, stop or steer it). */
function runOn(ui) {
  return !!ui && !!ui.run && ["reaching", "working", "waiting", "paused"].indexOf(ui.phase) >= 0
}

/** Hands is acting on its own (reaching or working): a pause would be taken. */
function pausable(ui) {
  return !!ui && !!ui.run && (ui.phase === "reaching" || ui.phase === "working")
}

/** No run is on: a typed start may go. */
function startable(ui) {
  return !ui || ["idle", "done", "stopped"].indexOf(ui.phase) >= 0
}

/** The orb's claims, cleaned: only the four claimable kinds, each once. */
function cleanClaims(list) {
  var out = []
  if (!Array.isArray(list)) return out
  for (var i = 0; i < list.length; i++)
    if (ORB_CLAIMABLE.indexOf(list[i]) >= 0 && out.indexOf(list[i]) < 0) out.push(list[i])
  return out
}

/** How a finished run ended: ui.result.outcome, else (an older engine) ok → done, not ok → failed. */
function resultOutcome(ui) {
  if (!ui || !isObj(ui.result)) return ""
  if (RESULT_OUTCOMES.indexOf(ui.result.outcome) >= 0) return ui.result.outcome
  return ui.result.ok ? "done" : "failed"
}

/**
 * Which of the overlay's own cards the orb draws instead, right now ('' for none). `card` is the
 * card on show (shownCard). A confirm or a paused card is never the orb's, whatever it claims.
 */
function claimedKind(ui, card, claims) {
  var c = cleanClaims(claims)
  if (!c.length || !ui) return ""
  if (card) return card.kind === "question" && c.indexOf("question") >= 0 ? "question" : ""
  if ((ui.phase === "done" || ui.phase === "stopped") && isObj(ui.result)) {
    var o = resultOutcome(ui)
    var kind = o === "done" ? "result" : o
    return c.indexOf(kind) >= 0 ? kind : ""
  }
  return ""
}

/** The orb's centred stage area to keep clear, inside the screen, or null. */
function keepClearRect(r, w, h) {
  if (!isObj(r) || !num(r.x) || !num(r.y) || !num(r.w) || !num(r.h) || r.w <= 0 || r.h <= 0) return null
  var x = clamp(Math.round(r.x), 0, w), y = clamp(Math.round(r.y), 0, h)
  var x2 = clamp(Math.round(r.x + r.w), 0, w), y2 = clamp(Math.round(r.y + r.h), 0, h)
  if (x2 <= x || y2 <= y) return null
  return { x: x, y: y, w: x2 - x, h: y2 - y }
}

/**
 * Where the bar goes. Today's place (16 px in, bottom at barBottom) unless a patched orb is attached
 * on a desktop: then right-aligned to the docked orb, ORB_BAR_GAP above it, at most ORB_BAR_MAX_W
 * wide, kept on the screen. The bottom edge never moves as the bar grows into a card.
 */
function barPlace(w, h, barH, beside, orb) {
  if (!beside || !isObj(orb) || !num(orb.x) || !num(orb.y) || !num(orb.w))
    return { x: 16, y: barBottom(h) - barH, w: w - 32 }
  var bw = Math.min(ORB_BAR_MAX_W, w - 32)
  var x = clamp(orb.x + orb.w - bw, 16, Math.max(16, w - 16 - bw))
  var y = Math.max(16, orb.y - ORB_BAR_GAP - barH)
  return { x: Math.round(x), y: Math.round(y), w: bw }
}

// ------------------------------------------------------------- geometry

/** Glide duration for a distance (ux.md §5.1): clamp(200 + 0.35 d, 240, 480). */
function glideMs(d) { return Math.round(clamp(200 + 0.35 * d, 240, 480)) }

/** Reach out of the orb: never shorter than the 320 ms grow (pointer.md §6). */
function reachMs(d) { return Math.max(320, glideMs(d)) }

function dist(ax, ay, bx, by) { return Math.sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by)) }

/** Orb size from the orb patch (voice-patch/orb/OrbPrefs.js clampScale): 0.75..2.5 on 0.25 steps, else 1. */
function orbScale(x) {
  var n = typeof x === "string" && x.trim().length ? Number(x) : x
  if (!num(n)) return 1
  return clamp(Math.round(n / ORB_SCALE_STEP) * ORB_SCALE_STEP, ORB_SCALE_MIN, ORB_SCALE_MAX)
}

/** $XDG_STATE_HOME/maslow-hands/orb.json text → its scale, or null when the text is not readable. */
function orbScaleFrom(text) {
  if (typeof text !== "string" || !text.length || text.length > MAX_LINE) return null
  try {
    var o = JSON.parse(text)
    return isObj(o) ? orbScale(o.scale) : null
  } catch (e) {
    return null
  }
}

/** Maslow Voice's install directory; its manifest names the panel the shell loads. */
var VOICE_PLUGIN_DIR = "/usr/share/maslow/plugins/maslow.voice"
var ORB_PATCH_MARKER = "maslow-hands orb-patch"

/**
 * Voice's manifest.json text → the directory of the panel it loads ("0.1.5-47" for
 * "0.1.5-47/Panel.qml"), or null. One plain directory name only: no "..", no slashes.
 */
function voiceEntryDir(manifestText) {
  if (typeof manifestText !== "string" || !manifestText.length || manifestText.length > MAX_LINE) return null
  var o
  try { o = JSON.parse(manifestText) } catch (e) { return null }
  var panel = isObj(o) && isObj(o.entryPoints) ? o.entryPoints.panel : null
  if (typeof panel !== "string") return null
  var m = /^([A-Za-z0-9._-]{1,64})\/Panel\.qml$/.exec(panel)
  return m && m[1] !== "." && m[1] !== ".." ? m[1] : null
}

/** The OrbStage.qml beside Voice's panel is the orb patch's (voice-patch/orb): the orb is drawn at orb.json's size. */
function orbPatchMarked(text) {
  return typeof text === "string" && text.length <= MAX_LINE && text.indexOf(ORB_PATCH_MARKER) >= 0
}

/**
 * The orb button rect, copied from maslow.voice Panel.qml `orbPixel`
 * (button = held diameter + 16, margin 16, default bottom-right inset 20).
 * Wave 3: `scale` (default 1) is the orb size the orb patch draws at; the
 * rect carries the drawn diameter as `held`, so orbEdge starts from the
 * bigger orb's edge.
 */
function orbRect(settings, w, h, held, scale) {
  var hd = Math.round((held || ORB_HELD) * (scale === undefined ? 1 : orbScale(scale)))
  var d = hd + 16
  var p = isObj(settings) && isObj(settings.orb_position) ? settings.orb_position : null
  if (p && num(Number(p.x)) && num(Number(p.y))) {
    return { x: Math.round(ORB_MARGIN + clamp(Number(p.x), 0, 1) * Math.max(0, w - d - ORB_MARGIN * 2)),
             y: Math.round(ORB_MARGIN + clamp(Number(p.y), 0, 1) * Math.max(0, h - d - ORB_MARGIN * 2)),
             w: d, h: d, held: hd }
  }
  return { x: w - d - 20, y: h - d - 20, w: d, h: d, held: hd }
}

/** The orb hole in the input mask: the button grown by 8. */
function orbHole(orb) { return { x: orb.x - ORB_PAD, y: orb.y - ORB_PAD, w: orb.w + 2 * ORB_PAD, h: orb.h + 2 * ORB_PAD } }

/**
 * Point on the orb's body edge facing (tx, ty): C + r·û, r = 0.79 × held / 2.
 * The rect's own `held` (orbRect, wave 3 scale) wins over the argument.
 */
function orbEdge(orb, tx, ty, held) {
  var cx = orb.x + orb.w / 2
  var cy = orb.y + orb.h / 2
  var r = 0.79 * (num(orb.held) && orb.held > 0 ? orb.held : (held || ORB_HELD)) / 2
  var dx = tx - cx, dy = ty - cy
  var len = Math.sqrt(dx * dx + dy * dy)
  if (len < 0.001) { dx = -1; dy = 0; len = 1 }
  return { x: cx + r * dx / len, y: cy + r * dy / len }
}

/** Mirror the drop (tip up-right) when its hotspot is near the right edge. */
function mirrored(x, w) { return x > w - MIRROR_EDGE }

/** Guide ring: target grown by 6 each side, at least 56 × 56, centred. */
function ringRect(t) {
  var x = t.x - 6, y = t.y - 6, w = t.w + 12, h = t.h + 12
  if (w < 56) { x -= (56 - w) / 2; w = 56 }
  if (h < 56) { y -= (56 - h) / 2; h = 56 }
  return { x: x, y: y, w: w, h: h, radius: Math.min(12, t.h / 2 + 6) }
}

/**
 * Where the Guide pointer parks: tip 4 px outside the ring's lower-right
 * corner pointing in, or lower-left (mirrored) near the right edge.
 */
function guidePark(t, w, h) {
  var r = ringRect(t)
  var x = r.x + r.w + 4
  var m = mirrored(x, w)
  if (m) x = r.x - 4
  return { x: clamp(x, 6, w - 6), y: clamp(r.y + r.h + 4, 6, h - 6), mirrored: m }
}

/**
 * Guide label placement: above the ring when there is room below y 240,
 * otherwise below; centred and clamped to 16..w-16; flipped if it would
 * cover the orb hole. Below the ring it also keeps clear of the parked
 * pointer (lower-right corner, or lower-left when `parkMirrored`).
 */
function labelPlace(ring, lw, lh, w, h, hole, parkMirrored) {
  var x = clamp(ring.x + ring.w / 2 - lw / 2, 16, Math.max(16, w - 16 - lw))
  var above = ring.y - lh - 14
  var below = ring.y + ring.h + 14
  var up = above >= 240
  function hits(y) {
    return !!hole && x < hole.x + hole.w && x + lw > hole.x && y < hole.y + hole.h && y + lh > hole.y
  }
  if (up && hits(above) && !hits(below) && below + lh <= h) up = false
  else if (!up && hits(below) && !hits(above) && above >= 0) up = true
  if (!up) {
    // Below the ring the parked pointer sits at a lower corner: keep the
    // plate on the other side of it so the pointer never covers the words.
    var px = parkMirrored ? Math.max(x, ring.x) : Math.min(x, ring.x + ring.w - lw)
    x = clamp(px, 16, Math.max(16, w - 16 - lw))
  }
  return { x: x, y: up ? above : below, above: up }
}

/** Fixed reserved rects (maintenance corner and presenter corner), logical px. */
function cornerRects(w) {
  return [MAINTENANCE, { x: w - PRESENTER_W, y: PRESENTER_TOP, w: PRESENTER_W, h: PRESENTER_W }]
}

/**
 * Glass keyboard rect from its saved state (kiosk.keyboard Service.qml:
 * size index into [30,34,40,46], x/y share of the free space), grown by 8.
 */
function keyboardRect(state, w, h) {
  var sizes = [30, 34, 40, 46]
  var s = isObj(state) && num(state.size) && state.size >= 0 && state.size < sizes.length ? state.size : 1
  var fx = isObj(state) && num(state.x) ? clamp(state.x, 0, 1) : 0.5
  var fy = isObj(state) && num(state.y) ? clamp(state.y, 0, 1) : 0.42
  var u = sizes[s]
  var gap = Math.round(u * 0.14)
  var keyH = Math.round(u * 1.22)
  var kw = 10 * u + 9 * gap + 20
  var kh = 38 + 4 * keyH + 3 * gap + 15
  var x = Math.round(fx * Math.max(0, w - kw))
  var y = Math.round(fy * Math.max(0, h - kh))
  return { x: x - 8, y: y - 8, w: kw + 16, h: kh + 16 }
}

/** The bar's bottom edge: 672 on the 960-high panel (end of the reach band). */
function barBottom(h) { return Math.round(h * BAR_BOTTOM_SHARE) }

/** Reserved rects the engine scrolls targets away from (hello and `ui` notices). */
function reservedFor(w, h, orb) {
  var bottom = barBottom(h)
  return [{ x: 16, y: bottom - 264, w: Math.round(w - 32), h: 264 }, orbHole(orb)]
}

/** Do mode, working: the catcher takes the visitor's touch (for at most 120 s). */
function catcherWanted(ui) {
  // The desktop route turns it off (`catcher:false`): it would catch Hands' own injected clicks.
  return !!ui && ui.mode === "do" && ui.catcher !== false && (ui.phase === "working" || ui.phase === "reaching") && !ui.card
}

/** True when a point the engine names belongs on this overlay's screen (no monitor = this one). */
function onThisScreen(monitor, screenName) {
  return !monitor || !screenName || monitor === screenName
}

// ------------------------------------------------------------- screens (wave 2 §6)
//
// Each screen has its own click-through pointer layer (PointerLayer.qml). A
// screen here is {name, width, height, main}: logical px, and `main` marks the
// screen the main overlay window (bar, card, guide ring, orb) is on. Points the
// engine names with a `monitor` are monitor-local logical px on that monitor;
// no monitor means the main screen (the Chrome route), as in wave 1.

/** Count of an array or a QML list property (Quickshell.screens is not always a JS Array). */
function listLength(list) {
  return list && typeof list === "object" && num(list.length) ? list.length : 0
}

/**
 * Normalize a screen list (Quickshell.screens or plain objects) to
 * [{name, width, height, main}], with exactly one main: the one named
 * `mainName`, else the first. Entries without a usable name are dropped.
 */
function screensFrom(list, mainName) {
  var out = []
  var seen = {}
  var n = listLength(list)
  for (var i = 0; i < n; i++) {
    var s = list[i]
    if (!s || typeof s.name !== "string" || !MONITOR_RE.test(s.name) || seen[s.name]) continue
    seen[s.name] = true
    out.push({ name: s.name, width: num(s.width) && s.width > 0 ? s.width : 0,
               height: num(s.height) && s.height > 0 ? s.height : 0, main: false })
  }
  var m = -1
  for (var j = 0; j < out.length; j++) if (mainName && out[j].name === mainName) m = j
  if (out.length) out[m >= 0 ? m : 0].main = true
  return out
}

/** One screen of a screensFrom() list by name, or null. */
function screenNamed(screens, name) {
  var n = listLength(screens)
  for (var i = 0; i < n; i++) if (screens[i] && screens[i].name === name) return screens[i]
  return null
}

/** Is a point the engine names with `monitor` drawn on this screen? ('' = the main screen) */
function onScreen(monitor, screen) {
  if (!isObj(screen) || typeof screen.name !== "string" || !screen.name.length) return false
  return monitor ? monitor === screen.name : screen.main === true
}

/**
 * The name of the screen that draws a point on `monitor` ('' = the main
 * screen). '' when no screen has that name: an unknown monitor is drawn
 * nowhere rather than on the wrong screen. Without a main flag in the list,
 * the first screen is the main one.
 */
function screenFor(monitor, screens) {
  var n = listLength(screens)
  if (!n) return ""
  var hasMain = false
  for (var i = 0; i < n; i++) {
    if (onScreen(monitor, screens[i])) return screens[i].name
    if (screens[i] && screens[i].main === true) hasMain = true
  }
  if (!monitor && !hasMain && screens[0] && typeof screens[0].name === "string") return screens[0].name
  return ""
}

/** The screen the Drop belongs on for a snapshot ('' = none). Guide parks on the main screen. */
function pointerScreen(ui, screens) {
  if (!ui) return ""
  if (ui.mode === "guide") return ui.target ? screenFor("", screens) : ""
  if (!ui.cursor || !ui.cursor.visible) return ""
  return screenFor(ui.cursor.monitor || "", screens)
}

/**
 * Where the pointer should be on one screen, or null when it does not show
 * there. Screen-local logical px; mirrored against that screen's own width.
 * The Guide pointer parks by a target in the main screen's px (Chrome route),
 * so it shows on the main screen only.
 */
function pointerGoalOn(ui, screen) {
  if (!ui || ui.phase === "idle" || ui.phase === "done" || ui.phase === "stopped") return null
  if (ui.shot) return null
  if (!isObj(screen)) return null
  var w = num(screen.width) && screen.width > 0 ? screen.width : 0
  var h = num(screen.height) && screen.height > 0 ? screen.height : 0
  if (ui.mode === "guide") {
    if (!ui.target || screen.main !== true || !w || !h) return null
    var p = guidePark(ui.target, w, h)
    return { x: p.x, y: p.y, mirrored: p.mirrored, guide: true }
  }
  if (!ui.cursor || !ui.cursor.visible) return null
  if (!onScreen(ui.cursor.monitor || "", screen)) return null
  return { x: ui.cursor.x, y: ui.cursor.y, mirrored: w > 0 && mirrored(ui.cursor.x, w), guide: false }
}

function resultHoldMs(result) { return result && result.ok ? RESULT_OK_MS : RESULT_BAD_MS }

/** Where the pointer should be for a snapshot, or null when it should not show. */
function pointerGoal(ui, w, h, screenName) {
  if (!ui || ui.phase === "idle" || ui.phase === "done" || ui.phase === "stopped") return null
  // §1.4: hidden while the engine takes a screenshot, so the Drop is never in it
  if (ui.shot) return null
  if (ui.mode === "guide") {
    if (!ui.target) return null
    var p = guidePark(ui.target, w, h)
    return { x: p.x, y: p.y, mirrored: p.mirrored, guide: true }
  }
  if (!ui.cursor || !ui.cursor.visible) return null
  if (!onThisScreen(ui.cursor.monitor, screenName)) return null
  return { x: ui.cursor.x, y: ui.cursor.y, mirrored: mirrored(ui.cursor.x, w), guide: false }
}

/** Access chip words (§1.4): the preset's name when it has a short one (wave 2), else plain sentence case. */
function accessLabel(access) {
  if (!access) return ""
  var pl = typeof access.presetLabel === "string" ? access.presetLabel.trim() : ""
  if (pl.length && Array.from(pl).length <= PRESET_LABEL_MAX && !/[\u0000-\u001f\u007f]/.test(pl)) return pl
  if (access.mode === "browser") return "Browser only"
  if (access.mode === "presenter") return "Presenter"
  if (access.mode === "full_desktop") return "Whole desktop"
  return ""
}

/** The chip plus, while working, the app's name: "Whole desktop · Canva". */
function accessLine(ui) {
  var a = ui ? accessLabel(ui.access) : ""
  if (!a) return ""
  return ui.access.app && ui.phase !== "idle" ? a + " \u00b7 " + ui.access.app : a
}

/** The bar's saved-steps line (wave 2 §2.2): fixed words, never the procedure's own text. */
function replayLabel(ui) {
  return ui && isObj(ui.replay) ? REPLAY_LABEL : ""
}

/** Wave 3 §2.2: the run's answer for the bar and captions ('' when there is none). Plain text. */
function answerText(ui) {
  return ui && isObj(ui.result) && typeof ui.result.answer === "string" ? ui.result.answer : ""
}

/** Wave 3 §1.6: the bar's note while added instructions wait for the next step ('' when none). */
function steerLabel(ui) {
  var n = ui && isObj(ui.steer) && num(ui.steer.pending) ? ui.steer.pending : 0
  if (n <= 0) return ""
  return n === 1 ? "1 added instruction waiting" : n + " added instructions waiting"
}

/** Mode badge words: plain sentence case. */
function modeLabel(mode) {
  if (mode === "guide") return "Guide"
  if (mode === "do") return "Do"
  if (mode === "dry_run") return "Dry run"
  return ""
}

/**
 * The plugin ids this overlay answers to. It ships twice from one source: packaged as
 * `maslow.hands` (/usr/share/maslow/plugins/maslow.hands, maslow-os hands/ui) and as the kiosk
 * user plugin `kiosk.hands-overlay` (img-kiosk-nyc-config omarchy/plugins/kiosk.hands-overlay).
 */
var PLUGIN_IDS = ["maslow.hands", "kiosk.hands-overlay"]
/** The id when the directory name is neither: the kiosk one, so a kiosk behaves exactly as before. */
var DEFAULT_PLUGIN_ID = "kiosk.hands-overlay"

/**
 * This plugin's id from its own directory URL (Qt.resolvedUrl(".") in Service.qml): the last path
 * segment when it is one of PLUGIN_IDS, else DEFAULT_PLUGIN_ID. The shell loads a plugin from the
 * directory named after its id, packaged or user, so the directory is the id the shell knows.
 */
function pluginIdFor(dirUrl) {
  var path = String(dirUrl === undefined || dirUrl === null ? "" : dirUrl).replace(/[?#].*$/, "").replace(/\/+$/, "")
  var name = path.slice(path.lastIndexOf("/") + 1)
  return PLUGIN_IDS.indexOf(name) >= 0 ? name : DEFAULT_PLUGIN_ID
}

/** The disabled IpcRegistry entry a patched Voice orb finds the bridge under (OrbBridge.qml). */
function orbBridgeTarget(pluginId) {
  return (PLUGIN_IDS.indexOf(pluginId) >= 0 ? pluginId : DEFAULT_PLUGIN_ID) + "/orb-bridge"
}
