// trace.v1 (Experiment A, maslowd r8 brief §7, §9 item 1): a typed, timed record of every run,
// head utterance and spoken reply, so daily use turns into data. Observe only.
//
// A store of its own under `${XDG_STATE_HOME:-~/.local/state}/maslow-hands/trace/` (paths.traceDir,
// dir 0700, files 0600): one JSON-lines file per run (`r-xxxxxxxx.jsonl`) and one per engine day
// (`e-YYYYMMDD-PID.jsonl`, for what happens with no run). The first line of a file is the header
// `{v:'trace.v1', trace_id, kind, t, profile, build, models, flags, experiment, mem}`; every other
// line is an event `{t, ev, ...}` (t: ms since the epoch). A run's file ends with an `end` record
// that carries its summary (timings, how often the person spoke while it was busy, cards withdrawn
// and offered again). `bin/maslow-trace` lists, shows and marks them.
//
// Rules (the brief's "no behaviour change"):
// - Nothing here throws into a caller, waits on a caller, or changes a reply, a timing or a
//   decision. Writes are queued appendFile calls; a failed write is dropped and leaves one debug
//   line (log.debug, HANDS_DEBUG=1 only) until a write works again.
// - The activity log (log.mjs) keeps its frozen contract; this file never writes there.
// - Privacy: no images, page text, model `say` lines, typed values, secrets, keys or URL paths
//   (only hosts, via log.safeText / log.hostOf). The person's own words (`turn.final` and
//   `turn.text` events) are kept only on the laptop profile (the engine's `desktop`, owner decision:
//   local, 30 days); on a kiosk, or whenever the profile cannot be read, only their length is.
// - Files older than TRACE_KEEP_DAYS are removed at engine start and at most once a day after.

import { mkdir, appendFile, readdir, stat, unlink, chmod, readFile, open as openFile } from 'node:fs/promises';
import { readFileSync, readdirSync, appendFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { traceDir, isPackagedInstall, PACKAGED_SOURCE } from './paths.mjs';
import { safeText, hostOf, debug as logDebug } from './log.mjs';

export const TRACE_V = 'trace.v1';
export const TRACE_KEEP_DAYS = 30;
export const PRUNE_EVERY_MS = 24 * 3600_000;
/** The person's words in a trace, at most this many characters (laptop profile only). */
export const TRACE_TEXT_MAX = 500;
/** Events kept per run trace; later ones are counted in the end record's `dropped`. */
export const MAX_RUN_EVENTS = 2000;
/** Events kept per engine-day trace. */
export const MAX_ENGINE_EVENTS = 5000;
/** A run id, or an engine-day id. */
export const TRACE_ID_RE = /^(r-[0-9a-f]{8}|e-\d{8}-\d{1,10})$/;
export const TRACE_FILE_RE = /^(r-[0-9a-f]{8}|e-\d{8}-\d{1,10})\.jsonl$/;
/** Events whose `text` is the person's own words: kept on the laptop profile only. */
export const TEXT_EVENTS = Object.freeze(['turn.final', 'turn.text']);
/** What the run was doing when something arrived (runStateOf). */
export const RUN_STATES = Object.freeze(['idle', 'busy', 'card', 'question', 'paused', 'waiting_touch']);
/** Experiment id: `MASLOW_TRACE_EXPERIMENT`, else the first line of `<traceDir>/experiment`. */
export const EXPERIMENT_RE = /^[A-Za-z0-9._-]{1,40}$/;
/** `heard_ms` (how long ago the head heard it) is kept only in [0, HEARD_MS_MAX); else `heard_bad`. */
export const HEARD_MS_MAX = 3600_000;
/**
 * A spoken answer (an `answer` request by voice) pairs with a `turn.final` that carries its turn id,
 * else with the nearest unpaired one at most this far away in time (question answers carry no id).
 */
export const ANSWER_PAIR_MS = 15_000;
/** Events that count as the first spoken reply of a trace (Voice's `said`, Hands Live's first audio). */
const SAID_EVENTS = new Set(['said', 'reply.first_audio']);

const EV_RE = /^[a-z][a-z0-9_.]{0,39}$/;
const KEY_RE = /^[a-z_][a-z0-9_]{0,31}$/;
// Never stored, whatever a caller passes: page text, model text, typed values, secrets, addresses.
const DROP_KEYS = new Set(['say', 'goal', 'answer', 'title', 'detail', 'options', 'label', 'value', 'values', 'prompt',
  'content', 'body', 'url', 'href', 'path', 'query', 'image', 'images', 'screenshot', 'shot', 'nonce', 'key', 'token',
  'secret', 'password', 'cookie', 'headers', 'text', 'heard', 'summary', 'note', 'instructions', 'transcript']);
const RESERVED = new Set(['t', 'ev', 'v', 'trace_id']);
const FIELD_MAX = 64;
// ids that join traces (a Voice turn id, its session, a model name) keep their full length
const LONG_KEYS = new Set(['turn', 'session', 'model', 'after']);
const LONG_MAX = 128;

/** Trace profile name: the engine's `desktop` is the owner's laptop; anything else is a kiosk. */
export const traceProfile = (p) => (p === 'desktop' ? 'laptop' : 'kiosk');

/**
 * What a run is doing now, for stamping on whatever arrives (an utterance, a request).
 * @param {object|null|undefined} run the RunManager's current run
 * @returns {'idle'|'busy'|'card'|'question'|'paused'|'waiting_touch'}
 */
export function runStateOf(run) {
  if (!run || run.finished) return 'idle';
  if (run.pause) return 'paused';
  if (run.confirm) return 'card';
  if (run.question) return 'question';
  if (run.awaitingTouch) return 'waiting_touch';
  return 'busy';
}

const words = (s) => (s.trim() ? s.trim().split(/\s+/).length : 0);

function cleanValue(k, v, depth) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? v : Math.round(v * 1000) / 1000) : undefined;
  if (typeof v === 'string') {
    if (k === 'host') return hostOf(v) || hostOf(`http://${v}`) || undefined;
    return safeText(v, LONG_KEYS.has(k) ? LONG_MAX : FIELD_MAX);
  }
  if (Array.isArray(v)) {
    if (depth > 0) return undefined;
    return v.slice(0, 10).map((x) => (x !== null && typeof x === 'object' ? undefined : cleanValue('', x, depth + 1))).filter((x) => x !== undefined);
  }
  if (typeof v === 'object' && depth < 1) return cleanFields(v, depth + 1);
  return undefined;
}

