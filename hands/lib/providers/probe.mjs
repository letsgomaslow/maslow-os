// Capability probes for brains whose servers do not publish a reviewed table
// (design/WAVE3.md §3.1, §3.2).
//
// probeLocal asks a local server what a model can do, by the server's own API:
//   - Ollama:    POST /api/show {model}   → `capabilities` lists "tools", "vision"
//   - LM Studio: GET /api/v0/models       → `type:"vlm"` (documented). A per-model
//                `capabilities` list with "tool_use" is read if present, but LM Studio's
//                documented reply has no such field, so tools normally stay null there.
//   - llama.cpp: GET /props               → `modalities.vision`, a chat template that mentions tools
// (each to be verified on a laptop, WAVE3.md §10). When the server does not say,
// the answer is null: probeToolCall then decides tools, and vision stays off.
//
// probeToolCall sends one tiny request with a `ping` tool and reports whether the
// model called it. Hub's "Check" records the answer in Hub's own cache.
//
// probeOpenRouter (laptop/HUB-PLAN-2026-12-24.md §4 Phase 3 item 5) is Hub's "Check" of one
// OpenRouter model before it is saved: probeToolCall through the real OpenRouter brain, so the
// request carries the same privacy guard (zdr, data_collection deny) and token cap as a Hands turn.
//
// `cloud: true` (final judge F1) is added when the model runs off this machine: an Ollama
// cloud model by name (`…-cloud`, `…:cloud`) or by /api/show `remote_host`/`remote_model`.
// Such a model is refused as a local brain (local.mjs); the field is absent otherwise.

import { requestJson } from './http.mjs';
import { ProviderError } from './errors.mjs';
import { localOrigin, ollamaRemote, cloudModelName } from './local.mjs';
import { createOpenRouterProvider } from './openrouter.mjs';

export const PROBE_TIMEOUT_MS = 4000;
const MAX_PROBE_CHARS = 2 * 1024 * 1024;

/** The tool the tool-call probe offers. */
export const PING_TOOL = Object.freeze({
  name: 'ping',
  description: 'Call this tool to show that you can call tools.',
  parameters: Object.freeze({ type: 'object', properties: Object.freeze({}), required: Object.freeze([]) }),
});

const listIds = (doc) => (Array.isArray(doc?.data) ? doc.data : [])
  .map((m) => m?.id).filter((x) => typeof x === 'string').slice(0, 200);
const strList = (x) => (Array.isArray(x) ? x.filter((s) => typeof s === 'string') : null);

/**
 * @param {{kind:'ollama'|'llamacpp'|'lmstudio', port?:number, host?:string, model?:string}} ep
 * @param {{fetch?:typeof fetch}} [deps]
 * @returns {Promise<{reachable:boolean, tools:boolean|null, vision:boolean|null, models:string[], cloud?:true}>}
 * @throws {ProviderError} `bad_endpoint` (not loopback); network trouble is `reachable:false`
 */
export async function probeLocal({ kind, port, host, model } = {}, { fetch: fetchFn = globalThis.fetch } = {}) {
  // Same host as the brain's own requests ([::1] stays [::1]); localOrigin refuses anything not loopback.
  const origin = localOrigin({ kind, port, ...(host !== undefined ? { host } : {}) });
  const get = (path, init = { method: 'GET' }) => requestJson(fetchFn, `${origin}${path}`, init,
    { timeoutMs: PROBE_TIMEOUT_MS, maxChars: MAX_PROBE_CHARS });
  const out = { reachable: false, tools: null, vision: null, models: [] };
  if (cloudModelName(model)) out.cloud = true;
  try {
    out.models = listIds(await get('/v1/models'));
    out.reachable = true;
  } catch {
    return out;
  }
  if (kind === 'ollama') await ollama(get, model, out);
  else if (kind === 'lmstudio') await lmStudio(get, model, out);
  else if (kind === 'llamacpp') await llamaCpp(get, out);
  return out;
}

async function ollama(get, model, out) {
  if (!model) return;
  try {
    const doc = await get('/api/show', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }),
    });
    if (ollamaRemote(doc)) out.cloud = true;
    const caps = strList(doc?.capabilities);
    if (caps) {
      out.tools = caps.includes('tools');
      out.vision = caps.includes('vision');
    }
  } catch { /* the server did not say */ }
}

async function lmStudio(get, model, out) {
  try {
    const doc = await get('/api/v0/models');
    const row = (Array.isArray(doc?.data) ? doc.data : []).find((m) => m?.id === model);
    if (!row) return;
    if (typeof row.type === 'string') out.vision = row.type === 'vlm';
    // Undocumented (lmstudio.ai/docs/developer/rest/endpoints, read 2026-12-22): used only if a
    // server sends it; otherwise probeToolCall decides tools.
    const caps = strList(row.capabilities);
    if (caps) out.tools = caps.includes('tool_use');
  } catch { /* the server did not say */ }
}

async function llamaCpp(get, out) {
  try {
    const props = await get('/props');
    if (typeof props?.modalities?.vision === 'boolean') out.vision = props.modalities.vision;
    // A template that never mentions tools cannot render them; one that does may.
    if (typeof props?.chat_template === 'string' && /\btools\b/.test(props.chat_template)) out.tools = true;
  } catch { /* the server did not say */ }
}

/**
 * One request with only the `ping` tool. True when the model called it.
 * Provider errors (no key, rate limit, network) propagate: they are not a "no".
 * @param {import('./index.mjs').Provider} provider
 * @param {{signal?:AbortSignal}} [o]
 * @returns {Promise<boolean>}
 */
export async function probeToolCall(provider, { signal } = {}) {
  const turn = await provider.next({
    system: 'This is a connection check. Call the ping tool now. Do not write any text.',
    history: [{ role: 'user', text: 'ping' }],
    tools: [PING_TOOL],
    signal,
  });
  return turn?.call?.name === 'ping';
}

/**
 * One tool-call probe of an OpenRouter model (one small request, no page content).
 * @param {{model:string}} settings
 * @param {{readKey?:Function, fetch?:typeof fetch}} [deps]
 * @returns {Promise<{model:string, tools:boolean}>}
 * @throws {ProviderError} `bad_model` (refused before any request), `no_key`, an HTTP status
 */
export async function probeOpenRouter({ model } = {}, deps = {}) {
  if (!model) throw new ProviderError('bad_model');
  const p = createOpenRouterProvider({ model }, deps);
  try {
    return { model: p.model, tools: await probeToolCall(p) };
  } finally {
    await p.close();
  }
}
