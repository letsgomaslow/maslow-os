// Built-in connectors: Canva and Miro through their official MCP servers
// (WAVE2.md §4, lane `connectors`).
//
// config/connectors.json holds one entry per vendor: the server URL, the hosts a
// sign-in page may be on, the bridge's loopback callback port, the environment
// keys the bridge gets, and owner-editable name patterns that give each tool a
// risk class the first time it is seen. A tool whose name matches no pattern is
// not offered: it waits in `pendingTools` until the owner classes it in Hub.
//
// This module only reads and checks the catalog; it never writes settings
// (Hub's hands.py does) and never spawns anything.

import * as nodeFs from 'node:fs';
import { configPath } from '../paths.mjs';

export const CATALOG_IDS = Object.freeze(['canva', 'miro']);
/**
 * Classes a pattern can give, checked in this order: the first (most severe) match wins,
 * except that 'staged' (a change held until a commit tool, WAVE3.md §2.3) is checked
 * before 'edit', so a narrow staged pattern can take a name out of a broad edit one.
 */
export const PATTERN_CLASSES = Object.freeze(['block', 'delete', 'send', 'staged', 'edit', 'read']);
/** Environment keys a catalog entry may hand to the bridge (stdio.mjs allows exactly these). */
export const CATALOG_ENV_KEYS = Object.freeze(['MCP_REMOTE_CONFIG_DIR']);
export const AUTH_SCOPES = Object.freeze(['self', 'operator']);
export const PATTERNS_MAX = 24;
export const PATTERN_MAX_CHARS = 200;
export const PENDING_MAX = 100;
const TOOL_NAME_RE = /^[A-Za-z0-9_.\/-]{1,128}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ENTRY_KEYS = new Set(['label', 'url', 'authHosts', 'port', 'envKeys', 'patterns', 'audience', 'notes']);
const compiled = new WeakMap(); // entry → {cls: RegExp[]}

/**
 * Check a parsed connectors.json. Empty array = valid.
 * @param {unknown} obj
 * @returns {string[]}
 */
export function validateCatalog(obj) {
  const errs = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['connectors: must be an object'];
  if (obj.version !== 1) errs.push('connectors.version: must be 1');
  const list = obj.connectors;
  if (!list || typeof list !== 'object' || Array.isArray(list)) return [...errs, 'connectors.connectors: must be an object'];
  for (const [id, e] of Object.entries(list)) {
    const at = `connectors.${id}`;
    if (!CATALOG_IDS.includes(id)) errs.push(`${at}: not a built-in connector (${CATALOG_IDS.join(', ')})`);
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      errs.push(`${at}: must be an object`);
      continue;
    }
    for (const k of Object.keys(e)) if (!ENTRY_KEYS.has(k)) errs.push(`${at}.${k}: unknown key`);
    if (typeof e.label !== 'string' || !e.label.trim() || e.label.length > 60) errs.push(`${at}.label: 1-60 characters`);
    let u = null;
    try {
      u = new URL(e.url);
    } catch { /* below */ }
    if (!u || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) errs.push(`${at}.url: an https URL with no user, query or fragment`);
    if (!Array.isArray(e.authHosts) || !e.authHosts.length || e.authHosts.length > 8 || e.authHosts.some((h) => typeof h !== 'string' || !HOST_RE.test(h))) {
      errs.push(`${at}.authHosts: 1-8 lower-case host names`);
    }
    if (!Number.isInteger(e.port) || e.port < 1024 || e.port > 65535) errs.push(`${at}.port: 1024-65535`);
    if (!Array.isArray(e.envKeys) || e.envKeys.some((k) => !CATALOG_ENV_KEYS.includes(k))) errs.push(`${at}.envKeys: only ${CATALOG_ENV_KEYS.join(', ')}`);
    if (e.audience !== 'staff') errs.push(`${at}.audience: connectors are staff only`);
    if (e.notes !== undefined && (typeof e.notes !== 'string' || e.notes.length > 600)) errs.push(`${at}.notes: at most 600 characters`);
    const p = e.patterns;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      errs.push(`${at}.patterns: an object of class → regex list`);
      continue;
    }
    for (const k of Object.keys(p)) if (!PATTERN_CLASSES.includes(k)) errs.push(`${at}.patterns.${k}: one of ${PATTERN_CLASSES.join(', ')}`);
    for (const cls of PATTERN_CLASSES) {
      const list2 = p[cls] ?? [];
      if (!Array.isArray(list2) || list2.length > PATTERNS_MAX) {
        errs.push(`${at}.patterns.${cls}: a list of at most ${PATTERNS_MAX}`);
        continue;
      }
      for (const re of list2) {
        if (typeof re !== 'string' || !re || re.length > PATTERN_MAX_CHARS) {
          errs.push(`${at}.patterns.${cls}: strings of 1-${PATTERN_MAX_CHARS} characters`);
          continue;
        }
        try {
          new RegExp(re); // eslint-disable-line no-new
        } catch {
          errs.push(`${at}.patterns.${cls}: bad regex ${JSON.stringify(re.slice(0, 40))}`);
        }
      }
    }
  }
  return errs;
}

