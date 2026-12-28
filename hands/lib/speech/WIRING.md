# Hands Live: the wiring

The realtime voice layer's core is in this folder (design: "Hands Live: design for the realtime
voice layer", sections 1, 3-7, 10, 12, 13). It was built on `hands-v2-voice` as new files only, and
**wired in on `hands-hub-v1` on 2026-12-26** (sections 1-7 and 9 below are done; 8, the PipeWire
drop-in, is documented and deliberately not installed). The sections stay as the record of the
contract; the marked code blocks are checked by `test/speech-live.test.mjs`. Where the wiring went:

- 1: `protocol.mjs` `LIVE_ACTIONS`, `LIVE_STATES`, `PENDING_CONFIRM_MAX`, op `live`;
  `server/status.mjs` keeps `speech.live` (only when sent) and `speech.pending_confirm`.
- 2: `settings.mjs` `LIVE_DEFAULTS` (now **enabled by default** on the desktop profile once speech is
  on, model `openai/gpt-realtime-2.1`, new key `screen: 'ask_brain' | 'off'`), `LIVE_LIMITS`,
  `liveOf`, `liveProblems`; live.mjs re-exports them, and `screen: 'off'` refuses `ask_brain`.
- 3: `server/runs.mjs` `LIVE_CONN` (live.mjs re-exports it), the live-words-check on both answer
  paths, `latestShot()`, `run.urls` (pages a run looked at, at most 50) and `lastRun.{tainted,
  erpTouched, urls}`.
- 4: `engine.mjs` (`createLive` with late-bound getters, `sensitiveScreenFrom`, `browserTabs`,
  `liveStores`, `confirmSpeak`, `case 'live'`, `speakEvent`, `listen` into `live.push`, `busy()`,
  `stop()`). `status.speech.live` is sent only while live is on in settings here or a session is
  still up, so an overlay without it stays hold-to-talk. An overlay that closes calls
  `live.overlayGone()`: a talking session pauses and its socket closes at once (the run goes on),
  one still opening ends. `live.active()` (the speakEvent skip) counts a pause only while its socket
  is open, so a paused-and-closed session leaves spoken results to push-to-talk. The engine calls
  `live.settingsChanged()` on status, reload and listen: with live off it clears a fallback and ends a
  paused session. `listen cancel` goes to `live.push('cancel')` too (voice-wire review, 2026-12-26).
- 5: `SPEECH_ERRORS` has `live_unavailable`; `tts.mjs` speaks `toWords(text)` (TTS and espeak-ng).
- 6: overlay `Protocol.js`, `MicButton.qml`, `Service.qml`, `OrbBridge.qml`; orb patch
  `OrbStage.qml`, `HandsBridgeClient.qml` (2026-12-27: the orb starts Hands Live on a desktop, no mic
  beside it). Not done: the packaged copy under `/usr/share/maslow/`
  (needs the package build). Hub (`kiosk/hands/hub/hands.py`, mirrored to maslow-hub) checks
  `speech.live` like `liveProblems` and sets `live`, `liveModel` and `liveScreen` (desktop only).
- 7: `~/.local/state/maslow-hands/live-spend.json` (the budget) and `live-estimate.json`.
- 9: `eval/arms/L.mjs` with `eval/voice/live-scenarios.json` (not run yet).

| File | What it is |
|---|---|
| `realtime.mjs` | OpenRouter realtime WebSocket: `openRealtime`, `sessionConfig`, `createCostMeter`, `isGemini`, `inputRate` |
| `duplex.mjs` | `startMic` (pw-record), `startSpeaker` (pw-cat, playback clock), `aecAvailable` (pw-dump) |
| `live.mjs` | `createLive` (the controller), `createDayStore`, `liveOf`, `liveSettings`, `LIVE_CONN`, `LIVE_STATES`, `LIVE_ACTIONS`, `LIVE_DEFAULTS`, `SCREEN_PRIVATE`, `CONFIRM_MS`, `CONFIRM_MAX`, `spokenYes`, `notSure`, `YES_PHRASES` |
| `notes.mjs` | `noteFor`, `statusLine`, `createNotes`, `asData`, `stripPrefix`, `KEPT_KINDS` |
| `guards.mjs` | `claimWithoutCall`, `numbersIn`, `numbersMismatch`, `extractNames`, `uncertainNames`, `needsReadback`, `spellName`, `staleStatus`, `afterFinish` |
| `describe.mjs` | `describe` (the `ask_brain` vision call) |
| `numwords.mjs` | `toWords`, `numbersOf`, `numberReadings`, `figuresOf` |
| `../../config/pipewire/60-maslow-aec.conf` | the echo-cancel drop-in; not installed |

