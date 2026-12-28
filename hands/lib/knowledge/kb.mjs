// Knowledge base: node:sqlite FTS5 index and lookup (WAVE1-FULL-PRODUCT.md §5.1, Lane D).
//
// Sources (each with a kind): the device's own copies in
// `${XDG_DATA_HOME:-~/.local/share}/maslow-hands/kb/{odoo,procedures,policies,notes,references}/`
// and our own files in `kiosk/hands/knowledge/{procedures,policies}/`. 2026-12-26 (owner): the
// general kinds note and reference (what hands-kb add-url / add-file keep), and the owner's extra
// folders (settings knowledge.extraDirs, an Obsidian vault) indexed as notes: each resolved to its
// real path once, dot folders (.obsidian, .trash) skipped as everywhere.
// Index: `${stateDir}/kb.sqlite`, one FTS5 table
//   chunks(title, section, body, kind UNINDEXED, path UNINDEXED)
// with the porter stemmer over unicode61 (so "invoices" finds "invoice").
// indexKb builds a new file next to the old one and renames it into place, so
// a reader never sees half an index. Indexing runs from `bin/hands-kb` on a
// laptop or off-hours, never in the request path.
//
// Queries: model text never reaches FTS5 syntax. ftsQuery() keeps only letter
// and digit runs, quotes each one and joins them with OR, so `"`, `NEAR`, `*`,
// `:`, `^` and parentheses are inert. Results are data: callers fence them like
// page text. A citation title comes from titleOf()/get(), never from model text.

import { DatabaseSync } from 'node:sqlite';
import * as nodeFs from 'node:fs';
import { join, dirname, basename, extname, relative, isAbsolute, sep } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { homedir } from 'node:os';
import { stateDir, handsRoot } from '../paths.mjs';
import { safeText } from '../log.mjs';
import { chunkFile, KB_EXTS, CHUNK_MAX } from './chunk.mjs';

export const KB_KINDS = Object.freeze(['odoo', 'procedure', 'policy', 'note', 'reference']);
/** Folder names under the source roots, by kind. */
export const KB_DIR_NAMES = Object.freeze({ odoo: 'odoo', procedure: 'procedures', policy: 'policies', note: 'notes', reference: 'references' });
/** At most this many extra folders (settings knowledge.extraDirs). */
export const MAX_EXTRA_DIRS = 8;
export const KB_ID_RE = /^kb:([1-9][0-9]{0,11})$/;
export const SNIPPET_MAX = 400;
/** A chunk's text handed out by chunk() (`hands mcp` hands_kb_get): 8 KB at most. */
export const CHUNK_TEXT_MAX = 8192;
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;
/** Matching policy chunks added after the top hits when they are not already in them. */
export const POLICY_EXTRA = 2;
export const MAX_QUERY_TERMS = 12;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 20000;
const MAX_DEPTH = 8;
const SCHEMA_VERSION = '1';

const STOP = new Set(('a an the and or of to in on for is are be it this that these those how do does did i me my we our '
  + 'you your what when where which who whom why with can could should would will from by at as into about please '
  + 'there their them then than so if not no yes was were has have had get got').split(' '));

/** `${stateDir}/kb.sqlite` (0600). */
export const kbPath = (env = process.env) => join(stateDir(env), 'kb.sqlite');
/** `${XDG_DATA_HOME:-~/.local/share}/maslow-hands/kb`: the device's own knowledge folders. */
export const kbDataDir = (env = process.env) => join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'maslow-hands', 'kb');

/**
 * The default source folders, device copies first, then the repo's own.
 * @returns {{dir:string, kind:string}[]}
 */
export function defaultKbDirs(env = process.env) {
  const dev = kbDataDir(env);
  const repo = join(handsRoot(), 'knowledge');
  return [
    ...KB_KINDS.map((kind) => ({ dir: join(dev, KB_DIR_NAMES[kind]), kind })),
    { dir: join(repo, 'procedures'), kind: 'procedure' },
    { dir: join(repo, 'policies'), kind: 'policy' },
  ];
}

/** Folders an extra folder may never be, or lie inside: keys, sign-ins, keyrings (and home or / itself). */
const SECRET_DIRS = ['.ssh', '.gnupg', '.local/share/keyrings', '.config/maslow-release-signing', '.codex', '.claude', '.password-store', '.pki'];