/**
 * Read and check config/connectors.json.
 * @param {{fs?:typeof nodeFs, path?:string}} [o]
 * @returns {Record<string, {id:string,label:string,url:string,authHosts:string[],port:number,envKeys:string[],
 *   patterns:Record<string,string[]>,audience:'staff',notes:string}>}
 * @throws {Error} code CATALOG_INVALID, with `errors`
 */
export function loadCatalog({ fs = nodeFs, path = configPath('connectors.json') } = {}) {
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (e) {
    throw Object.assign(new Error(`connectors.json: ${e?.code === 'ENOENT' ? 'missing' : 'not valid JSON'}`), { code: 'CATALOG_INVALID', errors: ['connectors: unreadable'] });
  }
  const errors = validateCatalog(obj);
  if (errors.length) throw Object.assign(new Error(`connectors.json: ${errors[0]}`), { code: 'CATALOG_INVALID', errors });
  const out = {};
  for (const [id, e] of Object.entries(obj.connectors)) {
    const patterns = {};
    for (const cls of PATTERN_CLASSES) patterns[cls] = [...(e.patterns[cls] ?? [])];
    out[id] = Object.freeze({
      id, label: e.label, url: e.url, authHosts: [...e.authHosts], port: e.port, envKeys: [...e.envKeys],
      patterns: Object.freeze(patterns), audience: 'staff', notes: e.notes ?? '',
    });
  }
  return Object.freeze(out);
}

function regexesOf(entry) {
  let c = compiled.get(entry);
  if (!c) {
    c = {};
    for (const cls of PATTERN_CLASSES) {
      c[cls] = (entry?.patterns?.[cls] ?? []).flatMap((s) => {
        try {
          return [new RegExp(s)];
        } catch {
          return [];
        }
      });
    }
    if (entry && typeof entry === 'object') compiled.set(entry, c);
  }
  return c;
}

/**
 * The class the entry's patterns give a tool name; null when nothing matches
 * (the tool is then not offered until the owner classes it).
 * @param {object} entry @param {string} toolName
 * @returns {'read'|'staged'|'edit'|'send'|'delete'|'block'|null}
 */
export function classByPattern(entry, toolName) {
  if (typeof toolName !== 'string' || !TOOL_NAME_RE.test(toolName)) return null;
  const c = regexesOf(entry);
  for (const cls of PATTERN_CLASSES) if (c[cls].some((re) => re.test(toolName))) return cls;
  return null;
}

/**
 * A new settings.mcpServers entry for a built-in connector: off, no tools yet,
 * staff only. `argv` is what Hub shows; the registry rebuilds it at run time
 * from the bridge it finds, so a Node upgrade does not break a saved entry.
 * @param {string} id
 * @param {{bridge:{ok:boolean, bin?:string}, profile?:'kiosk'|'desktop', catalog?:object, node?:string}} o
 */
export function specFromCatalog(id, { bridge, profile = 'desktop', catalog = loadCatalog(), node = process.execPath } = {}) {
  const entry = catalog?.[id];
  if (!entry) throw Object.assign(new Error(`unknown connector "${id}"`), { code: 'CATALOG_UNKNOWN' });
  if (!bridge?.ok || typeof bridge.bin !== 'string') throw Object.assign(new Error('the connector helper is not installed'), { code: 'NO_BRIDGE' });
  return {
    id,
    label: entry.label,
    transport: 'stdio',
    argv: [node, bridge.bin, entry.url, String(entry.port), '--transport', 'http-only', '--silent'],
    enabled: false,
    tools: {},
    audience: 'staff',
    catalog: id,
    authScope: profile === 'kiosk' ? 'operator' : 'self',
    pendingTools: [],
  };
}

/**
 * Merge a server's listed tools into a connector spec. An owner-set class is
 * kept as it is (never widened, never replaced); a new name gets its pattern
 * class, or goes to pendingTools when no pattern matches.
 * @param {{catalog?:string, tools?:Record<string,string>}} spec
 * @param {(string|{name:string})[]} tools  names or McpConn.tools() entries
 * @param {{entry?:object, catalog?:object}} [o]
 * @returns {{tools:Record<string,string>, pendingTools:string[]}}
 */
export function reconcileTools(spec, tools, { entry, catalog } = {}) {
  const ent = entry ?? (catalog ?? (spec?.catalog ? loadCatalog() : {}))[spec?.catalog];
  const out = {};
  for (const [k, v] of Object.entries(spec?.tools && typeof spec.tools === 'object' ? spec.tools : {})) out[k] = v;
  const pending = new Set();
  for (const t of Array.isArray(tools) ? tools : []) {
    const name = typeof t === 'string' ? t : t?.name;
    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name) || Object.hasOwn(out, name)) continue;
    const cls = ent ? classByPattern(ent, name) : null;
    if (cls) out[name] = cls;
    else pending.add(name);
  }
  return { tools: out, pendingTools: [...pending].sort().slice(0, PENDING_MAX) };
}