/**
 * Fields as a trace stores them: short lower-case keys only, never DROP_KEYS (text of any kind),
 * strings safeText'd to 64 characters (128 for ids such as `turn`; URLs become hosts; `host` is reduced to a host), finite
 * numbers, booleans, one level of nesting, lists of at most 10 plain values.
 * @param {unknown} o
 * @returns {Record<string, unknown>}
 */
export function cleanFields(o, depth = 0) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(o)) {
    if (++n > 40) break;
    if (!KEY_RE.test(k) || DROP_KEYS.has(k) || RESERVED.has(k)) continue;
    const c = cleanValue(k, v, depth);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

const ymd = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};
/** The end of an engine-day trace's own day (local midnight after it), from its id; else null. */
const engineDayEnd = (id) => {
  const m = /^e-(\d{4})(\d{2})(\d{2})-/.exec(id);
  if (!m) return null;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime();
  return Number.isFinite(t) ? t : null;
};

/** The engine's memory in use and the system's free memory, in bytes. */
function defaultMem() {
  let rss = null;
  try {
    rss = typeof process.memoryUsage.rss === 'function' ? process.memoryUsage.rss() : process.memoryUsage().rss;
  } catch { /* unknown */ }
  let free = null;
  try {
    free = freemem();
  } catch { /* unknown */ }
  return { rss, free };
}

/**
 * The build for trace headers, read once: the engine version, whether it runs from the package,
 * and for a package its pkgver-pkgrel and source commit (PACKAGED_SOURCE).
 * @param {{version:string, packaged?:boolean, readSource?:() => string}} o
 */
export function buildInfo({ version, packaged = isPackagedInstall(), readSource = () => readFileSync(PACKAGED_SOURCE, 'utf8') } = {}) {
  const out = { engine: safeText(version ?? '', 20), packaged: packaged === true };
  if (!packaged) return out;
  try {
    const s = JSON.parse(readSource());
    if (typeof s?.version === 'string') out.package = safeText(s.version, 30);
    if (typeof s?.sourceCommit === 'string' && /^[0-9a-f]{7,40}$/.test(s.sourceCommit)) out.commit = s.sourceCommit.slice(0, 12);
    if (s?.sourceDirty === true) out.dirty = true;
  } catch { /* no source record: version only */ }
  return out;
}

