# Maslow Hands shared shapes (frozen)

Frozen with the scaffold (DESIGN.md §2). Lanes code against these shapes; a change goes
through the lead. Enums and limits live in `lib/protocol.mjs`, the policy floor in
`lib/risk/floor.mjs`, paths in `lib/paths.mjs`. Copy a typedef into your module's JSDoc
(`@typedef {import('../types.md')}` does not work), keeping the names.

Conventions:
- Every module takes its dependencies as a `deps` object (fakes in tests). Common keys:
  `clock:{now():number}` (epoch ms), `fs`, `execFile`, `spawn`, `log:{debug,info}`,
  `env`, `random`. Never read `process.env` or the clock directly when a dep exists.
- Times on the wire: `*_at` are epoch **ms** numbers; `ts`/`updatedAt` in files are ISO strings.
- Coordinates: logical px of the panel; `rect` in snapshots is CSS px of the page.
- Text that reaches a log, status file, card or overlay goes through `log.safeText`.

## Page

```js
/** One element sent to the model: [i, role, name, state]. */
/** @typedef {[number, string, string, ElementState]} Element */
/** @typedef {{value?:string, disabled?:true, checked?:boolean|'mixed', expanded?:boolean,
 *             required?:true, invalid?:true, selected?:true}} ElementState */

/** Never sent to the model. */
/** @typedef {{backendNodeId:number, rect:{x:number,y:number,w:number,h:number},
 *             attrs:{tag:string, type?:string, name?:string, class?:string, href?:string,
 *                    target?:string, formMethod?:'get'|'post', formAction?:string, inModal?:true,
 *                    ariaLabel?:string, text?:string}}} ElementIndexEntry */

/** @typedef {{url:string, origin:string, title:string,
 *             viewport:{w:number, h:number, scrollY:number, moreBelow:boolean},
 *             canvas:boolean, login:boolean,
 *             elements:Element[],
 *             breadcrumb?:string,                    // Odoo record breadcrumb, safeText'd
 *             _index:Map<number, ElementIndexEntry>, // never sent to the model
 *             frame:{targetId:string, sessionId:string, metrics:object}}} Snapshot */
```
Redacted values (§8.6) appear as `value:"[redacted]"`. A secret element that is not a
form control, and any row/heading/link/button whose name would include a redacted
field, gets the name `"[redacted]"` or `"<other text> [redacted]"`. Snapshot redaction
uses the allowlist fields marked `redact_on_screen:true` (connectors/odoo-policy
`sensitiveFields`), not `sensitive`, which masks `erp_read` results.

## Agent