Tests: `test/speech-{guards,numwords,notes,realtime,live}.test.mjs` and
`test/fixtures/fake-realtime.mjs` (a localhost WebSocket server). Run one file at a time.

## 1. `lib/protocol.mjs`

- Add `'live'` to `OPS` (next to `'listen'`, line ~250).
- `export const LIVE_ACTIONS = freeze(['start', 'pause', 'resume', 'end']);` and the request shape
  `live: (o) => ({ action: oneOf(o, 'action', LIVE_ACTIONS, { required: true }) })` next to `listen`.
- `export const LIVE_STATES = freeze(['off', 'connecting', 'live', 'paused', 'rotating', 'fallback']);`
  and a `live` field on `status.speech` (one of LIVE_STATES), plus an optional
  `pending_confirm: {summary: string, expires_at: number}` (the overlay card in 6).
- Add `'live_unavailable'` to `SPEECH_ERRORS` (that list is in `speech/index.mjs`; protocol only if
  it is mirrored there).
- Then make `live.mjs` import `LIVE_ACTIONS`/`LIVE_STATES` from protocol and drop its own copies
  (keep the export names so tests still pass).

## 2. `lib/settings.mjs`

- Move `LIVE_DEFAULTS`, `LIVE_LIMITS` and `liveOf` from `live.mjs` into `settings.mjs`, next to
  `speechOf`; re-export them from `live.mjs` or change its import.
- `speechProblems` (line ~164) rejects unknown keys, so `speech.live` is an error today. Add a
  `case 'live':` that checks: an object; `enabled`, `verbatimNames` booleans; `model` and
  `visionModel` model ids (`visionModel` with `validModelId`); `voice` string or null;
  `turn` in `vad|push`; `bargeIn` in `auto|off`; `vadSilenceMs` 200-2000; `maxSessionMin` 5-28;
  `idleMin` 1-4; `dailyBudgetUsd` 0-50; unknown keys an error.
- `liveSettings` (in live.mjs) already follows the kiosk flag through `speechSettings`.

## 3. `lib/server/runs.mjs`

- Export `LIVE_CONN` from here instead of live.mjs (or import it from `../speech/live.mjs`; there
  is no import cycle: live.mjs does not import runs.mjs). It must be the same object both use.