/**
 * The trace writer. Every method returns at once and never throws.
 * @param {{env?:NodeJS.ProcessEnv, clock?:{now():number}, profile?:() => string,
 *          models?:() => object|null, flags?:() => object|null, build?:object|null,
 *          current?:() => ({id:string, state:string}|null), mem?:() => {rss:number|null, free:number|null},
 *          fs?:object, debug?:(...a:unknown[]) => void, pid?:number, dir?:string}} [o]
 *   profile: the engine's profile now (`kiosk`|`desktop`; access/modes.profileOf); a throw counts as kiosk.
 *   current: the active run's trace id and what it is doing (runStateOf), or null.
 */
export function createTracer({
  env = process.env, clock = Date, profile = () => 'kiosk', models = () => null, flags = () => null, build = null,
  current = () => null, mem = defaultMem, fs = { mkdir, appendFile, readdir, stat, unlink, chmod, readFile, open: openFile, readFileSync },
  debug = logDebug, pid = process.pid, dir = traceDir(env),
} = {}) {
  /** id -> the open trace's state (file, start, profile, summary counters). */
  const open = new Map();
  let queue = Promise.resolve();
  let dirReady = false;
  let failing = false;
  let lastPrune = -Infinity;
  let experiment = null;
  let experimentAt = -Infinity;
  /** Files this writer has made 0600 (a file that already existed may have had another mode). */
  const secured = new Set();

  const now = () => {
    try {
      const t = clock.now();
      return Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  };
  const fail = (e) => {
    if (failing) return;
    failing = true;
    try {
      debug('trace write failed', { error: e });
    } catch { /* nothing more to do */ }
  };
  const guard = (fn) => (...a) => {
    try {
      return fn(...a);
    } catch (e) {
      fail(e);
      return undefined;
    }
  };
  /** The profile now as the trace names it; unknown or unreadable is a kiosk (text dropped). */
  const profileNow = () => {
    try {
      return traceProfile(profile());
    } catch {
      return 'kiosk';
    }
  };
  const memNow = () => {
    try {
      const m = mem();
      return { rss: Number.isFinite(m?.rss) ? m.rss : null, free: Number.isFinite(m?.free) ? m.free : null };
    } catch {
      return { rss: null, free: null };
    }
  };

  function write(file, record) {
    let line;
    try {
      line = JSON.stringify(record) + '\n';
    } catch (e) {
      fail(e);
      return;
    }
    queue = queue.then(async () => {
      if (!dirReady) {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.chmod(dir, 0o700).catch(() => {});
        dirReady = true;
      }
      await fs.appendFile(file, line, { mode: 0o600 });
      if (!secured.has(file)) {
        await fs.chmod(file, 0o600).catch(() => {});
        secured.add(file);
      }
      failing = false;
    }).catch((e) => {
      dirReady = false;
      fail(e);
    });
  }

  const envExperiment = () => (typeof env.MASLOW_TRACE_EXPERIMENT === 'string' && EXPERIMENT_RE.test(env.MASLOW_TRACE_EXPERIMENT)
    ? env.MASLOW_TRACE_EXPERIMENT : null);
  const firstLine = (text) => {
    const first = String(text).split('\n')[0].trim();
    return EXPERIMENT_RE.test(first) ? first : null;
  };
  async function readExperiment() {
    const e = envExperiment();
    if (e) return e;
    try {
      return firstLine(await fs.readFile(join(dir, 'experiment'), 'utf8'));
    } catch {
      return null;
    }
  }
  /** The experiment id now, read at once (a file of one short line): engine start and the first header. */
  function readExperimentNow() {
    experimentAt = now();
    const e = envExperiment();
    if (e) {
      experiment = e;
      return;
    }
    try {
      experiment = firstLine((fs.readFileSync ?? readFileSync)(join(dir, 'experiment'), 'utf8'));
    } catch {
      experiment = null;
    }
  }
  /**
   * The cached experiment id: read at once the first time (so no header misses it), then refreshed
   * in the background at most once a minute (the next trace gets a change).
   */
  function refreshExperiment() {
    if (experimentAt === -Infinity) return readExperimentNow();
    const t = now();
    if (t - experimentAt < 60_000) return undefined;
    experimentAt = t;
    readExperiment().then((x) => { experiment = x; }, () => {});
    return undefined;
  }

  /** A run trace's start time from its header line; null when it cannot be read. */
  async function headerTime(file) {
    try {
      let text;
      if (typeof fs.open === 'function') {
        const h = await fs.open(file, 'r');
        try {
          const buf = Buffer.alloc(16384);
          const { bytesRead } = await h.read(buf, 0, buf.length, 0);
          text = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          await h.close();
        }
      } else text = String(await fs.readFile(file, 'utf8'));
      const r = JSON.parse(text.split('\n')[0]);
      return r?.v === TRACE_V && Number.isFinite(r.t) ? r.t : null;
    } catch {
      return null;
    }
  }

  async function pruneNow() {
    const cutoff = now() - TRACE_KEEP_DAYS * 24 * 3600_000;
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!TRACE_FILE_RE.test(name)) continue;
      const id = name.slice(0, -'.jsonl'.length);
      // an engine-day trace holds that day's events only (plus its end record, written on the
      // next day's first event), so its day says how old it is, whatever its mtime
      const dayEnd = engineDayEnd(id);
      const dayOld = dayEnd !== null && dayEnd < cutoff;
      if (open.has(id)) {
        // only an engine-day trace of a day long past (an idle engine has not rolled over yet):
        // dropped unwritten, so no end record recreates the file once it is removed
        if (!dayOld || open.get(id).kind !== 'engine') continue;
        open.delete(id);
      }
      try {
        // a run trace by the start in its header (a later `mark` appends and must not keep it
        // alive); its mtime only when the header cannot be read
        let old = dayOld;
        if (dayEnd === null) {
          const t0 = await headerTime(join(dir, name));
          old = t0 !== null ? t0 < cutoff : (await fs.stat(join(dir, name))).mtimeMs < cutoff;
        }
        if (old) {
          await fs.unlink(join(dir, name));
          removed += 1;
        }
      } catch { /* gone meanwhile */ }
    }
    return removed;
  }
  function maybePrune(force = false) {
    const t = now();
    if (!force && t - lastPrune < PRUNE_EVERY_MS) return queue;
    lastPrune = t;
    // after the writes already queued, so a file being written is never half removed
    queue = queue.then(pruneNow).then(() => {}, (e) => fail(e));
    return queue;
  }

  function begin(id, kind, ctx = {}) {
    if (!TRACE_ID_RE.test(id ?? '') || open.has(id)) return;
    maybePrune();
    refreshExperiment();
    const t = now();
    // a run says its own profile (the one it started under); the trace keeps it for the whole run
    const prof = ctx.profile !== undefined ? traceProfile(ctx.profile) : profileNow();
    const st = {
      id, kind, file: join(dir, `${id}.jsonl`), t0: t, profile: prof, n: 0, dropped: 0,
      max: kind === 'engine' ? MAX_ENGINE_EVENTS : MAX_RUN_EVENTS,
      acceptedAt: null, firstStepAt: null, firstSaidAt: null, steps: 0,
      cards: new Map(), withdrawn: [], steersAt: [], nSteer: 0, nWithdrawn: 0, nReoffered: 0, nExpired: 0,
      turns: 0, turn: typeof ctx.turn === 'string' && ctx.turn ? ctx.turn : null, finals: [], answers: [],
    };
    open.set(id, st);
    let m = null;
    let f = null;
    try {
      m = models();
    } catch { /* unknown */ }
    try {
      f = flags();
    } catch { /* unknown */ }
    const { profile: _p, ...rest } = ctx;
    write(st.file, {
      v: TRACE_V, trace_id: id, kind, t, profile: prof,
      build: cleanFields(build ?? {}), models: cleanFields(m ?? {}), flags: cleanFields(f ?? {}),
      experiment, mem: memNow(), ...cleanFields(rest),
    });
  }

  function engineId() {
    const id = `e-${ymd(now())}-${Number.isSafeInteger(pid) ? pid : 0}`;
    if (!open.has(id)) {
      // a new day: the earlier day's trace is finished (its end record, then the prune may take it)
      for (const [other, st] of [...open]) if (st.kind === 'engine' && other !== id) end(other);
      begin(id, 'engine');
    }
    return id;
  }

  /** Summary counters, from the events as they are written. */
  function account(st, ev, rec) {
    const t = rec.t;
    if (ev === 'intent.accepted' && st.acceptedAt === null) st.acceptedAt = t;
    if (ev === 'step') {
      st.steps += 1;
      if (st.firstStepAt === null) {
        st.firstStepAt = t;
        rec.first = true;
      }
    }
    if (SAID_EVENTS.has(ev) && st.firstSaidAt === null) st.firstSaidAt = t;
    if (ev === 'turn.final') {
      st.turns += 1;
      // the words that started this run (Voice often sends its final transcript after the start)
      // are not speaking over it
      const own = st.turn !== null && rec.turn === st.turn;
      if (rec.run_state && rec.run_state !== 'idle' && !own) {
        st.finals.push({ t, state: rec.run_state, turn: typeof rec.turn === 'string' ? rec.turn : null });
      }
    }
    if (ev === 'utterance.handled' && rec.op === 'answer' && rec.by === 'voice' && rec.ok === true) {
      st.answers.push({ t, turn: typeof rec.turn === 'string' ? rec.turn : null });
    }
  }

  /**
   * The person's words while the run was not idle, split: a spoken answer to a card or question
   * (paired with an `answer` request by voice: by turn id, else the nearest within ANSWER_PAIR_MS)
   * is `answered`; the rest is talking over, by what the run was doing.
   */
  function talkOver(st) {
    const over = {};
    let answered = 0;
    const answers = st.answers.map((a) => ({ ...a, used: false }));
    const finals = st.finals.map((f) => ({ ...f, answer: false }));
    for (const f of finals) {
      if (!f.turn) continue;
      const a = answers.find((x) => !x.used && x.turn === f.turn);
      if (a) {
        a.used = true;
        f.answer = true;
      }
    }
    for (const a of answers) {
      if (a.used) continue;
      let best = null;
      for (const f of finals) {
        if (f.answer || (a.turn && f.turn) || Math.abs(f.t - a.t) > ANSWER_PAIR_MS) continue;
        if (!best || Math.abs(f.t - a.t) < Math.abs(best.t - a.t)) best = f;
      }
      if (best) {
        a.used = true;
        best.answer = true;
      }
    }
    for (const f of finals) {
      if (f.answer) answered += 1;
      else over[f.state] = (over[f.state] ?? 0) + 1;
    }
    return { over, answered };
  }

  function event(id, ev, fields = {}) {
    const st = open.get(id);
    if (!st || !EV_RE.test(ev ?? '')) return;
    if (st.n >= st.max) {
      st.dropped += 1;
      return;
    }
    st.n += 1;
    const rec = { t: now(), ev, ...cleanFields(fields) };
    // a head's clock in other units (seconds, not ms) or far off: never a latency
    if ('heard_ms' in rec && !(typeof rec.heard_ms === 'number' && rec.heard_ms >= 0 && rec.heard_ms < HEARD_MS_MAX)) {
      delete rec.heard_ms;
      rec.heard_bad = true;
    }
    const raw = fields && typeof fields.text === 'string' ? fields.text : null;
    if (raw !== null) {
      if (!Number.isSafeInteger(rec.chars)) rec.chars = Array.from(raw).length;
      if (!Number.isSafeInteger(rec.words)) rec.words = words(raw);
      // the person's words: the laptop profile only, both when the trace began and now
      if (TEXT_EVENTS.includes(ev) && st.profile === 'laptop' && profileNow() === 'laptop') {
        const s = safeText(raw, TRACE_TEXT_MAX);
        if (s) rec.text = s;
      }
    }
    account(st, ev, rec);
    write(st.file, rec);
  }

  /** An event that belongs to whatever is going on: the active run's trace, else the engine-day trace. */
  function ambient(ev, fields = {}) {
    let cur = null;
    try {
      cur = current();
    } catch { /* no run known */ }
    if (cur && open.has(cur.id)) return event(cur.id, ev, { ...fields, run_state: cur.state });
    return event(engineId(), ev, { ...fields, run_state: 'idle' });
  }

  /** A run event (runs.mjs #event), as trace events; text of any kind is never taken. */
  function runEvent(id, msg) {
    const st = open.get(id);
    if (!st || !msg || typeof msg.type !== 'string') return;
    const t = now();
    switch (msg.type) {
      case 'accepted': return event(id, 'intent.accepted', { mode: msg.mode });
      case 'step': return event(id, 'step', { n: msg.n, phase: msg.phase, kind: /^[a-z_]{1,24}$/.test(msg.action?.kind ?? '') ? msg.action.kind : undefined, risk: msg.risk });
      case 'confirm': {
        // a card of the same kind after one was withdrawn by something the person said: offered again
        const at = st.withdrawn.findIndex((w) => w.category === msg.category);
        const prev = at >= 0 ? st.withdrawn.splice(at, 1)[0] : null;
        st.cards.set(msg.id, { t, category: msg.category });
        if (prev) st.nReoffered += 1;
        return event(id, 'card.shown', { id: msg.id, category: msg.category, confirm_by: msg.confirmBy,
          ...(prev ? { reoffered: true, after: prev.id, ms_since_withdrawn: t - prev.t } : {}) });
      }
      case 'question':
        st.cards.set(msg.id, { t, category: 'question' });
        return event(id, 'question.asked', { id: msg.id, n_options: Array.isArray(msg.options) ? msg.options.length : 0 });
      case 'answered': {
        const card = st.cards.get(msg.id);
        const kind = String(msg.id ?? '').startsWith('q') ? 'question' : 'card';
        const what = msg.by === 'steer' ? 'withdrawn' : msg.by === 'timeout' ? 'expired' : 'answered';
        if (what === 'withdrawn') {
          st.nWithdrawn += 1;
          st.withdrawn.push({ id: msg.id, category: card?.category ?? (kind === 'question' ? 'question' : null), t });
        }
        if (what === 'expired') st.nExpired += 1;
        return event(id, `${kind}.${what}`, { id: msg.id, by: msg.by, ...(kind === 'card' ? { allow: msg.allow === true } : {}),
          ...(msg.option ? { option: msg.option } : {}), ...(card ? { ms_open: t - card.t } : {}) });
      }
      case 'steered':
        st.nSteer += 1;
        st.steersAt.push(t);
        return event(id, 'steered', { by: msg.by, n: msg.n });
      case 'state':
        if (msg.brain && typeof msg.brain === 'object') return event(id, 'brain.fallback', { from: msg.brain.from, to: msg.brain.to, model: msg.brain.model, reason: msg.brain.reason });
        return event(id, 'state', { state: msg.state });
      case 'blocked': return event(id, 'blocked', { category: msg.category });
      case 'done': return event(id, 'run.done', { answer_chars: typeof msg.answer === 'string' ? msg.answer.length : undefined, answer_share: msg.answerShare });
      case 'failed': return event(id, 'run.failed', { code: msg.code, reason: msg.reason });
      case 'stopped': return event(id, 'run.stopped', { by: msg.by });
      default: return event(id, 'run.event', { type: msg.type });
    }
  }

  /** Queued steers reached the brain (runs loopDeps.steers): how long the oldest waited. */
  function steersDelivered(id, n) {
    const st = open.get(id);
    if (!st || !(n > 0)) return;
    const t = now();
    const waited = st.steersAt.splice(0, n);
    event(id, 'steer.delivered', { n, ...(waited.length ? { ms_waited: t - waited[0] } : {}) });
  }

  function end(id, fields = {}) {
    const st = open.get(id);
    if (!st) return;
    const t = now();
    const rel = (x) => (x === null ? null : x - st.t0);
    const talk = talkOver(st);
    open.delete(id);
    write(st.file, {
      t, ev: 'end', ...cleanFields(fields),
      ms_total: t - st.t0, ms_accepted: rel(st.acceptedAt), ms_first_step: rel(st.firstStepAt), ms_first_said: rel(st.firstSaidAt),
      steps: st.steps, turns: st.turns, turns_over: talk.over, turns_answered: talk.answered, steers: st.nSteer,
      cards_withdrawn: st.nWithdrawn, cards_reoffered: st.nReoffered, cards_expired: st.nExpired,
      events: st.n, dropped: st.dropped, mem: memNow(),
    });
  }

  /**
   * How a head's request was handled (engine.mjs): `before` is what the run was doing when it
   * arrived. A start that made a run goes into that run's trace; else the trace of the run that
   * was going on, else the engine day's.
   */
  function handled({ op, head, by, before = null, ok, code, ms, run, heard_ms, turn } = {}) {
    const fields = { op, head, by, ok: ok === true, ...(code ? { code } : {}), ms, ...(heard_ms !== undefined ? { heard_ms } : {}),
      ...(typeof turn === 'string' && turn ? { turn } : {}) };
    if (op === 'start' && ok && open.has(run)) return event(run, 'utterance.handled', { ...fields, run_state: 'idle' });
    if (before?.id && open.has(before.id)) return event(before.id, 'utterance.handled', { ...fields, run_state: before.state });
    return event(engineId(), 'utterance.handled', { ...fields, run_state: before?.state ?? 'idle' });
  }

  return {
    dir,
    begin: guard(begin),
    event: guard(event),
    ambient: guard(ambient),
    runEvent: guard(runEvent),
    steersDelivered: guard(steersDelivered),
    end: guard(end),
    handled: guard(handled),
    /** Engine start: the memory reading, the experiment id and a prune. */
    engineStart: guard((fields = {}) => {
      readExperimentNow();
      ambient('engine.start', { ...fields, mem: memNow() });
      maybePrune(true);
    }),
    engineStop: guard(() => ambient('engine.stop', { mem: memNow() })),
    /** Remove traces older than TRACE_KEEP_DAYS now (tests; the engine uses the daily one). */
    prune: () => {
      lastPrune = now();
      const p = queue.then(pruneNow);
      queue = p.then(() => {}, () => {});
      return p.catch(() => 0);
    },
    /** Resolves when every queued write has been tried (never rejects). */
    flush: () => queue.then(() => {}, () => {}),
    /** Open trace ids (tests). */
    openIds: () => [...open.keys()],
  };
}

