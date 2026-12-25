// Claude API-key brain (decisions.md: public and staff use). Messages API over
// fetch on the hard-coded host `api.anthropic.com` (no SDK: the engine has zero
// npm dependencies). Same hardening as gemini.mjs. Key: Secret Service
// `application=maslow-voice account=anthropic`.
//
// tool_choice is `auto` with `disable_parallel_tool_use`, not `any`: forced
// tool use returns 400 on current Claude models. A text-only reply becomes
// `call:null`, which the loop already treats as "call exactly one tool".

import { MODEL_RE } from '../protocol.mjs';
import { ProviderError } from './errors.mjs';
import { keyHolder, requestJson, rateLimitedCheck, pairToolCalls, REQUEST_TIMEOUT_MS, CHECK_TIMEOUT_MS } from './http.mjs';
import { claudeUserContent } from './images.mjs';

/** Longest reply of the crop check's vision call (WAVE1 §4.3). */
export const VISION_MAX_TOKENS = 40;

export const ANTHROPIC_HOST = 'api.anthropic.com';
export const MESSAGES_URL = `https://${ANTHROPIC_HOST}/v1/messages`;
export const ANTHROPIC_VERSION = '2026-10-21';
export const DEFAULT_CLAUDE_MODEL = 'claude-haiku-5-5';
export const MAX_TOKENS = 2048;

/**
 * Messages API `messages` from provider-neutral history. Same-role turns are
 * merged; tool results come first in their user turn, as the API requires.
 * @param {object[]} history
 * @returns {{role:'user'|'assistant', content:object[]}[]}
 */
export function toMessages(history) {
  const out = [];
  const push = (role, block) => {
    const last = out.at(-1);
    if (last && last.role === role) {
      if (block.type === 'tool_result') {
        const firstText = last.content.findIndex((b) => b.type !== 'tool_result');
        if (firstText >= 0) last.content.splice(firstText, 0, block);
        else last.content.push(block);
      } else last.content.push(block);
    } else out.push({ role, content: [block] });
  };
  for (const m of pairToolCalls(history)) {
    if (m.role === 'user') for (const b of claudeUserContent({ text: m.text || ' ', image: m.image })) push('user', b);
    else if (m.role === 'assistant') push('assistant', { type: 'tool_use', id: m.id, name: m.name, input: m.args });
    else push('user', { type: 'tool_result', tool_use_id: m.id, content: m.content });
  }
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: '(start)' }] });
  return out;
}

/** Messages API `tools` from TOOL_DECLS. */
export function toClaudeTools(tools) {
  return (tools ?? []).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
}

/**
 * Parse a Messages API reply into a ProviderTurn.
 * @param {object} data
 */
export function parseMessage(data) {
  const u = data?.usage ?? {};
  const num = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  const usage = {
    inputTokens: num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens),
    outputTokens: num(u.output_tokens),
  };
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('').slice(0, 2000);
  const tu = blocks.find((b) => b?.type === 'tool_use' && typeof b.name === 'string');
  if (data?.stop_reason === 'refusal') return { call: null, usage, finish: 'safety' };
  if (tu) {
    const args = tu.input && typeof tu.input === 'object' && !Array.isArray(tu.input) ? tu.input : {};
    return { call: { name: tu.name, args }, ...(text ? { text } : {}), usage, finish: 'tool' };
  }
  const finish = data?.stop_reason === 'max_tokens' ? 'length' : 'stop';
  return { call: null, ...(text ? { text } : {}), usage, finish };
}

/**
 * @param {{model?:string}} settings
 * @param {{readKey?:Function, fetch?:typeof fetch, clock?:{now():number}}} deps
 * @returns {import('./index.mjs').Provider}
 * @throws {ProviderError} `bad_model`, `no_key`
 */
export function createClaudeApiProvider(settings = {}, { readKey, fetch: fetchFn = globalThis.fetch, clock = Date } = {}) {
  const model = settings.model || DEFAULT_CLAUDE_MODEL;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new ProviderError('bad_model');
  const key = keyHolder(readKey);
  const headers = (k) => ({ 'x-api-key': k, 'anthropic-version': ANTHROPIC_VERSION });

  return {
    name: 'claude-api',
    model,
    // every current Claude model takes images (WAVE1 §2.4)
    caps: { images: true },

    /**
     * The crop check (WAVE1 §4.3): one image and a fixed prompt, no tools, no history.
     * @param {{mime:string, data:string}} image
     * @param {string} prompt
     * @param {{signal?:AbortSignal}} [o]
     * @returns {Promise<string>}
     */
    async vision(image, prompt, { signal } = {}) {
      const k = await key.get();
      const data = await requestJson(fetchFn, MESSAGES_URL, {
        method: 'POST',
        headers: { ...headers(k), 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: VISION_MAX_TOKENS, messages: [{ role: 'user', content: claudeUserContent({ text: prompt, image }) }] }),
      }, { timeoutMs: REQUEST_TIMEOUT_MS, signal });
      return parseMessage(data).text ?? '';
    },
    check: rateLimitedCheck(clock, async () => {
      const k = await key.get();
      await requestJson(fetchFn, `https://${ANTHROPIC_HOST}/v1/models/${model}`, { method: 'GET', headers: headers(k) }, { timeoutMs: CHECK_TIMEOUT_MS });
      return 'ready';
    }),

    async next({ system, history, tools, signal } = {}) {
      const k = await key.get();
      const body = {
        model,
        max_tokens: MAX_TOKENS,
        system: String(system ?? ''),
        messages: toMessages(history ?? []),
        tools: toClaudeTools(tools),
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      };
      const data = await requestJson(fetchFn, MESSAGES_URL, {
        method: 'POST',
        headers: { ...headers(k), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, { timeoutMs: REQUEST_TIMEOUT_MS, signal });
      return parseMessage(data);
    },

    async close() {
      key.drop();
    },
  };
}
