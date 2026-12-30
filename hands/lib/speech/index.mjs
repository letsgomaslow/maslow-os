// Push-to-talk and spoken results (HUB-PLAN-2026-12-24 §2 "Speech pipeline", §3.4, Phase 4).
//
//   listen start   record from the default PipeWire source (record.mjs); stops anything Hands is saying
//   listen stop    transcribe (stt.mjs), then `deliver(text)`: the engine starts a run by:"voice" or
//                  steers the running one
//   listen cancel  throw the recording away
//   speak(say)     a finished run's or a question's short line, through OpenRouter TTS and pw-play,
//                  espeak-ng when that fails (tts.mjs)
//
// Speech is for the desktop profile only: off on a kiosk profile, and off whenever the Omarchy
// `kiosk` toggle flag exists, whatever settings.json says (HUB-PLAN §2 "Security gap"). The engine
// accepts `listen` only on the overlay's ui connection (engine.mjs).
//
// The OpenRouter key is the brain's (Secret Service `maslow-voice`/`openrouter`), read per request
// and dropped. Transcripts and keys are never logged; status shows the last transcript only (capped).
// An idle Speech holds no timers and no children.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { stateHome } from '../paths.mjs';
import { speechOf } from '../settings.mjs';
import { keyReader } from '../providers/keyring.mjs';
import { PROVIDER_INFO, SPEECH_HEARD_MAX } from '../protocol.mjs';
import { HandsError } from '../server/socket.mjs';
import { startRecording } from './record.mjs';
import { transcribe } from './stt.mjs';
import { synthesize, playWav, espeak, spokenText } from './tts.mjs';

/** The Omarchy toggle flag `kiosk-mode on` sets (kiosk/bin/kiosk-mode FLAG_DIR). */
export const kioskFlag = (env = process.env) => join(stateHome(env), 'omarchy', 'toggles', 'kiosk');

/**
 * The speech settings in force: speechOf(settings), and off while the kiosk flag exists.
 * @param {object} settings
 * @param {{env?:object, exists?:(p:string) => boolean}} [o]
 */
export function speechSettings(settings, { env = process.env, exists = existsSync } = {}) {
  const sp = speechOf(settings);
  if (!sp.enabled) return sp;
  let kiosk = true;
  try {
    kiosk = exists(kioskFlag(env)) === true;
  } catch {
    kiosk = true; // cannot tell: treat as a kiosk
  }
  return kiosk ? { ...sp, enabled: false } : sp;
}

/** Short error codes in status.speech.error. */
export const SPEECH_ERRORS = Object.freeze(['no_key', 'keyring_locked', 'no_mic', 'too_short', 'stt_failed', 'no_speech', 'start_refused',
  // Hands Live (live.mjs): the realtime session could not open or was lost; push-to-talk still works
  'live_unavailable']);

/**
 * @param {{settings:() => object, env?:object, spawn?:Function, fetch?:typeof fetch,
 *          readKey?:() => Promise<{state:string, key?:string}>, exists?:(p:string) => boolean,
 *          timers?:{setTimeout:Function, clearTimeout:Function},
 *          deliver:(text:string) => Promise<unknown>|unknown, onChange?:(view:object) => void,
 *          log?:{info:Function}, trace?:(ev:string, fields:object) => void}} o
 *   trace: trace.v1 events (turn.final, said); observe only
 */
