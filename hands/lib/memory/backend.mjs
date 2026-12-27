// Memory and knowledge backends (connections v1; memory-map.md, step a).
//
// One seam for what Hands knows and remembers, so another store (Honcho through Hermes, then
// Hindsight's recall) can stand in later without touching the engine, `hands mcp` or Hub:
//
//   knowledge:   { open() → KnowledgeIndex|null, ensure() }       KnowledgeIndex = KNOWLEDGE_METHODS
//   preferences: { list(), active(), add(), remove(), accept(), reject() }   (PREFERENCE_METHODS)
//
// The only backend today is `local`: the SQLite FTS5 index (knowledge/kb.mjs, kb.sqlite in the
// state dir) and preferences.json (memory/preferences.mjs), exactly as the engine used them
// before. A kiosk always gets `local` (no visitor conversation may go to a remote store), and
// so does any name this version does not know. Saved steps (memory/store.mjs) are Hands' own
// replay data and stay outside this seam.

import { join } from 'node:path';
import { openKb as defaultOpenKb, ensureKbIndex as defaultEnsure } from '../knowledge/kb.mjs';
import { createPreferences as defaultPreferences } from './preferences.mjs';

export const MEMORY_BACKENDS = Object.freeze(['local']);
/** What a knowledge index from `knowledge.open()` must offer (kb.mjs openKb). */
export const KNOWLEDGE_METHODS = Object.freeze(['search', 'get', 'titleOf', 'stats', 'close']);
/** What `preferences` must offer (preferences.mjs createPreferences). */
export const PREFERENCE_METHODS = Object.freeze(['list', 'active', 'add', 'remove', 'accept', 'reject']);

/** The engine's index file: `$MASLOW_HANDS_STATE_DIR` or `$XDG_STATE_HOME/maslow-hands`, then kb.sqlite. */
export const kbFileOf = (env = process.env) => join(env.MASLOW_HANDS_STATE_DIR
  || join(env.XDG_STATE_HOME || join(env.HOME ?? '', '.local/state'), 'maslow-hands'), 'kb.sqlite');

/**
 * Problems with a backend's shape; [] = usable. A store that fails this is never used.
 * @param {unknown} b
 * @returns {string[]}
 */
export function backendProblems(b) {
  if (!b || typeof b !== 'object') return ['backend: not an object'];
  const errs = [];
  if (typeof b.id !== 'string' || !b.id) errs.push('backend.id: a name');
  if (typeof b.knowledge?.open !== 'function') errs.push('backend.knowledge.open: a function');
  if (typeof b.knowledge?.ensure !== 'function') errs.push('backend.knowledge.ensure: a function');
  for (const m of PREFERENCE_METHODS) if (typeof b.preferences?.[m] !== 'function') errs.push(`backend.preferences.${m}: a function`);
  return errs;
}

/** Problems with an open knowledge index; [] = usable. */
export function indexProblems(ix) {
  if (!ix || typeof ix !== 'object') return ['index: not an object'];
  return KNOWLEDGE_METHODS.filter((m) => typeof ix[m] !== 'function').map((m) => `index.${m}: a function`);
}

/**
 * The local backend: the SQLite index and preferences.json.
 * @param {{env?:object, clock?:{now():number}, log?:object, path?:string, readOnly?:boolean,
 *          openKb?:Function, ensureKbIndex?:Function, createPreferences?:Function}} [o]
 *   readOnly: the index is opened read only (it always is today; `hands mcp` relies on it).
 */
export function createLocalBackend({ env = process.env, clock = Date, log = null, path = kbFileOf(env), readOnly = true,
  openKb = defaultOpenKb, ensureKbIndex = defaultEnsure, createPreferences = defaultPreferences } = {}) {
  return {
    id: 'local',
    knowledge: {
      open: () => {
        try {
          return openKb({ path, readOnly });
        } catch {
          return null; // KB_MISSING / KB_BAD: no knowledge base
        }
      },
      // 2026-12-26: a missing index is built once in the background (niced child), never in a run
      ensure: () => ensureKbIndex({ env, path, log }),
    },
    preferences: createPreferences({ env, clock }),
  };
}

/**
 * The backend for this device. `name` is a backend id (only `local` exists); a kiosk profile,
 * an unknown name or a backend with the wrong shape gives `local`.
 * @param {{name?:string, profile?:string, factories?:Record<string, Function>} & Parameters<typeof createLocalBackend>[0]} [o]
 */
export function memoryBackend({ name = 'local', profile = 'kiosk', factories = {}, ...o } = {}) {
  const local = () => createLocalBackend(o);
  if (profile !== 'desktop' || name === 'local' || !MEMORY_BACKENDS.includes(name) || typeof factories[name] !== 'function') return local();
  try {
    const b = factories[name](o);
    return backendProblems(b).length ? local() : b;
  } catch {
    return local();
  }
}
