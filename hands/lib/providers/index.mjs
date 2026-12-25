// Provider factory and the brain router's extension point (DESIGN.md §2 Lane 3,
// §13; design/decisions.md 2026-12-21).
//
// createProvider() is called once per run, so a key read from the keyring
// lives for one run only. It refuses a brain the audience may not use
// (floor.providerAllowed: subscription brains are staff only, `scripted` is
// dev only) before any factory runs, so nothing is launched or read for a
// refused brain.
//
// Adding a brain (H26/H27: openrouter, claude-api, openai-api, claude-code, codex):
//   1. write lib/providers/<name>.mjs exporting `create…Provider(settings, deps)`
//      that returns the Provider shape below and throws only ProviderError;
//   2. replace its `unavailable(...)` row in FACTORIES with the factory;
//   3. API brains get `deps.readKey` already bound to their keyring account
//      (PROVIDER_INFO[name].keyAccount); subscription brains get `deps.brain`
//      (operator dir) and `deps.subscription` (spawn …) from the router, never a key.
// All rows are built now (H26/H27); the brain router (router.mjs) is the normal caller.

import { PROVIDER_INFO, PROVIDERS } from '../protocol.mjs';
import { providerAllowed } from '../risk/floor.mjs';
import { ProviderError } from './errors.mjs';
import { keyReader } from './keyring.mjs';
import { createGeminiProvider } from './gemini.mjs';
import { createScriptedProvider } from './scripted.mjs';
import { createOpenRouterProvider } from './openrouter.mjs';
import { createClaudeApiProvider } from './claude-api.mjs';
import { createOpenAiApiProvider } from './openai-api.mjs';
import { createSubscriptionProvider } from './subscription.mjs';
import { createGroqProvider } from './groq.mjs';
import { createLocalProvider, LOCAL_TOKEN_ACCOUNT } from './local.mjs';

export { ProviderError } from './errors.mjs';

/**
 * @typedef {{name:string, args:object, signature?:string}} ToolCall
 *   `signature` is an opaque provider token (Gemini thought signature) that the
 *   loop keeps in history and hands back unchanged; never shown or logged.
 * @typedef {{call:ToolCall|null, text?:string,
 *            usage:{inputTokens:number, outputTokens:number},
 *            finish:'tool'|'stop'|'length'|'safety'|'error'}} ProviderTurn
 * @typedef {{name:string, model:string,
 *            check():Promise<string>,
 *            next(input:{system:string, history:object[], tools:object[], signal?:AbortSignal}):Promise<ProviderTurn>,
 *            close():Promise<void>}} Provider
 */

/** Mark a factory as a placeholder, so isBuilt() can tell without calling it. */
const stub = (factory) => Object.assign(factory, { stub: true });

/**
 * name → factory(settings, deps). One row per PROVIDERS entry.
 * deps: `{readKey?, fetch?, clock?, script?, brain?, subscription?}`.
 */
export const FACTORIES = Object.freeze({
  gemini: (s, d) => createGeminiProvider(s, d),
  // Default brain on NYC (decisions.md).
  openrouter: (s, d) => createOpenRouterProvider(s, d),
  'claude-api': (s, d) => createClaudeApiProvider(s, d),
  'openai-api': (s, d) => createOpenAiApiProvider(s, d),
  // Subscription brains: staff only, created once per staff session by the
  // brain router (router.mjs) with `deps.brain`; never with a key.
  'claude-code': (s, d) => createSubscriptionProvider({ ...s, name: 'claude-code' }, { ...(d.subscription ?? {}), brain: d.brain }),
  codex: (s, d) => createSubscriptionProvider({ ...s, name: 'codex' }, { ...(d.subscription ?? {}), brain: d.brain }),
  scripted: (s, d) => createScriptedProvider({ model: s.model || 'scripted', ...(d.script ?? {}) }),
  // wave 3 (WAVE3.md §3.1, §3.2)
  groq: (s, d) => createGroqProvider(s, d),
  local: (s, d) => createLocalProvider(s, d),
});

/**
 * Build the provider for one run.
 * @param {{name:string, model?:string, dataTier?:string}} providerSettings
 *   `settings.provider` (or `staffProvider` for staff; settings.providerFor picks)
 * @param {{keyring?:{readKey:Function}, readKey?:Function, fetch?:typeof fetch, clock?:{now():number},
 *          audience?:'public'|'staff', dev?:boolean,
 *          script?:{calls?:object[], resolve?:Function},
 *          brain?:{dir:string, operator:string, verify():Promise<boolean>}, subscription?:object,
 *          sleep?:Function, budgetLeftMs?:() => number}} [deps]
 *   `keyring.readKey({application, account})` is the keyring module (a fake in tests);
 *   `readKey` overrides it with an already-bound reader. `dev` allows `scripted`.
 *   `brain`/`subscription` are set by the brain router for claude-code and codex.
 * @returns {Provider}
 * @throws {ProviderError} PROVIDER_UNAVAILABLE (unknown name), BRAIN_NOT_ALLOWED (audience),
 *   PROVIDER{bad_model}
 */
export function createProvider(providerSettings, deps = {}) {
  const name = providerSettings?.name;
  if (!PROVIDERS.includes(name)) throw new ProviderError('unknown', 'PROVIDER_UNAVAILABLE');
  const audience = deps.audience ?? 'public';
  if (!providerAllowed(name, audience, { dev: deps.dev === true })) {
    // Subscription brains in public use get the one reason Hub and logs key on.
    const reason = PROVIDER_INFO[name].billing === 'subscription' ? 'SUBSCRIPTION_STAFF_ONLY' : name.replace(/-/g, '_');
    throw new ProviderError(reason, 'BRAIN_NOT_ALLOWED');
  }

  const info = PROVIDER_INFO[name];
  let readKey = deps.readKey;
  // A local brain has no key account; its optional bearer token is account `local` (WAVE3.md §3.2).
  const account = info.keyAccount ?? (name === 'local' ? LOCAL_TOKEN_ACCOUNT : null);
  if (!readKey && account) {
    readKey = deps.keyring?.readKey
      ? () => deps.keyring.readKey({ account })
      : keyReader(account);
  }
  const factoryDeps = {
    fetch: deps.fetch, clock: deps.clock, script: deps.script, brain: deps.brain, subscription: deps.subscription,
    // wave 3, Groq: pacing sleeps and the run's remaining time budget (WAVE3.md §3.1)
    sleep: deps.sleep, budgetLeftMs: deps.budgetLeftMs,
  };
  if (readKey) factoryDeps.readKey = readKey;
  // undefined deps fall back to each factory's own defaults
  for (const k of Object.keys(factoryDeps)) if (factoryDeps[k] === undefined) delete factoryDeps[k];
  return FACTORIES[name](providerSettings, factoryDeps);
}

/** Whether a brain has a real adapter yet (Hub shows "not built yet" otherwise). */
export function isBuilt(name) {
  return PROVIDERS.includes(name) && FACTORIES[name].stub !== true;
}
