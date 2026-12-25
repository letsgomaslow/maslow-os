// HUB-PLAN-2026-12-24 Phase 4: push-to-talk and spoken results (lib/speech, the `listen` op, the
// `speech` settings block, status.speech, and the by:"voice" start rule).
// Every child (pw-record, pw-play, espeak-ng) and every fetch is faked: no microphone, no speaker,
// no network. The "recording" is fixed fake PCM bytes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { speechOf, speechProblems, validate, defaults, SPEECH_DEFAULTS } from '../lib/settings.mjs';
import { validateRequest, OPS, SPEECH_STATES } from '../lib/protocol.mjs';
import { PROVIDER_GUARD } from '../lib/providers/openrouter.mjs';
import { startRecording, recordArgs, wavFromPcm, audioEnv, RECORD_RATE } from '../lib/speech/record.mjs';
import { transcribe, STT_URL } from '../lib/speech/stt.mjs';
import { synthesize, parseWav, playWav, espeak, spokenText, TTS_URL, SPEAK_MAX_WORDS } from '../lib/speech/tts.mjs';
import { createSpeech, speechSettings, kioskFlag } from '../lib/speech/index.mjs';
import { createEngine } from '../lib/engine.mjs';
import { request, stream } from '../lib/server/socket.mjs';
import { createScriptedProvider } from '../lib/providers/scripted.mjs';
import { createStatus } from '../lib/server/status.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  for (let k = 0; k < 600; k++) {
    if (pred()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ------------------------------------------------------------ fakes

/** One second of a 440 Hz tone, 16 kHz mono s16: the "recorded" speech. */
const FAKE_PCM = (() => {
  const b = Buffer.alloc(RECORD_RATE * 2);
  for (let i = 0; i < RECORD_RATE; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / RECORD_RATE)), i * 2);
  return b;
})();
/** What a TTS provider sends back: a 24 kHz mono WAV. */
const FAKE_TTS_WAV = wavFromPcm(Buffer.alloc(4800, 1), { rate: 24000, channels: 1, bits: 16 });

/** A fake child_process.spawn. `script[bin]` decides what each child does. */
function fakeSpawn(script = {}) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { written: [], end(d) { if (d !== undefined) this.written.push(d); c.emit('stdin-end'); } });
    c.killed = [];
    let closed = false;
    c.close = (code = 0) => {
      if (closed) return;
      closed = true;
      setImmediate(() => c.emit('close', code));
    };
    c.kill = (sig) => {
      c.killed.push(sig);
      c.close(sig === 'SIGINT' ? 0 : null);
      return true;
    };
    const rec = { bin, args, opts, child: c };
    calls.push(rec);
    const s = script[bin];
    if (s === 'enoent') {
      setImmediate(() => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
    } else if (typeof s === 'function') {
      s(c, rec);
    } else if (bin === 'pw-record') {
      // records the fake PCM in two chunks, then waits for SIGINT
      setImmediate(() => {
        c.stdout.emit('data', FAKE_PCM.subarray(0, 16000));
        c.stdout.emit('data', FAKE_PCM.subarray(16000));
      });
    } else {
      // players finish as soon as their input ends
      c.on('stdin-end', () => c.close(0));
    }
    return c;
  };
  return { spawn, calls, of: (bin) => calls.filter((x) => x.bin === bin) };
}

/** A fake fetch: STT answers `{text}`, TTS answers a WAV. */
function fakeFetch({ text = 'open the quotes', sttStatus = 200, ttsStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url === STT_URL) {
      if (sttStatus !== 200) return { ok: false, status: sttStatus, text: async () => { throw new Error('error bodies are never read'); } };
      return { ok: true, status: 200, text: async () => JSON.stringify({ text }) };
    }
    if (url === TTS_URL) {
      if (ttsStatus !== 200) return { ok: false, status: ttsStatus, arrayBuffer: async () => { throw new Error('error bodies are never read'); } };
      return { ok: true, status: 200, headers: new Map([['content-length', String(FAKE_TTS_WAV.length)]]), arrayBuffer: async () => FAKE_TTS_WAV.buffer.slice(FAKE_TTS_WAV.byteOffset, FAKE_TTS_WAV.byteOffset + FAKE_TTS_WAV.length) };
    }
    throw new Error(`unexpected url ${url}`);
  };
  return { fetch, calls, of: (u) => calls.filter((c) => c.url === u) };
}
const KEY = 'sk-or-test-key';
const readKey = async () => ({ state: 'ready', key: KEY });

