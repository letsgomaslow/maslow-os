// Thin MCP client (WAVE1-FULL-PRODUCT.md §5.3, Lane D). Zero dependencies;
// written to the MCP spec with the official TypeScript SDK client as the
// reference (research/OSS-OPTIONS.md G6).
//
// initialize (protocol 2025-06-18, older versions accepted), notifications/
// initialized, tools/list (paged), tools/call, notifications/tools/list_changed
// and notifications/cancelled. The client declares no capabilities, so server
// requests for sampling, roots or elicitation are refused. Results come back as
// `{text, images?, isError}`: text capped at RESULT_MAX_CHARS and cleaned of
// control characters (the caller fences it as data, like page text); images are
// passed up only as `{mime, data}` for the §2.4 image rule to decide on.
//
// Which tools are offered, and at what risk, is registry.mjs's job.

import { openStdio, REAL_CLOCK } from './stdio.mjs';
import { openHttp } from './http.mjs';

export const MCP_CLIENT_PROTOCOL = '2025-06-18';
export const SUPPORTED_PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const RESULT_MAX_CHARS = 4000;
export const INIT_TIMEOUT_MS = 20000;
export const CALL_TIMEOUT_MS = 60000;
export const MAX_TOOLS = 200;
export const MAX_TOOL_PAGES = 10;
export const MAX_IMAGES = 2;
/** Base64 length of a 1.5 MB image (perceive/policy MAX_IMAGE_BYTES). */
export const MAX_IMAGE_B64 = Math.ceil(1_500_000 / 3) * 4;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TOOL_NAME_RE = /^[A-Za-z0-9_.\/-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export class McpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

/**
 * Clean and cap one tools/call result.
 * @param {any} result  CallToolResult
 * @returns {{text:string, images?:{mime:string,data:string}[], isError:boolean}}
 */
export function resultOf(result) {
  const parts = [];
  const images = [];
  for (const c of Array.isArray(result?.content) ? result.content : []) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'image') {
      if (typeof c.data === 'string' && IMAGE_MIMES.has(c.mimeType) && c.data.length <= MAX_IMAGE_B64
          && /^[A-Za-z0-9+/]+={0,2}$/.test(c.data.slice(-64)) && images.length < MAX_IMAGES) {
        images.push({ mime: c.mimeType, data: c.data });
        parts.push('[image]');
      } else parts.push('[image omitted]');
    } else if (c.type === 'resource' && typeof c.resource?.text === 'string') parts.push(c.resource.text);
    else if (c.type === 'resource_link') parts.push(`[link: ${String(c.name ?? c.title ?? 'resource').slice(0, 80)}]`);
    else if (c.type === 'audio') parts.push('[audio omitted]');
  }
  if (!parts.length && result?.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch { /* not serialisable */ }
  }
  let text = parts.join('\n').normalize('NFKC').replace(/\r\n?/g, '\n').replace(CONTROL, ' ');
  const chars = Array.from(text);
  if (chars.length > RESULT_MAX_CHARS) text = `${chars.slice(0, RESULT_MAX_CHARS - 12).join('')}\n… (cut)`;
  const out = { text, isError: result?.isError === true };
  if (images.length) out.images = images;
  return out;
}

/** Keep the parts of a listed tool Hands uses; null when it is not usable. */
export function cleanTool(t) {
  if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) return null;
  const schema = t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema) ? t.inputSchema : { type: 'object' };
  const ann = t.annotations && typeof t.annotations === 'object' ? t.annotations : {};
  const annotations = {};
  for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
    if (typeof ann[k] === 'boolean') annotations[k] = ann[k];
  }
  return {
    name: t.name,
    title: typeof t.title === 'string' ? t.title : (typeof ann.title === 'string' ? ann.title : ''),
    description: typeof t.description === 'string' ? t.description : '',
    inputSchema: schema,
    annotations,
  };
}

/**
 * @typedef {object} McpConn
 * @property {string} id
 * @property {() => object[]} tools   the latest cleaned tool list
 * @property {(name:string, args:object, o?:{signal?:AbortSignal, timeoutMs?:number}) => Promise<{text:string, images?:object[], isError:boolean}>} call
 * @property {(cb:(tools:object[]) => void) => () => void} onChange   called after list_changed and re-list
 * @property {() => Promise<void>} close
 * @property {() => boolean} alive
 * @property {{name:string, version:string}} serverInfo
 * @property {string} protocolVersion
 */

/**
 * Connect, initialize and list tools.
 * @param {{id:string, transport:'stdio'|'http', argv?:string[], url?:string}} spec
 * @param {{spawn?:Function, fetch?:Function, clock?:object, env?:object, fs?:object,
 *          transportFactory?:(spec:object) => import('./stdio.mjs').Transport, initTimeoutMs?:number}} [deps]
 * @returns {Promise<McpConn>}
 * @throws {McpError} MCP_CONNECT, MCP_TIMEOUT, MCP_VERSION, MCP_CLOSED, MCP_ERROR
 */