/**
 * The owner's extra folders (settings knowledge.extraDirs) as index sources of kind note: absolute,
 * resolved to the real path once (a vault reached through a symlink works), existing folders only,
 * never home, `/` or a folder that is or lies inside a secret one. At most MAX_EXTRA_DIRS.
 * @param {object} settings
 * @returns {{dir:string, kind:'note', label:string}[]}
 */
export function extraKbDirs(settings, { env = process.env, fs = nodeFs } = {}) {
  const list = Array.isArray(settings?.knowledge?.extraDirs) ? settings.knowledge.extraDirs : [];
  const home = env.HOME || homedir();
  let homeReal = home;
  try {
    homeReal = fs.realpathSync(home);
  } catch { /* as given */ }
  const out = [];
  const seen = new Set();
  for (const d of list.slice(0, MAX_EXTRA_DIRS)) {
    if (typeof d !== 'string' || !isAbsolute(d) || /[\u0000-\u001f\u007f]/.test(d)) continue;
    let real;
    try {
      real = fs.realpathSync(d);
      if (!fs.statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (real === '/' || real === home || real === homeReal || seen.has(real)) continue;
    const secret = [home, homeReal].some((h) => SECRET_DIRS.some((x) => real === join(h, x) || real.startsWith(join(h, x) + sep)));
    if (secret) continue;
    seen.add(real);
    out.push({ dir: real, kind: 'note', label: `extra/${basename(real) || 'folder'}` });
  }
  return out;
}

/** Every source folder for this device: defaultKbDirs, then the owner's extra folders. */
export function kbDirsFor({ env = process.env, settings = null, fs = nodeFs } = {}) {
  return [...defaultKbDirs(env), ...extraKbDirs(settings, { env, fs })];
}

/** Index paths a background build is running for (ensureKbIndex). */
const building = new Set();

/**
 * Build the index once, in the background, when it is missing (2026-12-26: so lookup is there on
 * a desktop without a manual `hands-kb index`). A child `nice -n 19 node bin/hands-kb index`, so
 * the engine's event loop never waits on it; at most one at a time. Returns whether one started.
 * @param {{env?:object, path?:string, spawn?:Function, fs?:typeof nodeFs, node?:string, log?:object}} [o]
 */
export function ensureKbIndex({ env = process.env, path = kbPath(env), spawn = nodeSpawn, fs = nodeFs, node = process.execPath, log = null } = {}) {
  if (fs.existsSync(path) || building.has(path)) return false;
  building.add(path);
  try {
    const child = spawn('nice', ['-n', '19', node, join(handsRoot(), 'bin', 'hands-kb'), 'index', '--db', path], {
      env, stdio: 'ignore', detached: false,
    });
    const done = () => building.delete(path);
    child.on?.('exit', (code) => {
      done();
      if (code !== 0) log?.info?.('knowledge index build failed', { code });
    });
    child.on?.('error', (e) => {
      done();
      log?.info?.('knowledge index build failed', { error: e });
    });
    child.unref?.();
    return true;
  } catch (e) {
    building.delete(path);
    log?.info?.('knowledge index build failed', { error: e });
    return false;
  }
}

/**
 * A safe FTS5 query from free text: letter/digit runs, lower-case, stop words
 * dropped (kept when nothing else is left), de-duplicated, at most
 * MAX_QUERY_TERMS, each quoted, joined with OR. Null when there is nothing to search.
 * @param {unknown} text
 * @returns {string|null}
 */
export function ftsQuery(text) {
  if (typeof text !== 'string') return null;
  const words = text.slice(0, 500).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const all = [...new Set(words.map((w) => w.slice(0, 40)).filter((w) => w.length > 1 || /\d/.test(w)))];
  const kept = all.filter((w) => !STOP.has(w));
  const terms = (kept.length ? kept : all).slice(0, MAX_QUERY_TERMS);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/**
 * Open the index.
 * @param {{path?:string, readOnly?:boolean}} [opts]
 * @returns {{search(query:string, o?:{kind?:string, limit?:number}):Hit[], titleOf(id:string):string|null,
 *   get(id:string):{id:string,title:string,kind:string,section:string}|null,
 *   stats():{chunks:number, files:number, byKind:Record<string,number>, built:string|null}, close():void}}
 *   Hit = {id:'kb:<n>', title, kind, section, snippet, score}; score is higher for better matches.
 * @throws {Error & {code:'KB_MISSING'|'KB_BAD'}}
 */
export function openKb({ path = kbPath(), readOnly = true } = {}) {
  if (readOnly && !nodeFs.existsSync(path)) throw kbError('KB_MISSING', 'knowledge index not built (run hands-kb index)');
  let db;
  try {
    db = new DatabaseSync(path, { readOnly });
    db.prepare("SELECT 1 FROM chunks WHERE chunks MATCH '\"x\"' LIMIT 1").all();
  } catch (e) {
    try { db?.close(); } catch { /* already closed */ }
    throw kbError('KB_BAD', `knowledge index unreadable: ${safeText(e?.message, 80)}`);
  }
  const q = db.prepare(`SELECT rowid AS n, title, section, kind,
      snippet(chunks, 2, '', '', '…', 48) AS snip, bm25(chunks, 4.0, 2.0, 1.0) AS rank
    FROM chunks WHERE chunks MATCH ? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?))) ORDER BY rank LIMIT ?`);
  const byId = db.prepare('SELECT rowid AS n, title, section, kind FROM chunks WHERE rowid = ?');
  const bodyOf = db.prepare('SELECT rowid AS n, title, section, kind, body FROM chunks WHERE rowid = ?');

  const toHit = (r) => ({
    id: `kb:${r.n}`,
    title: safeText(r.title, 160),
    kind: r.kind,
    section: safeText(r.section, 160),
    snippet: safeText(r.snip, SNIPPET_MAX),
    score: Math.round(-r.rank * 1000) / 1000,
  });

  return {
    /**
     * `kind` one kind or any; `kinds` (2026-12-26 review: a kiosk run passes its own) the only kinds
     * searched at all, `kind` included: a kind outside them finds nothing.
     */
    search(query, { kind, kinds, limit = DEFAULT_LIMIT } = {}) {
      const m = ftsQuery(query);
      if (!m) return [];
      const allow = Array.isArray(kinds) ? kinds.filter((x) => KB_KINDS.includes(x)) : null;
      const k = KB_KINDS.includes(kind) ? kind : null;
      if (allow && k && !allow.includes(k)) return [];
      const want = k ? [k] : allow;
      const list = want ? JSON.stringify(want) : null;
      const n = Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(limit) ? limit : DEFAULT_LIMIT));
      const hits = q.all(m, list, list, n).map(toHit);
      if (k !== 'policy' && (!allow || allow.includes('policy'))) {
        const seen = new Set(hits.map((h) => h.id));
        const pol = q.all(m, '["policy"]', '["policy"]', n + POLICY_EXTRA).map(toHit).filter((h) => !seen.has(h.id));
        hits.push(...pol.slice(0, POLICY_EXTRA));
      }
      return hits;
    },
    titleOf(id) {
      return this.get(id)?.title ?? null;
    },
    get(id) {
      const mm = typeof id === 'string' ? KB_ID_RE.exec(id) : null;
      if (!mm) return null;
      const r = byId.get(Number(mm[1]));
      return r ? { id: `kb:${r.n}`, title: safeText(r.title, 160), kind: r.kind, section: safeText(r.section, 160) } : null;
    },
    /** One chunk with its text, at most CHUNK_TEXT_MAX characters (connections v1: `hands mcp` hands_kb_get). */
    chunk(id) {
      const mm = typeof id === 'string' ? KB_ID_RE.exec(id) : null;
      if (!mm) return null;
      const r = bodyOf.get(Number(mm[1]));
      return r ? { id: `kb:${r.n}`, title: safeText(r.title, 160), kind: r.kind, section: safeText(r.section, 160), text: String(r.body ?? '').slice(0, CHUNK_TEXT_MAX) } : null;
    },
    stats() {
      const byKind = {};
      for (const r of db.prepare('SELECT kind, count(*) AS c FROM chunks GROUP BY kind').all()) byKind[r.kind] = r.c;
      const files = db.prepare('SELECT count(DISTINCT path) AS c FROM chunks').get().c;
      const chunks = Object.values(byKind).reduce((a, b) => a + b, 0);
      let built = null;
      try {
        built = db.prepare("SELECT v FROM meta WHERE k = 'built'").get()?.v ?? null;
      } catch { /* no meta table */ }
      return { chunks, files, byKind, built };
    },
    close() {
      db.close();
    },
  };
}

/**
 * Plain-text lines for the brain (the caller fences them as data).
 * @param {{id:string,title:string,kind:string,section:string,snippet:string}[]} hits
 */
export function formatHits(hits) {
  if (!hits?.length) return 'No matching knowledge.';
  return hits.map((h) => `[${h.id}] (${h.kind}) ${h.title}${h.section ? ` › ${h.section}` : ''}\n${h.snippet}`).join('\n\n');
}

/**
 * Build the index from source folders into `path` (atomic replace).
 * Missing folders are skipped. Hidden files, symlinks, README files, files
 * over MAX_FILE_BYTES and other extensions are skipped.
 * @param {{dirs?:{dir:string, kind:string}[], path?:string, fs?:typeof nodeFs, max?:number, clock?:{now():number}}} [opts]
 * @returns {Promise<{files:number, chunks:number, ms:number, skipped:number, missingDirs:number}>}
 */
export async function indexKb({ dirs = defaultKbDirs(), path = kbPath(), fs = nodeFs, max = CHUNK_MAX, clock = Date } = {}) {
  const t0 = clock.now();
  if (!Array.isArray(dirs)) throw new Error('indexKb: dirs must be an array');
  for (const d of dirs) {
    if (!d || typeof d.dir !== 'string' || !KB_KINDS.includes(d.kind)) throw new Error(`indexKb: bad dir entry ${JSON.stringify(d)}`);
  }
  const found = [];
  let skipped = 0;
  let missingDirs = 0;
  for (const { dir, kind, label } of dirs) {
    const top = typeof label === 'string' && label ? label : KB_DIR_NAMES[kind];
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      missingDirs++;
      continue;
    }
    if (!st.isDirectory()) {
      missingDirs++;
      continue;
    }
    const walk = (d, depth) => {
      let ents;
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of ents) {
        if (e.name.startsWith('.')) continue;
        const p = join(d, e.name);
        if (e.isSymbolicLink()) {
          skipped++;
          continue;
        }
        if (e.isDirectory()) {
          if (depth < MAX_DEPTH) walk(p, depth + 1);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = extname(e.name).toLowerCase();
        if (!KB_EXTS.includes(ext) || /^readme(\.|$)/i.test(e.name)) {
          skipped++;
          continue;
        }
        if (found.length >= MAX_FILES) {
          skipped++;
          continue;
        }
        found.push({ p, ext, kind, rel: `${top}/${relative(dir, p)}` });
      }
    };
    walk(dir, 0);
  }

  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${t0}`;
  let db;
  let files = 0;
  let chunks = 0;
  try {
    db = new DatabaseSync(tmp);
    db.exec(`CREATE VIRTUAL TABLE chunks USING fts5(title, section, body, kind UNINDEXED, path UNINDEXED,
      tokenize = 'porter unicode61 remove_diacritics 2');
      CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);`);
    const ins = db.prepare('INSERT INTO chunks(title, section, body, kind, path) VALUES (?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    for (const f of found) {
      let text;
      try {
        if (fs.statSync(f.p).size > MAX_FILE_BYTES) {
          skipped++;
          continue;
        }
        text = fs.readFileSync(f.p, 'utf8');
      } catch {
        skipped++;
        continue;
      }
      const name = basename(f.p, extname(f.p)).replace(/[-_]+/g, ' ');
      const parts = chunkFile(text, { ext: f.ext, max, name });
      for (const c of parts) ins.run(c.title, c.section, c.body, f.kind, f.rel);
      files++;
      chunks += parts.length;
    }
    const meta = db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)');
    meta.run('version', SCHEMA_VERSION);
    meta.run('built', new Date(clock.now()).toISOString());
    meta.run('files', String(files));
    meta.run('chunks', String(chunks));
    db.exec('COMMIT');
    db.exec("INSERT INTO chunks(chunks) VALUES('optimize')");
    db.close();
    db = null;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, path);
  } catch (e) {
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  return { files, chunks, ms: clock.now() - t0, skipped, missingDirs };
}

function kbError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}
