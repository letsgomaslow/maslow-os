// Saved steps, lane `memory` (design/WAVE2.md §2.2): the procedure store.
//
//   ~/.local/state/maslow-hands/memory/          0700
//     index.json                                  0600  summaries (rebuilt from the files if lost)
//     pending/<id>.json                           0600  waiting for review (expire after 7 days)
//     a_<16 hex of sha256(appId)>/<id>.json       0600  saved, per app
//
// At most `perApp` saved per app and `total` saved in all; the least recently used goes
// first. find() matches exactly (intent.matchIntent) and, of several, takes the most
// recently successful. Every file read back is validated: a broken or edited file is
// ignored, never replayed.

import * as nodeFs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { stateDir } from '../paths.mjs';
import { intentOf, keyOf, matchIntent, PLACEHOLDER_RE, SLOT_NAME_RE, SLOT_KINDS, LEARNED_KIND, MAX_TEMPLATE_CHARS } from './intent.mjs';
import { VIA } from './locate.mjs';
import { STEP_KINDS, MAX_PROCEDURE_STEPS, INTENT_CHARS } from './record.mjs';

export const DEFAULT_LIMITS = Object.freeze({ perApp: 50, total: 500, pendingMs: 7 * 24 * 3600 * 1000 });
/** Largest procedure file read back. */
export const MAX_FILE_BYTES = 256 * 1024;
const MAX_ARGS_JSON = 8000;
const ID_RE = /^p_[0-9a-f]{12}$/;
const STATUSES = ['pending', 'saved'];

/** Directory of the memory store. */
export const memoryDir = (env = process.env) => join(stateDir(env), 'memory');
/** Directory name of an app's saved procedures. */
export const appKeyOf = (appId) => `a_${createHash('sha256').update(String(appId)).digest('hex').slice(0, 16)}`;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isCount = (x) => Number.isSafeInteger(x) && x >= 0;

/**
 * Why a procedure is not acceptable, or null.
 * @param {object} p
 * @returns {string|null}
 */