```js
/** @typedef {{kind:'click'|'type'|'key'|'scroll'|'navigate'|'highlight'|'erp_read'|'ask'|'done'|'fail'
 *                  // wave 1 (design/WAVE1-FULL-PRODUCT.md §3.1)
 *                  |'click_at'|'drag'|'press'|'type_text'|'scroll_at'|'look'|'focus_window'|'lookup'|'tool',
 *             x?:number, y?:number,                       // screenshot px (click_at, scroll_at)
 *             from?:[number,number], to?:[number,number], via?:[number,number][],   // drag
 *             combo?:string,                              // press: 'ctrl+z' (desktop/keys.mjs parseCombo)
 *             effect?:'none'|'edit'|'send'|'delete'|'pay'|'publish'|'settings',   // required on pixel/desktop input
 *             target?:string,                             // what the brain says it presses: classified, never shown
 *             button?:'left'|'right', double?:boolean, amount?:number, w?:number,  // w: window list index
 *             query?:string, lookupKind?:'odoo'|'procedure'|'policy',
 *             name?:string, args?:object,                 // tool: an adapter or owner-allowlisted MCP tool
 *             cite?:string[],                             // kb ids from lookup in this run ("Rule:" on cards)
 *             i?:number, text?:string, key?:string,       // key ∈ KEY_NAMES
 *             dir?:'up'|'down', link?:number|'start'|'back',   // 'back' = history back (instant "go back")
 *             say:string,                                 // ≤ SAY_MAX_WORDS words, safeText'd in code
 *             options?:{id:string, text:string}[],        // ask; ids o1, o2 …
 *             read?:ErpReadRequest,
 *             source?:'model'|'instant'}} Action */

/** @typedef {{model:string, method:'search_read'|'read'|'search_count'|'name_search'|'read_group',
 *             domain?:Array, fields?:string[], ids?:number[], limit?:number, order?:string,
 *             name?:string, groupby?:string[]}} ErpReadRequest */

/** One provider turn. `call` null means the provider produced no tool call (treat as fail). */
/** `reasoning`: OpenRouter's `reasoning_details` for that call, opaque, sent back unchanged to the
 *  same model (openai-compat.mjs) under the reply's own tool call id `callId`; never logged or shown. */
/** @typedef {{call:{name:string, args:object}|null, text?:string,
 *             reasoning?:{model:string, details:object[], callId?:string},
 *             usage:{inputTokens:number, outputTokens:number},
 *             finish:'tool'|'stop'|'length'|'safety'|'error'}} ProviderTurn */

/** History kept in memory only (last 6 observations). Only the newest observation keeps its
 *  `image` (wave 1); older ones say "(earlier screenshot omitted)". */
/** @typedef {{role:'user', text:string, image?:{mime:string, data:string, w:number, h:number}}
 *           | {role:'assistant', call:{name:string,args:object}, reasoning?:{model:string, details:object[], callId?:string}}
 *           | {role:'tool', name:string, result:object}} HistoryItem */

/** What createProvider(...) returns (lib/providers/*). Errors thrown are
 *  `{code:'PROVIDER', error:'no_key'|'keyring_locked'|'error'|<http status>}` with no cause,
 *  request or headers attached. */
/** @typedef {{name:string, model:string,
 *             caps?:{images?:boolean},                    // wave 1: may this model see screenshots
 *             visionCaps?():Promise<{images:boolean}>,    // asks the provider once (OpenRouter)
 *             vision?(image:object, prompt:string, o?:{signal?:AbortSignal}):Promise<string>,  // crop check
 *             check():Promise<string>,                    // ∈ PROVIDER_STATES
 *             next(input:{system:string, history:HistoryItem[], tools:object[], signal:AbortSignal})
 *                 :Promise<ProviderTurn>,
 *             close():Promise<void>}} Provider */

/** @typedef {{ok:boolean, say:string, code?:string, steps:number, tokens:number}} LoopResult */
```

## Risk

```js
/** @typedef {{title:string, detail:string}} Card        // built only by policy.cardText */

/** A network permit for one act window (§8.2), built only by policy.permitFor.
 *  - auto step: `{writes:0, methods:[], anyWrite:false}`: no write request at all.
 *  - confirmed ERP step: `methods` lists the Odoo RPC methods allowed, each usable
 *    ONCE (web_save + action_quotation_send = one save and one send); `writes` is
 *    `methods.length`. An RPC (call_kw, call_button, json2, message post) passes only
 *    by using up a matching entry; when `model` is set the RPC's model (path or
 *    `params.model`) must equal it. A non-RPC write on an ERP origin never passes.
 *  - confirmed non-ERP step: `{writes:1, methods:[], anyWrite:true}`: one write that
 *    is not an Odoo RPC. `anyWrite` never admits an RPC.
 *  netgate matches paths with risk/rules-generic.canonicalPath and RPC methods with
 *  risk/rules-odoo.rpcMethod (a missing or unparsable body is a write, never a read). */
/** @typedef {{writes:number, methods:string[], anyWrite:boolean, model?:string, expiresAt?:number}} Permit */

/** @typedef {{level:'auto'|'confirm'|'block', category:string, reason:string,
 *             card:Card|null, confirmBy:'touch_or_voice'|'touch_only',
 *             permit:Permit|null}} Assessment */

/** Context passed to risk.assess. */
/** `settings.mode:'guide'` or `settings.enabled:false` override `mode` (settings are
 *  re-read before every act). `backUrl` is the previous history entry's URL
 *  (Page.getNavigationHistory), required for `navigate{link:'back'}`. `brain` is the
 *  settings row of the brain that actually runs (router.runSettings()); the ERP tier
 *  gate reads its `dataTier`, falling back to settings.providerFor(settings, audience).
 *  `pinnedOrigin` is the ERP origin once the run is tainted. */
/** @typedef {{mode:'guide'|'do'|'dry_run', settings:Settings, appRules:object|null,
 *             tainted:boolean, pinnedOrigin:string, erp:boolean,
 *             cdpPort?:number|null, audience?:'public'|'staff'|'owner', backUrl?:string|null,
 *             brain?:{name:string, model?:string, dataTier?:string}|null}} RiskContext */

/** netgate.check result */
/** @typedef {'continue' | {fail:'NET_BLOCKED', why:string}} NetDecision */
```

