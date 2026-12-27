// The OpenRouter Realtime WebSocket (OpenAI Realtime event format), for Hands Live (design §1,
// §3, §10). No product logic: open, session.update, events in and out, the cost meter, close.
//
// The URL is fixed to the OpenRouter host unless a test passes `url` (a localhost fake server);
// the key goes only into the Authorization header, and is scrubbed from every error message.
// Proven against `openai/gpt-realtime-2.1` and `google/gemini-4-live` in the eval (arms/V.mjs,
// core/llm.mjs realtime()). Node's own WebSocket (undici) takes `{headers}` as its second argument.

export const RT_HOST = 'openrouter.ai';
export const RT_BASE = `wss://${RT_HOST}/api/alpha/realtime`;
export const RT_OPEN_TIMEOUT_MS = 15_000;
/** Close codes: 1000 normal (ours or the server's), 1011 server error. */
export const CLOSE_NORMAL = 1000;
export const CLOSE_SERVER_ERROR = 1011;
/** Largest event parsed (characters); audio deltas are ~10-60 kB. */
export const MAX_EVENT_CHARS = 4 * 1024 * 1024;

/** Gemini Live models behave differently on commit (design §3); one test for all callers. */
export const isGemini = (model) => /gemini/i.test(String(model ?? ''));
/** Input sample rate a model takes: 16 kHz for Gemini, 24 kHz otherwise. */
export const inputRate = (model) => (isGemini(model) ? 16000 : 24000);
/** Output sample rate: 24 kHz for both. */
export const OUTPUT_RATE = 24000;

/** An error with a code and no request detail (RT_OPEN for anything during open). */
export class RealtimeError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'RealtimeError';
    this.code = code;
  }
}

/**
 * The URL for `model`, with an optional provider preference.
 * @param {string} model
 * @param {{url?:string, provider?:object}} [o]
 */
export function realtimeUrl(model, { url = RT_BASE, provider } = {}) {
  let u = `${url}?model=${encodeURIComponent(model)}`;
  if (provider) u += `&provider=${encodeURIComponent(JSON.stringify(provider))}`;
  return u;
}

/**
 * The `session.update` session object (design §3, §4).
 * turn 'vad': server_vad that finds speech boundaries but never answers or interrupts by itself
 * (create_response and interrupt_response false, as the old Voice product did); the caller sends
 * response.create after input_audio_buffer.committed. turn 'push': no turn detection, the caller
 * commits.
 * @param {{instructions:string, tools?:object[], model?:string, turn?:'vad'|'push', vadSilenceMs?:number,
 *          voice?:string|null, rate?:number}} o
 * @returns {object}
 */
export function sessionConfig({ instructions, tools = [], model, turn = 'vad', vadSilenceMs = 600, voice = null, rate }) {
  const inRate = rate ?? inputRate(model);
  const turnDetection = turn === 'push' ? null
    : { type: 'server_vad', create_response: false, interrupt_response: false, silence_duration_ms: vadSilenceMs };
  const output = { format: { type: 'audio/pcm', rate: OUTPUT_RATE }, ...(voice ? { voice } : {}) };
  return {
    type: 'realtime',
    instructions,
    output_modalities: ['audio'],
    audio: { input: { format: { type: 'audio/pcm', rate: inRate }, turn_detection: turnDetection }, output },
    tools: tools.map((t) => (t.type ? t : { type: 'function', ...t })),
    tool_choice: 'auto',
  };
}

/**
 * Incremental accounting of `openrouter.session.cost` events (eval arms/V.mjs). An event is
 * cumulative when its duration grew and its cost did not fall since the last one; then only the
 * difference is new. Otherwise it is a cost of its own.
 * @returns {{add(ev:object):number, total():number, events():number}}
 */
