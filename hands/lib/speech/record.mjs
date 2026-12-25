// Push-to-talk recording (HUB-PLAN-2026-12-24 Phase 4.2).
//
// `pw-record` reads the default PipeWire source as raw 16 kHz mono s16 on its stdout; the WAV
// header is added here. The sound is kept in memory only (never a file), and it is capped twice:
// `--sample-count` stops pw-record at speech.maxSeconds, and a timer kills it shortly after in case
// it does not. Bytes over the cap are dropped. The buffers are zeroed once the WAV is built or the
// recording is thrown away.
//
// pw-record is found on PATH by bare name, like wtype and grim elsewhere in the engine; `spawn`
// is injectable so tests never touch a microphone.

import { spawn as nodeSpawn } from 'node:child_process';

export const RECORD_BIN = 'pw-record';
export const RECORD_RATE = 16000;
export const RECORD_CHANNELS = 1;
/** Bytes per sample (s16). */
const SAMPLE_BYTES = 2;
/** Shorter than this is a slip of the finger, not a request. */
export const MIN_RECORD_MS = 300;
/** How long stop() waits for pw-record to exit after SIGINT before it kills it. */
export const STOP_GRACE_MS = 2000;
/** Slack after maxSeconds before the cap timer kills pw-record. */
const CAP_SLACK_MS = 500;
/** Environment a PipeWire client needs; nothing else is passed on. */
const CHILD_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'LANG', 'XDG_RUNTIME_DIR', 'PIPEWIRE_RUNTIME_DIR', 'PIPEWIRE_REMOTE', 'DBUS_SESSION_BUS_ADDRESS']);

/** The environment for an audio child: only CHILD_ENV_KEYS from `env`. */
export function audioEnv(env = process.env) {
  const out = {};
  for (const k of CHILD_ENV_KEYS) if (typeof env?.[k] === 'string') out[k] = env[k];
  return out;
}

/**
 * pw-record's argument list for one recording of at most `maxSeconds`.
 * @param {number} maxSeconds
 * @returns {string[]}
 */
export function recordArgs(maxSeconds) {
  return ['--rate', String(RECORD_RATE), '--channels', String(RECORD_CHANNELS), '--format', 's16',
    '--sample-count', String(RECORD_RATE * maxSeconds), '--raw', '-'];
}

/**
 * A RIFF/WAVE file around little-endian PCM.
 * @param {Buffer} pcm
 * @param {{rate?:number, channels?:number, bits?:number}} [o]
 * @returns {Buffer}
 */
export function wavFromPcm(pcm, { rate = RECORD_RATE, channels = RECORD_CHANNELS, bits = 16 } = {}) {
  const h = Buffer.alloc(44);
  const block = channels * (bits / 8);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * block, 28);
  h.writeUInt16LE(block, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/**
 * Start one recording.
 * @param {{maxSeconds:number, spawn?:Function, env?:object, bin?:string,
 *          timers?:{setTimeout:Function, clearTimeout:Function}}} o
 * @returns {{stop():Promise<{ok:true, wav:Buffer, ms:number}|{ok:false, code:'no_mic'|'too_short'}>,
 *            cancel():void, onEnd(fn:() => void):void}}
 *   `onEnd` fires once when pw-record exits by itself (the cap, or no microphone); not after stop or cancel.
 */
export function startRecording({ maxSeconds, spawn = nodeSpawn, env = process.env, bin = RECORD_BIN, timers = { setTimeout, clearTimeout } }) {
  const maxBytes = RECORD_RATE * RECORD_CHANNELS * SAMPLE_BYTES * maxSeconds;
  const chunks = [];
  let size = 0;
  let exited = false;
  let ending = false;
  let discarded = false;
  let endFn = null;
  let resolveExit;
  const exit = new Promise((r) => { resolveExit = r; });
  const wipe = () => {
    for (const c of chunks.splice(0)) c.fill(0);
    size = 0;
  };

  let child = null;
  try {
    child = spawn(bin, recordArgs(maxSeconds), { stdio: ['ignore', 'pipe', 'ignore'], env: audioEnv(env), shell: false });
  } catch {
    exited = true;
    resolveExit();
  }
  const capTimer = child ? timers.setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch { /* gone */ }
  }, maxSeconds * 1000 + CAP_SLACK_MS) : null;
  capTimer?.unref?.();

  const onExit = () => {
    if (exited) return;
    exited = true;
    if (capTimer) timers.clearTimeout(capTimer);
    resolveExit();
    if (!ending && endFn) {
      try {
        endFn();
      } catch { /* the owner's bug must not break recording */ }
    }
  };
  if (child) {
    child.stdout?.on('data', (c) => {
      if (discarded) return;
      const room = maxBytes - size;
      if (room <= 0) return;
      const piece = Buffer.from(c.length > room ? c.subarray(0, room) : c);
      chunks.push(piece);
      size += piece.length;
    });
    child.stdout?.on('error', () => {});
    // ENOENT (no pw-record): nothing was recorded, so stop() says no_mic
    child.on('error', onExit);
    child.on('close', onExit);
  }

  const kill = (sig) => {
    try {
      child?.kill(sig);
    } catch { /* gone */ }
  };
  const waitExit = async () => {
    if (exited) return;
    kill('SIGINT');
    let t = null;
    await Promise.race([exit, new Promise((r) => { t = timers.setTimeout(r, STOP_GRACE_MS); })]);
    if (t) timers.clearTimeout(t);
    if (!exited) kill('SIGKILL');
  };

  return {
    onEnd(fn) {
      endFn = fn;
    },
    async stop() {
      ending = true;
      await waitExit();
      // nothing recorded: pw-record is missing, or there is no source to read
      if (size === 0) return { ok: false, code: 'no_mic' };
      const ms = Math.round((size / (RECORD_RATE * RECORD_CHANNELS * SAMPLE_BYTES)) * 1000);
      if (ms < MIN_RECORD_MS) {
        wipe();
        return { ok: false, code: 'too_short' };
      }
      const pcm = Buffer.concat(chunks, size);
      wipe();
      const wav = wavFromPcm(pcm);
      pcm.fill(0);
      return { ok: true, wav, ms };
    },
    cancel() {
      ending = true;
      discarded = true;
      if (capTimer) timers.clearTimeout(capTimer);
      kill('SIGKILL');
      wipe();
    },
  };
}