export async function connectServer(spec, deps = {}) {
  const { clock = REAL_CLOCK, initTimeoutMs = INIT_TIMEOUT_MS } = deps;
  let tr;
  try {
    if (deps.transportFactory) tr = deps.transportFactory(spec);
    else if (spec?.transport === 'stdio') tr = openStdio(spec, { spawn: deps.spawn, env: deps.env, fs: deps.fs, clock });
    else if (spec?.transport === 'http') tr = openHttp(spec, { fetch: deps.fetch });
    else throw new Error('unknown transport');
  } catch (e) {
    throw new McpError('MCP_CONNECT', `cannot start server: ${String(e?.message ?? e).slice(0, 80)}`);
  }

  let seq = 0;
  const pending = new Map();
  const changeCbs = new Set();
  let tools = [];
  let closed = false;

  const settle = (id, fn) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clock.clearTimeout(p.timer);
    p.cleanup?.();
    fn(p);
  };

  tr.onClose(() => {
    closed = true;
    for (const id of [...pending.keys()]) settle(id, (p) => p.reject(new McpError('MCP_CLOSED', 'server closed')));
  });

  tr.onMessage((m) => {
    if (m.jsonrpc !== '2.0') return;
    if (m.method === undefined && m.id !== undefined && m.id !== null) {
      if (m.error) {
        settle(m.id, (p) => p.reject(new McpError('MCP_ERROR', `server error ${Number(m.error.code) || ''}: ${String(m.error.message ?? '').slice(0, 120)}`.trim())));
      } else settle(m.id, (p) => p.resolve(m.result ?? {}));
      return;
    }
    if (typeof m.method !== 'string') return;
    if (m.id !== undefined && m.id !== null) {
      // A request from the server. Only ping is answered; nothing else was declared.
      const reply = m.method === 'ping'
        ? { jsonrpc: '2.0', id: m.id, result: {} }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported by this client' } };
      try { tr.send(reply); } catch { /* closed */ }
      return;
    }
    if (m.method === 'notifications/tools/list_changed') {
      listTools().then((t) => {
        tools = t;
        for (const cb of changeCbs) {
          try { cb(tools); } catch { /* listener error */ }
        }
      }).catch(() => {});
    }
  });

  function request(method, params, { signal, timeoutMs = CALL_TIMEOUT_MS } = {}) {
    if (closed || !tr.alive()) return Promise.reject(new McpError('MCP_CLOSED', 'server closed'));
    if (signal?.aborted) return Promise.reject(new McpError('MCP_ABORTED', 'stopped'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const cancel = (code, why) => settle(id, (p) => {
        try { tr.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: why } }); } catch { /* closed */ }
        p.reject(new McpError(code, why));
      });
      const onAbort = () => cancel('MCP_ABORTED', 'stopped');
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const timer = clock.setTimeout(() => cancel('MCP_TIMEOUT', 'no reply in time'), timeoutMs);
      pending.set(id, { resolve, reject, timer, cleanup: () => signal?.removeEventListener?.('abort', onAbort) });
      tr.touch();
      try {
        tr.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, { signal });
      } catch {
        settle(id, (p) => p.reject(new McpError('MCP_CLOSED', 'server closed')));
      }
    });
  }

  async function listTools() {
    const out = [];
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const r = await request('tools/list', cursor ? { cursor } : {});
      for (const t of Array.isArray(r?.tools) ? r.tools : []) {
        const c = cleanTool(t);
        if (c && out.length < MAX_TOOLS && !out.some((x) => x.name === c.name)) out.push(c);
      }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor || out.length >= MAX_TOOLS) break;
    }
    return out;
  }

  let init;
  try {
    init = await request('initialize', {
      protocolVersion: MCP_CLIENT_PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'maslow-hands', version: '0.1.0' },
    }, { timeoutMs: initTimeoutMs });
    if (!SUPPORTED_PROTOCOLS.includes(init?.protocolVersion)) {
      throw new McpError('MCP_VERSION', `unsupported protocol ${String(init?.protocolVersion).slice(0, 20)}`);
    }
    tr.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    // A server that does not declare `tools` usually answers method-not-found: no tools.
    tools = await listTools().catch((e) => {
      if (e instanceof McpError && e.code === 'MCP_ERROR') return [];
      throw e;
    });
  } catch (e) {
    await tr.close();
    throw e instanceof McpError ? e : new McpError('MCP_CONNECT', 'initialize failed');
  }

  return {
    id: spec.id,
    serverInfo: {
      name: String(init?.serverInfo?.name ?? '').slice(0, 60),
      version: String(init?.serverInfo?.version ?? '').slice(0, 30),
    },
    protocolVersion: init.protocolVersion,
    tools: () => tools,
    async call(name, args, { signal, timeoutMs } = {}) {
      if (!tools.some((t) => t.name === name)) throw new McpError('MCP_UNKNOWN_TOOL', 'tool not listed by the server');
      const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      const r = await request('tools/call', { name, arguments: a }, { signal, timeoutMs });
      return resultOf(r);
    },
    onChange(cb) {
      changeCbs.add(cb);
      return () => changeCbs.delete(cb);
    },
    close: () => tr.close(),
    alive: () => !closed && tr.alive(),
  };
}
