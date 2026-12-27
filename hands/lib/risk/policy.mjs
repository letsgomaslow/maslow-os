// Risk gate (DESIGN.md §1 step 4, §2 Lane 4, §8.3–§8.5).
//
// assess() predicts the consequence of one action and builds the Allow/Cancel
// card text itself. The model's `say` is never read here. The level is only a
// prediction for the card; cdp/netgate.mjs enforces the permit (§8.2).

import { KEY_NAMES, ACTION_KINDS, HOST_KINDS, CATEGORY_LABELS, CATEGORIES } from '../protocol.mjs';
import { commandRefusal } from '../desktop/commands.mjs';
import { BLOCK_ALWAYS, TOUCH_ONLY, VOICE_MAX, applyFloor, erpTierOk, accountTierOk, openAsks } from './floor.mjs';
import { safeText } from '../log.mjs';
import { LEVEL_RANK, CATEGORY_RANK } from './categories.mjs';
import * as generic from './rules-generic.mjs';
import * as odoo from './rules-odoo.mjs';
import { originAllowed, providerFor } from '../settings.mjs';
import { desktopAssess } from '../access/effects.mjs';

/**
 * @typedef {{title:string, detail:string}} Card
 * @typedef {{writes:number, methods:string[], anyWrite:boolean, model?:string, expiresAt?:number}} Permit
 * @typedef {{level:'auto'|'confirm'|'block', category:string, reason:string,
 *            card:Card|null, confirmBy:'touch_or_voice'|'touch_only',
 *            permit:Permit|null}} Assessment
 * @typedef {{mode:'guide'|'do'|'dry_run', settings:object, appRules:object|null,
 *            tainted:boolean, pinnedOrigin:string, erp:boolean,
 *            cdpPort?:number|null, audience?:'public'|'staff', backUrl?:string|null,
 *            brain?:{name:string, model?:string, dataTier?:string}|null}} RiskContext
 *   `brain`: the settings row of the brain that runs (router.runSettings); the ERP tier gate reads it.
 */

/** Kinds that send input or load a page (an act window, §1 step 5). */
export const ACT_KINDS = Object.freeze(['click', 'type', 'key', 'scroll', 'navigate']);
const TARGET_KINDS = new Set(['click', 'type', 'highlight']);
/** Wave 1 kinds judged by access/effects desktopAssess (WAVE1 §4), or here when they inject nothing. */
export const WIDE_KINDS = Object.freeze(['click_at', 'drag', 'press', 'type_text', 'scroll_at', 'look', 'focus_window', 'lookup', 'tool']);

const TITLE_MAX = 60;
const DETAIL_MAX = 100;
/** The MCP card's detail is longer than other cards': it carries the arguments (runs.mjs caps cards at 120). */
const MCP_DETAIL_MAX = 120;
const LABEL_MAX = 40;

/** Last breadcrumb segment: the record the step acts on ("Contacts › Ana Ruiz" → "Ana Ruiz"). */
export function recordName(breadcrumb) {
  const parts = safeText(breadcrumb ?? '', 200).split(/\s*[›>»/]\s*/).filter(Boolean);
  return parts.length ? safeText(parts[parts.length - 1], LABEL_MAX) : '';
}