/** A tracer that records nothing (engines and tests without tracing). */
export const NOOP_TRACER = Object.freeze({
  dir: null, begin() {}, event() {}, ambient() {}, runEvent() {}, steersDelivered() {}, end() {}, handled() {},
  engineStart() {}, engineStop() {}, prune: async () => 0, flush: async () => {}, openIds: () => [],
});

// ---------------------------------------------------------------- reading (bin/maslow-trace)

/** `mark` ratings: good / bad, or 1 (worst) to 5. */
export const MARK_RATINGS = Object.freeze(['good', 'bad', '1', '2', '3', '4', '5']);
export const MARK_NOTE_MAX = 200;
const BAD_RATINGS = new Set(['bad', '1', '2']);
/** A run that ended like this counts as failed for `list --failed`. */
const FAILED_OUTCOMES = new Set(['failed', 'blocked']);
const FAILED_STOPS = new Set(['cap', 'idle']);

/**
 * `7d`, `24h`, `30m` as milliseconds; null when it is not one.
 * @param {string} s
 */
export function parseSince(s) {
  const m = /^(\d{1,5})([mhd])$/.exec(String(s ?? ''));
  if (!m) return null;
  return Number(m[1]) * { m: 60_000, h: 3600_000, d: 24 * 3600_000 }[m[2]];
}

