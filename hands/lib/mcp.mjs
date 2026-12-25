// Stdio MCP server for outside clients (DESIGN.md §2 Lane 6): `hands mcp`.
//
// Four tools, each one request on the engine socket: hands_start,
// hands_status, hands_stop, hands_answer_question. There is deliberately no
// tool that answers a confirm card (§8.3): an MCP client, like any brain, can
// start, watch, stop and pick a question option (information, never consent),
// but only a finger on the overlay approves a step.
//
// This is not the `hands` server a subscription brain gets (that is
// providers/brain-mcp.mjs, relayed into the agent loop).

import { MODES, RUN_ID_RE, QUESTION_ID_RE, OPTION_ID_RE, MAX_GOAL_CHARS } from './protocol.mjs';
import { socketPath } from './paths.mjs';
import { load as defaultLoadSettings } from './settings.mjs';
import { request as socketRequest } from './server/socket.mjs';
import { lineSplitter, MCP_PROTOCOL_VERSION } from './providers/brain-mcp.mjs';

/** Tool declarations (MCP `inputSchema`). */
export const MCP_TOOLS = Object.freeze([
  {
    name: 'hands_start',
    description: 'Start Maslow Hands on the demo browser window that is in front. Returns the run id. '
      + 'Steps with consequences wait for the visitor to tap Allow on the screen; this tool cannot approve them.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', maxLength: MAX_GOAL_CHARS, description: 'What to do on the page, in plain words.' },
        mode: { type: 'string', enum: [...MODES], description: 'guide shows where to tap; do taps itself; dry_run only plans.' },
      },
      required: ['goal', 'mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'hands_status',
    description: 'Current Hands state: idle, working, waiting or paused, and the active run if any.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'hands_stop',
    description: 'Stop the active run.',
    inputSchema: {
      type: 'object',
      properties: { run: { type: 'string', pattern: RUN_ID_RE.source } },
      required: ['run'],
      additionalProperties: false,
    },
  },
  {
    name: 'hands_answer_question',
    description: 'Pick one option of a question Hands asked (for example which of two records). '
      + 'This is information for the run, not an approval.',
    inputSchema: {
      type: 'object',
      properties: {
        run: { type: 'string', pattern: RUN_ID_RE.source },
        question: { type: 'string', pattern: QUESTION_ID_RE.source },
        option: { type: 'string', pattern: OPTION_ID_RE.source },
      },
      required: ['run', 'question', 'option'],
      additionalProperties: false,
    },
  },
]);

const str = (v) => (typeof v === 'string' ? v : undefined);

/** Modes a `start` can actually run in under settings.mode (runs.effectiveMode). */
const MODES_UNDER = Object.freeze({ do: MODES, guide: ['guide', 'dry_run'], dry_run: ['dry_run'] });

/**
 * The tools this client is offered now (R2#13; DESIGN §3.1, §8): an outside
 * client may only start what the settings allow. Hands off, settings invalid,
 * or the kill switch engaged → status and stop only. `hands_start` lists only
 * the modes settings.mode lets through.
 * @param {{settings?:object, enabled?:boolean, error?:string|null}|null} [s]  settings.load();
 *   absent → every tool (no settings reader, e.g. tests of the protocol)
 * @returns {object[]}
 */
export function mcpToolsFor(s) {
  if (s === undefined) return [...MCP_TOOLS];
  const on = !!s && !s.error && s.enabled === true;
  if (!on) return MCP_TOOLS.filter((t) => t.name === 'hands_status' || t.name === 'hands_stop');
  const modes = MODES_UNDER[s.settings?.mode] ?? [];
  if (!modes.length) return MCP_TOOLS.filter((t) => t.name === 'hands_status' || t.name === 'hands_stop');
  return MCP_TOOLS.map((t) => {
    if (t.name !== 'hands_start') return t;
    const props = t.inputSchema.properties;
    return { ...t, inputSchema: { ...t.inputSchema, properties: { ...props, mode: { ...props.mode, enum: [...modes] } } } };
  });
}

/**
 * The socket request for a tool call, or `{error}` for bad arguments. Only
 * these four shapes can ever be sent; a confirm answer is not one of them.
 * @param {string} name
 * @param {object} args
 * @returns {{req:object}|{error:string}}
 */
