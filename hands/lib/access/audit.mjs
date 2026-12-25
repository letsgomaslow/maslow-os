// One activity line per desktop or pixel step (design/WAVE1-FULL-PRODUCT.md §4.9).
//
// {run, n, route, app, title?, kind, point?, effect, labelSource, labelCategory, level, by, rule?}
// `rule` (WAVE2 §3.3): the id of the business rule that raised or refused the step.
// Never typed text (only its length), never images, MCP results, `say` or the brain's `target`.
// The window title is kept only on the desktop profile (safeText, 40 chars); a kiosk omits it.

import { RUN_ID_RE } from '../protocol.mjs';
import { safeText } from '../log.mjs';
import { EFFECTS, comboRisk } from './effects.mjs';

const TITLE_MAX = 40;
const LABEL_SOURCES = Object.freeze(['dom', 'atspi', 'crop', 'none']);
const LEVELS = Object.freeze(['auto', 'confirm', 'block']);
/** Same as policy/rules.mjs RULE_ID_RE (a test checks): the line never carries anything else. */
export const RULE_ID_RE = /^[a-z0-9-]{1,40}$/;
// `open`: an Open run went ahead with no card (decisions.md 2026-12-23 12:45, runs.mjs openNoAsk)
const BY = Object.freeze(['auto', 'touch', 'voice', 'timeout', 'cli', 'blocked', 'open']);

const r = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const pt = (p) => (Array.isArray(p) && p.length === 2 ? [r(p[0]), r(p[1])] : null);

/** Class (desktop) or origin (web) of the target, from its app id. */
function appOf(target) {
  const id = String(target?.appId ?? '');
  if (id.startsWith('web:')) {
    try {
      return new URL(id.slice(4)).origin;
    } catch {
      return '';
    }
  }
  if (id.startsWith('cls:')) return safeText(id.slice(4), 80);
  return safeText(target?.cls ?? '', 80);
}

/**
 * @param {{run:string, n:number, route:string, target:object, action:object, assessment:object,
 *          labelSource?:string, by?:string, profile?:string}} o
 *   `by`: how the step went ahead: auto, touch, voice, timeout, cli, blocked, or open (an Open run, no card).
 * @returns {object} the activity line (the caller adds the time and writes it)
 */
export function desktopStepLine({ run, n, route, target, action, assessment, labelSource, by, profile } = {}) {
  const kind = typeof action?.kind === 'string' ? safeText(action.kind, 20) : '?';
  const line = {
    run: typeof run === 'string' && RUN_ID_RE.test(run) ? run : null,
    n: Number.isSafeInteger(n) ? n : null,
    route: route === 'cdp' || route === 'desktop' ? route : 'desktop',
    app: appOf(target),
  };
  if (profile === 'desktop' && target?.title) line.title = safeText(target.title, TITLE_MAX);
  line.kind = kind;
  if (kind === 'click_at' || kind === 'scroll_at') line.point = [r(action.x), r(action.y)];
  else if (kind === 'drag') {
    line.point = pt(action.from);
    line.to = pt(action.to);
    line.via = Array.isArray(action.via) ? action.via.length : 0;
  }
  if (kind === 'press' || kind === 'key') line.combo = comboRisk(action.combo ?? action.key).combo ?? null; // canonical, never free text
  if (kind === 'type_text' || kind === 'type') line.len = typeof action.text === 'string' ? Array.from(action.text).length : 0;
  if (kind === 'scroll_at') {
    line.dir = ['up', 'down', 'left', 'right'].includes(action.dir) ? action.dir : null;
    line.amount = Number.isInteger(action.amount) ? action.amount : null;
  }
  line.effect = EFFECTS.includes(action?.effect) ? action.effect : null;
  const src = labelSource ?? assessment?.labelSource;
  line.labelSource = LABEL_SOURCES.includes(src) ? src : 'none';
  line.labelCategory = typeof assessment?.labelCategory === 'string' ? assessment.labelCategory : null;
  if (assessment?.verified === false) line.unverified = true;
  line.level = LEVELS.includes(assessment?.level) ? assessment.level : null;
  line.category = typeof assessment?.category === 'string' ? assessment.category : null;
  line.by = BY.includes(by) ? by : null;
  const rule = assessment?.rule?.id;
  if (typeof rule === 'string' && RULE_ID_RE.test(rule)) line.rule = rule;
  return line;
}
