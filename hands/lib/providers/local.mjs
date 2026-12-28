// Local brain (design/WAVE3.md §3.2): an OpenAI-compatible chat server on this
// machine (Ollama, llama.cpp's llama-server, LM Studio). Data tier `local`:
// the page never leaves the machine, so the ERP check treats it like `paid`.
//
// - Loopback only: http://127.0.0.1:<port>/v1 or http://[::1]:<port>/v1. The
//   name `localhost` is mapped to 127.0.0.1 here, never handed to the system
//   resolver (an /etc/hosts entry cannot point it elsewhere). Any other host is
//   refused. Reserved local ports (Hands' own, the mock) are refused.
// - `redirect:"error"` (http.mjs), so a server cannot bounce the request off-box.
// - No key by default. LM Studio can require a token: an optional bearer token
//   from Secret Service `account=local` (bound by index.mjs); no item = no token.
// - Not a cloud model (final judge F1, 2026-12-22): Ollama's local server can also serve
//   Ollama cloud models, whose prompts go to ollama.com. A name ending `-cloud`/`:cloud` is
//   refused here; for Ollama, the first request of a provider (and Check) first asks
//   POST /api/show and refuses a model with `remote_host`/`remote_model` (an alias of a
//   cloud model). Refused = PROVIDER `cloud_model`. OLLAMA_NO_CLOUD=1 switches cloud off.
// - Hands never starts or stops the server. Hub (brains.py) and the router
//   refuse local brains below LOCAL_MIN_AVAIL_MB of available memory.

import * as protocol from '../protocol.mjs';
import { RESERVED_LOCAL_PORTS } from '../risk/floor.mjs';
import { ProviderError } from './errors.mjs';
import { createChatProvider } from './openai-compat.mjs';
import { CHECK_TIMEOUT_MS, requestJson } from './http.mjs';
import { probeLocal } from './probe.mjs';

/** Server kinds and their default ports. */
export const LOCAL_KINDS = Object.freeze({ ollama: 11434, llamacpp: 8080, lmstudio: 1234 });
/** Local model names (protocol.mjs, WAVE3.md §0). */
export const LOCAL_MODEL_RE = protocol.LOCAL_MODEL_RE;
/** Names of Ollama cloud models (protocol.mjs): never a local brain. */
export const LOCAL_CLOUD_NAME_RE = protocol.LOCAL_CLOUD_NAME_RE;
/** Local models are refused below this much MemAvailable (decisions.md 2026-12-22: 6 GB). */
export const LOCAL_MIN_AVAIL_MB = 6144;
export const MAX_TOKENS = 1024;
/** Secret Service account of the optional bearer token (`application=maslow-voice`). */
export const LOCAL_TOKEN_ACCOUNT = 'local';
/** Host spellings accepted, and the literal each one becomes in the URL. */
const LOOPBACK = Object.freeze({ '127.0.0.1': '127.0.0.1', localhost: '127.0.0.1', '::1': '[::1]', '[::1]': '[::1]' });
/** Stand-in key when no token is stored; never sent. */
const NO_TOKEN = '\u0000no-token';
/** Largest /api/show reply read (it carries the model file and template). */
const SHOW_MAX_CHARS = 2 * 1024 * 1024;

/**
 * `http://<loopback>:<port>` for an endpoint. Throws unless loopback and a usable port.
 * @param {{kind:string, port?:number, host?:string}} ep
 * @returns {string}
 * @throws {ProviderError} `bad_endpoint`
 */
export function localOrigin({ kind, port, host = '127.0.0.1' } = {}) {
  if (!Object.hasOwn(LOCAL_KINDS, kind)) throw new ProviderError('bad_endpoint');
  const p = port ?? LOCAL_KINDS[kind];
  if (!Number.isInteger(p) || p < 1 || p > 65535 || RESERVED_LOCAL_PORTS.includes(p)) throw new ProviderError('bad_endpoint');
  // Own keys only: an inherited name (`constructor`, `__proto__`) is not a loopback host.
  const k = typeof host === 'string' ? host.toLowerCase() : null;
  const h = k !== null && Object.hasOwn(LOOPBACK, k) ? LOOPBACK[k] : undefined;
  if (!h) throw new ProviderError('bad_endpoint');
  return `http://${h}:${p}`;
}