/**
 * The records of one trace file, in order (a line that does not parse is skipped).
 * @param {string} file
 * @param {{readFileSync?:Function}} [fs]
 * @returns {object[]}
 */
export function readTrace(file, fs = { readFileSync }) {
  const out = [];
  for (const line of String(fs.readFileSync(file, 'utf8')).split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === 'object' && !Array.isArray(r)) out.push(r);
    } catch { /* a torn last line */ }
  }
  return out;
}

/**
 * One line per trace for `list`: the header, the end record's summary and the latest mark.
 * @param {object[]} records
 */
export function summarize(records) {
  const head = records[0]?.v === TRACE_V ? records[0] : null;
  if (!head) return null;
  const end = [...records].reverse().find((r) => r.ev === 'end') ?? null;
  const marks = records.filter((r) => r.ev === 'mark');
  const mark = marks.at(-1) ?? null;
  const over = end?.turns_over && typeof end.turns_over === 'object' ? Object.values(end.turns_over).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
  const liveWithdrawn = records.filter((r) => r.ev === 'live_confirm.withdrawn').length;
  const s = {
    id: head.trace_id, kind: head.kind, t: head.t, profile: head.profile, experiment: head.experiment ?? null,
    source: head.source ?? null, mode: head.mode ?? null, turn: head.turn ?? null,
    outcome: end?.outcome ?? (head.kind === 'run' ? 'open' : null), code: end?.code ?? null, by: end?.by ?? null,
    ms_total: end?.ms_total ?? null, ms_first_step: end?.ms_first_step ?? null, ms_first_said: end?.ms_first_said ?? null,
    steps: end?.steps ?? null, turns: end?.turns ?? records.filter((r) => r.ev === 'turn.final').length,
    turns_over: over, steers: end?.steers ?? 0, cards_withdrawn: (end?.cards_withdrawn ?? 0) + liveWithdrawn,
    turns_answered: Number(end?.turns_answered) || 0,
    cards_reoffered: end?.cards_reoffered ?? 0, events: records.slice(1).filter((r) => r.ev !== 'end' && r.ev !== 'mark').length,
    rating: mark?.rating ?? null, marks: marks.length,
  };
  s.failed = FAILED_OUTCOMES.has(s.outcome) || (s.outcome === 'stopped' && FAILED_STOPS.has(s.by)) || BAD_RATINGS.has(String(s.rating));
  s.corrected = s.steers > 0 || s.cards_withdrawn > 0;
  return s;
}

