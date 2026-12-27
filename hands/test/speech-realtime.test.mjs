// Hands Live design §3, §4, §10: the realtime socket (realtime.mjs) against a fake localhost
// server, the session.update shape, the cost meter, and the mic and speaker processes
// (duplex.mjs) with a fake spawn. No network beyond 127.0.0.1, no microphone, no speaker.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { openRealtime, sessionConfig, createCostMeter, realtimeUrl, isGemini, inputRate, RT_BASE } from '../lib/speech/realtime.mjs';
import { startMic, startSpeaker, aecAvailable, micArgs, speakerArgs, AEC_SOURCE } from '../lib/speech/duplex.mjs';
import { fakeRealtime } from './fixtures/fake-realtime.mjs';

const KEY = 'sk-or-test-not-a-real-key';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  for (let k = 0; k < 400; k++) {
    if (pred()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ------------------------------------------------------------ socket

test('openRealtime: model in the URL, key only in the Authorization header, events both ways', async () => {
  const srv = await fakeRealtime();
  try {
    const rt = await openRealtime({ model: 'openai/gpt-realtime-2.1', key: KEY, url: srv.url });
    assert.equal(typeof rt.opened_ms, 'number');
    assert.equal(rt.isOpen(), true);
    const req = srv.requests[0];
    assert.equal(req.url, '/api/alpha/realtime?model=openai%2Fgpt-realtime-2.1');
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    assert.ok(!req.url.includes(KEY));
    const got = [];
    const all = [];
    rt.on('session.updated', (e) => got.push(e));
    rt.on('*', (e) => all.push(e.type));
    assert.equal(rt.send({ type: 'session.update', session: { type: 'realtime' } }), true);
    await until(() => got.length === 1, 'session.updated');
    srv.send({ type: 'response.created', response: { id: 'resp_1' } });
    await until(() => all.includes('response.created'), 'response.created');
    assert.deepEqual(srv.received.map((m) => m.type), ['session.update']);
    rt.close();
    assert.equal(rt.isOpen(), false);
    assert.equal(rt.send({ type: 'x' }), false);
    await srv.until(() => srv.conns[0].closed === 1000, 'close 1000 at the server');
  } finally {
    await srv.close();
  }
});

test('openRealtime: a server close 1011 reaches on("close") once', async () => {
  const srv = await fakeRealtime();
  try {
    const rt = await openRealtime({ model: 'openai/gpt-realtime-2.1', key: KEY, url: srv.url });
    const closes = [];
    rt.on('close', (e) => closes.push(e.code));
    srv.closeConn(1011);
    await until(() => closes.length === 1, 'close');
    await sleep(20);
    assert.deepEqual(closes, [1011]);
    assert.equal(rt.isOpen(), false);
  } finally {
    await srv.close();
  }
});

test('openRealtime: refused, unreachable, bad model or no key is RT_OPEN, and the key never appears', async () => {
  const srv = await fakeRealtime({ refuse: 401 });
  try {
    await assert.rejects(openRealtime({ model: 'openai/gpt-realtime-2.1', key: KEY, url: srv.url }), (e) => e.code === 'RT_OPEN' && !e.message.includes(KEY));
  } finally {
    await srv.close();
  }
  await assert.rejects(openRealtime({ model: 'openai/gpt-realtime-2.1', key: KEY, url: 'ws://127.0.0.1:9/x', timeoutMs: 2000 }), { code: 'RT_OPEN' });
  await assert.rejects(openRealtime({ model: 'not a model', key: KEY }), { code: 'RT_OPEN' });
  await assert.rejects(openRealtime({ model: 'openai/gpt-realtime-2.1', key: '' }), { code: 'RT_OPEN' });
  // a fake WebSocket that hangs: the open times out
  class Hang { constructor() { this.readyState = 0; } addEventListener() {} close() {} }
  await assert.rejects(openRealtime({ model: 'openai/gpt-realtime-2.1', key: KEY, WebSocket: Hang, timeoutMs: 30 }), /timed out/);
});

test('realtimeUrl, model helpers', () => {
  assert.equal(realtimeUrl('openai/gpt-realtime-2.1'), `${RT_BASE}?model=openai%2Fgpt-realtime-2.1`);
  assert.match(realtimeUrl('x/y', { provider: { zdr: true } }), /&provider=%7B%22zdr%22%3Atrue%7D$/);
  assert.equal(RT_BASE, 'wss://openrouter.ai/api/alpha/realtime');
  assert.equal(isGemini('google/gemini-4-live'), true);
  assert.equal(inputRate('google/gemini-4-live'), 16000);
  assert.equal(inputRate('openai/gpt-realtime-2.1'), 24000);
});

test('sessionConfig: server VAD that never answers or interrupts by itself; push has none', () => {
  const tools = [{ name: 'status', description: 'd', parameters: { type: 'object', properties: {} } }];
  const s = sessionConfig({ instructions: 'hi', tools, model: 'openai/gpt-realtime-2.1', vadSilenceMs: 700, voice: 'marin' });
  assert.equal(s.type, 'realtime');
  assert.deepEqual(s.audio.input.turn_detection, { type: 'server_vad', create_response: false, interrupt_response: false, silence_duration_ms: 700 });
  assert.deepEqual(s.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  assert.deepEqual(s.audio.output, { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' });
  assert.equal(s.tools[0].type, 'function');
  assert.equal(s.tool_choice, 'auto');
  const p = sessionConfig({ instructions: 'hi', model: 'google/gemini-4-live', turn: 'push' });
  assert.equal(p.audio.input.turn_detection, null);
  assert.equal(p.audio.input.format.rate, 16000);
  assert.equal(p.audio.output.voice, undefined);
});

test('cost meter: cumulative events count only what is new; separate events add up', () => {
  const m = createCostMeter();
  assert.equal(m.add({ cost_dollars: 0.01, duration_ms: 1000 }), 0.01);
  assert.ok(Math.abs(m.add({ cost_dollars: 0.025, duration_ms: 2000 }) - 0.015) < 1e-12); // cumulative
  assert.equal(m.add({ cost_dollars: 0.004, duration_ms: 500 }), 0.004); // a cost of its own
  assert.equal(m.add({ cost_dollars: 'x' }), 0);
  assert.ok(Math.abs(m.total() - 0.029) < 1e-12);
  assert.equal(m.events(), 3);
});

// ------------------------------------------------------------ duplex

function fakeSpawn() {
  const kids = [];
  const spawn = (bin, args, opts) => {
    const c = new EventEmitter();
    c.bin = bin;
    c.args = args;
    c.opts = opts;
    c.stdout = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { written: [], write(b) { this.written.push(Buffer.from(b)); return true; } });
    c.killed = null;
    c.kill = (sig) => {
      c.killed = sig;
      queueMicrotask(() => c.emit('close', null, sig));
    };
    kids.push(c);
    return c;
  };
  return { spawn, kids };
}

test('mic: pw-record on the echo-cancel source, fixed 100 ms frames, only PipeWire env', async () => {
  const f = fakeSpawn();
  const m = startMic({ target: AEC_SOURCE, rate: 24000, spawn: f.spawn, env: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000', OPENROUTER_KEY: 'x' } });
  const c = f.kids[0];
  assert.equal(c.bin, 'pw-record');
  assert.deepEqual(c.args, micArgs({ target: AEC_SOURCE, rate: 24000 }));
  assert.deepEqual(c.args.slice(0, 2), ['--target', 'maslow.aec.source']);
  assert.deepEqual(c.opts.env, { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000' });
  const frames = [];
  m.onFrame((b) => frames.push(b.length));
  c.stdout.emit('data', Buffer.alloc(3000));
  c.stdout.emit('data', Buffer.alloc(3000)); // 6000 bytes: one 4800-byte frame, 1200 pending
  assert.deepEqual(frames, [4800]);
  c.stdout.emit('data', Buffer.alloc(3600));
  assert.deepEqual(frames, [4800, 4800]);
  let ended = 0;
  m.onEnd(() => ended++);
  m.stop();
  assert.equal(c.killed, 'SIGTERM');
  await sleep(5);
  assert.equal(ended, 0); // stop is not an end
  // no target: the default source
  assert.ok(!micArgs({ rate: 16000 }).includes('--target'));
});

test('mic: pw-record exiting by itself (no microphone) fires onEnd', async () => {
  const f = fakeSpawn();
  const m = startMic({ rate: 16000, spawn: f.spawn, env: {} });
  let ended = 0;
  m.onEnd(() => ended++);
  f.kids[0].emit('close', 1);
  assert.equal(ended, 1);
  assert.equal(m.running(), false);
});

test('speaker: pw-cat playback; played time follows the clock; flush kills the player and keeps the count', () => {
  const f = fakeSpawn();
  let now = 0;
  const s = startSpeaker({ target: 'maslow.aec.sink', rate: 24000, spawn: f.spawn, env: {}, clock: { now: () => now } });
  assert.equal(f.kids.length, 0); // starts on the first write
  assert.equal(s.busy(), false);
  assert.equal(s.write(Buffer.alloc(48000)), true); // 1 s at 24 kHz
  assert.equal(f.kids[0].bin, 'pw-cat');
  assert.deepEqual(f.kids[0].args, speakerArgs({ target: 'maslow.aec.sink', rate: 24000 }));
  assert.equal(f.kids[0].args[0], '--playback');
  assert.equal(s.busy(), true);
  now = 400;
  assert.equal(s.playedMs(), 400);
  assert.equal(s.queuedMs(), 600);
  s.write(Buffer.alloc(24000)); // queues after the first second
  assert.equal(s.endsAt(), 1500);
  now = 1600;
  assert.equal(s.playedMs(), 1500);
  assert.equal(s.busy(), false);
  s.write(Buffer.alloc(48000));
  now = 1850;
  s.flush();
  assert.equal(f.kids[0].killed, 'SIGKILL');
  assert.equal(s.playedMs(), 1750);
  assert.equal(s.busy(), false);
  s.write(Buffer.alloc(480));
  assert.equal(f.kids.length, 2); // a new player after the flush
  s.stop();
  assert.equal(s.write(Buffer.alloc(480)), false);
});

test('aecAvailable: true only when pw-dump lists the maslow.aec.source node', async () => {
  const dump = (nodes) => {
    const f = fakeSpawn();
    const spawn = (...a) => {
      const c = f.spawn(...a);
      queueMicrotask(() => {
        c.stdout.emit('data', Buffer.from(JSON.stringify(nodes)));
        c.emit('close', 0);
      });
      return c;
    };
    return spawn;
  };
  const node = (name) => ({ type: 'PipeWire:Interface:Node', info: { props: { 'node.name': name } } });
  assert.equal(await aecAvailable({ spawn: dump([node('alsa_input.x'), node('maslow.aec.source')]), env: {} }), true);
  assert.equal(await aecAvailable({ spawn: dump([node('alsa_input.x')]), env: {} }), false);
  const broken = (...a) => {
    const c = fakeSpawn().spawn(...a);
    queueMicrotask(() => {
      c.stdout.emit('data', Buffer.from('not json'));
      c.emit('close', 0);
    });
    return c;
  };
  assert.equal(await aecAvailable({ spawn: broken, env: {} }), false);
  assert.equal(await aecAvailable({ spawn: () => { throw new Error('ENOENT'); }, env: {} }), false);
  const silent = (...a) => fakeSpawn().spawn(...a);
  assert.equal(await aecAvailable({ spawn: silent, env: {}, timeoutMs: 20 }), false);
});

test('review #18: a missing pw-cat is tried once, not on every audio delta', async () => {
  let spawns = 0;
  const spawn = () => {
    spawns += 1;
    const c = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { write() { return true; } });
    c.kill = () => {};
    queueMicrotask(() => c.emit('error', Object.assign(new Error('spawn pw-cat ENOENT'), { code: 'ENOENT' })));
    return c;
  };
  const spk = startSpeaker({ rate: 24000, spawn, env: {}, clock: { now: () => 0 } });
  assert.equal(spk.write(Buffer.alloc(4800)), true);
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) assert.equal(spk.write(Buffer.alloc(4800)), false);
  spk.flush();
  assert.equal(spk.write(Buffer.alloc(4800)), false);
  assert.equal(spawns, 1);
  assert.equal(spk.failed(), true);
  let throws = 0;
  const bad = startSpeaker({ rate: 24000, spawn: () => { throws += 1; throw new Error('nope'); }, env: {}, clock: { now: () => 0 } });
  bad.write(Buffer.alloc(4800));
  bad.write(Buffer.alloc(4800));
  assert.equal(throws, 1);
  assert.equal(bad.failed(), true);
});