/**
 * True when an Ollama `/api/show` reply says the model runs somewhere else (Ollama cloud models
 * carry `remote_host` and `remote_model`; to confirm on a laptop, WAVE3.md §10).
 * @param {object} doc
 */
export function ollamaRemote(doc) {
  return [doc?.remote_host, doc?.remote_model].some((v) => typeof v === 'string' && v.trim() !== '');
}

/** True for a model name that is an Ollama cloud model. */
export function cloudModelName(model) {
  return typeof model === 'string' && LOCAL_CLOUD_NAME_RE.test(model);
}

/**
 * The OpenAI-compatible base URL (`…/v1`) for an endpoint.
 * @param {{kind:string, port?:number, host?:string}} ep
 * @throws {ProviderError} `bad_endpoint` unless loopback
 */
export function localBase(ep) {
  return `${localOrigin(ep)}/v1`;
}

/**
 * @param {{model?:string, endpoint?:{kind:string, port?:number, host?:string}}} settings  `settings.provider` (name local)
 * @param {{fetch?:typeof fetch, readKey?:Function, clock?:{now():number}}} [deps]
 *   `readKey` reads the optional bearer token (Secret Service account=local).
 * @returns {import('./index.mjs').Provider}
 * @throws {ProviderError} `bad_model`, `bad_endpoint`
 */
export function createLocalProvider(settings = {}, deps = {}) {
  const model = settings.model;
  if (typeof model !== 'string' || !LOCAL_MODEL_RE.test(model)) throw new ProviderError('bad_model');
  if (cloudModelName(model)) throw new ProviderError('cloud_model');
  const ep = settings.endpoint ?? {};
  const origin = localOrigin(ep);
  const base = `${origin}/v1`;
  const fetchFn = deps.fetch ?? globalThis.fetch;

  // Ollama: the model must run on this machine. Asked once per provider; only a "local" answer is
  // kept, so a failed check is asked again and never lets a request through.
  let verifiedLocal = ep.kind !== 'ollama';
  async function ensureLocal(signal) {
    if (verifiedLocal) return;
    const doc = await requestJson(fetchFn, `${origin}/api/show`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }),
    }, { timeoutMs: CHECK_TIMEOUT_MS, maxChars: SHOW_MAX_CHARS, ...(signal ? { signal } : {}) });
    if (ollamaRemote(doc)) throw new ProviderError('cloud_model');
    verifiedLocal = true;
  }

  // A missing token is normal; a locked keyring or a read error still fails the run.
  const readKey = async () => {
    if (typeof deps.readKey !== 'function') return { state: 'ready', key: NO_TOKEN };
    const r = await deps.readKey();
    if (r?.state === 'no_key') return { state: 'ready', key: NO_TOKEN };
    return r;
  };
  const headers = (key) => (key === NO_TOKEN ? {} : { authorization: `Bearer ${key}` });

  const provider = createChatProvider({
    name: 'local',
    model,
    url: `${base}/chat/completions`,
    headers,
    retryAuto: true,
    body: (b) => ({ ...b, max_tokens: MAX_TOKENS }),
    // Only the server's own word turns images on (probe.mjs); unknown stays off.
    async visionProbe() {
      const r = await probeLocal({ ...ep, model }, { fetch: fetchFn });
      return r.vision === true;
    },
    // Reachable, and (except llama.cpp, which serves one model whatever the name) the model is listed.
    async probe(key, request) {
      const list = await request(`${base}/models`, { method: 'GET', headers: headers(key) }, { timeoutMs: CHECK_TIMEOUT_MS });
      const ids = (Array.isArray(list?.data) ? list.data : []).map((m) => m?.id).filter((x) => typeof x === 'string');
      if (ep.kind !== 'llamacpp' && !ids.includes(model)) throw new ProviderError('bad_model');
      await ensureLocal();
      return 'ready';
    },
  }, { readKey, fetch: fetchFn, clock: deps.clock });

  const { next, vision } = provider;
  return Object.assign(provider, {
    async next(input = {}) {
      await ensureLocal(input?.signal);
      return next(input);
    },
    async vision(image, prompt, o = {}) {
      await ensureLocal(o?.signal);
      return vision(image, prompt, o);
    },
  });
}