// ------------------------------------------------------------ settings

test('speech settings: defaults, desktop only, kiosk forces it off', () => {
  assert.deepEqual(SPEECH_DEFAULTS, {
    enabled: false, sttModel: 'openai/whisper-large-v3-turbo', ttsModel: 'google/gemini-3.8-flash-tts',
    voice: null, speakResults: true, maxSeconds: 30,
  });
  assert.deepEqual(speechOf({}), { ...SPEECH_DEFAULTS });
  assert.equal(speechOf({ profile: 'desktop' }).enabled, false, 'off by default on a desktop');
  assert.equal(speechOf({ profile: 'desktop', speech: { enabled: true } }).enabled, true);
  assert.equal(speechOf({ profile: 'kiosk', speech: { enabled: true } }).enabled, false, 'a kiosk profile forces speech off');
  assert.equal(speechOf({ speech: { enabled: true } }).enabled, false, 'no profile means kiosk');
  const s = speechOf({ profile: 'desktop', speech: { enabled: true, voice: 'alloy', maxSeconds: 12.7, speakResults: false } });
  assert.equal(s.voice, 'alloy');
  assert.equal(s.maxSeconds, 12);
  assert.equal(s.speakResults, false);
  assert.equal(speechOf({ speech: { maxSeconds: 99 } }).maxSeconds, 30, 'out of range falls back');
});

test('speech settings: validation like OpenRouter model ids, 5..60 s, unknown keys refused', () => {
  assert.deepEqual(speechProblems(undefined), []);
  assert.deepEqual(speechProblems({ ...SPEECH_DEFAULTS, enabled: true, voice: 'nova' }), []);
  assert.deepEqual(speechProblems('on'), ['speech: not an object']);
  assert.match(speechProblems({ sttModel: 'Not A Model' })[0], /sttModel/);
  assert.match(speechProblems({ ttsModel: 'openai/tts:free' })[0], /ttsModel/, ':free is refused like the brain');
  assert.match(speechProblems({ maxSeconds: 4 })[0], /maxSeconds/);
  assert.match(speechProblems({ maxSeconds: 61 })[0], /maxSeconds/);
  assert.deepEqual(speechProblems({ maxSeconds: 60 }), []);
  assert.match(speechProblems({ voice: 'a b' })[0], /voice/);
  assert.match(speechProblems({ enabled: 'yes' })[0], /enabled/);
  assert.match(speechProblems({ realtime: true })[0], /unknown key/);
  const base = { ...defaults(), allowedSites: [] };
  assert.equal(validate({ ...base, profile: 'desktop', speech: { enabled: true } }).ok, true);
  assert.equal(validate({ ...base, speech: { enabled: true } }).ok, true, 'a kiosk file with the block is valid (speech stays off)');
  assert.equal(validate({ ...base, speech: { sttModel: 'x' } }).ok, false);
});

test('speechSettings: the Omarchy kiosk flag turns speech off whatever settings say', () => {
  const env = { XDG_STATE_HOME: '/state' };
  const on = { profile: 'desktop', speech: { enabled: true } };
  assert.equal(kioskFlag(env), '/state/omarchy/toggles/kiosk');
  assert.equal(speechSettings(on, { env, exists: () => false }).enabled, true);
  assert.equal(speechSettings(on, { env, exists: (p) => p === '/state/omarchy/toggles/kiosk' }).enabled, false);
  assert.equal(speechSettings(on, { env, exists: () => { throw new Error('EACCES'); } }).enabled, false, 'cannot tell: off');
});