const traceFiles = (dir, fs) => {
  try {
    return fs.readdirSync(dir).filter((n) => TRACE_FILE_RE.test(n));
  } catch {
    return [];
  }
};

/**
 * Trace summaries, newest first.
 * @param {string} dir
 * @param {{since?:number|null, failed?:boolean, corrected?:boolean, busy?:boolean, all?:boolean,
 *          limit?:number, now?:number, fs?:object}} [o]  all: engine-day traces too (runs only by default)
 */
export function listTraces(dir, { since = null, failed = false, corrected = false, busy = false, all = false, limit = 50, now: at = Date.now(), fs = { readdirSync, readFileSync } } = {}) {
  const rows = [];
  for (const name of traceFiles(dir, fs)) {
    if (!all && !name.startsWith('r-')) continue;
    let s = null;
    try {
      s = summarize(readTrace(join(dir, name), fs));
    } catch { /* unreadable: skipped */ }
    if (!s) continue;
    if (since !== null && !(s.t >= at - since)) continue;
    if (failed && !s.failed) continue;
    if (corrected && !s.corrected) continue;
    if (busy && !(s.turns_over > 0)) continue;
    rows.push(s);
  }
  rows.sort((a, b) => b.t - a.t);
  return rows.slice(0, Math.max(1, limit));
}