## Chrome gate

```js
/** @typedef {{ok:true, port:number, wsUrl:string, pid:number}
 *           | {ok:false, reason:string}} GateResult   // reason ∈ GATE_REASONS */
```

## Overlay

```js
/** §3.3. A full, idempotent snapshot. */
/** @typedef {{v:1, type:'ui', seq:number, run:string|null, mode:string|null,
 *             phase:'idle'|'reaching'|'working'|'waiting'|'paused'|'done'|'stopped',
 *             step:{n:number, say:string}|null,
 *             cursor:{x:number, y:number, visible:boolean}|null,
 *             target:{x:number, y:number, w:number, h:number, label:string}|null,
 *             card:UiCard|null, result:{ok:boolean, say:string}|null,
 *             answered:{id:string, allow:boolean, by:string}|null,
 *             actingAs:string|null,
 *             // wave 1: cursor.monitor (desktop route, monitor-local px); the access chip; the
 *             // screenshot flag (hide the Drop); catcher:false turns the TouchCatcher off
 *             access:{mode:'browser'|'presenter'|'full_desktop', app:string|null}|null,
 *             shot:boolean, catcher:false|null}} UiState */

/** Wave 1 (access/modes.mjs): a window Hands may use in the current access mode. */
/** @typedef {{w:number, address:string, pid:number, cls:string, title:string, workspace:number,
 *             monitor:string, rect:{x:number,y:number,w:number,h:number}, route:'cdp'|'desktop',
 *             appId:string, label:string}} Target */

/** Wave 1: a snapshot may carry, NOT enumerable (never serialised or logged), `wide`:
 *  {image?, marksText?, windows?, appLabel?, adapterText?, imageNote?, hints?} and `shot` (the
 *  Shot with its pixels, for the click check). The desktop route's snapshot has route:'desktop',
 *  url:'', origin = appId, elements from AT-SPI in the DOM shape. */

/** @typedef {{kind:'confirm', id:string, nonce:string, title:string, detail:string, category:string,
 *              confirmBy:'touch_or_voice'|'touch_only', expires_at:number}
 *           | {kind:'question', id:string, title:string, options:{id:string,text:string}[], expires_at:number}
 *           | {kind:'paused', by:string, expires_at:number}} UiCard */
```

## Run events (§3.2)