export function toRequest(name, args = {}) {
  switch (name) {
    case 'hands_start': {
      const goal = str(args.goal);
      if (!goal || !goal.trim() || goal.length > MAX_GOAL_CHARS) return { error: 'goal must be 1-2000 characters' };
      if (!MODES.includes(args.mode)) return { error: `mode must be one of ${MODES.join(', ')}` };
      return { req: { op: 'start', goal, mode: args.mode, target: 'demo', origin: { by: 'mcp' } } };
    }
    case 'hands_status':
      return { req: { op: 'status' } };
    case 'hands_stop':
      if (!RUN_ID_RE.test(str(args.run) ?? '')) return { error: 'run must be a run id like r-1a2b3c4d' };
      return { req: { op: 'stop', run: args.run, by: 'mcp' } };
    case 'hands_answer_question':
      if (!RUN_ID_RE.test(str(args.run) ?? '')) return { error: 'run must be a run id' };
      if (!QUESTION_ID_RE.test(str(args.question) ?? '')) return { error: 'question must be an id like q1' };
      if (!OPTION_ID_RE.test(str(args.option) ?? '')) return { error: 'option must be an id like o1' };
      return { req: { op: 'answer', run: args.run, question: args.question, option: args.option, by: 'mcp' } };
    default:
      return { error: 'unknown tool' };
  }
}

/**
 * The MCP JSON-RPC handler, transport-free.
 * @param {{send:(req:object) => Promise<{ok:boolean, result?:object, error?:{code:string, message:string}}>}} engine
 * @param {{settings?:() => object}} [opts]  settings.load, read at every tools/list and tools/call
 * @returns {(msg:object) => Promise<object|null>} reply, or null for notifications
 */
export function createHandler(engine, { settings } = {}) {
  const offered = () => {
    if (!settings) return mcpToolsFor(undefined);
    let s = null;
    try {
      s = settings();
    } catch { /* unreadable → off */ }
    return mcpToolsFor(s);
  };
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const text = (id, t, isError = false) => ok(id, { content: [{ type: 'text', text: t }], isError });
  return async (msg) => {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && msg.id !== undefined ? err(msg.id ?? null, -32600, 'invalid request') : null;
    }
    const { id, method, params } = msg;
    if (id === undefined) return null;
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'maslow-hands', version: '0.1.0' },
          instructions: 'Start, watch and stop Maslow Hands on the kiosk demo browser. '
            + 'You cannot approve steps; the person at the screen does.',
        });
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: offered() });
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        const now = offered();
        const tool = now.find((t) => t.name === name);
        if (!tool && MCP_TOOLS.some((t) => t.name === name)) return text(id, 'HANDS_OFF: not available while Hands is off', true);
        if (tool && name === 'hands_start' && !tool.inputSchema.properties.mode.enum.includes(args.mode) && MODES.includes(args.mode)) {
          return text(id, `MODE_NOT_ALLOWED: mode must be one of ${tool.inputSchema.properties.mode.enum.join(', ')}`, true);
        }
        const r = toRequest(name, args);
        if (r.error) return text(id, r.error, true);
        const res = await engine.send(r.req).catch(() => ({ ok: false, error: { code: 'HANDS_OFF', message: 'engine unreachable' } }));
        if (!res.ok) return text(id, `${res.error?.code ?? 'INTERNAL'}: ${res.error?.message ?? ''}`.trim(), true);
        return text(id, JSON.stringify(res.result ?? {}));
      }
      default:
        return err(id, -32601, 'method not found');
    }
  };
}

/** Entry point: stdio MCP ⇄ engine socket (`hands mcp`). */
export function main({ env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  const path = socketPath(env);
  const handle = createHandler({ send: (req) => socketRequest(req, { path }) }, { settings: () => defaultLoadSettings({ env }) });
  stdin.on('data', lineSplitter(async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      return;
    }
    const out = await handle(msg);
    if (out) stdout.write(`${JSON.stringify(out)}\n`);
  }));
  stdin.on('end', () => process.exit(0));
}
