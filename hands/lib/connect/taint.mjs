// Connections v1: what changes once a run has read account data (critique C2, H1).
//
// A successful call to a Maslow Connect tool sets `run.accountRead` (runs.mjs). It is a flag of
// its own, not the ERP taint: images, the step brain and the shared answer keep their ERP rules,
// and later Connect reads stay automatic (a list, then each item). From then on, in that run:
//
// - run_command and launch_app ask, by touch (a command could carry what was read anywhere);
// - every MCP call that is not a Connect read asks, by touch (its arguments go to that server);
// - in the browser, a step that leaves the page's origin (open_site, a link to another origin)
//   asks by touch, and so does input on a page whose origin is not the one the run was on when
//   it read the account;
// - on the desktop route, typing and dragging into an app ask by touch.
//
// Each such card is touch only: never a spoken yes, never Open mode's no-card shortcut
// (`noOpenSkip`), and its text is code's own. A refused step stays refused.

import { safeText } from '../log.mjs';
import { CATEGORIES } from '../protocol.mjs';

export const ACCOUNT_REASON = 'account_taint';
/** Browser steps that send input or load a page. */
const BROWSER_INPUT = new Set(['click', 'type', 'key', 'navigate', 'open_site', 'click_at', 'type_text', 'press', 'drag']);
/** Desktop-route steps that could put read data into another app. */
const DESKTOP_INPUT = new Set(['type_text', 'drag']);

const originOf = (u) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

/** Where a browser step goes: open_site's URL, or the href of the link `navigate` follows. */
function destination(action, snapshot) {
  if (action.kind === 'open_site') return originOf(action.url ?? '');
  if (action.kind === 'navigate' && Number.isSafeInteger(action.link)) {
    const href = snapshot?._index?.get?.(action.link)?.attrs?.href;
    if (typeof href !== 'string' || !href) return null;
    try {
      return new URL(href, snapshot?.url ?? undefined).origin;
    } catch {
      return null;
    }
  }
  return undefined; // not a page load
}

/** The card for a step raised here (fixed templates; the label and command are safeText'd). */
export function accountCard(kind, { label = '', text = '' } = {}) {
  const t = safeText(text, 60);
  if (kind === 'run_command') return { title: 'Run a command after reading your accounts?', detail: safeText(['It could send what Hands read', t].filter(Boolean).join(' · '), 120) };
  if (kind === 'launch_app') return { title: 'Open an app after reading your accounts?', detail: safeText(['It could get what Hands read', t].filter(Boolean).join(' · '), 120) };
  if (kind === 'mcp') return { title: safeText(`Send to ${safeText(label, 40) || 'an outside tool'} after reading your accounts?`, 60), detail: safeText(['Its arguments may carry your account data', t].filter(Boolean).join(' · '), 120) };
  if (kind === 'site') return { title: 'Go to another site after reading your accounts?', detail: safeText(['It could carry what Hands read', t].filter(Boolean).join(' · '), 120) };
  return { title: 'Type here after reading your accounts?', detail: safeText(['It could carry what Hands read', t].filter(Boolean).join(' · '), 120) };
}

/**
 * Raise one assessment for a run that read account data. Never lowers: block stays block; a
 * confirm becomes touch only with this card's text; auto becomes a touch-only confirm.
 * @param {object} action
 * @param {{level:string, category:string}} a  the built-in assessment
 * @param {{accountRead?:boolean, route?:string, snapshot?:object, accountOrigin?:string|null,
 *          toolRisk?:(name:string) => object|null}} ctx
 * @returns {object} the assessment, raised when it must be
 */
export function accountGate(action, a, ctx = {}) {
  if (ctx.accountRead !== true || !a || a.level === 'block') return a;
  const kind = action?.kind;
  let card = null;
  if (kind === 'run_command' || kind === 'launch_app') {
    card = accountCard(kind, { text: kind === 'run_command' ? action.command : action.app });
  } else if (kind === 'tool') {
    const r = typeof ctx.toolRisk === 'function' ? ctx.toolRisk(action.name) : null;
    if (r?.mcp && !(r.source === 'connect' && r.category === 'dataRead')) card = accountCard('mcp', { label: r.label, text: r.tool });
  } else if (ctx.route === 'desktop') {
    if (DESKTOP_INPUT.has(kind)) card = accountCard('type', { text: '' });
  } else if (BROWSER_INPUT.has(kind)) {
    const page = ctx.snapshot?.origin ?? null;
    const to = destination(action, ctx.snapshot);
    if (to !== undefined && (to === null || to !== page)) card = accountCard('site', { text: to ?? '' });
    else if (!page || page !== (ctx.accountOrigin ?? null)) card = accountCard('type', { text: page ?? '' });
  }
  if (!card) return a;
  const category = CATEGORIES.includes(a.category) ? a.category : 'standardInput';
  return {
    ...a, level: 'confirm', category, reason: a.level === 'confirm' ? a.reason : ACCOUNT_REASON, accountTaint: true,
    confirmBy: 'touch_only', openVoice: false, noOpenSkip: true,
    // the permit is the built-in one: asking first never lets a step write more than it could
    card: a.level === 'confirm' && a.card ? { title: card.title, detail: safeText([card.detail, a.card.detail].filter(Boolean).join(' · '), 120) } : card,
  };
}

/**
 * After the business rules and the preset (which only raise), keep what accountGate set: still
 * touch only, still no Open shortcut. A step either of them blocked stays blocked.
 */
export function keepAccountGate(a) {
  if (!a?.accountTaint || a.level !== 'confirm') return a;
  return { ...a, confirmBy: 'touch_only', openVoice: false, noOpenSkip: true };
}