- Treat `conn === LIVE_CONN` like `LISTEN_CONN` (the person at the screen spoke, checked by the
  engine, no peer lookup) in:
  - `steer` (line ~399: `else if (conn === LISTEN_CONN || conn === LIVE_CONN) by = 'voice'`);
  - `answer` for a confirm (line ~356: skip `#requirePeer(conn, 'voice')` for LIVE_CONN; keep every
    other check: `confirmByVoice`, `VOICE_MAX`, `TOUCH_ONLY`, `ANSWER_STALE` on `heard_at`,
    same-turn and word count, `MEDIA_PLAYING`);
    For LIVE_CONN also refuse an answer with no transcript (review finding 8, re-review #4: live.mjs
    sends `utterance_words: null` when Hands' own speech-to-text of the turn gave nothing, instead
    of counting the voice's own `choice`). Today `null > VOICE_ANSWER_MAX_WORDS` is false, so null
    passes (probe E). The exact change, the same line in both places (live.mjs maps ANSWER_STALE to
    "ask again and wait for a short answer"; test `re-review #4` in speech-live runs this block):

<!-- live-words-check -->
```js
// runs.mjs answer(), confirm path: right after the existing line (runs.mjs:366)
//   if (req.utterance_words !== undefined && req.utterance_words > VOICE_ANSWER_MAX_WORDS) throw new HandsError('ANSWER_STALE', 'answer too long');
if (conn === LIVE_CONN && !(Number.isInteger(req.utterance_words) && req.utterance_words >= 1)) throw new HandsError('ANSWER_STALE', 'no transcript of the answer');

// runs.mjs answer(), question path: first line of the `if (req.question) {` branch (runs.mjs:340),
// before `return this.#answerQuestion(...)`; the question path has no word check today
if (conn === LIVE_CONN && !(Number.isInteger(req.utterance_words) && req.utterance_words >= 1)) throw new HandsError('ANSWER_STALE', 'no transcript of the answer');
```

    Only LIVE_CONN: other voice clients (the peer-checked voice path) keep today's rule, where a
    missing count is allowed. live.mjs calls `runs.answer` directly, not through protocol.mjs, so
    its `null` reaches runs as is (protocol.mjs:552 would refuse a null from a socket client, which
    is right for them and needs no change).
  - `answer` for a question (line ~341: the same peer-check skip, and the check above);
  - `resume` (line ~452: allow LIVE_CONN with `by:'voice'` without the peer check).
  `pause` and `stop` already let anyone in, and `#by(conn, req)` already gives `'voice'` for
  `req.by === 'voice'` (live.mjs always sends it).
- `start`: `presetAllowsStart({source:'voice'})` already applies; nothing to change.
- Add `latestShot()` (review finding 1: a `null` for a tainted run used to let live.mjs take a
  fresh desktop capture of the very screen the rule hides). The exact contract live.mjs codes against:
  ```js
  latestShot() {
    const run = this.run;                      // the current or last run, finished or not
    if (!run) return null;                     // no run at all: live may capture the desktop
    if (run.tainted || run.erpTouched) return { blocked: true };   // the answerShare rule
    const img = run.lastSnap?.wide?.image;     // {mime, data}, perceive/capture.mjs
    return img?.data ? { dataUrl: `data:${img.mime};base64,${img.data}` } : null;
  }
  ```
  `{blocked:true}` is returned while `this.run` is that run. `#finish` nulls `this.run` straight
  after the end event, so that alone lasts an instant: live.mjs also remembers the taint itself
  (re-review #1). `live.onRunEvent` must get every run event, including the end event, from
  `#event` while `this.run` is still the run (it is today: `#event` comes before `this.run = null`).
  From each event live reads `runs.run.tainted`, `runs.run.erpTouched`, `latestShot().blocked` and
  a done event's `answerShare === 'local'`; once any is true, `ask_brain` stays blocked after the
  run ends, until a new run's `accepted` event. A new live session does not clear it (final
  review C2, C3). This memory is only an extra block: what is open now decides, through
  `sensitiveScreen()` (4).
  So the getter in 4 must hand out the real run object (`get run() { return runs.run; }`), not a copy.
  live.mjs captures the desktop only when `runs.run` is null and nothing is remembered; a run with
  no pixels yet gets no description, and a throw from `latestShot` is treated as blocked.
- `heard_at` is compared with `c.emittedAt` from `this.clock`: pass the same clock to `createLive`.

## 4. `lib/engine.mjs`

- Create the controller next to `speech` (line ~1080):
  ```js
  const live = deps.live ?? createLive({
    settings: () => loadSettings().settings, runs: { get run() { return runs.run; }, get ui() { return runs.ui; },
      get uiConn() { return runs.uiConn; }, start: (c, r) => runs.start(c, r), steer: (c, r) => runs.steer(c, r),
      stop: (c, r) => runs.stop(c, r), pause: (c, r) => runs.pause(c, r), resume: (c, r) => runs.resume(c, r),
      answer: (c, r) => runs.answer(c, r), latestShot: () => runs.latestShot() },
    readKey: keyReader(PROVIDER_INFO.openrouter.keyAccount), env, clock: deps.clock, timers: deps.timers, log,
    budget: <the daily speech budget; see 7>, estimates: <createDayStore over a state file; see 7>,
    capture: <desktop capture, or null>, sensitiveScreen: <see below>, confirmSpeak: <see below>,
    onChange: (v) => status.update({ speech: { ...speech.view(), live: v.live, ...(v.error ? { error: v.error } : {}),
      ...(v.pending_confirm ? { pending_confirm: v.pending_confirm } : {}) } }),
    ...(deps.liveDeps ?? {}),
  });
  ```
  (`runs` is assigned after `speech`; the getters keep the late binding.)
- `sensitiveScreen: () => Promise<boolean|null>` (final review: screen privacy by present state,
  not memory). `ask_brain` describes the screen, the run's screenshot or a fresh capture, only
  when it resolves to exactly `false`. `true`, `null` (unknown), a throw, any other value or a
  missing dependency all refuse with `SCREEN_PRIVATE`: `{ok:false, error:'screen_private',
  say:"I can't look at the screen while the ERP is open."}`, which the voice says as is. It is
  asked again after a fresh desktop capture. The engine implements it from what is open now:

<!-- sensitive-screen -->
  ```js
  sensitiveScreen: async () => {
    const erp = erpOriginsFrom({ loadOdooConfig, apps });  // engine.mjs: config/odoo.json + apps.json erp:true
    if (!erp.known) return null;                           // no ERP origin known: cannot tell
    let clients, tabs;
    try {
      clients = await hyprctlClients();                    // the window list (desktop/hyprctl)
      tabs = await browserTabs();                          // the kiosk browser's open tabs (CDP /json/list, type 'page')
    } catch { return null; }                               // either unreadable: unknown
    if (!Array.isArray(clients) || !Array.isArray(tabs)) return null;
    const origin = (u) => { try { return new URL(u).origin; } catch { return null; } };
    if (tabs.some((t) => erp.origins.includes(origin(t.url)))) return true;       // any ERP tab, focused or not
    if (clients.some((c) => isErpTarget({ title: c.title, cls: c.class }, access, { erpHosts: erp.hosts }))) return true;
    const last = runs.run ?? runs.lastRun;                 // a run marked tainted or erpTouched...
    if (last && (last.tainted || last.erpTouched) && (!last.urls || tabs.some((t) => last.urls.has(t.url)))) return true; // ...still showing
    return false;
  }
  ```

  A tainted or ERP run still showing means a tab that run opened or used is still open (`run.urls`,
  a Set kept on the run). A run that does not record its tabs counts as still showing, so the
  check returns `true` until a new run replaces it. Cost: one `hyprctl -j clients` and one CDP `/json/list` per `ask_brain`, about
  20 ms. Nothing is cached: the answer is about the screen now.
- `confirmSpeak: ({text, words}) => Promise` (review 4 #2: the confirmation is spoken by Hands,
  not by the realtime voice, which page text can steer). When `start_task` or `steer` answers
  `needs_confirm`, live.mjs calls it with the prompt, `text` ("Just to check: should I start a new
  task: "<summary>"? Please say yes or no.") and `words` (the same with numbers written out by
  numwords `toWords`). It must speak `words` with the engine's own TTS and resolve once it was
  played, or reject when nothing was heard. While it plays, live drops mic frames and the voice's
  audio; when it resolves, live clears the input buffer, and only the next committed turn can
  confirm. A rejection drops the confirmation; a missing dependency means `confirm_unavailable`
  (nothing can be confirmed by voice). Do not use `speech.speak`: it follows `speakResults`, cuts
  at 60 words and never reports a failure. `text` is there for a caption; the card in 6 already
  shows the summary.

<!-- confirm-speak -->
  ```js
  confirmSpeak: async ({ words }) => {
    const sp = speechSettings(loadSettings().settings, { env });        // speech/index.mjs: ttsModel, voice
    let ok = false;
    try {
      const k = await openrouterKey();                                   // keyReader(PROVIDER_INFO.openrouter.keyAccount)()
      if (k?.state === 'ready' && k.key) {
        const wav = await synthesize({ text: words, model: sp.ttsModel, voice: sp.voice, key: k.key });  // tts.mjs
        ok = await playWav({ wav, env }).done;
      }
    } catch { ok = false; }
    if (!ok) ok = await espeak({ text: words, env }).done;               // the same fallback as speech.speak
    if (!ok) throw new Error('confirmation prompt not played');          // live drops the confirmation
  },
  ```

- `handle`: `case 'live':` overlay only, like `listen`:
  `if (!conn || conn !== runs.uiConn) throw new HandsError('NOT_OVERLAY', 'overlay only'); return live.action(req.action, conn);`
  An overlay that closes while live is on should `live.action('end', conn)` only when no run is
  active (or just pause); decide with the overlay owners.
- `speakEvent` (line ~1088): call `live.onRunEvent(msg)` for every event, and return before
  `speech.speak` while `live.active()` so nothing is spoken twice.
- `voiceDeliver`/`listen`: while `live.active()`, `listen start` calls `live.push('start')` and
  `listen stop` calls `live.push('stop')` instead of recording (both return false when live is not
  on: then the push-to-talk path runs as now).
- `busy()` (line ~1385): also true while `live.view().live` is `live` or `rotating`.
- `stop()` (line ~1410): `await live.shutdown()` before `runs.shutdown()`.

## 5. `lib/speech/index.mjs` and `tts.mjs`

- `SPEECH_ERRORS`: add `'live_unavailable'`.
- `view()` gains `live` from the controller (or the engine merges it, as in 4).
- `tts.mjs synthesize`: pass `toWords(text)` (numwords.mjs) as the input; the overlay caption
  keeps the digits.

## 6. Overlay

- `omarchy/plugins/kiosk.hands-overlay/Protocol.js`: `live(action)` -> `{v:1, op:'live', action}`.
- `MicButton.qml`: tap sends `live('start')` when off, `live('pause')` when live, `live('resume')`
  when paused; double tap sends `live('end')` (live.mjs stops a running task, in any session state
  including connecting, and stays on, or ends the session with none). A press held
  `LIVE_HOLD_MS` is never a tap: push-to-talk (`listen`) while the session is off or talking
  (`Protocol.holdTalks`: live and rotating too, so `turn: "push"` gets audio), else nothing. A press
  during the first tap's wait ends it (the second tap, or a hold that drops the first).
- `voice-patch/orb/OrbStage.qml` (`takeTap`, `takeDoubleTap`; owner: tap = talk or pause, double
  tap = stop): a session up (connecting, live, rotating, paused) takes the tap (pause, resume,
  nothing while connecting) and the double tap (`end`); with no session a running task's tap pauses
  or resumes it and its double tap stops it, as before.
- **The orb starts Hands Live (owner, 2026-12-27: the orb is the voice, never the mic).** With no
  session and no run, a tap on the orb sends `live('start')` through the bridge when Hands Live is
  here (`off` or `fallback`), voice.json says `desktop` and Voice's own conversation is not open;
  the tap then never reaches Voice's `startFromOrb`, so no Gemini Live session opens (Voice yields
  the mic). A double tap while that start is on its way sends `end`. `OrbBridge.live('start')` is
  taken only from an attached orb on a desktop (status.json profile `desktop`, the Omarchy kiosk
  flag known absent, voice.json `desktop`); anywhere else it is refused at once (`ORB_NO_START`) and
  the tap is Voice's own, as is every tap while the bridge is away. A refusal from the engine (no
  voice key) stays with Hands (`OrbStage.liveError`, for an "Add key" line), never a fall back to
  Gemini. The orb's face follows the session (thinking, listening, paused).
