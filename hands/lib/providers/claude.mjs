// Claude brains (claude-api, claude-code): phase 2 stub (DESIGN.md §13, H26/H27).
//
// Until the adapter exists every call fails with PROVIDER_UNAVAILABLE, so Hub
// can show the brain as "not built yet" instead of the engine crashing.

import { ProviderError } from './errors.mjs';

/**
 * @param {{name?:'claude-api'|'claude-code', model?:string}} [settings]
 * @returns {import('./index.mjs').Provider}
 */
export function createClaudeProvider({ name = 'claude-api', model = '' } = {}) {
  return {
    name,
    model,
    async check() {
      return 'unavailable';
    },
    async next() {
      throw new ProviderError(name.replace('-', '_'), 'PROVIDER_UNAVAILABLE');
    },
    async close() {},
  };
}