```js
/** @typedef {{v:1, run:string} & (
 *     {type:'accepted', mode:string}
 *   | {type:'step', n:number, phase:string, say:string,
 *      action:{kind:string, label?:string, role?:string}, risk:'auto'|'confirm'|'block'}
 *   | {type:'confirm', id:string, category:string, confirmBy:string, title:string, detail:string, expires_in:number}
 *   | {type:'question', id:string, say:string, title:string, options:{id:string,text:string}[], expires_in:number}
 *     // R2#10: `title` is fixed text and option `text` is a page name or Yes/No/Cancel;
 *     // `say` (model text, capped) is for speech only and never shown on a card
 *   | {type:'answered', id:string, allow?:boolean, option?:string, by:string}
 *   | {type:'blocked', say:string, category:string}
 *   | {type:'state', state:'working'|'waiting'|'paused'}
 *   | {type:'done', say:string}
 *   | {type:'failed', code:string, say:string, reason?:string}  // reason: e.g. GATE_REASONS for CDP_GATE
 *   | {type:'stopped', by:string, say:string}
 * )} RunEvent */
```
The confirm `nonce` never appears in run events, only in the overlay's `ui.card`. The goal is never echoed.

## Requests

`validateRequest` in `protocol.mjs` is the schema. Bodies (all also carry `v:1`, `op`, optional `id`):