/**
 * The id `latest` stands for (the newest run trace), or `id` itself when it is a trace id.
 * @returns {string|null}
 */
export function resolveTraceId(dir, id = 'latest', fs = { readdirSync, readFileSync }) {
  if (id !== 'latest') return TRACE_ID_RE.test(id) ? id : null;
  return listTraces(dir, { limit: 1, fs })[0]?.id ?? null;
}

/**
 * A run's records, with the engine-day events that carry its Voice turn id (a Voice `turn.final`
 * often arrives before the run it starts), merged in time order and marked `from:'engine'`.
 * @returns {object[]|null} null when there is no such trace
 */
export function showTrace(dir, id, fs = { readdirSync, readFileSync }) {
  let records;
  try {
    records = readTrace(join(dir, `${id}.jsonl`), fs);
  } catch {
    return null;
  }
  const head = records[0];
  if (head?.v !== TRACE_V) return records;
  const turn = typeof head.turn === 'string' && head.turn ? head.turn : null;
  if (!turn || head.kind !== 'run') return records;
  const days = new Set([ymd(head.t), ymd(head.t - 24 * 3600_000)]);
  const extra = [];
  for (const name of traceFiles(dir, fs)) {
    if (!name.startsWith('e-') || !days.has(name.slice(2, 10))) continue;
    try {
      for (const r of readTrace(join(dir, name), fs)) if (r.ev && r.turn === turn) extra.push({ ...r, from: 'engine' });
    } catch { /* unreadable */ }
  }
  if (!extra.length) return records;
  return [head, ...[...records.slice(1), ...extra].sort((a, b) => (a.t ?? 0) - (b.t ?? 0))];
}

