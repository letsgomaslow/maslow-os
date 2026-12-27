// The flat facts a business rule is tested against (design/WAVE2.md §3.2).
//
// Built per step from the action and the RiskContext the built-in assess already judged, plus
// `{assessment, snapshot, element, label, focusedLabel, preset, clock}`. Every value is a string,
// a finite number, a boolean or a short list of those; absent facts are left out.
//
// `value` (the typed text) and `args.*` (MCP arguments) live only in this object, in memory. They
// are never logged, audited, put on a card or returned by evaluate/applyPolicy.
//
// Pure: no file, network or clock access other than `ctx.clock.now()`.

import { safeText } from '../log.mjs';
import { AUDIENCES } from '../protocol.mjs';
import { pageModel } from '../risk/rules-odoo.mjs';

const STR_MAX = 200;
const ARGS_MAX = 64; // facts from one call's arguments
const LIST_MAX = 50;
const WEEKDAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const TYPED_KINDS = new Set(['type', 'type_text']);

/** MCP tool class → the effect a rule sees (`read` is `none`). */
const CLASS_EFFECT = Object.freeze({ read: 'none', edit: 'edit', send: 'send', delete: 'delete', pay: 'pay' });
/** Assessed category → effect, when the category says more than the declared effect. */
const CATEGORY_EFFECT = Object.freeze({
  recordWrite: 'edit',
  outboundSend: 'send',
  permanentDeletion: 'delete',
  financialTransaction: 'pay',
  settingOrPermissionChange: 'settings',
});
const EFFECTS = new Set(['none', 'edit', 'send', 'delete', 'pay', 'publish', 'settings']);

const str = (v, max = STR_MAX) => (typeof v === 'string' ? safeText(v, max) || undefined : undefined);
const textOf = (v) => (typeof v === 'string' ? v : typeof v?.text === 'string' ? v.text : undefined);

function urlParts(u) {
  if (typeof u !== 'string' || !u) return {};
  try {
    const url = new URL(u);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return {};
    return { origin: url.origin, path: url.pathname };
  } catch {
    return {};
  }
}

/** A typed value as a number when it reads as one ("1500", "-2.5", "1,500.00"), else the text. */
function typedValue(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) return Number(t.replace(/,/g, ''));
  return t ? t.slice(0, 2000) : undefined;
}

/** One argument value as a fact: scalars, or a list of scalars; objects and deeper lists are skipped. */
function argFact(v) {
  if (typeof v === 'string') return v.slice(0, 2000);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    const a = v.slice(0, LIST_MAX).filter((x) => typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x)));
    return a.length ? a.map((x) => (typeof x === 'string' ? x.slice(0, 2000) : x)) : undefined;
  }
  return undefined;
}

const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;

function addArgs(out, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  let n = 0;
  for (const [k, v] of Object.entries(args)) {
    if (!KEY_RE.test(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) {
        if (n >= ARGS_MAX) return;
        const f = KEY_RE.test(k2) ? argFact(v2) : undefined;
        if (f !== undefined) {
          out[`args.${k}.${k2}`] = f;
          n++;
        }
      }
      continue;
    }
    if (n >= ARGS_MAX) return;
    const f = argFact(v);
    if (f !== undefined) {
      out[`args.${k}`] = f;
      n++;
    }
  }
}

/**
 * The facts for one step.
 * @param {object} action types.md Action
 * @param {object} ctx the RiskContext plus
 *   `{assessment, snapshot, element, label, focusedLabel, preset, clock}`, and optionally
 *   `mcpTool` ({server, tool, cls} from the MCP registry's resolve; else `toolRisk(name)` is asked),
 *   `accessMode`, `profile`, `erpModel`.
 * @returns {Record<string, string|number|boolean|Array<string|number|boolean>>} a null-prototype object
 */