export function createSpeech({
  settings, env = process.env, spawn = nodeSpawn, fetch: fetchFn = globalThis.fetch,
  readKey = keyReader(PROVIDER_INFO.openrouter.keyAccount), exists = existsSync,
  timers = { setTimeout, clearTimeout }, deliver, onChange = () => {}, log, trace = null,
}) {
  let state = 'idle';
  let heard = null;
  let error = null;
  /** The recording in progress, or null. */
  let rec = null;
  /** Bumped by every start and cancel: a transcription from an older press is dropped. */
  let gen = 0;
  /** What Hands is saying now: {ac, player}, or null. */
  let talk = null;
  /** trace.v1 (lib/trace.mjs, via engine.mjs): observe only. */
  const note = (ev, fields) => {
    try {
      trace?.(ev, fields);
    } catch { /* tracing is best effort */ }
  };

  const cfg = () => {
    try {
      return speechSettings(settings(), { env, exists });
    } catch {
      return { ...speechOf({}), enabled: false };
    }
  };
  const view = () => ({ enabled: cfg().enabled, state, heard, error });
  const set = (patch) => {
    if ('state' in patch) state = patch.state;
    if ('heard' in patch) heard = patch.heard;
    if ('error' in patch) error = patch.error;
    try {
      onChange(view());
    } catch { /* status is best effort */ }
  };
  const fail = (code) => set({ state: 'error', error: code });

  /** Stop speaking at once (a new press, close). */
  function hush() {
    const t = talk;
    talk = null;
    if (!t) return;
    t.ac.abort();
    try {
      t.player?.stop();
    } catch { /* gone */ }
  }

  async function key() {
    let r;
    try {
      r = await readKey();
    } catch {
      r = { state: 'error' };
    }
    if (r?.state === 'ready' && typeof r.key === 'string' && r.key) return { key: r.key };
    return { code: r?.state === 'keyring_locked' ? 'keyring_locked' : 'no_key' };
  }

  /** Transcribe recording `r` (press `g`) and hand the text on. */
  async function finish(r, g, c) {
    const out = await r.stop();
    if (g !== gen) return;
    if (!out.ok) return fail(out.code);
    const k = await key();
    if (g !== gen) return;
    if (!k.key) {
      out.wav.fill(0);
      return fail(k.code);
    }
    let text = '';
    try {
      text = await transcribe({ wav: out.wav, model: c.sttModel, key: k.key, fetch: fetchFn });
    } catch (e) {
      if (g !== gen) return;
      log?.info?.('speech to text failed', { reason: typeof e?.error === 'string' || typeof e?.error === 'number' ? e.error : 'error' });
      return fail('stt_failed');
    } finally {
      out.wav.fill(0);
    }
    if (g !== gen) return;
    if (!text) return fail('no_speech');
    // the person's words (kept on the laptop profile only; push-to-talk is desktop only anyway)
    note('turn.final', { head: 'ptt', text });
    set({ state: 'transcribing', heard: text.slice(0, SPEECH_HEARD_MAX), error: null });
    try {
      await deliver(text);
    } catch (e) {
      if (g !== gen) return;
      log?.info?.('voice start refused', { code: typeof e?.code === 'string' ? e.code : 'error' });
      return fail('start_refused');
    }
    if (g === gen && state === 'transcribing') set({ state: 'idle' });
  }

  return {
    view,
    /**
     * `listen {action}`. Throws NOT_ALLOWED when speech is off here (start and stop; cancel always works).
     * @param {'start'|'stop'|'cancel'} action
     * @returns {{state:string}}
     */
    listen(action) {
      if (action === 'cancel') {
        gen += 1;
        const r = rec;
        rec = null;
        r?.cancel();
        if (state === 'listening' || state === 'transcribing') set({ state: 'idle' });
        return { state };
      }
      const c = cfg();
      if (!c.enabled) {
        if (rec) {
          gen += 1;
          rec.cancel();
          rec = null;
          set({ state: 'idle' });
        }
        throw new HandsError('NOT_ALLOWED', 'speech is off on this computer');
      }
      if (action === 'start') {
        hush();
        if (rec) return { state };
        gen += 1;
        const g = gen;
        const r = startRecording({ maxSeconds: c.maxSeconds, spawn, env, timers });
        rec = r;
        // the cap (or a missing microphone) ended it: use what was recorded
        r.onEnd(() => {
          if (rec !== r || g !== gen) return;
          rec = null;
          set({ state: 'transcribing' });
          finish(r, g, c).catch(() => fail('stt_failed'));
        });
        set({ state: 'listening', error: null });
        return { state };
      }
      if (action === 'stop') {
        const r = rec;
        if (!r) return { state };
        rec = null;
        const g = gen;
        set({ state: 'transcribing' });
        // replies at once: the overlay's other requests on this connection must not wait for the network
        finish(r, g, c).catch(() => fail('stt_failed'));
        return { state };
      }
      throw new HandsError('INVALID_REQUEST', 'unknown listen action');
    },

    /**
     * Speak a run's short line (done, failed, a question) when speech and speakResults are on.
     * Never while recording. A newer line or a press cuts the current one off.
     * @param {unknown} say
     * @returns {Promise<void>}
     */
    async speak(say) {
      const c = cfg();
      if (!c.enabled || !c.speakResults || rec) return;
      const text = spokenText(say);
      if (!text) return;
      hush();
      const me = { ac: new AbortController(), player: null };
      talk = me;
      // a run's own line (done, failed, a question): its length only
      note('said', { head: 'engine_tts', chars: text.length });
      set({ state: 'speaking' });
      let ok = false;
      try {
        const k = await key();
        if (!k.key) throw new Error('no key');
        const wav = await synthesize({ text, model: c.ttsModel, voice: c.voice, key: k.key, fetch: fetchFn, signal: me.ac.signal });
        if (talk !== me) return;
        me.player = playWav({ wav, spawn, env, timers });
        ok = await me.player.done;
      } catch {
        ok = false;
      }
      if (talk !== me) return;
      if (!ok) {
        me.player = espeak({ text, spawn, env, timers });
        await me.player.done;
      }
      if (talk === me) {
        talk = null;
        if (state === 'speaking') set({ state: 'idle' });
      }
    },

    /** Engine stop: drop the recording and stop speaking. */
    close() {
      gen += 1;
      rec?.cancel();
      rec = null;
      hush();
    },
  };
}