/**
 * Add a rating and/or note to a trace (`mark`): one `mark` record appended to its file.
 * @param {string} dir @param {string} id
 * @param {{rating?:string, note?:string, by?:string, now?:number, fs?:object}} m
 * @returns {object} the record written
 */
export function markTrace(dir, id, { rating, note, by = 'cli', now: at = Date.now(), fs = { appendFileSync, existsSync } } = {}) {
  if (!TRACE_ID_RE.test(id ?? '')) throw new Error('not a trace id');
  const file = join(dir, `${id}.jsonl`);
  if (!fs.existsSync(file)) throw new Error(`no trace ${id}`);
  const r = typeof rating === 'string' ? rating.toLowerCase() : undefined;
  if (r !== undefined && !MARK_RATINGS.includes(r)) throw new Error(`rating must be one of ${MARK_RATINGS.join('|')}`);
  const n = typeof note === 'string' ? safeText(note, MARK_NOTE_MAX) : '';
  if (r === undefined && !n) throw new Error('mark needs --rating or --note');
  const record = { t: at, ev: 'mark', ...(r ? { rating: r } : {}), ...(n ? { note: n } : {}), by: /^[a-z]{1,10}$/.test(by) ? by : 'cli' };
  fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
  try {
    (fs.chmodSync ?? chmodSync)(file, 0o600);
  } catch { /* the mark is written; the mode stays as it was */ }
  return record;
}