export function createCostMeter() {
  let prev = null;
  let total = 0;
  let n = 0;
  return {
    add(ev) {
      const usd = Number(ev?.cost_dollars);
      if (!Number.isFinite(usd)) return 0;
      n += 1;
      const cumulative = prev && Number(ev.duration_ms) > Number(prev.duration_ms) && usd >= Number(prev.cost_dollars);
      const inc = prev ? (cumulative ? usd - Number(prev.cost_dollars) : usd) : usd;
      prev = { duration_ms: ev.duration_ms, cost_dollars: usd };
      if (inc > 0) {
        total += inc;
        return inc;
      }
      return 0;
    },
    total: () => total,
    events: () => n,
  };
}

const scrub = (s, key) => {
  const t = String(s ?? '');
  return (key ? t.split(key).join('[key]') : t).slice(0, 300);
};

/**
 * Open one realtime socket. Resolves once it is open.
 * @param {{model:string, key:string, url?:string, provider?:object, WebSocket?:typeof WebSocket,
 *          timeoutMs?:number, clock?:{now:() => number}}} o
 * @returns {Promise<{send(obj:object):boolean, on(type:string, fn:(ev:object) => void):() => void,
 *          close(code?:number):void, isOpen():boolean, opened_ms:number}>}
 *   `on(type)` takes a server event type, '*' for every event, or 'close' ({code, reason}, once,
 *   also after a socket error). Listener errors are swallowed.
 * @throws {RealtimeError} RT_OPEN (bad model, no key, refused, timed out)
 */
export async function openRealtime({ model, key, url = RT_BASE, provider, WebSocket: WS = globalThis.WebSocket, timeoutMs = RT_OPEN_TIMEOUT_MS, clock = performance }) {
  if (typeof model !== 'string' || !/^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(model)) throw new RealtimeError('RT_OPEN', 'realtime: bad model');
  if (typeof key !== 'string' || !key) throw new RealtimeError('RT_OPEN', 'realtime: no key');
  if (typeof WS !== 'function') throw new RealtimeError('RT_OPEN', 'realtime: no WebSocket');
  const t0 = clock.now();
  let ws;
  try {
    ws = new WS(realtimeUrl(model, { url, provider }), { headers: { Authorization: `Bearer ${key}`, 'X-Title': 'Maslow Hands' } });
  } catch (e) {
    throw new RealtimeError('RT_OPEN', `realtime: ${scrub(e?.message ?? 'error', key)}`);
  }
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      try {
        ws.close();
      } catch { /* gone */ }
      reject(new RealtimeError('RT_OPEN', 'realtime: open timed out'));
    }, timeoutMs);
    t.unref?.();
    ws.addEventListener('open', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
    ws.addEventListener('error', (e) => {
      clearTimeout(t);
      reject(new RealtimeError('RT_OPEN', `realtime: ${scrub(e?.message ?? e?.error?.message ?? 'error', key)}`));
    }, { once: true });
  });
  const opened = Math.round(clock.now() - t0);
  /** @type {Map<string, Set<Function>>} */
  const subs = new Map();
  const emit = (type, ev) => {
    for (const fn of [...(subs.get(type) ?? [])]) {
      try {
        fn(ev);
      } catch { /* a listener's bug must not stop the socket */ }
    }
  };
  let closed = false;
  const onClose = (code, reason) => {
    if (closed) return;
    closed = true;
    emit('close', { code: Number(code) || 1006, reason: scrub(reason, key).slice(0, 200) });
    subs.clear();
  };
  ws.addEventListener('message', (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString();
    if (raw.length > MAX_EVENT_CHARS) return;
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      return;
    }
    if (!j || typeof j.type !== 'string') return;
    emit(j.type, j);
    emit('*', j);
  });
  ws.addEventListener('close', (ev) => onClose(ev.code, ev.reason));
  ws.addEventListener('error', () => onClose(1006, 'error'));
  return {
    opened_ms: opened,
    isOpen: () => !closed && ws.readyState === 1,
    send(obj) {
      if (closed || ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    },
    on(type, fn) {
      if (!subs.has(type)) subs.set(type, new Set());
      subs.get(type).add(fn);
      return () => subs.get(type)?.delete(fn);
    },
    close(code = CLOSE_NORMAL) {
      try {
        ws.close(code);
      } catch { /* gone */ }
      onClose(code, 'closed');
    },
  };
}
