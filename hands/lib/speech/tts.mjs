// Text to speech through OpenRouter, played with pw-play; espeak-ng when that fails
// (HUB-PLAN-2026-12-24 §3.4, Phase 4.2).
//
// `POST https://openrouter.ai/api/v1/audio/speech` with `{model, input, voice?, response_format:"wav",
// provider}` (the zero-data-retention guard of providers/openrouter.mjs). The host is hard-coded,
// redirects are refused, an error reply's body is never read, and the audio is capped in size.
// The WAV header is read here and the samples go to `pw-play --raw` on stdin, so nothing is
// written to disk and the sample rate is whatever the provider sent.
//
// What is spoken is the run's short line (its `say`, or a question's), cut to SPEAK_MAX_WORDS.
// Page contents never reach here: the caller passes only those lines.
//
// pw-play and espeak-ng are found on PATH by bare name; `spawn` and `fetch` are injectable.

import { spawn as nodeSpawn } from 'node:child_process';
import { PROVIDER_GUARD, OPENROUTER_HOST, validModelId } from '../providers/openrouter.mjs';
import { ProviderError, toProviderError } from '../providers/errors.mjs';
import { safeText } from '../log.mjs';
import { audioEnv } from './record.mjs';
import { toWords } from './numwords.mjs';

export const TTS_URL = `https://${OPENROUTER_HOST}/api/v1/audio/speech`;
export const TTS_TIMEOUT_MS = 20_000;
/** Largest audio reply accepted (about two minutes of 24 kHz mono s16 and more). */
export const MAX_TTS_BYTES = 8 * 1024 * 1024;
/** Spoken lines are cut to this many words. */
export const SPEAK_MAX_WORDS = 60;
export const PLAY_BIN = 'pw-play';
export const ESPEAK_BIN = 'espeak-ng';
/** No playback lasts longer than this; the player is killed after it. */
export const MAX_PLAY_MS = 120_000;

/**
 * The line Hands speaks: plain text (no URLs, no control characters), at most SPEAK_MAX_WORDS.
 * @param {unknown} say
 * @returns {string} '' when there is nothing to say
 */
export function spokenText(say) {
  const words = safeText(say, 600).split(' ').filter(Boolean);
  if (!words.length) return '';
  return words.length > SPEAK_MAX_WORDS ? `${words.slice(0, SPEAK_MAX_WORDS).join(' ')}…` : words.join(' ');
}

/** pw-play `--format` names for WAV sample formats (PCM by bit depth, IEEE float 32). */
const PCM_FORMATS = { 8: 'u8', 16: 's16', 24: 's24', 32: 's32' };

/**
 * Read a WAV file's format and sample data.
 * @param {Buffer} buf
 * @returns {{format:string, rate:number, channels:number, data:Buffer}|null} null when it is not
 *   a WAV pw-play can take raw
 */
export function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let len = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && len >= 16 && body + 16 <= buf.length) {
      let tag = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const rate = buf.readUInt32LE(body + 4);
      const bits = buf.readUInt16LE(body + 14);
      // WAVE_FORMAT_EXTENSIBLE: the real tag is the first two bytes of the sub-format GUID
      if (tag === 0xfffe && len >= 40 && body + 26 <= buf.length) tag = buf.readUInt16LE(body + 24);
      let format = null;
      if (tag === 1) format = PCM_FORMATS[bits] ?? null;
      else if (tag === 3 && bits === 32) format = 'f32';
      if (!format || channels < 1 || channels > 8 || rate < 8000 || rate > 192000) return null;
      fmt = { format, rate, channels };
    } else if (id === 'data') {
      if (!fmt) return null;
      // streamed WAVs may carry 0 or 0xFFFFFFFF here: take what is there
      if (len === 0 || body + len > buf.length) len = buf.length - body;
      return { ...fmt, data: buf.subarray(body, body + len) };
    }
    off = body + len + (len % 2);
  }
  return null;
}

/**
 * Ask OpenRouter for the WAV of `text`.
 * @param {{text:string, model:string, voice?:string|null, key:string, fetch?:typeof fetch,
 *          signal?:AbortSignal, timeoutMs?:number}} o
 * @returns {Promise<Buffer>}
 * @throws {ProviderError}
 */
export async function synthesize({ text, model, voice = null, key, fetch: fetchFn = globalThis.fetch, signal, timeoutMs = TTS_TIMEOUT_MS }) {
  if (!validModelId(model)) throw new ProviderError('bad_model');
  if (typeof key !== 'string' || !key) throw new ProviderError('no_key');
  // Hands Live WIRING.md 5: numbers are spoken as words ("$1,078.97" -> "one thousand seventy-eight dollars and
  // ninety-seven cents"), so the TTS voice never rounds or misreads a figure; captions keep the digits
  const body = { model, input: toWords(text) || text, response_format: 'wav', provider: { ...PROVIDER_GUARD } };
  if (voice) body.voice = voice;
  const timeout = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetchFn(TTS_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'x-title': 'Maslow Hands', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (e) {
    throw toProviderError(e);
  }
  if (!res.ok) throw new ProviderError(Number(res.status) || 'error');
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_TTS_BYTES) throw new ProviderError('too_large');
  let buf;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw toProviderError(e);
  }
  if (buf.length > MAX_TTS_BYTES) throw new ProviderError('too_large');
  return buf;
}

/**
 * Run one audio child; `done` resolves true when it exits 0. `stop()` kills it at once.
 * @returns {{done:Promise<boolean>, stop():void}}
 */
function runPlayer(spawn, bin, args, input, { env, timers }) {
  let child;
  try {
    child = spawn(bin, args, { stdio: ['pipe', 'ignore', 'ignore'], env: audioEnv(env), shell: false });
  } catch {
    return { done: Promise.resolve(false), stop() {} };
  }
  let stopped = false;
  const kill = () => {
    try {
      child.kill('SIGKILL');
    } catch { /* gone */ }
  };
  const cap = timers.setTimeout(kill, MAX_PLAY_MS);
  cap?.unref?.();
  const done = new Promise((resolve) => {
    let settled = false;
    const end = (ok) => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(cap);
      resolve(ok && !stopped);
    };
    child.on('error', () => end(false));
    child.on('close', (code) => end(code === 0));
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
  return {
    done,
    stop() {
      stopped = true;
      kill();
    },
  };
}

/**
 * Play a WAV through pw-play (raw samples on stdin).
 * @param {{wav:Buffer, spawn?:Function, env?:object, timers?:object}} o
 * @returns {{done:Promise<boolean>, stop():void}} done is false when the WAV is unusable or pw-play failed
 */
export function playWav({ wav, spawn = nodeSpawn, env = process.env, timers = { setTimeout, clearTimeout } }) {
  const w = parseWav(wav);
  if (!w || !w.data.length) return { done: Promise.resolve(false), stop() {} };
  const args = ['--raw', '--rate', String(w.rate), '--channels', String(w.channels), '--format', w.format, '-'];
  return runPlayer(spawn, PLAY_BIN, args, w.data, { env, timers });
}

/**
 * Say `text` with espeak-ng (the fallback; the text goes on stdin, never on the command line).
 * @param {{text:string, spawn?:Function, env?:object, timers?:object}} o
 * @returns {{done:Promise<boolean>, stop():void}}
 */
export function espeak({ text, spawn = nodeSpawn, env = process.env, timers = { setTimeout, clearTimeout } }) {
  return runPlayer(spawn, ESPEAK_BIN, ['--stdin'], `${toWords(text) || text}\n`, { env, timers });
}
