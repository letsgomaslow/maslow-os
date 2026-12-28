// CDP client over one browser-level WebSocket with flattened sessions
// (DESIGN.md §2 Lane 1, design/chrome.md §3.1).
//
// Node's global WebSocket sends no Origin header (checked on Node 26.14), so
// Chrome needs no --remote-allow-origins. Never add one.

import { CDP_MAX_MESSAGE } from '../protocol.mjs';

export const SEND_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 5_000;

/**
 * Error thrown by the client. `code` is one of CDP_TIMEOUT, CDP_CLOSED,
 * CDP_OVERSIZE, CDP_ERROR (Chrome answered with an error), CDP_CONNECT.
 * The message never carries params or page text.
 */
export class CdpError extends Error {
  /**
   * @param {string} code
   * @param {string} [message]
   * @param {{method?: string, cdpCode?: number}} [extra]
   */
  constructor(code, message = code, extra = {}) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
    if (extra.method) this.method = extra.method;
    if (extra.cdpCode !== undefined) this.cdpCode = extra.cdpCode;
  }
}

/**
 * Transport: the smallest surface the client needs, so tests can fake it.
 * @typedef {{send(text: string): void, close(): void,
 *            onMessage(fn: (data: string|ArrayBuffer|Uint8Array) => void): void,
 *            onClose(fn: () => void): void}} Transport
 */

/**
 * Wrap a global WebSocket as a Transport. Resolves once it is open.
 * @param {string} wsUrl
 * @param {{WebSocketImpl?: typeof WebSocket, timeoutMs?: number}} [opts]
 * @returns {Promise<Transport>}
 */
export function webSocketTransport(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(wsUrl);
    ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      reject(new CdpError('CDP_CONNECT', 'connect timed out'));
    }, timeoutMs);
    let onMsg = () => {};
    let onClose = () => {};
    ws.addEventListener('message', (ev) => onMsg(ev.data));
    ws.addEventListener('close', () => onClose());
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new CdpError('CDP_CONNECT', 'connect failed'));
    });
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send: (text) => ws.send(text),
        close: () => ws.close(),
        onMessage: (fn) => { onMsg = fn; },
        onClose: (fn) => { onClose = fn; },
      });
    });
  });
}

/** Size in bytes of an incoming frame, cheap for small strings. */
function frameBytes(data) {
  if (typeof data === 'string') return data.length * 3 <= CDP_MAX_MESSAGE ? data.length : Buffer.byteLength(data);
  return data.byteLength ?? 0;
}

/** A flattened session on one target. */
export class Session {
  /** @param {CdpClient} client @param {string} sessionId @param {string} targetId */
  constructor(client, sessionId, targetId) {
    this.client = client;
    this.id = sessionId;
    this.targetId = targetId;
  }

  /** @param {string} method @param {object} [params] */
  send(method, params) {
    return this.client.send(method, params, this.id);
  }

  /** Events of this session only. @param {string} event @param {(params: any) => void} fn @returns {() => void} off */
  on(event, fn) {
    return this.client.on(event, fn, this.id);
  }

  /** Detach from the target (the page is untouched). */
  async detach() {
    await this.client.send('Target.detachFromTarget', { sessionId: this.id });
  }
}

export class CdpClient {
  /**
   * @param {Transport} transport
   * @param {{timeoutMs?: number, maxMessage?: number}} [opts]
   */
  constructor(transport, { timeoutMs = SEND_TIMEOUT_MS, maxMessage = CDP_MAX_MESSAGE } = {}) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
    this.maxMessage = maxMessage;
    this.nextId = 1;
    /** @type {Map<number, {resolve: Function, reject: Function, timer: any, method: string}>} */
    this.pending = new Map();
    /** @type {Map<string, Set<{fn: Function, sessionId?: string}>>} */
    this.listeners = new Map();
    /** Why the connection ended (`CDP_OVERSIZE`, `CDP_CLOSED`), or null while open. */
    this.closedReason = null;
    transport.onMessage((data) => this.#onMessage(data));
    transport.onClose(() => this.#fail('CDP_CLOSED'));
  }

  /**
   * Connect to a browser `webSocketDebuggerUrl`.
   * @param {string} wsUrl
   * @param {{transport?: Transport, timeoutMs?: number, maxMessage?: number, WebSocketImpl?: typeof WebSocket}} [opts]
   * @returns {Promise<CdpClient>}
   */
  static async connect(wsUrl, opts = {}) {
    const transport = opts.transport ?? (await webSocketTransport(wsUrl, opts));
    return new CdpClient(transport, opts);
  }

  /**
   * Send one command. Rejects with CdpError after `timeoutMs` (10 s).
   * @param {string} method
   * @param {object} [params]
   * @param {string} [sessionId]
   * @returns {Promise<any>}
   */
  send(method, params = {}, sessionId) {
    if (this.closedReason) return Promise.reject(new CdpError(this.closedReason, this.closedReason, { method }));
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError('CDP_TIMEOUT', `${method} timed out`, { method }));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.transport.send(JSON.stringify(msg));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError('CDP_CLOSED', 'send failed', { method }));
      }
    });
  }

  /**
   * Subscribe to an event. With `sessionId`, only that session's events;
   * without, only browser-level events (no sessionId). `'disconnected'` fires
   * once with `{code}` when the connection ends.
   * @param {string} event
   * @param {(params: any, sessionId?: string) => void} fn
   * @param {string} [sessionId]
   * @returns {() => void} off
   */
  on(event, fn, sessionId) {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    const entry = { fn, sessionId };
    set.add(entry);
    return () => set.delete(entry);
  }

  /**
   * Attach to a page target with a flattened session.
   * @param {string} targetId
   * @returns {Promise<Session>}
   */
  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return new Session(this, sessionId, targetId);
  }

  /** Close the socket and fail anything pending with CDP_CLOSED. */
  close() {
    if (this.closedReason) return;
    this.#fail('CDP_CLOSED');
    try { this.transport.close(); } catch { /* already closed */ }
  }

  #onMessage(data) {
    if (this.closedReason) return;
    if (frameBytes(data) > this.maxMessage) {
      // Refuse it whole: a hostile or broken page must not grow our heap.
      this.#fail('CDP_OVERSIZE');
      try { this.transport.close(); } catch { /* already closed */ }
      return;
    }
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new CdpError('CDP_ERROR', `${p.method} failed`, { method: p.method, cdpCode: msg.error.code }));
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }
    if (typeof msg.method === 'string') this.#emit(msg.method, msg.params ?? {}, msg.sessionId);
  }

  #emit(event, params, sessionId) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const { fn, sessionId: want } of [...set]) {
      if (event !== 'disconnected' && (want ?? undefined) !== (sessionId ?? undefined)) continue;
      try {
        fn(params, sessionId);
      } catch {
        // a listener's bug must not break the read loop
      }
    }
  }

  #fail(code) {
    if (this.closedReason) return;
    this.closedReason = code;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CdpError(code, code, { method: p.method }));
    }
    this.pending.clear();
    this.#emit('disconnected', { code });
  }
}
