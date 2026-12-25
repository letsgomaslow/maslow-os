// Load the business rules from the policy folders (design/WAVE2.md §3.2, §3.3).
//
// Folders: the device's own `~/.local/share/maslow-hands/kb/policies/` and the repo's
// `kiosk/hands/knowledge/policies/` (kind `policy` of kb.defaultKbDirs). Top-level `*.md` and
// `*.markdown` files only; README files, dot files and links are skipped, as the indexer does.
//
// Fail safe, never stranding: a file with any problem loads none of its rules and is listed in
// `broken`; evaluate() then makes every write ask. A missing folder is not a problem.
//
// Sync on purpose: loading happens at engine start, on the Hub `policies {reload}` op and at a run
// start whose stamp changed, and the files are small (64 KB each, 500 at most).

import * as nodeFs from 'node:fs';
import { join, basename, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultKbDirs } from '../knowledge/kb.mjs';
import { safeText } from '../log.mjs';
import { parsePolicyFile, RULE_LIMITS } from './rules.mjs';

const EXTS = new Set(['.md', '.markdown']);

/** The policy folders: device first, then the repo (kind `policy` of kb.defaultKbDirs). */
export function policyDirs(env = process.env) {
  return defaultKbDirs(env).filter((d) => d.kind === 'policy').map((d) => d.dir);
}

const dirOf = (d) => (typeof d === 'string' ? d : typeof d?.dir === 'string' ? d.dir : null);

/**
 * The candidate files of every folder, sorted by path, with their mtime and size.
 * @returns {{files:{path:string, mtimeMs:number, size:number}[], unreadable:string[], mtime:number}}
 */
function scan(dirs, fs) {
  const files = [];
  const unreadable = [];
  let mtime = 0;
  for (const d of Array.isArray(dirs) ? dirs : []) {
    const dir = dirOf(d);
    if (!dir) continue;
    let st;
    try {
      st = fs.statSync(dir);
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') unreadable.push(dir);
      continue;
    }
    if (!st.isDirectory()) continue;
    mtime = Math.max(mtime, st.mtimeMs ?? 0);
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable.push(dir);
      continue;
    }
    for (const e of ents) {
      const name = e.name;
      if (name.startsWith('.') || /^readme(\.|$)/i.test(name) || !EXTS.has(extname(name).toLowerCase())) continue;
      if (e.isSymbolicLink?.() || !e.isFile()) continue;
      const path = join(dir, name);
      let fst;
      try {
        fst = fs.statSync(path);
      } catch {
        continue; // removed between readdir and stat: the next stamp check sees it
      }
      mtime = Math.max(mtime, fst.mtimeMs ?? 0);
      files.push({ path, mtimeMs: fst.mtimeMs ?? 0, size: fst.size ?? 0 });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, unreadable, mtime };
}

/** What needsReload compares: every file's path, mtime and size, and the unreadable folders. */
const stampOf = ({ files, unreadable }) => createHash('sha256')
  .update(JSON.stringify([files.map((f) => [f.path, f.mtimeMs, f.size]), unreadable])).digest('hex');

/**
 * Read and parse every policy file.
 * @param {{dirs?:(string|{dir:string})[], fs?:typeof nodeFs}} [o]
 * @returns {{rules:{id:string, then:'confirm'|'block', when?:object, any?:object[], note?:string, title:string, path:string}[],
 *            broken:{path:string, errors:string[]}[], digest:string, mtime:number, stamp:string, files:number}}
 *   `rules` in citation order (file path, then order in the file); `digest` hashes the rules
 *   loaded; `stamp` is what needsReload compares.
 */
export function loadPolicies({ dirs = policyDirs(), fs = nodeFs } = {}) {
  const found = scan(dirs, fs);
  const rules = [];
  const broken = [];
  const hash = createHash('sha256');
  const seen = new Map(); // id → path
  for (const dir of found.unreadable) broken.push({ path: dir, errors: ['the folder cannot be read'] });
  found.files.forEach((f, idx) => {
    if (idx >= RULE_LIMITS.files) {
      broken.push({ path: f.path, errors: [`more than ${RULE_LIMITS.files} policy files`] });
      return;
    }
    if (f.size > RULE_LIMITS.fileBytes) {
      broken.push({ path: f.path, errors: [`the file is over ${RULE_LIMITS.fileBytes / 1024} KB`] });
      return;
    }
    let text;
    try {
      text = fs.readFileSync(f.path, 'utf8');
    } catch {
      broken.push({ path: f.path, errors: ['the file cannot be read'] });
      return;
    }
    const p = parsePolicyFile(text, { path: f.path });
    const errors = [...p.errors];
    if (!errors.length) {
      for (const r of p.rules) {
        if (seen.has(r.id)) errors.push(safeText(`the id ${r.id} is also used in ${basename(seen.get(r.id))}`, 160));
      }
      if (rules.length + p.rules.length > RULE_LIMITS.rules) errors.push(`more than ${RULE_LIMITS.rules} rules in all`);
    }
    if (errors.length) {
      broken.push({ path: f.path, errors: errors.slice(0, RULE_LIMITS.errors) });
      return;
    }
    for (const r of p.rules) {
      seen.set(r.id, f.path);
      rules.push(Object.freeze({ ...r, title: p.title, path: f.path }));
    }
    if (p.rules.length) hash.update(`${f.path}\0${text}\0`);
  });
  return {
    rules: Object.freeze(rules),
    broken: Object.freeze(broken.map((b) => Object.freeze({ path: b.path, errors: Object.freeze([...b.errors]) }))),
    digest: hash.digest('hex').slice(0, 16),
    mtime: found.mtime,
    stamp: stampOf(found),
    files: Math.min(found.files.length, RULE_LIMITS.files),
  };
}

/**
 * True when the policy folders changed since `set` was loaded: a file added, removed, renamed or
 * written (mtime or size), or a folder that became (un)readable. One readdir per folder and one
 * stat per file; no file is read.
 * @param {{stamp?:string}|null} set
 * @param {{dirs?:(string|{dir:string})[], fs?:typeof nodeFs}} [o]
 */
export function needsReload(set, { dirs = policyDirs(), fs = nodeFs } = {}) {
  if (!set || typeof set.stamp !== 'string') return true;
  return stampOf(scan(dirs, fs)) !== set.stamp;
}