- `Service.qml`: while a patched orb that starts Hands Live is attached (`orbBridge.orbAttached` and
  `orbBridge.orbStartsLive`, set by the new `HandsBridgeClient`) the mic never shows (`micShown`
  false); the confirmation card below still shows (`speechShown`) and maps the window. An orb patched
  before that attaches without `orbStartsLive`; its tap is Voice's, so the mic stays.
- `Service.qml`: reflect `status.speech.live`; show "working" only on the run's `accepted`, never
  because the voice said so.
- Confirmation card (review 4 #2; placed by `Protocol.confirmPlace`, never over the bar): while `status.speech.pending_confirm` is set, show a card with
  its `summary` as plain text (it may hold page text: never as markup or a link) and "Say yes or
  no", gone at `expires_at` (engine clock ms; live also drops it then and sends a new status). It
  shows what the spoken yes would do; it has no buttons, because the yes is the user's speech
  (a tap path would need its own check in runs.mjs).
- Mirror the change in the packaged copy `/usr/share/maslow/plugins/maslow.hands/0.1.0/maslow.hands`.

## 7. Budget

`createLive` requires `budget: {spent():number, charge(usd, meta)}` for today's realtime spend (USD)
and throws without it (review finding 10: the old default `spent: () => 0` meant unlimited spend
when the wiring forgot it). Nothing keeps one yet: add a small per-day counter under the Hands
state dir (reset at local midnight), charged by live.mjs from `openrouter.session.cost`.

It also requires `estimates: {get():number, add(usd)}` (re-review #2), the day's estimated spend
not yet confirmed by a cost event. Use `createDayStore({load, save, clock})` from live.mjs over a
JSON file next to the budget's, e.g. `<state>/live-estimate.json` holding `{day, usd}`
(`load: () => JSON.parse(readFileSync(f))`, `save: (v) => writeFileSync(f, JSON.stringify(v))`,
mode 0600; the store resets itself at local midnight and survives a failed load or save).

- Estimating runs only while a socket is open and the session is `live` or `rotating`: never while
  paused (the budget timer is cleared on pause and restarted on resume) or with the socket closed.
- The rate is `LIVE_EST_USD_PER_MIN` $0.08/min for GPT realtime and `LIVE_EST_USD_PER_MIN_GEMINI`
  $0.05/min for Gemini (`estimateUsdPerMin` overrides both). From the voice eval: a 1-2 minute
  conversation cost $0.06-0.08 on GPT realtime and $0.03-0.05 on Gemini; the top of each range is
  taken as one minute, so the estimate errs high.
- The estimate is added to `estimates` every 30 s (and at pause, close, end, rotation) and kept per
  socket; that socket's next cost event takes its share back out, since it reports the real cost.
- The day's spend is `budget.spent() + estimates.get()`. Live refuses to open with less than $0.50
  of it left and falls back when it reaches the budget, so with no cost events at all the sessions
  of one day together stop at the budget (about 25 minutes of GPT realtime on $2).
- Each socket has its own cost meter, and a rotated-out socket stays open 3 s for its last cost event.

## 8. Echo cancellation (PipeWire)

- Install on a desktop, with no run active (the restart cuts every app's audio for a moment):
  `install -Dm644 kiosk/hands/config/pipewire/60-maslow-aec.conf ~/.config/pipewire/pipewire.conf.d/60-maslow-aec.conf`
  then `systemctl --user restart pipewire pipewire-pulse wireplumber`. Revert: delete the file, same restart.
- `.gitignore` is a whitelist: add `!/pipewire/` and `!/pipewire/pipewire.conf.d/` (or the one file)
  so the installed drop-in is tracked, and list it in `kiosk/machine-local.list` if PA should not take it.
- Without the node, `aecAvailable()` is false and live runs half duplex (no barge-in); nothing breaks.
- Check `pw-dump | grep maslow.aec.source` after install; the key in the drop-in is
  `library.name = aec/libspa-aec-webrtc` (the design's "aec.method = webrtc").

## 9. Docs and integration

- `docs/05-status.md` and `docs/15-changes-from-stock.md`: add Hands Live once wired.
- `eval/arms/L.mjs` (design §13, integration): drive the product `createLive` with
  `eval/voice/scenarios.json` PCM through a fake `mic`, reuse V.mjs grading; scenarios
  v3-change-of-mind, the t12 summary name (read-back), the budget total (numbers), a forced
  "said but not called" run (claim guard), status after the brain finished.

## Behaviour notes for whoever wires it

- Turn detection is server VAD with `create_response:false`: Hands sends `response.create` itself
  after `input_audio_buffer.committed`, after the fresh-status check. Gemini models get none on
  commit, only a kick after 2.5 s without `response.created` (1.5 s after a tool result).
- A `response.create` while one is pending or active is held and sent at `response.done`; rotation
  waits for the voice to finish and for tools still running (a `start_task` waiting up to 6 s for
  speech-to-text), at most 15 s in all, then goes anyway (re-review #6). A rotation left waiting
  is dropped on pause, end and fallback (final review R): resume reschedules it from the socket's
  age, and a new socket starts its own clock.
- Notes use client item ids `hands_note_N` and delete the previous status note once the new one
  was sent; answer, question, card and blocked notes (`KEPT_KINDS`) are never deleted, nor are
  guard notes (`hands_fix_N`). If a server rejects deletes, live stops sending them.
- Page text (a step's say, card text, options, the shared answer, ask_brain answers) reaches the
  voice only as quoted data with any "[Hands update]" look-alike removed (any case, fullwidth,
  Cyrillic or Greek letters, dashes or underscores, and "[Hands status]"/"Hands note"), and never enters the
  rotation summary.
- Authority is per response (re-review #3). Each response belongs to a reply chain: a committed
  user turn and the follow-ups after its tools (`user`), a note that asked for a reply (`note`),
  or nothing (a reply the server made by itself, e.g. Gemini answering a silent note). A user turn
  committed before a response is created owns that response. The chain ends with a reply that
  called no tool and asked for nothing more. `start_task`, `steer` and `answer` are refused
  (`not_from_user`) outside a live user chain.
- Gemini may send no `response.created` (final review H). A tool call with no known response then
  belongs to the user's turn only inside that turn's response window: from the commit until the
  first `response.done`. A `response.done` with no `response.created` before it closes the window
  (and any requested chain), so a later reply Gemini makes by itself has no chain and no authority.
  The Gemini kick (2.5 s after a commit, 1.5 s after a tool result) is skipped once a
  `response.created` or a `response.done` came after it was set.
- Authority by confirmation (final review; replaces the old `fromUserWords` word match). A reply
  chain becomes a **data chain** as soon as page text enters it: a note with page text sent while
  the chain is open (a step, a card, a question, a blocked or done note: anything `asData` quoted),
  the fresh status sent at the commit of its turn, a `status` added to one of its tool results, an
  `ask_brain` or `status` result, or a note's reply merged into its next response. The turn right
  after Hands asked for a confirmation is a data chain too.
  - The mark is also kept for the whole **conversation** (review 4 #1): the voice keeps page text in
    its context after the chain it came in ends, so once any of the above happened (or a note with
    page text arrived while no chain was open), every later user chain starts as a data chain. A new
    socket that carries a summary or status over (rotation, reconnect, resume after the pause
    close) keeps the mark, and sets it when the status or summary it carries has page text in it.
    Only a fresh session with nothing carried over (`start` with an empty history) clears it.
  - In a data chain `start_task` and `steer` never run. They return
    `{ok:false, needs_confirm:true, hands_asks:true, note}` and the voice is told to say nothing and
    wait; no follow-up reply is asked for. Hands itself speaks the prompt through `confirmSpeak` (4),
    `Just to check: should I start a new task: "<goal>"? Please say yes or no.` (`tell Hands:
    "<change>"` for a steer, or for a start_task while a run is active), after the name read-back if
    one is needed, and `view().pending_confirm` `{summary, expires_at}` puts it on the overlay card
    (6). At most `CONFIRM_MAX` (240) characters are read out, and that text is all that would be
    done. Without `confirmSpeak` the result is `confirm_unavailable` and nothing can be confirmed.
  - Only the user's turn committed right after Hands finished speaking the prompt, within
    `CONFIRM_MS` (30 s of the prompt's end), can confirm it: the voice calls the same tool again with
    the same words (case and punctuation aside) and Hands' own speech-to-text of that turn is a
    strict yes (`spokenYes`, review 5 P2: one or two phrases of the closed list `YES_PHRASES` --
    yes, yeah, yep, yup, sure, okay, ok, do it, go ahead, confirm, correct, that's right, yes please,
    please do -- with nothing else but filler (um, uh, er...) and punctuation, and no question mark;
    "okay maybe later", "yeah nah", "yes but my boss", "okay thanks" or "right" are no yes).
    Then the stored action runs, the one that was read out, not the new arguments, and only if the
    task is still the same (the same run for a steer, still no run for a start). A no gives
    `declined` and drops it; no transcript or no clear yes gives `no_yes_heard` and the confirmation
    stays pending (and on the card) until it expires; different words, a later turn or more than
    30 s give a new prompt. The confirmation is used once, and dropped on pause, end, a double-tap
    stop, a new socket, expiry or a failed `confirmSpeak`. A prompt that never finishes playing is
    dropped after 30 s.
  - While a confirmation is pending the voice cannot ask a question of its own that the user's yes
    would answer (review 5 P1): a note that asks for a reply (a done or question note of a
    touch-started run...) is still sent, but its reply is held until the confirmation is used,
    refused or expires (a pause, end or new socket drops it, since the status goes in again then);
    the voice's audio is not played; and any reply the voice starts, or audio it sends, that is not
    the answering turn's (the user's turn right after the prompt) drops the confirmation, so a yes
    after it only gets a fresh prompt from Hands.
  - `answer` in a data chain needs the user's own word from speech-to-text: for a card, `spokenYes`
    of the transcript must equal the voice's choice (the same strict yes; a no needs a transcript
    that starts with one); for a question, the transcript must name an option (`pickOption`), with
    no negation or question in it (`notSure`), and it must be the voice's, if the voice named one.
    Free text is refused. Otherwise `not_user_answer`, and the voice asks the user.
  - So once a run has shown step text, or the screen was described, a spoken start or change is
    confirmed for the rest of the conversation: the conversation-level mark does this, not the
    status sent at the commit (that goes only when the UI changed since the last note, so it cannot
    be relied on: review 4 X1r). Before any page text, the voice's call runs directly, as before.
  Speech-to-text runs on demand from the turn's audio even with `verbatimNames` off.
- Every tool call re-checks the session (epoch, socket, barge-in, response id) after each await and
  before any `runs.*` call, and once more when it returns: a late `ask_brain` or `status` result
  says interrupted, and no follow-up reply is asked for (re-review #6). `answer` waits for Hands' own speech-to-text of the turn and sends its
  word count, or `utterance_words: null` (see 3).
- The claim guard skips a turn in which any tool was called.
- Numbers (re-review #5): there are no spoken corrections. A done note with a shared answer lists
  every figure in it as digits and as words (numwords.mjs `figuresOf`, at most 8:
  `"$1,078.97" is said "one thousand seventy-eight dollars and ninety-seven cents"`) and tells the
  voice to read those words out exactly, without rounding, adding up or working anything out. The
  numbers guard then only records a likely misread in the reply to that note: a `live numbers
  misread` log line with `{count}` (never the numbers or the answer) and `numbers_misread` (a count
  for the session) in the controller's view, for later review. The engine may pass it on in
  `status.speech` for the eval (`eval/arms/L.mjs`) or leave it out of the overlay.
- Barge-in without response ids (Gemini) cancels and drops the cut reply's audio locally.
- Rotation is scheduled from the socket's open time (a resume keeps it); a reconnect that stayed up
  2 minutes, or a rotation, earns the next reconnect back. The kiosk gate is re-read every 5 s.
- Barge-in truncates at `playedMs - itemStart - latencyMs` (default latency 150 ms, injectable).
- Transcripts, answers, audio and keys are never logged; the turn's PCM is zeroed after STT.