/** Page text never brings its own quote marks into a card (they could fake its layout). */
const unquote = (t) => String(t).replace(/["“”‘«»„‚`]/g, '').replace(/\s+/g, ' ').trim();

/**
 * The label a card shows for a target: every distinct name the page gives it
 * (a visible "Submit" relabelled "Next" for screen readers reads "Next / Submit").
 * @param {string[]} labels
 */
export function cardLabel(labels) {
  const seen = new Map();
  for (const l of labels) {
    const t = unquote(safeText(l, LABEL_MAX));
    if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  }
  return [...seen.values()].slice(0, 2).join(' / ');
}

/**
 * Card text from fixed templates. Inputs: the category, the target's sanitised
 * `button[name]`/AX label and a rule-supplied verb (code, never page text), and
 * the record breadcrumb Hands read. Never the model's `say`.
 * @param {string} category
 * @param {{name?:string, label?:string, verb?:string, key?:string}} entry
 * @param {string} [breadcrumb]
 * @returns {Card}
 */
export function cardText(category, entry = {}, breadcrumb = '') {
  const rec = unquote(recordName(breadcrumb));
  const label = unquote(safeText(entry.label ?? '', LABEL_MAX));
  const verb = entry.verb ?? 'Save changes to';
  let title;
  if (category === 'outboundSend') {
    const email = /mail|send/i.test(entry.name ?? '') || /email/i.test(verb) || /e-?mail/i.test(label);
    title = email
      ? `Send email to the contacts on ${rec || 'this record'}?`
      : `Send or publish this${rec ? ` from ${rec}` : ''}?`;
  } else if (category === 'recordWrite' && verb === 'Use' && label) {
    // an unknown button (rules-generic): name the button, not "Use S00043?" (H21)
    title = rec ? `Press “${label}” on ${rec}?` : `Press “${label}”?`;
  } else if (category === 'recordWrite') {
    title = rec ? `${verb} ${rec}?` : `${verb} this ${verb === 'Submit' ? 'form' : 'record'}?`;
  } else if (category === 'historyDisclosure') {
    title = 'Show your history on screen?';
  } else if (OPEN_CARD_TITLES[category]) {
    // Open mode only: these categories are refused everywhere else (floor.OPEN_ASK_CATEGORIES)
    title = OPEN_CARD_TITLES[category];
  } else {
    title = `${CATEGORY_LABELS[category] ?? 'Go ahead'}?`;
  }
  const parts = [];
  if (entry.key) parts.push(`Key ${safeText(entry.key, 12)}`);
  else if (label) parts.push(`Button “${label}”`);
  const crumb = unquote(safeText(breadcrumb ?? '', 60));
  if (crumb) parts.push(crumb);
  return { title: safeText(title, TITLE_MAX), detail: safeText(parts.join(' · '), DETAIL_MAX) };
}

/** Card titles for the steps Open mode asks about instead of refusing (decisions.md 2026-12-23 12:35). */
export const OPEN_CARD_TITLES = Object.freeze({
  financialTransaction: 'Buy or pay?',
  permanentDeletion: 'Delete this?',
  settingOrPermissionChange: 'Change a setting?',
  systemOrExportEffect: 'Export, download or print?',
});

/**
 * The category card for a step a business rule raised to `confirm` and that had no card of its own
 * (WAVE2.md §3.3; policy/evaluate.mjs applyPolicy calls it). Fixed templates only, as cardText.
 * @param {string} category
 * @param {{assessment?:object}} [_o]
 * @returns {Card}
 */
export function cardFor(category, _o = {}) {
  return cardText(category);
}

/**
 * Network permit for the act window of an assessed step (§8.2, types.md Permit).
 * `auto` steps get zero writes. A confirmed ERP step gets one call per listed
 * method (each entry is used up once, so `web_save` + `action_quotation_send`
 * allows exactly one of each), bound to `model` when the page names it. A
 * confirmed non-ERP step gets `anyWrite`: one write that is not an Odoo RPC.
 * @param {{level:string}} assessment
 * @param {string[]} [methods] call_kw methods the step may call
 * @param {{erp?:boolean, model?:string|null}} [o]
 * @returns {Permit|null}
 */
export function permitFor(assessment, methods = [], { erp = false, model = null } = {}) {
  if (!assessment || assessment.level === 'block') return null;
  if (assessment.level === 'auto') return { writes: 0, methods: [], anyWrite: false };
  if (!erp) return { writes: 1, methods: [], anyWrite: true };
  const m = [...new Set(methods.length ? methods : ['web_save'])];
  const permit = { writes: m.length, methods: m, anyWrite: false };
  if (typeof model === 'string' && model) permit.model = model;
  return permit;
}

/** Look up element `i` in a snapshot: `{role, name, state, attrs, backendNodeId, rect}` or null. */
export function elementAt(snapshot, i) {
  if (!Number.isSafeInteger(i)) return null;
  const row = snapshot?.elements?.find?.((e) => e[0] === i);
  const idx = snapshot?._index?.get?.(i);
  if (!row || !idx) return null;
  return { role: row[1], name: row[2] ?? '', state: row[3] ?? {}, attrs: idx.attrs ?? {}, backendNodeId: idx.backendNodeId, rect: idx.rect };
}

/**
 * Identity of a target, taken when the step is assessed and compared just
 * before the act (§1 step 4). Position is left out (scrolling moves it).
 * @param {object} snapshot
 * @param {number} i
 */
export function fingerprint(snapshot, i) {
  const el = elementAt(snapshot, i);
  if (!el) return null;
  const a = el.attrs;
  return {
    origin: snapshot.origin,
    backendNodeId: el.backendNodeId,
    role: el.role,
    name: safeText(el.name, 80).toLowerCase(),
    tag: a.tag ?? null,
    type: a.type ?? null,
    nameAttr: a.name ?? null,
    href: a.href ?? null,
    formMethod: a.formMethod ?? null,
    formAction: a.formAction ?? null,
    w: Math.round(el.rect?.w ?? 0),
    h: Math.round(el.rect?.h ?? 0),
  };
}

/**
 * Same element with the same meaning? Size may change by 2 px (re-layout).
 * @param {ReturnType<typeof fingerprint>} a
 * @param {ReturnType<typeof fingerprint>} b
 */
export function sameTarget(a, b) {
  if (!a || !b) return false;
  for (const k of ['origin', 'backendNodeId', 'role', 'name', 'tag', 'type', 'nameAttr', 'href', 'formMethod', 'formAction']) {
    if (a[k] !== b[k]) return false;
  }
  return Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2;
}

function result(level, category, reason, extra = {}) {
  return { level, category, reason, card: null, confirmBy: 'touch_only', permit: null, ...extra };
}

function strictest(findings) {
  let best = null;
  for (const f of findings) {
    if (!best) best = f;
    else {
      const d = LEVEL_RANK[f.level] - LEVEL_RANK[best.level];
      const r = (CATEGORY_RANK[f.category] ?? 0) - (CATEGORY_RANK[best.category] ?? 0);
      // on a full tie prefer the finding with a rule verb (the more specific rule)
      if (d > 0 || (d === 0 && (r > 0 || (r === 0 && f.verb && !best.verb)))) best = f;
    }
  }
  return best;
}

/** Settings may raise a category's level (never lower it); the floor applies last. */
function finalLevel(category, level, settings) {
  const raise = settings?.policy?.[category];
  if (raise && LEVEL_RANK[raise] > LEVEL_RANK[level]) level = raise;
  if (BLOCK_ALWAYS.includes(category)) return 'block';
  return applyFloor(category, level);
}

/**
 * Open mode (decisions.md 2026-12-23 12:35): may a refused DOM step ask instead? Only off the ERP,
 * only in an Open run (ctx.open, from the run's preset), only when every refusing finding is one
 * floor.openAsks lets ask (a label), and never when the owner's settings.policy blocks the category.
 */
function openLowers(findings, ctx, settings) {
  if (ctx?.open !== true || ctx.erp === true) return false;
  const blocks = findings.filter((f) => f && f.level === 'block');
  if (!blocks.length) return false;
  return blocks.every((f) => openAsks(f.category, f.reason) && settings?.policy?.[f.category] !== 'block');
}

/**
 * Open mode: a spoken yes answers any card off the ERP (the owner's lead floor: "tap or voice yes"),
 * except the app card and a step after an ERP read (taint), which stay touch only. runs.mjs answer()
 * checks the card's `openVoice` and still refuses stale, same-turn, long or media-covered answers.
 */
export function openVoice(category, ctx) {
  return ctx?.open === true && ctx.erp !== true && ctx.tainted !== true && category !== 'appAccess';
}

/** Data tier of the brain that runs: ctx.brain (router.runSettings) when given, else settings' guess. */
function brainTier(settings, ctx) {
  return (ctx.brain ?? providerFor(settings, ctx.audience))?.dataTier;
}

/**
 * Assess one action before it runs.
 * @param {object} action types.md Action (only kind, i, key, link, dir are read; never `say`)
 * @param {object} snapshot types.md Snapshot
 * @param {RiskContext} ctx
 * @returns {Assessment}
 */
export function assess(action, snapshot, ctx) {
  const kind = action?.kind;
  const settings = ctx?.settings;
  if (!ACTION_KINDS.includes(kind)) return result('block', 'standardInput', 'bad_action');
  if (kind === 'ask' || kind === 'done' || kind === 'fail') return result('auto', 'standardInput', 'no_input');
  if (!settings || settings.killSwitch?.engaged) return result('block', 'standardInput', 'kill_switch');
  // Settings are re-read before every act (§4.1): Hub turning Hands off or down to Guide applies at once.
  if (settings.enabled !== true) return result('block', 'standardInput', 'disabled');
  if (HOST_KINDS.includes(kind)) return assessHost(action, ctx);
  if (WIDE_KINDS.includes(kind)) return assessWide(action, snapshot, ctx);
  // review #11: on the desktop route every input is judged by desktopAssess (app grant, declared
  // effect, AT-SPI label); the DOM rules need a page URL the desktop has not got. A `click` by mark
  // declares its effect (default none: its AT-SPI label can only raise it).
  if (ctx.route === 'desktop' || snapshot?.route === 'desktop') {
    return assessWide(kind === 'click' ? { ...action, effect: action.effect ?? 'none' } : action, snapshot, ctx);
  }
  const mode = ctx.mode === 'guide' || settings.mode === 'guide' ? 'guide' : ctx.mode;

  // wave 3 (WAVE3.md §1.3, §1.5): open an allowed site; wait (no input, no act window)
  if (kind === 'wait') return result('auto', 'standardInput', 'wait');
  if (kind === 'open_site') {
    // 2026-12-25 (owner: desktop is full control): a desktop Open Guide run may open a site; it is
    // navigation, checked below as in Do. A kiosk Guide, or a desktop one outside Open, may not.
    if (mode === 'guide' && !(ctx.open === true && ctx.profile === 'desktop')) return result('block', 'navigation', 'guide_mode');
    if (!originAllowed(action.url ?? '', settings, { cdpPort: ctx.cdpPort ?? null, anySite: ctx.open === true })) return result('block', 'navigation', 'site_not_allowed');
    let to = null;
    try {
      to = new URL(action.url).origin;
    } catch { /* refused above */ }
    // a run that read the ERP stays on its origin (the netgate and act.openSite check it too)
    if (ctx.tainted && to !== ctx.pinnedOrigin) return result('block', 'navigation', 'tainted');
    const out = result('auto', 'navigation', 'open_site');
    out.permit = permitFor(out, [], { erp: false });
    return out;
  }
  if (kind === 'erp_read') {
    if (!erpTierOk(brainTier(settings, ctx))) return result('block', 'dataRead', 'ERP_TIER');
    return result('auto', 'dataRead', 'erp_read');
  }

  const isAct = ACT_KINDS.includes(kind);
  if (kind === 'key' && !KEY_NAMES.includes(action.key)) return result('block', 'standardInput', 'bad_key');
  if (kind === 'scroll' && action.dir !== 'up' && action.dir !== 'down') return result('block', 'standardInput', 'bad_dir');
  const back = kind === 'navigate' && action.link === 'back';
  const linkIndex = kind === 'navigate' && action.link !== 'start' && !back ? action.link : undefined;
  if (kind === 'navigate' && action.link !== 'start' && !back && !Number.isSafeInteger(action.link)) {
    return result('block', 'navigation', 'bad_link');
  }
  if (back && (typeof ctx.backUrl !== 'string' || !ctx.backUrl)) return result('block', 'navigation', 'no_history');
  const el = TARGET_KINDS.has(kind) ? elementAt(snapshot, action.i) : linkIndex !== undefined ? elementAt(snapshot, linkIndex) : null;
  if ((TARGET_KINDS.has(kind) || linkIndex !== undefined) && !el) return result('block', 'standardInput', 'no_target');

  if (!originAllowed(snapshot?.url ?? '', settings, { cdpPort: ctx.cdpPort ?? null, anySite: ctx.open === true })) {
    return result('block', 'navigation', 'site_not_allowed');
  }
  if (isAct && mode === 'guide') return result('block', 'standardInput', 'guide_mode');
  if (isAct && snapshot.login) return result('block', 'credentialEntry', 'login_page');
  if (isAct && ctx.erp && !erpTierOk(brainTier(settings, ctx))) {
    return result('block', 'dataRead', 'ERP_TIER');
  }

  const findings = generic.classify(action, snapshot, ctx, el);
  if (ctx.erp) findings.push(...odoo.classify(action, snapshot, ctx, el));
  const top = strictest(findings) ?? { category: 'standardInput', level: 'auto', reason: 'default' };
  const category = CATEGORIES.includes(top.category) ? top.category : 'standardInput';
  let level = finalLevel(category, top.level, settings);
  // Open mode (decisions.md 2026-12-23 12:35): off the ERP, a buy, delete, settings or export step
  // that only its label makes one asks instead; any other refusal among the findings still refuses.
  const opened = level === 'block' && openLowers(findings, ctx, settings);
  if (opened) level = 'confirm';

  if (kind === 'highlight') {
    // Guide touches nothing, so a confirm-level target is fine to show; never guide to a blocked one.
    return level === 'block' ? result('block', category, top.reason) : result('auto', category, top.reason);
  }

  const out = result(level, category, top.reason);
  if (opened) out.open = true;
  if (level === 'confirm') {
    const voice = (Array.isArray(settings.confirmByVoice) && settings.confirmByVoice.includes(category)
      && VOICE_MAX.includes(category) && !TOUCH_ONLY.includes(category)) || openVoice(category, ctx);
    out.confirmBy = voice ? 'touch_or_voice' : 'touch_only';
    if (voice && openVoice(category, ctx)) out.openVoice = true;
    out.card = cardText(category, {
      name: el?.attrs?.name,
      label: el ? cardLabel(generic.labelsOf(el.name, el.attrs)) : undefined,
      verb: top.verb,
      key: kind === 'key' ? action.key : undefined,
    }, snapshot.breadcrumb);
  }
  // Every finding describes the same tap, so the permit covers the methods any of them named.
  const methods = [...new Set(findings.flatMap((f) => f.methods ?? []))];
  out.permit = permitFor(out, methods, { erp: !!ctx.erp, model: ctx.erp ? odoo.pageModel(snapshot?.url) : null });
  return out;
}

/**
 * run_command and launch_app (owner decision 2026-12-26): free on the desktop profile in Do and
 * dry_run, no card; refused on a kiosk (ctx.profile is the run's, from the kiosk flag) and in Guide.
 * A privilege tool or a secret path in the text is refused here too (desktop/commands.mjs), so a
 * business rule or preset never sees it as allowed.
 * @param {object} action
 * @param {RiskContext & {profile?:string}} ctx
 * @returns {Assessment}
 */
export function assessHost(action, ctx) {
  if (ctx?.profile !== 'desktop') return result('block', 'standardInput', 'desktop_only');
  // 2026-12-26 review: the kiosk flag appeared after the run started (runs.mjs ctxFor liveProfile)
  if (ctx.liveProfile !== undefined && ctx.liveProfile !== 'desktop') return result('block', 'standardInput', 'desktop_only');
  const mode = ctx.mode === 'guide' || ctx.settings?.mode === 'guide' ? 'guide' : ctx.mode;
  if (mode === 'guide') return result('block', 'standardInput', 'guide_mode');
  const texts = action.kind === 'run_command' ? [action.command, action.cwd] : [action.app, ...(action.args ?? [])];
  for (const t of texts) {
    const r = t ? commandRefusal(t) : null;
    if (r) return result('block', 'standardInput', r.reason);
  }
  return result('auto', 'standardInput', action.kind);
}

/**
 * Wave 1 kinds (WAVE1 §3, §4, §5): pixel and desktop input, look, focus_window, lookup, and the
 * adapter and MCP tools. The RiskContext gains (runs.mjs fills them):
 *   `route` 'cdp'|'desktop'; `target` the pinned access Target; `granted` (app grant held);
 *   `label` {source, text} read at the press point; `focusedLabel`, `focusedPassword`;
 *   `focusTarget` the window `focus_window` names; `toolRisk(name)` →
 *   `{mcp:true, category, level, label, tool}` (owner allowlist) or `{effect}` (adapter tool) or null;
 *   `erpHosts`, `appLabel`, `appPolicy`.
 * Card text is code's own (effects.desktopCard, grants.grantCard, mcpCard); never the model's.
 * @param {object} action
 * @param {object} snapshot
 * @param {RiskContext & object} ctx
 * @returns {Assessment}
 */
export function assessWide(action, snapshot, ctx) {
  const kind = action?.kind;
  const settings = ctx.settings;
  if (kind === 'look' || kind === 'lookup') return result('auto', 'dataRead', kind);
  const mode = ctx.mode === 'guide' || settings.mode === 'guide' ? 'guide' : ctx.mode;
  let act = action;
  if (kind === 'tool') {
    const r = typeof ctx.toolRisk === 'function' ? ctx.toolRisk(action.name) : null;
    if (!r) return result('block', 'standardInput', 'unknown_tool');
    if (r.mcp) return mcpAssess(action, r, ctx, mode);
    act = { ...action, effect: r.effect };
  }
  if (ctx.route === 'cdp' && kind !== 'focus_window') {
    // The pixel route in Chrome keeps the page rules: an allowed site, never a login page.
    if (!originAllowed(snapshot?.url ?? '', settings, { cdpPort: ctx.cdpPort ?? null, anySite: ctx.open === true })) return result('block', 'navigation', 'site_not_allowed');
    if (snapshot?.login && kind !== 'scroll_at') return result('block', 'credentialEntry', 'login_page');
  }
  const target = kind === 'focus_window' ? ctx.focusTarget ?? null : ctx.target ?? null;
  const a = desktopAssess(act, {
    target,
    granted: ctx.granted === true,
    label: ctx.label ?? null,
    focusedLabel: ctx.focusedLabel ?? null,
    focusedPassword: ctx.focusedPassword === true,
    tainted: ctx.tainted === true,
    settings,
    policy: ctx.appPolicy ?? null,
    mode,
    erp: ctx.erp === true,
    erpHosts: ctx.erpHosts ?? [],
    appLabel: ctx.appLabel,
    route: ctx.route,
    focusedKnown: ctx.focusedKnown === true,
    focusedMultiLine: ctx.focusedMultiLine === true,
    unverified: ctx.unverified === true,
    // Open mode (decisions.md 2026-12-23 12:35): the run's preset, never settings.json
    open: ctx.open === true,
  });
  return { card: null, confirmBy: 'touch_only', permit: null, ...a };
}

const ARG_KEY_MAX = 24;
const ARG_VALUE_MAX = 40;
/**
 * What the brain will send, for the MCP card (review #9): the first few arguments as
 * `key: value`, every value safeText'd and cut. Never more than the card's detail can show.
 * @param {object} args
 */
export function mcpArgsLine(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const parts = [];
  for (const [k, v] of Object.entries(args).slice(0, 4)) {
    let val;
    try {
      val = typeof v === 'string' ? v : JSON.stringify(v);
    } catch {
      val = '?';
    }
    const t = unquote(safeText(String(val ?? ''), ARG_VALUE_MAX));
    parts.push(`${unquote(safeText(k, ARG_KEY_MAX))}: ${t}`);
  }
  const more = Object.keys(args).length > 4 ? ' …' : '';
  return parts.join('; ') + more;
}

/**
 * Card for an owner-allowlisted MCP tool call (fixed template; server label and tool name are
 * safeText'd). The detail shows the arguments the call will send (review #9), so a tap approves
 * what the person can see; the card's detail is capped, so long values are cut.
 */
export function mcpCard(category, { label = '', tool = '', args = null, taint = false } = {}) {
  const l = unquote(safeText(label, LABEL_MAX));
  const t = unquote(safeText(tool, LABEL_MAX));
  const who = l || 'an outside tool';
  let title;
  if (taint) title = `Send data to ${who}?`;
  else if (category === 'outboundSend') title = `Send or publish with ${who}?`;
  else if (category === 'dataRead') title = `Ask ${who}?`;
  else title = `Let ${who} make a change?`;
  const a = mcpArgsLine(args);
  const lead = taint ? 'It may carry ERP data' : CATEGORY_LABELS[category];
  return { title: safeText(title, TITLE_MAX), detail: safeText([t && `Tool ${t}`, a, lead].filter(Boolean).join(' · '), MCP_DETAIL_MAX) };
}


/**
 * An owner-allowlisted MCP call. Connections v1 (critique C1, H3): a Maslow Connect tool runs
 * only on the desktop profile (checked again here, live), only as a read, and only for a brain
 * that may hold account data (floor.accountTierOk: a paid or local brain, or the owner's Claude Code
 * plan for the owner audience, owner 2026-12-27). On the desktop profile no MCP
 * card takes Open mode's no-card shortcut (`noOpenSkip`: runs.mjs #confirm); a kiosk is unchanged.
 */
function mcpAssess(action, r, ctx, mode) {
  const settings = ctx.settings;
  const category = CATEGORIES.includes(r.category) ? r.category : 'standardInput';
  if (r.source === 'connect') {
    if (ctx.profile !== 'desktop' || (ctx.liveProfile !== undefined && ctx.liveProfile !== 'desktop')) return result('block', category, 'desktop_only');
    if (category !== 'dataRead') return result('block', category, 'connect_read_only');
    // owner 2026-12-27: the owner's Claude Code plan may hold account data too (floor.accountTierOk)
    if (!accountTierOk(ctx.brain ?? providerFor(settings, ctx.audience), ctx)) return result('block', 'dataRead', 'ACCOUNT_TIER');
  }
  if (mode === 'guide' && category !== 'dataRead') return result('block', category, 'guide_mode');
  let level = finalLevel(category, RISK_LEVEL(r.level), settings);
  // ERP data must not leave without a tap (WAVE1 §4.5). An outside tool's arguments go to its
  // server whatever its class, so after an ERP read every call asks, by touch (review #9).
  const taint = ctx.tainted === true && level !== 'block';
  if (taint && level === 'auto') level = 'confirm';
  const out = result(level, category, taint ? 'erp_taint' : `mcp_${category}`);
  if (level === 'confirm') {
    const voice = !taint && Array.isArray(settings.confirmByVoice) && settings.confirmByVoice.includes(category)
      && VOICE_MAX.includes(category) && !TOUCH_ONLY.includes(category);
    out.confirmBy = voice ? 'touch_or_voice' : 'touch_only';
    out.card = mcpCard(category, { label: r.label, tool: r.tool, args: action.args, taint });
    // C1: on the desktop profile no MCP card takes Open's no-card shortcut (a kiosk is unchanged)
    if (ctx.profile === 'desktop' || r.source === 'connect') out.noOpenSkip = true;
  }
  return out;
}

const RISK_LEVEL = (l) => (l === 'auto' || l === 'confirm' || l === 'block' ? l : 'block');
