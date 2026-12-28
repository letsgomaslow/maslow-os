// MCP Streamable HTTP transport (WAVE1-FULL-PRODUCT.md §5.3, Lane D).
//
// Each JSON-RPC message is one POST with `Accept: application/json,
// text/event-stream`; the reply is either JSON (one message or a batch) or an
// SSE stream of messages, read until the answer to that request has arrived.
// `Mcp-Session-Id` from the initialize reply is sent on every later request and
// a DELETE ends the session on close. Only https, or http to a loopback
// address. No credentials are stored or sent: no cookies, no Authorization,
// no user info in the URL, redirects refused.

export const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * @param {unknown} url
 * @returns {{ok:true, url:URL}|{ok:false, reason:string}}
 */
export function checkMcpUrl(url) {
  if (typeof url !== 'string' || url.length > 2048) return { ok: false, reason: 'url must be a string' };
  let u;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  if (u.username || u.password) return { ok: false, reason: 'no user or password in the URL' };
  if (u.hash) return { ok: false, reason: 'no fragment' };
  if (u.protocol === 'https:') return { ok: true, url: u };
  if (u.protocol === 'http:' && (LOOPBACK.has(u.hostname) || /^127\.\d+\.\d+\.\d+$/.test(u.hostname))) return { ok: true, url: u };
  return { ok: false, reason: 'https only (http only on loopback)' };
}

/**
 * Parse an SSE byte stream into JSON-RPC messages.
 * @param {AsyncIterable<Uint8Array>} body
 * @param {(msg:object) => boolean} onMsg  return true to stop reading
 * @param {number} [maxBytes]
 */
export async function readSse(body, onMsg, maxBytes = MAX_REPLY_BYTES) {
  const dec = new TextDecoder();
  let buf = '';
  let data = [];
  let event = '';
  let total = 0;
  const dispatch = () => {
    const d = data.join('\n');
    const ev = event;
    data = [];
    event = '';
    if (!d || (ev && ev !== 'message')) return false;
    let m;
    try {
      m = JSON.parse(d);
    } catch {
      return false;
    }
    for (const x of Array.isArray(m) ? m : [m]) if (x && typeof x === 'object' && onMsg(x)) return true;
    return false;
  };
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw Object.assign(new Error('reply too large'), { code: 'MCP_TOO_LARGE' });
    buf += dec.decode(chunk, { stream: true });
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') {
        if (dispatch()) return;
      } else if (line.startsWith(':')) {
        // comment / keep-alive
      } else {
        const c = line.indexOf(':');
        const field = c < 0 ? line : line.slice(0, c);
        const value = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
      }
    }
  }
  dispatch();
}

/**
 * @param {{id:string, url:string}} spec
 * @param {{fetch?:typeof fetch}} [deps]
 * @returns {import('./stdio.mjs').Transport}
 */
export function openHttp(spec, { fetch: doFetch = globalThis.fetch } = {}) {
  const chk = checkMcpUrl(spec?.url);
  if (!chk.ok) throw Object.assign(new Error(`openHttp: ${chk.reason}`), { code: 'MCP_BAD_URL' });
  const url = chk.url.href;
  const msgCbs = [];
  const closeCbs = [];
  const inflight = new Set();
  let open = true;
  let sessionId = null;
  let protocolVersion = null;

  const deliver = (m) => {
    if (m && typeof m === 'object' && m.id !== undefined && m.result && typeof m.result.protocolVersion === 'string' && !protocolVersion) {
      protocolVersion = m.result.protocolVersion;
    }
    for (const cb of msgCbs) cb(m);
  };
  const fail = (id, message) => {
    if (id !== undefined && id !== null) deliver({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  };
  const headers = () => {
    const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (sessionId) h['mcp-session-id'] = sessionId;
    if (protocolVersion) h['mcp-protocol-version'] = protocolVersion;
    return h;
  };

  async function post(msg, signal) {
    const ac = new AbortController();
    inflight.add(ac);
    const onAbort = () => ac.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const id = msg.method !== undefined ? msg.id : undefined;
    try {
      const res = await doFetch(url, {
        method: 'POST', headers: headers(), body: JSON.stringify(msg), redirect: 'error', credentials: 'omit', signal: ac.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid && /^[\x21-\x7e]{1,256}$/.test(sid)) sessionId = sid;
      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel?.().catch(() => {});
        return;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        if (res.status === 404 && sessionId) {
          fail(id, 'session expired');
          void close('session_expired');
        } else fail(id, `http ${res.status}`);
        return;
      }
      const type = (res.headers.get('content-type') || '').toLowerCase();
      if (type.startsWith('text/event-stream')) {
        let answered = id === undefined;
        await readSse(res.body, (m) => {
          deliver(m);
          if (id !== undefined && m.id === id && m.method === undefined) answered = true;
          return answered;
        });
        ac.abort(); // stop a stream the server leaves open
        if (!answered) fail(id, 'no reply');
      } else if (type.startsWith('application/json')) {
        const len = Number(res.headers.get('content-length') || 0);
        if (len > MAX_REPLY_BYTES) throw Object.assign(new Error('reply too large'), { code: 'MCP_TOO_LARGE' });
        const text = await res.text();
        if (text.length > MAX_REPLY_BYTES) throw Object.assign(new Error('reply too large'), { code: 'MCP_TOO_LARGE' });
        let m;
        try {
          m = JSON.parse(text);
        } catch {
          fail(id, 'bad JSON');
          return;
        }
        for (const x of Array.isArray(m) ? m : [m]) if (x && typeof x === 'object') deliver(x);
      } else {
        await res.body?.cancel?.().catch(() => {});
        fail(id, 'unexpected content type');
      }
    } catch (e) {
      if (e?.name === 'AbortError' && !open) return;
      if (e?.name === 'AbortError' && ac.signal.aborted && !signal?.aborted) return; // our own stop after the answer
      fail(id, e?.code === 'MCP_TOO_LARGE' ? 'reply too large' : 'request failed');
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      inflight.delete(ac);
    }
  }

  async function close(reason = 'closed') {
    if (!open) return;
    open = false;
    for (const ac of inflight) ac.abort();
    inflight.clear();
    for (const cb of closeCbs) {
      try { cb(reason); } catch { /* listener error */ }
    }
    if (sessionId && reason !== 'session_expired') {
      try {
        const res = await doFetch(url, { method: 'DELETE', headers: headers(), redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000) });
        await res.body?.cancel?.().catch(() => {});
      } catch { /* best effort */ }
    }
  }

  return {
    send(msg, { signal } = {}) {
      if (!open) throw Object.assign(new Error('server closed'), { code: 'MCP_CLOSED' });
      void post(msg, signal);
    },
    onMessage(cb) { msgCbs.push(cb); },
    onClose(cb) { closeCbs.push(cb); },
    touch() {},
    close: () => close('closed'),
    alive: () => open,
    sessionId: () => sessionId,
  };
}