| op | body |
|---|---|
| `start` | `{goal (1-2000), mode, target:'demo', origin:{by:'voice'\|'cli'\|'mcp', session?, turn?}}` |
| `answer` confirm | `{run, confirm:'c<n>', allow, nonce?, by?:'touch'\|'voice'\|'cli', turn_id?, heard_at? (ms), utterance_words?}` — voice needs `turn_id` and `heard_at` |
| `answer` question | `{run, question:'q<n>', option:'o<n>'}` or `{run, question, text (≤500)}` |
| `pause`/`resume`/`stop` | `{run, by?, reason? (≤64)}` |
| `subscribe` | `{run:'r-…'\|'*', ui?:true, hello?:{…}}` |
| `kill` | `{reason?}` |
| `status`, `reload`, `check_provider` | `{}` |
| `ui` | reserved, passed through |
| `audience` | `{audience:'public'}` or `{audience:'staff', operator (≤60), provider}` — Hub only, after the terms check. `owner` is never asked for: the desktop profile (no kiosk flag) is in it whenever no staff session is on, and `public` ends a staff session back into it (2026-12-26) |
| `listen` | `{action:'start'\|'stop'\|'cancel'}` — the overlay's ui connection only (else `NOT_OVERLAY`), and only while `speech.enabled` on the desktop profile without the Omarchy kiosk flag (else `NOT_ALLOWED`). Push-to-talk: `stop` replies `{state:'transcribing'}` at once; the transcript starts a run `by:'voice'` in the settings' mode, or steers the running one `by:'voice'`. A `start` claiming `by:'voice'` over the socket must come from the Voice daemon peer (HUB-PLAN-2026-12-24 Phase 4.3). |
| `trace` | `{ev:'turn.final'\|'said', turn? (≤128), session? (≤128), heard_at? (ms), typed?, interrupted?, mode? (≤24), chars?, words?, text? (≤500), patch?, voice?}` — trace.v1 (Experiment A, `lib/trace.mjs`), sent by the Voice patch from level 7. Fire and forget: the reply is always `{}` and never waits for the write. `text` is the person's own words (Voice sends it only when `voice.json` says `profile:"desktop"`); the engine keeps it only from the Voice daemon peer and only on the desktop profile, else its length. An engine from before it answers `INVALID_REQUEST` (unknown op), which Voice ignores. Never part of the run event stream. |
| `sign_in_env` | `{}` — Hub only (peer argv names `maslow-handsctl`/`maslow-hubctl`), staff audience with a subscription brain, or the owner audience whose `provider` is one (the owner's operator dir is made then). Result `{cwd, env, argv}`: `argv` is the vendor CLI's own sign-in (`claude auth login --claudeai`, `codex login --device-auth`) or null when the CLI is missing. Else `NOT_ALLOWED`. |

Replies: `{v:1, ok:true, result, id?}` / `{v:1, ok:false, error:{code, message}, id?}`.

## Files

```js
/** settings.json (§4.1). Written only by Hub. */
/** @typedef {{schemaVersion:1, enabled:boolean, mode:'guide'|'do'|'dry_run',
 *             allowedSites:{origin:string, label:string}[],
 *             provider:{name:string, model:string, dataTier:'paid'|'free'|'unknown'},       // public brain, API only;
 *                 // on profile 'desktop' the owner's, which may be a subscription brain (claude-code: + effort?)
 *             staffProvider?:{name:string, model:string, dataTier:'paid'|'free'|'unknown'}|null, // may be a subscription brain
 *             // 2026-12-26: an API brain for a run the owner's subscription cannot take (terms, memory,
 *             // sign-in) and for public use when `provider` is a subscription brain; never a subscription one
 *             backupProvider?:{name:string, model:string, dataTier:'paid'|'free'|'unknown'}|null,
 *             // dataTier: only 'paid' sees ERP data. Hub writes it; openrouter is 'paid' (ZDR enforced
 *             // by the adapter), NYC's gemini key is 'free' (decisions.md).
 *             confirmByVoice:string[],
 *             killSwitch:{engaged:boolean, at:string|null, reason:string|null},
 *             policy?:Record<string,'auto'|'confirm'|'block'>,  // may only raise levels (floor)
 *             // HUB-PLAN-2026-12-24 Phase 4, desktop only (forced off on a kiosk profile and under the kiosk flag)
 *             speech?:{enabled?:boolean, sttModel?:string, ttsModel?:string, voice?:string|null,
 *                      speakResults?:boolean, maxSeconds?:number},  // maxSeconds 5-60
 *             revision:number, updatedAt:string, updatedBy:string}} Settings */

/** status.json (§4.2), written by the engine. */
/** @typedef {{schemaVersion:1, pid:number, version:string,
 *             state:'idle'|'working'|'waiting'|'paused'|'killed'|'disabled'|'error',
 *             startedAt:string, updatedAt:string,
 *             settingsRevision:number|null, settingsError:string|null,
 *             audience:'public'|'staff'|'owner', operator:string|null,
 *             browser:{state:'connected'|'no_cdp'|'not_running', reason?:string, origin?:string},
 *             provider:{name:string, model:string, state:string, checkedAt:string|null,
 *                       // owner: the latest run took the backup brain (router.mjs FALLBACK_REASONS)
 *                       fallback?:{to:string, model:string, reason:string, at:string}},
 *             run:{id:string, source:string, mode:string, step:number,
 *                  awaiting:'confirm'|'question'|'touch'|null, summary:string|null,
 *                  // this run fell back; its run events carry the same as a `state` event's `brain`
 *                  brain?:{from:string, to:string, model:string, reason:string, fallback:true}}|null,
 *             // HUB-PLAN-2026-12-24 Phase 4: push-to-talk. heard ≤300 chars; error a short code
 *             // (no_key, keyring_locked, no_mic, too_short, stt_failed, no_speech, start_refused)
 *             // this engine reads speech.live (Hub writes that block only then; voice-wire review2 N2)
 *             speechLive:true,
 *             // connections v1 (C3): this engine reads the Connect mcpServers keys and knowledge.mcpShare
 *             connectKeys:true,
 *             // onboarding 2026-12-27: this engine reads provider.login ("computer", the owner's own Claude Code login)
 *             claudeLogin:true,
 *             speech:{enabled:boolean, state:'idle'|'listening'|'transcribing'|'speaking'|'error',
 *                     heard:string|null, error:string|null}}} Status */

/** activity.jsonl, one line per run end (§4.3); written only by log.appendActivity. */
/** @typedef {{ts:string, run:string, source:string, mode:string, category:string|null,
 *             host:string|null, n_steps:number, outcome:'done'|'failed'|'stopped'|'blocked',
 *             code?:string}} ActivityEntry  (code: a failed run's protocol ERROR_CODES entry only) */

/** odoo-audit.jsonl (§4.4); written only by log.appendAudit. */
/** @typedef {{ts:string, run:string, transport:'page'|'json2', model:string, method:string,
 *             fields:string[], domainFields:string[], count:number, ok:boolean}} AuditEntry */

/** trace/<id>.jsonl (trace.v1, lib/trace.mjs): one file per run (r-xxxxxxxx) or engine day
 *  (e-YYYYMMDD-PID), 0600 in a 0700 dir, removed after 30 days. Line 1 is the header, then events,
 *  and a run's file ends with `end` (an engine day's gets its `end` on the next day's first event,
 *  and is pruned by the day in its name even while the engine runs); `maslow-trace mark` appends `mark` lines. Only lib/trace.mjs
 *  writes it (and markTrace); `text` (the person's words) only on the laptop profile. */
/** @typedef {{v:'trace.v1', trace_id:string, kind:'run'|'engine', t:number, profile:'laptop'|'kiosk',
 *             build:{engine:string, packaged:boolean, package?:string, commit?:string},
 *             models:object, flags:object, experiment:string|null, mem:{rss:number|null, free:number|null},
 *             source?:string, mode?:string, preset?:string|null, turn?:string, session?:string}} TraceHeader */
/** @typedef {{t:number, ev:string, run_state?:'idle'|'busy'|'card'|'question'|'paused'|'waiting_touch',
 *             head?:'voice'|'live'|'ptt'|'overlay'|'typed'|'cli'|'mcp'|'hub'|'engine_tts', text?:string,
 *             chars?:number, words?:number} & Record<string, unknown>} TraceEvent
 *  ev: intent.accepted, brain, setup.done, brain.turn, step, card.shown|answered|withdrawn|expired|closed|skipped,
 *  question.*, steered, steer.delivered, stop.requested, forced, run.paused|resumed, waiting.touch(_end),
 *  run.done|failed|stopped, utterance.handled, turn.final, turn.text, said, reply.first_audio, barge_in,
 *  live.tool|open|end|fallback, live_confirm.shown|answered|withdrawn, engine.start|stop, end, mark
 *  heard_ms is kept only in [0, 1 h); anything else is dropped and the event gets heard_bad:true.
 *  brain.turn {ms, steered, ok, tool, code?}: ok:false when the provider failed (its code, PROVIDER, or ABORTED for a stop) or the
 *  tool check refused the call: NO_TOOL, TOOL_INVALID (not offered, bad arguments), ASK_REFUSED.
 *  utterance.handled {op, head, by, ok, code?, ms, heard_ms?, turn?, run_state}: turn is the Voice turn id. */
/** The `end` record of a run trace (and of an engine-day trace). turns: every turn.final; turns_over:
 *  {state: n} the person spoke over the run (not its own start turn, not a spoken answer);
 *  turns_answered: turn.finals paired with an `answer` by voice (by turn id, else the nearest within
 *  15 s). events: event lines written (not the header, the end record or marks).
 *  Known gap: Voice's `said` carries no turn id (patch level 7), so a `said` that comes after the run
 *  ended lands in the engine-day trace and is not joined to the run by `show`. */
/** @typedef {{t:number, ev:'end', outcome?:string, ms_total:number, ms_accepted:number|null,
 *             ms_first_step:number|null, ms_first_said:number|null, steps:number, turns:number,
 *             turns_over:Record<string, number>, turns_answered:number, steers:number, cards_withdrawn:number,
 *             cards_reoffered:number, cards_expired:number, events:number, dropped:number,
 *             mem:{rss:number|null, free:number|null}}} TraceEnd */

/** brain-terms.jsonl (§13), written by Hub, read by the brain router. */
/** @typedef {{ts:string, operator:string, brain:string, termsVersion:string, termsUrlHash:string}} TermsAcceptance */
```

## Wave 2 (design/WAVE2.md)

```js
/** A preset resolved for this device (access/presets.mjs presetsFor). Only narrows its access mode. */
/** @typedef {{id:string, label:string, base:string, access:'browser'|'presenter'|'full_desktop',
 *             handsModes:('guide'|'do'|'dry_run')[], workspaces:number[]|null, apps:string[]|null,
 *             brains:'public'|'staff'|'any', voice:'full'|'narrow'|'off', approvals:'none'|'staff'|'anyone',
 *             mcp:'off'|'staff'|'on', memory:'off'|'replay'|'record', staff:boolean, needsPresenter:boolean,
 *             builtin:boolean}} Preset */

/** $XDG_RUNTIME_DIR/maslow-hands/preset.json and voice.json (0600, tmpfs; preset-state.mjs). */
/** @typedef {{id:string, setBy:'hub'|'boot'|'staff_end'|'expiry'|'migrate', at:string|null, staff:boolean}} PresetState */
/** <stateDir>/preset-open-migrated {at, from}: the one-time Whole desktop -> Open move was looked at
 *  (desktop profile only; decisions.md 2026-12-25). */
/** @typedef {{voice:'full'|'narrow'|'off', preset:string, at:string}} VoiceFile */

/** activity.jsonl also holds one line per preset switch; run-end lines gain `preset` and, after a
 *  replay, `memory:{replayed, healed}`. */
/** @typedef {{kind:'preset', from:string|null, to:string, by:'hub'|'boot'|'staff_end'|'expiry'|'migrate',
 *             staff:boolean, at:string}} PresetLine */

/** Status additions: `access.preset` {id, label}; `run.preset`; `run.memory` {replayed, healed}. */
/** Overlay `ui` additions: `access.presetLabel` (≤ 32 chars, else left out), `replay` {n, of}|null. */

/** Assessment additions (policy/evaluate.mjs applyPolicy): `rule` {id, title} when a business rule
 *  raised or refused the step (reason `policy:<id>`); `ruleFile` (basename) on a broken-file card.
 *  Preset refusals: reason `preset_staff` or `preset_approvals` (access/presets.mjs presetRaise). */

/** A saved procedure (memory/record.mjs, store.mjs). No typed text anywhere: typed values and MCP
 *  string arguments are slots `{sN}` (from the request) or `{askN}` (the brain fills them). */
/** @typedef {{v:1, id:string, appId:string, key:string, title:string,
 *             intent:{template:string, slots:string[], kinds:Record<string,string>},
 *             match:{origin:string, pathPattern:string, appVersion:string|null},
 *             steps:{n:number, kind:string, write:boolean,
 *                    locator:{via:'dom'|'atspi'|'mcp'|'adapter'|'nav'|'brain', role?:string|null, name?:string,
 *                             attrs?:object, path?:[string,string][], ordinal?:number, count?:number, tool?:string},
 *                    args:{text?:string, key?:string, combo?:string, dir?:string, link?:'start', effect?:string,
 *                          tool?:string, toolArgs?:object},   // a number slot is {$slot:'sN', type:'number'}
 *                    expect:{pathPattern?:string}, intent:string}[],
 *             status:'pending'|'saved', createdAt:string, updatedAt:string, uses:number, heals:number,
 *             lastOk:string|null}} Procedure */

/** A business rule (policy/rules.mjs), from a ```hands-rule fence in a policy Markdown file. */
/** @typedef {{id:string, then:'confirm'|'block', when?:object, any?:object[], note?:string}} Rule */

/** presets.boot default: `browser` on a kiosk, `open` on a desktop (2026-12-25; it was `desktop`). With
 *  no presets.boot, the engine derives it from access.bootMode: on a desktop full_desktop -> `open`. */
/** settings.json additions (settings.mjs): presets {boot, custom[]}, memory {enabled, review:'hub'|'self'},
 *  policies {enabled}; mcpServers entries may carry catalog ('canva'|'miro'), authScope, pendingTools. */
```
