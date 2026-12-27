// Long-lived microphone and speaker processes for Hands Live (design §4).
//
//   startMic      `pw-record` raw s16 mono on stdout, cut into fixed frames (100 ms by default)
//   startSpeaker  `pw-cat --playback` raw s16 mono on stdin; counts what has been played, which
//                 barge-in truncation needs (conversation.item.truncate audio_end_ms)
//   aecAvailable  whether the echo-cancel node from config/pipewire/60-maslow-aec.conf exists
//                 (`pw-dump`), which decides between barge-in and half-duplex
//
// Sound stays in memory and is never written to disk; frames are handed to the caller and not
// kept here. Binaries are found on PATH by bare name; `spawn` is injectable so tests never touch
// a microphone or a speaker. Children get only the PipeWire environment (record.mjs audioEnv).

import { spawn as nodeSpawn } from 'node:child_process';
import { audioEnv } from './record.mjs';

export const MIC_BIN = 'pw-record';
export const SPEAKER_BIN = 'pw-cat';
export const DUMP_BIN = 'pw-dump';
/** The echo-cancel nodes (config/pipewire/60-maslow-aec.conf). */
export const AEC_SOURCE = 'maslow.aec.source';
export const AEC_SINK = 'maslow.aec.sink';
export const FRAME_MS = 100;
/** pw-dump output read at most (characters) and how long it may take. */
const DUMP_MAX_CHARS = 8 * 1024 * 1024;
const DUMP_TIMEOUT_MS = 3000;
/** The longest audio queued for the speaker before writes are refused (a stuck player). */
export const MAX_QUEUED_MS = 60_000;

/** Bytes per millisecond of s16 mono at `rate`. 24 kHz -> 48. */
export const bytesPerMs = (rate) => (rate * 2) / 1000;

/** pw-record arguments. */
export function micArgs({ target, rate }) {
  return [...(target ? ['--target', target] : []), '--rate', String(rate), '--channels', '1', '--format', 's16', '--raw', '-'];
}

/** pw-cat playback arguments. */
export function speakerArgs({ target, rate }) {
  return ['--playback', ...(target ? ['--target', target] : []), '--rate', String(rate), '--channels', '1', '--format', 's16', '--raw', '-'];
}

const kill = (child, sig) => {
  try {
    child?.kill(sig);
  } catch { /* gone */ }
};

/**
 * Start the microphone.
 * @param {{target?:string|null, rate:number, spawn?:Function, env?:object, bin?:string, frameMs?:number}} o
 * @returns {{onFrame(fn:(pcm:Buffer) => void):void, onEnd(fn:() => void):void, stop():void, running():boolean}}
 *   Frames are exactly frameMs long. `onEnd` fires once when pw-record exits by itself (no mic).
 */
export function startMic({ target = null, rate, spawn = nodeSpawn, env = process.env, bin = MIC_BIN, frameMs = FRAME_MS }) {
  const frameBytes = Math.round(bytesPerMs(rate) * frameMs);
  let pending = Buffer.alloc(0);
  let frameFn = () => {};
  let endFn = null;
  let stopped = false;
  let exited = false;
  let child = null;
  const onExit = () => {
    if (exited) return;
    exited = true;
    pending.fill(0);
    pending = Buffer.alloc(0);
    if (!stopped && endFn) {
      try {
        endFn();
      } catch { /* the owner's bug */ }
    }
  };
  try {
    child = spawn(bin, micArgs({ target, rate }), { stdio: ['ignore', 'pipe', 'ignore'], env: audioEnv(env), shell: false });
  } catch {
    child = null;
  }
  if (!child) queueMicrotask(onExit);
  else {
    child.stdout?.on('data', (c) => {
      if (stopped) return;
      pending = pending.length ? Buffer.concat([pending, c]) : Buffer.from(c);
      while (pending.length >= frameBytes) {
        const f = Buffer.from(pending.subarray(0, frameBytes));
        pending = pending.subarray(frameBytes);
        try {
          frameFn(f);
        } catch { /* the owner's bug */ }
      }
    });
    child.stdout?.on('error', () => {});
    child.on('error', onExit);
    child.on('close', onExit);
  }
  return {
    onFrame(fn) {
      frameFn = fn;
    },
    onEnd(fn) {
      endFn = fn;
    },
    running: () => !exited && !stopped,
    stop() {
      if (stopped) return;
      stopped = true;
      kill(child, 'SIGTERM');
      pending.fill(0);
      pending = Buffer.alloc(0);
    },
  };
}

