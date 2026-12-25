// OpenAI API-key brain (decisions.md: public and staff use). Chat Completions
// with tools on the hard-coded host `api.openai.com`; same hardening as
// openrouter.mjs. Key: Secret Service `application=maslow-voice account=openai`.

import { MODEL_RE } from '../protocol.mjs';
import { ProviderError } from './errors.mjs';
import { createChatProvider } from './openai-compat.mjs';
import { CHECK_TIMEOUT_MS } from './http.mjs';

export const OPENAI_HOST = 'api.openai.com';
export const OPENAI_CHAT_URL = `https://${OPENAI_HOST}/v1/chat/completions`;
/** (guess: cheapest current tool-calling model; Hub sets the real one) */
export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';
export const MAX_COMPLETION_TOKENS = 2048;

/**
 * @param {{model?:string}} settings
 * @param {{readKey?:Function, fetch?:typeof fetch, clock?:{now():number}}} deps
 * @returns {import('./index.mjs').Provider}
 * @throws {ProviderError} `bad_model`, `no_key`
 */
export function createOpenAiApiProvider(settings = {}, deps = {}) {
  const model = settings.model || DEFAULT_OPENAI_MODEL;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new ProviderError('bad_model');
  const auth = (key) => ({ authorization: `Bearer ${key}` });
  return createChatProvider({
    name: 'openai-api',
    model,
    url: OPENAI_CHAT_URL,
    headers: auth,
    // store:false keeps the completion out of OpenAI's stored-completions log.
    body: (base) => ({ ...base, max_completion_tokens: MAX_COMPLETION_TOKENS, store: false }),
    async probe(key, request) {
      await request(`https://${OPENAI_HOST}/v1/models/${model}`, { method: 'GET', headers: auth(key) }, { timeoutMs: CHECK_TIMEOUT_MS });
      return 'ready';
    },
  }, deps);
}
