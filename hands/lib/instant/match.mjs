// H13 instant matcher: turns an instant command (grammar.mjs) into an Action
// against the current snapshot, or a control word, or null for "ask the model".
//
// match() only predicts. Every Action it returns is a normal Action with
// source:'instant'; the run manager sends it through risk.assess and the netgate
// exactly like a model action (§1 step 4). It never answers a confirm card.

import { SAY_MAX_WORDS } from '../protocol.mjs';
import { safeText } from '../log.mjs';
import { normalizeLabel } from '../risk/categories.mjs';
import { parse } from './grammar.mjs';

/** Roles "tap/press/open X" may land on. Headings, dialogs and status text are not targets. */
export const TAP_ROLES = Object.freeze(new Set([
  'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'checkbox',
  'radio', 'switch', 'treeitem', 'row', 'cell', 'gridcell', 'columnheader',
  'textbox', 'searchbox', 'combobox', 'listbox',
]));
/** Roles that win a tie on "tap X" (Odoo has a Search button next to a Search box). */
const PREFERRED_TAP = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio']);
/** Roles "type <text> into X" may land on. */
export const TYPE_ROLES = Object.freeze(new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']));

const VERB_SAY = Object.freeze({ tap: 'Tapping', press: 'Pressing', open: 'Opening' });

/** `say` for an instant action: capped at SAY_MAX_WORDS words and safeText'd, like tools.toAction. */
function sayOf(words) {
  return safeText(String(words).split(/\s+/).filter(Boolean).slice(0, SAY_MAX_WORDS).join(' '), 80);
}

/**
 * Elements whose accessible name equals `label` (normalised), restricted to
 * `allowed` roles and the optional spoken role filter. Disabled elements are
 * skipped, and while a modal is open only elements inside it count (the rest
 * cannot be tapped).
 * @param {object|null} snapshot
 * @param {string} label
 * @param {Set<string>} allowed
 * @param {string[]|null} roles
 * @returns {Array<[number, string, string, object]>}
 */
export function findByLabel(snapshot, label, allowed, roles) {
  const want = normalizeLabel(label);
  const rows = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
  if (!want) return [];
  const index = snapshot?._index;
  const modalOpen = index?.values ? [...index.values()].some((e) => e?.attrs?.inModal) : false;
  return rows.filter((row) => {
    const [i, role, name, state] = row;
    if (!allowed.has(role) || (roles && !roles.includes(role))) return false;
    if (state?.disabled) return false;
    if (modalOpen && !index.get(i)?.attrs?.inModal) return false;
    return normalizeLabel(name) === want;
  });
}

/** The one element a label names, or null when none or several do. */
function unique(found, preferred) {
  if (found.length === 1) return found[0];
  if (preferred && found.length > 1) {
    const top = found.filter((r) => preferred.has(r[1]));
    if (top.length === 1) return top[0];
  }
  return null;
}

/**
 * Match an utterance against the instant grammar and the current page.
 *
 * @param {string} text  what the visitor said (or the run goal)
 * @param {object|null} snapshot  current Snapshot (types.md); may be null for control words
 * @param {{mode?:'guide'|'do'|'dry_run'}} [opts]  in Guide a tap or type becomes a highlight
 * @returns {object|{control:'stop'|'pause'|'resume'}|null}
 *   an Action with `source:'instant'`, a control word, or null (not instant: ask the model;
 *   also null when the label is missing or ambiguous on this page).
 *   "go back" is the Action `navigate{link:'back'}`, so risk.assess judges it like
 *   any page load (the caller passes the history entry's URL as `ctx.backUrl`).
 */
export function match(text, snapshot, opts = {}) {
  const cmd = parse(text);
  if (!cmd) return null;
  const guide = opts.mode === 'guide';

  if (cmd.type === 'control' && cmd.control === 'back') {
    return { kind: 'navigate', link: 'back', say: sayOf('Going back'), source: 'instant' };
  }
  if (cmd.type === 'control') return { control: cmd.control };

  if (cmd.type === 'scroll') {
    return { kind: 'scroll', dir: cmd.dir, say: sayOf(`Scrolling ${cmd.dir}`), source: 'instant' };
  }

  if (cmd.type === 'tap') {
    const row = unique(findByLabel(snapshot, cmd.label, TAP_ROLES, cmd.roles), PREFERRED_TAP);
    if (!row) return null;
    const [i, , name] = row;
    if (guide) return { kind: 'highlight', i, say: sayOf(`Tap ${name} here`), source: 'instant' };
    return { kind: 'click', i, say: sayOf(`${VERB_SAY[cmd.verb] ?? 'Tapping'} ${name}`), source: 'instant' };
  }

  if (cmd.type === 'type') {
    for (const c of cmd.candidates) {
      const row = unique(findByLabel(snapshot, c.label, TYPE_ROLES, c.roles), null);
      if (!row) continue;
      const [i, , name] = row;
      if (guide) return { kind: 'highlight', i, say: sayOf(`Type in ${name} here`), source: 'instant' };
      // The typed text is never echoed in `say` (it reaches captions and logs).
      return { kind: 'type', i, text: c.text, say: sayOf(`Typing in ${name}`), source: 'instant' };
    }
    return null;
  }
  return null;
}