export function validateProcedure(p) {
  if (!isObj(p) || p.v !== 1) return 'not a v1 procedure';
  if (!ID_RE.test(p.id ?? '')) return 'bad id';
  if (typeof p.appId !== 'string' || !p.appId || p.appId.length > 200 || /[\n\r]/.test(p.appId)) return 'bad appId';
  const it = p.intent;
  if (!isObj(it) || typeof it.template !== 'string' || !it.template || it.template.length > MAX_TEMPLATE_CHARS) return 'bad template';
  if (!Array.isArray(it.slots) || !it.slots.every((s) => SLOT_NAME_RE.test(s))) return 'bad slots';
  const inTemplate = [...it.template.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
  if (inTemplate.some((s) => !it.slots.includes(s)) || it.slots.some((s) => !inTemplate.includes(s))) return 'slots do not fit the template';
  if (!isObj(it.kinds ?? {}) || !Object.entries(it.kinds ?? {}).every(([k, v]) => it.slots.includes(k) && (SLOT_KINDS.includes(v) || v === LEARNED_KIND))) return 'bad slot kinds';
  if (p.key !== keyOf(p.appId, it.template)) return 'key does not fit';
  if (typeof p.title !== 'string' || p.title.length > INTENT_CHARS) return 'bad title';
  if (!isObj(p.match)) return 'bad match';
  if (!Array.isArray(p.steps) || !p.steps.length || p.steps.length > MAX_PROCEDURE_STEPS) return 'bad steps';
  for (let j = 0; j < p.steps.length; j++) {
    const s = p.steps[j];
    if (!isObj(s) || s.n !== j + 1 || !STEP_KINDS.includes(s.kind)) return `bad step ${j + 1}`;
    if (!isObj(s.locator) || !VIA.includes(s.locator.via)) return `bad locator ${j + 1}`;
    if (!isObj(s.args) || JSON.stringify(s.args).length > MAX_ARGS_JSON) return `bad args ${j + 1}`;
    if (typeof s.intent !== 'string' || s.intent.length > INTENT_CHARS) return `bad intent ${j + 1}`;
    if (!isObj(s.expect) || (s.expect.pathPattern !== undefined && (typeof s.expect.pathPattern !== 'string' || s.expect.pathPattern.length > 300))) return `bad expect ${j + 1}`;
  }
  if (p.steps.at(-1).kind !== 'done') return 'last step is not done';
  if (!STATUSES.includes(p.status)) return 'bad status';
  if (!isCount(p.uses) || !isCount(p.heals)) return 'bad counters';
  if (typeof p.createdAt !== 'string' || typeof p.updatedAt !== 'string') return 'bad dates';
  if (p.lastOk !== null && typeof p.lastOk !== 'string') return 'bad lastOk';
  return null;
}

/** Hub's view of a procedure (no steps' contents). */
function summaryOf(p) {
  return {
    id: p.id, appId: p.appId, title: p.title, status: p.status, steps: p.steps.length,
    uses: p.uses, heals: p.heals, lastOk: p.lastOk, createdAt: p.createdAt, updatedAt: p.updatedAt,
  };
}

/**
 * @param {{env?:NodeJS.ProcessEnv, fs?:typeof nodeFs, clock?:{now():number},
 *          limits?:{perApp?:number, total?:number, pendingMs?:number}}} [o]
 */
export function createMemoryStore({ env = process.env, fs = nodeFs, clock = { now: () => Date.now() }, limits = {} } = {}) {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const dir = memoryDir(env);
  const indexPath = join(dir, 'index.json');
  const pendingDir = join(dir, 'pending');
  const nowIso = () => new Date(clock.now()).toISOString();

  function ensureDir(d) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }

  function writeJson(file, value) {
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  function readJson(file) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (text.length > MAX_FILE_BYTES) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  const fileOf = (e) => (e.status === 'pending' ? join(pendingDir, `${e.id}.json`) : join(dir, appKeyOf(e.appId), `${e.id}.json`));

  /** A procedure file as stored, validated against its index entry. */
  function readProc(e) {
    const p = readJson(fileOf(e));
    if (!p || validateProcedure(p) || p.id !== e.id || p.appId !== e.appId || p.status !== e.status) return null;
    return p;
  }

  function entryOf(p) {
    return { ...summaryOf(p), key: p.key, phrase: Object.values(p.intent.kinds ?? {}).includes(LEARNED_KIND) };
  }

  /** Rebuild the index from the files (index.json lost or broken). */
  function rebuild() {
    const items = {};
    const scan = (d, status) => {
      let names = [];
      try {
        names = fs.readdirSync(d);
      } catch {
        return;
      }
      for (const n of names) {
        if (!/^p_[0-9a-f]{12}\.json$/.test(n)) continue;
        const p = readJson(join(d, n));
        if (p && !validateProcedure(p) && p.status === status && `${p.id}.json` === n
          && (status === 'pending' || appKeyOf(p.appId) === d.split('/').at(-1))) items[p.id] = entryOf(p);
      }
    };
    scan(pendingDir, 'pending');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch { /* empty store */ }
    for (const n of names) if (/^a_[0-9a-f]{16}$/.test(n)) scan(join(dir, n), 'saved');
    return { v: 1, items };
  }

  function load() {
    ensureDir(dir);
    const idx = readJson(indexPath);
    if (isObj(idx) && idx.v === 1 && isObj(idx.items)) return idx;
    const fresh = rebuild();
    writeJson(indexPath, fresh);
    return fresh;
  }

  const persist = (idx) => writeJson(indexPath, idx);

  function remove(idx, e) {
    try {
      fs.rmSync(fileOf(e), { force: true });
    } catch { /* already gone */ }
    delete idx.items[e.id];
  }

  /** Pending procedures older than `pendingMs` go. */
  function purge(idx) {
    let changed = false;
    for (const e of Object.values(idx.items)) {
      if (e.status === 'pending' && clock.now() - Date.parse(e.createdAt) > lim.pendingMs) {
        remove(idx, e);
        changed = true;
      }
    }
    return changed;
  }

  function open() {
    const idx = load();
    if (purge(idx)) persist(idx);
    return idx;
  }

  /** Least recently used first: last success, else last change. */
  const lru = (a, b) => Date.parse(a.lastOk ?? a.updatedAt) - Date.parse(b.lastOk ?? b.updatedAt);

  function enforceCaps(idx, keepId) {
    const saved = () => Object.values(idx.items).filter((e) => e.status === 'saved');
    const byApp = new Map();
    for (const e of saved()) byApp.set(e.appId, [...(byApp.get(e.appId) ?? []), e]);
    for (const list of byApp.values()) {
      const drop = list.filter((e) => e.id !== keepId).sort(lru);
      let n = list.length;
      while (n > lim.perApp && drop.length) {
        remove(idx, drop.shift());
        n -= 1;
      }
    }
    const all = saved();
    const drop = all.filter((e) => e.id !== keepId).sort(lru);
    let n = all.length;
    while (n > lim.total && drop.length) {
      remove(idx, drop.shift());
      n -= 1;
    }
    // Pending: at most perApp per app as well (the oldest goes).
    const pend = new Map();
    for (const e of Object.values(idx.items).filter((x) => x.status === 'pending')) pend.set(e.appId, [...(pend.get(e.appId) ?? []), e]);
    for (const list of pend.values()) {
      list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      while (list.length > lim.perApp) remove(idx, list.shift());
    }
  }

  return {
    /** Where the store lives (Hub, tests). */
    dir,

    /**
     * The saved procedure for this request in this app, with its slot values.
     * @param {string} appId @param {string} request
     * @returns {{procedure:object, params:Record<string,string>}|null}
     */
    find(appId, request) {
      const idx = open();
      const key = keyOf(String(appId), intentOf(request).template);
      const hits = [];
      for (const e of Object.values(idx.items)) {
        if (e.status !== 'saved' || e.appId !== appId || (e.key !== key && !e.phrase)) continue;
        const p = readProc(e);
        if (!p) continue;
        const params = matchIntent(p.intent, request);
        if (params) hits.push({ procedure: p, params });
      }
      if (!hits.length) return null;
      hits.sort((a, b) => (Date.parse(b.procedure.lastOk ?? '') || 0) - (Date.parse(a.procedure.lastOk ?? '') || 0)
        || Date.parse(b.procedure.updatedAt) - Date.parse(a.procedure.updatedAt));
      return hits[0];
    },

    /**
     * Keep a recorded procedure for review. Unchanged steps of a saved procedure with the
     * same key are not kept again. A newer pending one with the same key replaces the older.
     * @param {object} p record.finish()'s Procedure (`heals` > 0 when the run healed)
     * @returns {object} Summary, with `unchanged:true` when nothing was added
     */
    addPending(p) {
      const why = validateProcedure({ ...p, status: 'pending' });
      if (why) throw Object.assign(new Error(`memory: ${why}`), { code: 'BAD_PROCEDURE' });
      const idx = open();
      for (const e of Object.values(idx.items)) {
        if (e.appId !== p.appId || e.key !== p.key) continue;
        if (e.status === 'saved') {
          const old = readProc(e);
          if (old && JSON.stringify(old.steps) === JSON.stringify(p.steps)) return { ...summaryOf(old), unchanged: true };
        } else remove(idx, e);
      }
      ensureDir(pendingDir);
      const q = { ...p, status: 'pending', updatedAt: nowIso() };
      writeJson(fileOf(q), q);
      idx.items[q.id] = entryOf(q);
      enforceCaps(idx, q.id);
      persist(idx);
      return summaryOf(q);
    },

    /**
     * Save a pending procedure (Hub's Save, or straight after the run when review is `self`).
     * It replaces a saved one with the same key, keeping its uses and adding its heals.
     * @returns {object|null} Summary, or null when there is no such pending procedure
     */
    save(id) {
      const idx = open();
      const e = idx.items[id];
      if (!e || e.status !== 'pending') return null;
      const p = readProc(e);
      if (!p) {
        remove(idx, e);
        persist(idx);
        return null;
      }
      let uses = 0;
      let heals = p.heals;
      let lastOk = null;
      for (const o of Object.values(idx.items)) {
        if (o.status !== 'saved' || o.appId !== p.appId || o.key !== p.key) continue;
        uses = Math.max(uses, o.uses);
        heals += o.heals;
        lastOk = o.lastOk ?? lastOk;
        remove(idx, o);
      }
      const q = { ...p, status: 'saved', uses, heals, lastOk, updatedAt: nowIso() };
      ensureDir(join(dir, appKeyOf(q.appId)));
      writeJson(fileOf(q), q);
      try {
        fs.rmSync(fileOf(e), { force: true });
      } catch { /* gone */ }
      idx.items[q.id] = entryOf(q);
      enforceCaps(idx, q.id);
      persist(idx);
      return summaryOf(q);
    },

    /** Drop a pending procedure. @returns {boolean} */
    discard(id) {
      const idx = open();
      const e = idx.items[id];
      if (!e || e.status !== 'pending') return false;
      remove(idx, e);
      persist(idx);
      return true;
    },

    /**
     * Forget one procedure (saved or pending), or every one of an app ("Forget all").
     * @param {string|{appId:string}} what
     * @returns {number} how many went
     */
    forget(what) {
      const idx = open();
      const hit = typeof what === 'string' ? (e) => e.id === what
        : isObj(what) && typeof what.appId === 'string' ? (e) => e.appId === what.appId : () => false;
      const gone = Object.values(idx.items).filter(hit);
      for (const e of gone) remove(idx, e);
      if (isObj(what) && typeof what.appId === 'string') {
        try {
          fs.rmSync(join(dir, appKeyOf(what.appId)), { recursive: true, force: true });
        } catch { /* none */ }
      }
      persist(idx);
      return gone.length;
    },

    /**
     * Summaries, newest change first.
     * @param {{appId?:string, status?:'pending'|'saved'}} [o]
     */
    list({ appId, status } = {}) {
      const idx = open();
      return Object.values(idx.items)
        .filter((e) => (appId === undefined || e.appId === appId) && (status === undefined || e.status === status))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .map(({ key: _k, phrase: _p, ...s }) => s);
    },

    /**
     * A replay of a saved procedure ended: count the use; a success is its new lastOk.
     * (A healed run's changes come back as a new pending procedure; see addPending/save.)
     * @param {string} id @param {{ok:boolean, healed?:boolean}} r
     * @returns {object|null} Summary
     */
    touch(id, { ok } = {}) {
      const idx = open();
      const e = idx.items[id];
      if (!e || e.status !== 'saved') return null;
      const p = readProc(e);
      if (!p) return null;
      const q = { ...p, uses: p.uses + 1, lastOk: ok ? nowIso() : p.lastOk };
      writeJson(fileOf(q), q);
      idx.items[q.id] = entryOf(q);
      persist(idx);
      return summaryOf(q);
    },
  };
}