export function factsFor(action, ctx = {}) {
  const c = ctx ?? {};
  const out = Object.create(null);
  const set = (k, v) => {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  };
  const kind = typeof action?.kind === 'string' ? action.kind : undefined;
  set('kind', str(kind, 20));
  set('route', c.route === 'desktop' || c.snapshot?.route === 'desktop' ? 'desktop' : c.route === 'cdp' ? 'cdp' : undefined);

  // Where: MCP server, web origin or window class.
  let mcp = null;
  if (kind === 'tool') {
    const r = c.mcpTool ?? (typeof c.toolRisk === 'function' ? c.toolRisk(action?.name) : null);
    if (r?.mcp || r?.server) mcp = r;
    else if (r && EFFECTS.has(r.effect)) set('effect', r.effect); // an adapter tool's own effect
  }
  const target = c.target ?? null;
  const snapUrl = urlParts(c.snapshot?.url);
  const targetUrl = String(target?.appId ?? '').startsWith('web:') ? urlParts(target.appId.slice(4)) : {};
  const origin = snapUrl.origin ?? (typeof c.snapshot?.origin === 'string' ? urlParts(c.snapshot.origin).origin : undefined) ?? targetUrl.origin;
  const cls = str(target?.cls, 120);
  if (mcp) {
    const server = str(mcp.server, 80);
    set('server', server);
    set('tool', str(mcp.tool, 120));
    set('app', server ? `mcp:${server}` : undefined);
    const e = CLASS_EFFECT[mcp.cls] ?? CATEGORY_EFFECT[mcp.category] ?? (mcp.category === 'dataRead' ? 'none' : undefined);
    set('effect', e);
  } else {
    set('origin', origin);
    set('path', snapUrl.path ?? targetUrl.path);
    set('cls', cls);
    const web = (c.route === 'cdp' || (!c.route && origin)) && origin;
    set('app', web ? `web:${origin}` : cls ? `cls:${cls}` : origin ? `web:${origin}` : undefined);
  }

  // What: the assessed category and level (before policy), and the effect.
  const a = c.assessment ?? null;
  set('category', str(a?.category, 40));
  set('level', ['auto', 'confirm', 'block'].includes(a?.level) ? a.level : undefined);
  if (!out.effect && EFFECTS.has(action?.effect)) set('effect', action.effect);
  // The assessed category is code's own reading of the target; it wins over a weaker declared effect.
  const catEffect = CATEGORY_EFFECT[a?.category];
  if (catEffect && (!out.effect || out.effect === 'none' || (out.effect === 'edit' && catEffect !== 'edit'))) set('effect', catEffect);

  // Labels: the hit-test read first, else the element's own name.
  let el = c.element ?? null;
  if (!el && Number.isSafeInteger(action?.i) && Array.isArray(c.snapshot?.elements)) {
    const row = c.snapshot.elements.find((e) => Array.isArray(e) && e[0] === action.i);
    if (row) el = { name: row[2] };
  }
  set('label', str(textOf(c.label)) ?? str(el?.name));
  // The field typed into: a DOM `type {i}` focuses element i itself, so its name is the field (review
  // wave 2 #7); whatever had focus when the page was read is another field, or none. Blind typing
  // (`type_text`, the desktop route) goes to the focused field.
  const typedInto = kind === 'type' && Number.isSafeInteger(action?.i);
  set('field', typedInto ? str(el?.name) : str(textOf(c.focusedLabel)));
  if (TYPED_KINDS.has(kind)) set('value', typedValue(action?.text));
  if (kind === 'tool') addArgs(out, action?.args);

  // ERP
  const erpModel = typeof c.erpModel === 'string' ? c.erpModel : c.erp ? pageModel(c.snapshot?.url ?? '') : null;
  set('erpModel', str(erpModel ?? undefined, 80));

  // Who and how
  set('audience', AUDIENCES.includes(c.audience) ? c.audience : undefined);
  set('preset', str(typeof c.preset === 'string' ? c.preset : c.preset?.id, 40));
  set('accessMode', str(c.accessMode ?? (typeof c.preset === 'object' ? c.preset?.access : undefined), 40));
  set('profile', str(c.profile ?? c.settings?.profile, 20));
  if (typeof c.tainted === 'boolean') out.tainted = c.tainted;

  // When (local time)
  const ms = typeof c.clock?.now === 'function' ? c.clock.now() : Date.now();
  const d = new Date(ms);
  if (!Number.isNaN(d.getTime())) {
    out.weekday = WEEKDAYS[d.getDay()];
    out.time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return out;
}