/**
 * Start the speaker. The player process starts on the first write and again after a flush.
 * Played time is estimated from a playback clock: audio written while idle starts now, audio
 * written while playing queues after what is already queued.
 * @param {{target?:string|null, rate:number, spawn?:Function, env?:object, bin?:string, clock?:{now:() => number}}} o
 * @returns {{write(pcm:Buffer):boolean, flush():void, playedMs():number, queuedMs():number,
 *            busy():boolean, endsAt():number, failed():boolean, stop():void}}
 *   playedMs: milliseconds of audio played since the speaker started (it keeps counting across
 *   flushes; a flush drops what was not played). busy: audio is still queued.
 */
export function startSpeaker({ target = null, rate, spawn = nodeSpawn, env = process.env, bin = SPEAKER_BIN, clock = { now: Date.now } }) {
  const bpm = bytesPerMs(rate);
  let child = null;
  let stopped = false;
  /** pw-cat could not start (missing, or refused): never tried again (review #18). */
  let failed = false;
  /** Milliseconds of audio played before the current queue. */
  let doneMs = 0;
  /** The current queue: when it started playing and how much audio it holds. */
  let qStart = 0;
  let qMs = 0;
  const now = () => clock.now();
  const settle = () => {
    // fold a finished queue into doneMs
    if (qMs && now() >= qStart + qMs) {
      doneMs += qMs;
      qMs = 0;
    }
  };
  const ensure = () => {
    if (child || stopped || failed) return child;
    try {
      child = spawn(bin, speakerArgs({ target, rate }), { stdio: ['pipe', 'ignore', 'ignore'], env: audioEnv(env), shell: false });
    } catch {
      child = null;
      failed = true;
      return null;
    }
    const me = child;
    me.stdin?.on('error', () => {});
    // 'error' is a spawn failure (ENOENT) or a kill that failed: stop trying, the caller falls back
    me.on('error', () => {
      failed = true;
      if (child === me) child = null;
    });
    me.on('close', () => {
      if (child === me) child = null;
    });
    return child;
  };
  const playedNow = () => {
    settle();
    return doneMs + (qMs ? Math.max(0, Math.min(qMs, now() - qStart)) : 0);
  };
  return {
    write(pcm) {
      if (stopped || failed || !pcm?.length) return false;
      settle();
      const ms = pcm.length / bpm;
      if (qMs && qStart + qMs - now() > MAX_QUEUED_MS) return false;
      const c = ensure();
      if (!c?.stdin) return false;
      try {
        c.stdin.write(pcm);
      } catch {
        return false;
      }
      if (!qMs) qStart = now();
      qMs += ms;
      return true;
    },
    flush() {
      const played = playedNow();
      doneMs = played;
      qMs = 0;
      const c = child;
      child = null;
      kill(c, 'SIGKILL');
    },
    playedMs: () => Math.round(playedNow()),
    queuedMs() {
      settle();
      return qMs ? Math.max(0, qStart + qMs - now()) : 0;
    },
    busy() {
      settle();
      return qMs > 0;
    },
    /** Whether the player could not start; writes are refused from then on. */
    failed: () => failed,
    /** When the queued audio ends (clock ms); now or earlier when idle. */
    endsAt: () => (qMs ? qStart + qMs : now()),
    stop() {
      if (stopped) return;
      stopped = true;
      const c = child;
      child = null;
      qMs = 0;
      kill(c, 'SIGKILL');
    },
  };
}

/**
 * Whether the echo-cancel source node exists (pw-dump). False when pw-dump is missing, slow or
 * says something unexpected.
 * @param {{spawn?:Function, env?:object, bin?:string, node?:string, timeoutMs?:number}} [o]
 * @returns {Promise<boolean>}
 */
export function aecAvailable({ spawn = nodeSpawn, env = process.env, bin = DUMP_BIN, node = AEC_SOURCE, timeoutMs = DUMP_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    let out = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      kill(child, 'SIGKILL');
      resolve(v);
    };
    const t = setTimeout(() => finish(false), timeoutMs);
    t.unref?.();
    try {
      child = spawn(bin, [], { stdio: ['ignore', 'pipe', 'ignore'], env: audioEnv(env), shell: false });
    } catch {
      finish(false);
      return;
    }
    child.stdout?.on('data', (c) => {
      out += c.toString();
      if (out.length > DUMP_MAX_CHARS) finish(false);
    });
    child.stdout?.on('error', () => {});
    child.on('error', () => finish(false));
    child.on('close', () => {
      let list;
      try {
        list = JSON.parse(out);
      } catch {
        finish(false);
        return;
      }
      finish(Array.isArray(list) && list.some((o) => o?.type === 'PipeWire:Interface:Node' && o?.info?.props?.['node.name'] === node));
    });
  });
}