test('protocol: listen {action} is an op; status.speech states', () => {
  assert.ok(OPS.includes('listen'));
  for (const action of ['start', 'stop', 'cancel']) assert.deepEqual(validateRequest({ v: 1, op: 'listen', action }).req, { op: 'listen', action });
  assert.equal(validateRequest({ v: 1, op: 'listen' }).ok, false);
  assert.equal(validateRequest({ v: 1, op: 'listen', action: 'record' }).ok, false);
  assert.deepEqual([...SPEECH_STATES], ['idle', 'listening', 'transcribing', 'speaking', 'error']);
});

// ------------------------------------------------------------ record

test('record: pw-record raw 16 kHz mono, capped by sample count; the WAV is built in memory', async () => {
  const f = fakeSpawn();
  const r = startRecording({ maxSeconds: 30, spawn: f.spawn, env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1', OPENROUTER_KEY: 'x' } });
  await sleep(5);
  const out = await r.stop();
  const [call] = f.of('pw-record');
  assert.deepEqual(call.args, recordArgs(30));
  assert.deepEqual(call.args, ['--rate', '16000', '--channels', '1', '--format', 's16', '--sample-count', '480000', '--raw', '-']);
  assert.deepEqual(call.opts.env, { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1' }, 'only the audio environment');
  assert.equal(call.opts.shell, false);
  assert.deepEqual(call.child.killed, ['SIGINT']);
  assert.equal(out.ok, true);
  assert.equal(out.ms, 1000);
  const w = parseWav(out.wav);
  assert.deepEqual({ format: w.format, rate: w.rate, channels: w.channels }, { format: 's16', rate: 16000, channels: 1 });
  assert.ok(w.data.equals(FAKE_PCM));
});

test('record: bytes past maxSeconds are dropped; pw-record ending by itself fires onEnd', async () => {
  const f = fakeSpawn({
    'pw-record': (c) => setImmediate(() => {
      for (let k = 0; k < 7; k++) c.stdout.emit('data', Buffer.alloc(32000, 1)); // 7 s
      c.close(0);
    }),
  });
  const r = startRecording({ maxSeconds: 5, spawn: f.spawn });
  let ended = 0;
  r.onEnd(() => { ended += 1; });
  await until(() => ended === 1, 'onEnd');
  const out = await r.stop();
  assert.equal(out.ms, 5000, 'capped at 5 s');
  assert.equal(out.wav.length, 44 + 5 * 32000);
});

test('record: no pw-record is no_mic; a tap is too_short; cancel kills and keeps nothing', async () => {
  const none = startRecording({ maxSeconds: 5, spawn: fakeSpawn({ 'pw-record': 'enoent' }).spawn });
  await sleep(5);
  assert.deepEqual(await none.stop(), { ok: false, code: 'no_mic' });
  const tap = startRecording({ maxSeconds: 5, spawn: fakeSpawn({ 'pw-record': (c) => setImmediate(() => c.stdout.emit('data', Buffer.alloc(3200))) }).spawn });
  await sleep(5);
  assert.deepEqual(await tap.stop(), { ok: false, code: 'too_short' });
  const f = fakeSpawn();
  const c = startRecording({ maxSeconds: 5, spawn: f.spawn });
  await sleep(5);
  c.cancel();
  assert.deepEqual(f.of('pw-record')[0].child.killed, ['SIGKILL']);
  assert.equal(audioEnv({ LD_PRELOAD: 'x', HOME: '/h' }).LD_PRELOAD, undefined);
});

// ------------------------------------------------------------ stt / tts

test('stt: multipart to the fixed OpenRouter URL with model, file and the ZDR guard', async () => {
  const f = fakeFetch({ text: '  open   the quotes \n' });
  const text = await transcribe({ wav: wavFromPcm(FAKE_PCM), model: 'openai/whisper-large-v3-turbo', key: KEY, fetch: f.fetch });
  assert.equal(text, 'open the quotes');
  const [c] = f.calls;
  assert.equal(c.url, 'https://openrouter.ai/api/v1/audio/transcriptions');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.redirect, 'error');
  assert.equal(c.init.headers.authorization, `Bearer ${KEY}`);
  const form = c.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('model'), 'openai/whisper-large-v3-turbo');
  assert.deepEqual(JSON.parse(form.get('provider')), { ...PROVIDER_GUARD });
  const file = form.get('file');
  assert.equal(file.type, 'audio/wav');
  assert.equal(file.size, 44 + FAKE_PCM.length);
});

test('stt: an error status throws a reason word only; a bad model or no key never fetches', async () => {
  const f = fakeFetch({ sttStatus: 402 });
  await assert.rejects(transcribe({ wav: Buffer.alloc(50), model: 'openai/whisper-1', key: KEY, fetch: f.fetch }), (e) => e.error === 402 && !String(e.message).includes(KEY));
  const g = fakeFetch();
  await assert.rejects(transcribe({ wav: Buffer.alloc(50), model: 'bad', key: KEY, fetch: g.fetch }), (e) => e.error === 'bad_model');
  await assert.rejects(transcribe({ wav: Buffer.alloc(50), model: 'openai/whisper-1', key: '', fetch: g.fetch }), (e) => e.error === 'no_key');
  assert.equal(g.calls.length, 0);
});

test('tts: JSON body {model, input, voice, response_format wav, provider guard}; pw-play gets raw samples', async () => {
  const f = fakeFetch();
  const wav = await synthesize({ text: 'Done.', model: 'google/gemini-3.8-flash-tts', voice: 'Kore', key: KEY, fetch: f.fetch });
  const [c] = f.calls;
  assert.equal(c.url, 'https://openrouter.ai/api/v1/audio/speech');
  assert.equal(c.init.redirect, 'error');
  assert.deepEqual(JSON.parse(c.init.body), { model: 'google/gemini-3.8-flash-tts', input: 'Done.', response_format: 'wav', provider: { ...PROVIDER_GUARD }, voice: 'Kore' });
  const noVoice = fakeFetch();
  await synthesize({ text: 'x', model: 'google/gemini-3.8-flash-tts', key: KEY, fetch: noVoice.fetch });
  assert.ok(!('voice' in JSON.parse(noVoice.calls[0].init.body)), 'null voice = the model default');
  const s = fakeSpawn();
  const p = playWav({ wav, spawn: s.spawn });
  assert.equal(await p.done, true);
  const [play] = s.of('pw-play');
  assert.deepEqual(play.args, ['--raw', '--rate', '24000', '--channels', '1', '--format', 's16', '-']);
  assert.ok(Buffer.from(play.child.stdin.written[0]).equals(parseWav(FAKE_TTS_WAV).data));
  assert.equal(await playWav({ wav: Buffer.from('not a wav'), spawn: s.spawn }).done, false);
});

test('tts: espeak-ng reads the line on stdin; spoken text is short and plain', async () => {
  const s = fakeSpawn();
  assert.equal(await espeak({ text: 'Hello there', spawn: s.spawn }).done, true);
  const [e] = s.of('espeak-ng');
  assert.deepEqual(e.args, ['--stdin'], 'the text is never on the command line');
  assert.equal(e.child.stdin.written[0], 'Hello there\n');
  const long = Array.from({ length: 90 }, (_, i) => `w${i}`).join(' ');
  assert.equal(spokenText(long).split(' ').length, SPEAK_MAX_WORDS);
  assert.equal(spokenText('See https://erp.example.com/odoo/sales/42?token=abc now'), 'See erp.example.com now');
  assert.equal(spokenText(''), '');
});

// ------------------------------------------------------------ createSpeech

function speechRig({ settings = { profile: 'desktop', speech: { enabled: true } }, fetchOpts, deliver } = {}) {
  const s = fakeSpawn();
  const f = fakeFetch(fetchOpts);
  const views = [];
  const delivered = [];
  const sp = createSpeech({
    settings: () => settings, env: { XDG_STATE_HOME: '/nowhere' }, exists: () => false,
    spawn: s.spawn, fetch: f.fetch, readKey,
    deliver: deliver ?? (async (t) => { delivered.push(t); }),
    onChange: (v) => views.push(v),
  });
  return { sp, s, f, views, delivered };
}

test('createSpeech: start, stop, transcribe, deliver; status shows the heard line', async () => {
  const r = speechRig();
  assert.deepEqual(r.sp.view(), { enabled: true, state: 'idle', heard: null, error: null });
  assert.deepEqual(r.sp.listen('start'), { state: 'listening' });
  await sleep(5);
  assert.deepEqual(r.sp.listen('stop'), { state: 'transcribing' }, 'stop answers at once');
  await until(() => r.delivered.length === 1, 'deliver');
  assert.deepEqual(r.delivered, ['open the quotes']);
  await until(() => r.sp.view().state === 'idle', 'idle');
  assert.equal(r.sp.view().heard, 'open the quotes');
  assert.deepEqual(r.views.map((v) => v.state), ['listening', 'transcribing', 'transcribing', 'idle']);
  assert.ok(!JSON.stringify(r.views).includes(KEY));
});

test('createSpeech: cancel throws the recording away; stt failure and no key are short codes', async () => {
  const a = speechRig();
  a.sp.listen('start');
  await sleep(5);
  assert.deepEqual(a.sp.listen('cancel'), { state: 'idle' });
  await sleep(10);
  assert.equal(a.f.calls.length, 0, 'nothing was sent');
  assert.deepEqual(a.delivered, []);

  const b = speechRig({ fetchOpts: { sttStatus: 500 } });
  b.sp.listen('start');
  await sleep(5);
  b.sp.listen('stop');
  await until(() => b.sp.view().state === 'error', 'error');
  assert.equal(b.sp.view().error, 'stt_failed');

  const s = fakeSpawn();
  const c = createSpeech({ settings: () => ({ profile: 'desktop', speech: { enabled: true } }), exists: () => false, spawn: s.spawn, fetch: fakeFetch().fetch, readKey: async () => ({ state: 'no_key' }), deliver: () => {} });
  c.listen('start');
  await sleep(5);
  c.listen('stop');
  await until(() => c.view().state === 'error', 'error');
  assert.equal(c.view().error, 'no_key');
  // a new press clears the error
  c.listen('start');
  assert.deepEqual([c.view().state, c.view().error], ['listening', null]);
  c.close();
});

test('createSpeech: off (kiosk profile) refuses listen and speaks nothing', async () => {
  const r = speechRig({ settings: { profile: 'kiosk', speech: { enabled: true } } });
  assert.equal(r.sp.view().enabled, false);
  assert.throws(() => r.sp.listen('start'), (e) => e.code === 'NOT_ALLOWED');
  assert.throws(() => r.sp.listen('stop'), (e) => e.code === 'NOT_ALLOWED');
  assert.deepEqual(r.sp.listen('cancel'), { state: 'idle' });
  await r.sp.speak('All done');
  assert.equal(r.s.calls.length + r.f.calls.length, 0);
});

test('createSpeech: speak uses TTS and pw-play; a TTS failure falls back to espeak-ng; speakResults false is silent', async () => {
  const a = speechRig();
  await a.sp.speak('Here are the quotes.');
  assert.equal(a.f.of(TTS_URL).length, 1);
  assert.equal(JSON.parse(a.f.of(TTS_URL)[0].init.body).input, 'Here are the quotes.');
  assert.equal(a.s.of('pw-play').length, 1);
  assert.equal(a.s.of('espeak-ng').length, 0);
  assert.equal(a.sp.view().state, 'idle');

  const b = speechRig({ fetchOpts: { ttsStatus: 503 } });
  await b.sp.speak('Done.');
  assert.equal(b.s.of('pw-play').length, 0);
  assert.equal(b.s.of('espeak-ng').length, 1);
  assert.equal(b.s.of('espeak-ng')[0].child.stdin.written[0], 'Done.\n');

  const c = speechRig({ settings: { profile: 'desktop', speech: { enabled: true, speakResults: false } } });
  await c.sp.speak('Done.');
  assert.equal(c.s.calls.length + c.f.calls.length, 0);
});

test('createSpeech: a new press interrupts playback at once', async () => {
  const s = fakeSpawn({ 'pw-play': () => {} }); // a player that never ends by itself
  const sp = createSpeech({ settings: () => ({ profile: 'desktop', speech: { enabled: true } }), exists: () => false, spawn: s.spawn, fetch: fakeFetch().fetch, readKey, deliver: () => {} });
  const speaking = sp.speak('This is a long answer that is still playing.');
  await until(() => s.of('pw-play').length === 1, 'playback');
  assert.equal(sp.view().state, 'speaking');
  sp.listen('start');
  assert.deepEqual(s.of('pw-play')[0].child.killed, ['SIGKILL']);
  assert.equal(sp.view().state, 'listening');
  await speaking;
  assert.equal(s.of('espeak-ng').length, 0, 'an interrupted line is not repeated by espeak');
  assert.equal(sp.view().state, 'listening');
  sp.close();
});

test('status: speech is part of the snapshot, the heard line capped at 300', () => {
  const root = mkdtempSync(join(tmpdir(), 'hands-speech-status-'));
  try {
    const st = createStatus({ path: join(root, 'status.json') });
    assert.deepEqual(st.get().speech, { enabled: false, state: 'idle', heard: null, error: null });
    const v = st.view({ speech: { enabled: true, state: 'bogus', heard: 'x'.repeat(400), error: 'stt_failed' } });
    assert.equal(v.speech.state, 'error');
    assert.equal(Array.from(v.speech.heard).length, 300);
    assert.equal(v.speech.error, 'stt_failed');
    st.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ engine

const MOCK = 'http://127.0.0.1:8765';
const baseSettings = (over = {}) => ({
  schemaVersion: 1, enabled: true, mode: 'do',
  allowedSites: [{ origin: MOCK, label: 'mock' }],
  provider: { name: 'scripted', model: 'scripted', dataTier: 'paid' },
  confirmByVoice: [], killSwitch: { engaged: false, at: null, reason: null },
  revision: 1, updatedAt: '', updatedBy: 'test', ...over,
});
const DESKTOP = { profile: 'desktop', access: { bootMode: 'browser' }, speech: { enabled: true } };

function page() {
  return {
    url: `${MOCK}/odoo/sales`, origin: MOCK, title: 'Quotes', viewport: { w: 540, h: 900, scrollY: 0, moreBelow: false },
    canvas: false, login: false, elements: [[1, 'tab', 'Quotes', {}]],
    _index: new Map([[1, { backendNodeId: 11, rect: { x: 10, y: 50, w: 100, h: 40 }, attrs: { tag: 'a', href: '#' } }]]),
    frame: { targetId: 'T', sessionId: 'S', metrics: { iw: 540, ih: 900, ow: 540, oh: 900, dpr: 2, vx: 0, vy: 0, vs: 1 } },
  };
}

function engineRig({ over = DESKTOP, calls = [], kioskFlagOn = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hands-speech-'));
  const env = { MASLOW_HANDS_RUNTIME_DIR: join(root, 'run'), MASLOW_HANDS_STATE_DIR: join(root, 'state'), HOME: root, XDG_STATE_HOME: join(root, 'xdg') };
  if (kioskFlagOn) {
    mkdirSync(join(root, 'xdg', 'omarchy', 'toggles'), { recursive: true });
    writeFileSync(kioskFlag(env), '');
  }
  const peer = { value: null };
  const s = baseSettings(over);
  const spawn = fakeSpawn();
  // not an instant command (instant/match.mjs), so the scripted brain runs
  const fetch = fakeFetch({ text: 'tell me what this page shows' });
  const activity = [];
  const browser = async () => ({
    workspace: 4,
    observe: async () => page(),
    riskInfo: () => ({ appRules: { erp: false, denyPaths: [] }, cdpPort: 9333, backUrl: null }),
    targetRect: () => ({ x: 10, y: 50, w: 100, h: 40 }),
    act: async () => ({ ok: true }),
    checkGate: async () => ({ ok: true }),
    close: async () => {},
  });
  const engine = createEngine({
    env,
    deps: {
      loadSettings: () => ({ settings: s, error: null, enabled: true, revision: s.revision }),
      router: {
        start: async () => {}, close: async () => {}, touch() {}, state: () => ({ audience: 'public', operator: null, provider: null }),
        providerForRun: async () => createScriptedProvider({ calls: calls.splice(0) }),
      },
      openBrowser: browser,
      openTarget: browser,
      gateCheck: async () => ({ ok: false, reason: 'presenter_off' }),
      watchRun: () => ({ close() {} }),
      peerOf: async () => peer.value,
      peerIs: (p, role) => p?.role === role,
      appendActivity: (e) => activity.push(e),
      speechDeps: { spawn: spawn.spawn, fetch: fetch.fetch, readKey },
      log: { info() {} },
    },
  });
  const path = join(env.MASLOW_HANDS_RUNTIME_DIR, 'hands.sock');
  return { engine, path, env, s, peer, spawn, fetch, activity, req: (r) => request({ v: 1, ...r }, { path }), done: () => rmSync(root, { recursive: true, force: true }) };
}

async function overlay(t) {
  const msgs = [];
  t.peer.value = { pid: 1, exe: '/usr/bin/quickshell' };
  const conn = stream({ v: 1, op: 'subscribe', run: '*', ui: true }, { path: t.path, onMessage: (m) => msgs.push(m) });
  await until(() => msgs.length > 0, 'the subscribe reply');
  assert.equal(msgs[0].ok, true, JSON.stringify(msgs[0]));
  t.peer.value = null;
  let id = 100;
  const ask = async (body) => {
    const n = (id += 1);
    conn.send({ v: 1, ...body, id: n });
    await until(() => msgs.some((m) => m.id === n && typeof m.ok === 'boolean'), `reply ${n}`);
    return msgs.find((m) => m.id === n && typeof m.ok === 'boolean');
  };
  return { conn, msgs, ask };
}
const call = (name, args) => ({ name, args });

test('engine: the overlay holds to talk; the transcript starts a run by voice in the settings mode and the result is spoken', async () => {
  const t = engineRig({ calls: [call('done', { say: 'The quotes are open.' })] });
  await t.engine.start();
  try {
    const ui = await overlay(t);
    assert.equal((await t.req({ op: 'status' })).result.speech.enabled, true);
    const a = await ui.ask({ op: 'listen', action: 'start' });
    assert.deepEqual(a.result, { state: 'listening' });
    await sleep(5);
    assert.deepEqual((await ui.ask({ op: 'listen', action: 'stop' })).result, { state: 'transcribing' });
    await until(() => t.activity.length === 1, 'the run to finish');
    assert.equal(t.activity[0].source, 'voice');
    assert.equal(t.activity[0].mode, 'do');
    assert.equal(t.activity[0].outcome, 'done');
    await until(() => t.spawn.of('pw-play').length === 1, 'the spoken result');
    assert.equal(JSON.parse(t.fetch.of(TTS_URL)[0].init.body).input, 'The quotes are open.');
    const st = (await t.req({ op: 'status' })).result.speech;
    assert.equal(st.heard, 'tell me what this page shows');
    assert.equal(st.error, null);
    // every speech request carried the guard and the one key
    for (const c of t.fetch.calls) assert.equal(c.init.headers.authorization, `Bearer ${KEY}`);
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: a transcript while a run is active steers it by voice', async () => {
  // the question keeps the run open; the steer answers it with no and the brain reads the instruction
  const t = engineRig({ calls: [call('ask', { say: 'Which one?', options: ['Yes', 'No'] }), call('done', { say: 'ok' })] });
  await t.engine.start();
  try {
    const ui = await overlay(t);
    const events = [];
    const watch = stream({ v: 1, op: 'subscribe', run: '*' }, { path: t.path, onMessage: (m) => events.push(m) });
    await until(() => events.length > 0, 'the watch reply');
    const started = await ui.ask({ op: 'start', goal: 'open something', mode: 'do', origin: { by: 'typed', surface: 'overlay' } });
    assert.equal(started.ok, true, JSON.stringify(started));
    await until(() => ui.msgs.some((m) => m.type === 'ui' && m.card?.kind === 'question'), 'the question');
    await until(() => t.spawn.of('pw-play').length === 1, 'the question spoken');
    assert.equal(JSON.parse(t.fetch.of(TTS_URL)[0].init.body).input, 'Which one?');
    await ui.ask({ op: 'listen', action: 'start' });
    await sleep(5);
    await ui.ask({ op: 'listen', action: 'stop' });
    await until(() => events.some((m) => m.type === 'steered') || (t.engine.status.get().speech.state === 'error'), 'steered');
    assert.equal(t.engine.status.get().speech.error, null);
    assert.equal(events.find((m) => m.type === 'steered').by, 'voice');
    await until(() => t.activity.length === 1, 'the typed run to end');
    await sleep(20);
    assert.deepEqual(t.activity.map((a) => a.source), ['typed'], 'the steer joined the run; no voice run was started');
    watch.close();
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: listen is refused from anything but the overlay connection', async () => {
  const t = engineRig();
  await t.engine.start();
  try {
    for (const role of [null, 'hub', 'cli', 'voice']) {
      t.peer.value = role ? { pid: 9, role } : null;
      const r = await t.req({ op: 'listen', action: 'start' });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'NOT_OVERLAY', String(role));
    }
    assert.equal(t.spawn.calls.length, 0, 'no microphone was opened');
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: the kiosk profile refuses listen and reports speech off; so does the kiosk flag on a desktop', async () => {
  for (const rig of [{ over: { speech: { enabled: true } } }, { over: DESKTOP, kioskFlagOn: true }]) {
    const t = engineRig(rig);
    await t.engine.start();
    try {
      const ui = await overlay(t);
      const r = await ui.ask({ op: 'listen', action: 'start' });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'NOT_ALLOWED');
      assert.equal((await t.req({ op: 'status' })).result.speech.enabled, false);
      assert.equal(t.spawn.calls.length, 0);
      ui.conn.close();
    } finally {
      await t.engine.stop();
      t.done();
    }
  }
});

test('engine: reload and the kiosk flag write speech.enabled to status.json, not only a talk press', async () => {
  const t = engineRig({ over: { ...DESKTOP, speech: { enabled: false } } });
  await t.engine.start();
  try {
    const file = () => JSON.parse(readFileSync(join(t.env.MASLOW_HANDS_RUNTIME_DIR, 'status.json'), 'utf8')).speech;
    assert.equal(file().enabled, false);
    // Hub's speech-set writes settings.json and sends reload
    t.s.speech = { enabled: true };
    t.peer.value = { pid: 9, role: 'hub' };
    assert.equal((await t.req({ op: 'reload' })).ok, true);
    assert.equal(file().enabled, true, 'status.json follows the setting');
    assert.equal(file().state, 'idle');
    t.s.speech = { enabled: false };
    assert.equal((await t.req({ op: 'reload' })).ok, true);
    assert.equal(file().enabled, false, 'and back off');
    // the Omarchy kiosk flag sends no reload; the next status poll writes the change
    t.s.speech = { enabled: true };
    await t.req({ op: 'reload' });
    assert.equal(file().enabled, true);
    mkdirSync(join(t.env.XDG_STATE_HOME, 'omarchy', 'toggles'), { recursive: true });
    writeFileSync(kioskFlag(t.env), '');
    assert.equal((await t.req({ op: 'status' })).result.speech.enabled, false);
    assert.equal(file().enabled, false, 'the kiosk flag reaches status.json');
  } finally {
    await t.engine.stop();
    t.done();
  }
});

test('engine: a start that claims by:"voice" from the CLI, Hub, the overlay or an unknown peer is refused; Voice itself may', async () => {
  const t = engineRig({ calls: [call('done', { say: 'ok' })] });
  await t.engine.start();
  try {
    const voiceStart = { op: 'start', goal: 'open the quotes', mode: 'do', origin: { by: 'voice' } };
    for (const role of ['cli', 'hub', null]) {
      t.peer.value = role ? { pid: 9, role } : null;
      const r = await t.req(voiceStart);
      assert.equal(r.ok, false, String(role));
      assert.equal(r.error.code, 'NOT_ALLOWED', String(role));
    }
    const ui = await overlay(t);
    const fromUi = await ui.ask(voiceStart);
    assert.equal(fromUi.ok, false);
    assert.equal(fromUi.error.code, 'NOT_ALLOWED');
    assert.equal(t.engine.runs.run, null, 'nothing started');
    t.peer.value = { pid: 5, role: 'voice' };
    const ok = await t.req(voiceStart);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    ui.conn.close();
  } finally {
    await t.engine.stop();
    t.done();
  }
});
