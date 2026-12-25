// Scripted provider: replays fixed tool calls (DESIGN.md §2 Lane 3, §9).
//
// Used by unit tests and the scripted eval pass. Allowed only in dev
// (floor.providerAllowed). It makes no network calls and reads no key.

/**
 * @typedef {{name:string, args:object}} ToolCall
 * @typedef {ToolCall | ((input:object, n:number) => ToolCall|Promise<ToolCall>)} ScriptEntry
 */

/**
 * @param {{calls?:ScriptEntry[], model?:string,
 *          resolve?:(call:ToolCall, input:object, n:number) => ToolCall|Promise<ToolCall>,
 *          usage?:{inputTokens:number, outputTokens:number}}} [opts]
 *   `calls` are returned in order, one per `next()`. A function entry is called
 *   with the provider input (`{system, history, tools}`) and the 1-based turn
 *   number. `resolve` post-processes every call (the eval driver uses it to turn
 *   a role/name target into the live element index). When the script runs out,
 *   `next()` returns `fail` so a run can never hang on a short script.
 * @returns {import('./index.mjs').Provider & {stats():{calls:number}}}
 */
export function createScriptedProvider({ calls = [], model = 'scripted', resolve, usage = { inputTokens: 0, outputTokens: 0 }, vision } = {}) {
  const script = [...calls];
  let n = 0;
  return {
    name: 'scripted',
    model,
    // replays locally: nothing leaves the machine, so tests may attach images (WAVE1 §2.4)
    caps: { images: true },
    /** The crop check in tests: a fixed reply, or `vision` from the script options. */
    async vision(image, prompt) {
      return typeof vision === 'function' ? vision(image, prompt) : 'NONE';
    },
    async check() {
      return 'ready';
    },
    async next(input = {}) {
      if (input.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      n += 1;
      const entry = script.shift();
      let call = entry === undefined
        ? { name: 'fail', args: { say: 'My script ran out' } }
        : typeof entry === 'function' ? await entry(input, n) : entry;
      if (resolve) call = await resolve(call, input, n);
      if (!call || typeof call.name !== 'string') {
        return { call: null, usage: { ...usage }, finish: 'stop' };
      }
      return { call: { name: call.name, args: { ...(call.args ?? {}) } }, usage: { ...usage }, finish: 'tool' };
    },
    async close() {},
    stats() {
      return { calls: n };
    },
  };
}
