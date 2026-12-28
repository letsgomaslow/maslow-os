// The words on the page, within a token budget (WAVE3.md §1.1).
//
// The element list tells the brain what it can press; it cannot answer "what
// does this article say" or "what is the total in this email". pageText()
// gathers the visible text of the AX tree (StaticText runs, grouped into their
// paragraph, list item, heading, quote, code, caption, term or definition), in
// reading order, the viewport first and then below the fold, until the budget
// is spent.
//
// Left out: text inside text fields (typed values stay out, as in the element
// list), text the AX tree ignores (aria-hidden, display:none), text the caller
// hides (sensitive ERP fields, redacted containers), and blocks whose text is
// already an element's name. Pure: snapshot.mjs passes the AX nodes in.

import { safeText } from '../log.mjs';

/** Block roles that group text runs; headings and list items keep a prefix. */
export const PAGE_TEXT_ROLES = Object.freeze(['paragraph', 'listitem', 'heading', 'blockquote', 'code', 'caption', 'term', 'definition']);
export const PAGE_TEXT_DEFAULTS = Object.freeze({ kiosk: 1500, desktop: 3000, cap: 6000 });

const BLOCKS = new Set(PAGE_TEXT_ROLES);
/** Text under these is a field value or a control's own label, never page text. */
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox']);
const TEXT_ROLES = new Set(['statictext']);
const BLOCK_MAX_CHARS = 2000;

const axVal = (v) => (v && typeof v === 'object' ? v.value : undefined);
const roleOf = (n) => String(axVal(n?.role) ?? '').toLowerCase();

/** Lower-case, single-spaced, for dedupe against element names. */
export function normText(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Same estimate as snapshot.estimateTokens (≈4 chars per token). */
const tokens = (s) => Math.ceil(String(s).length / 4);
const words = (s) => String(s).split(/\s+/).filter(Boolean).length;

/**
 * The page's text within a token budget.
 * @param {{nodes?: object[]}|object[]} ax Accessibility.getFullAXTree result (or its nodes)
 * @param {{budgetTokens?: number, exclude?: Set<string>, viewport?: {h?: number,
 *          rectOf?: (backendDOMNodeId: number) => ({y:number, h:number}|null)},
 *          hidden?: (backendDOMNodeId: number) => boolean}} [opts]
 *   `exclude`: normalised element names (normText) whose blocks are dropped;
 *   `viewport.rectOf`: a viewport-relative rect for a DOM node, to sort the
 *   viewport first (without it, tree order); `hidden`: a DOM node whose text
 *   must never be read (sensitive containers and what is under them).
 * @returns {{text: string, more: number}} `more` = words left out for the budget
 */
export function pageText(ax, { budgetTokens = PAGE_TEXT_DEFAULTS.kiosk, exclude = new Set(), viewport = {}, hidden = () => false } = {}) {
  const budget = Math.min(PAGE_TEXT_DEFAULTS.cap, Math.max(0, Math.floor(Number(budgetTokens) || 0)));
  if (!budget) return { text: '', more: 0 };
  const blocks = collectBlocks(Array.isArray(ax) ? ax : ax?.nodes ?? [], hidden);
  const h = Number.isFinite(viewport?.h) && viewport.h > 0 ? viewport.h : Infinity;
  const rectOf = typeof viewport?.rectOf === 'function' ? viewport.rectOf : null;
  const seen = new Set();
  const kept = [];
  for (const b of blocks) {
    const n = normText(b.text);
    if (!n || exclude.has(n) || seen.has(n)) continue;
    seen.add(n);
    let band = 0; // 0 viewport, 1 below the fold, 2 above
    if (rectOf) {
      const r = rectOf(b.anchor);
      if (!r) band = 1;
      else if (r.y >= h) band = 1;
      else if (r.y + (r.h || 0) <= 0) band = 2;
    }
    kept.push({ ...b, band, order: kept.length });
  }
  kept.sort((a, b) => a.band - b.band || a.order - b.order);

  const lines = [];
  let used = 0;
  let more = 0;
  let full = false;
  for (const b of kept) {
    const line = (b.role === 'heading' ? '# ' : b.role === 'listitem' ? '- ' : '') + b.text;
    if (full) {
      more += words(b.text);
      continue;
    }
    const cost = tokens(line) + 1;
    if (used + cost <= budget) {
      lines.push(line);
      used += cost;
      continue;
    }
    // Cut at a sentence end inside what is left; else stop here.
    const room = (budget - used - 1) * 4;
    const cut = sentenceCut(line, room);
    if (cut) {
      lines.push(cut);
      more += words(line) - words(cut);
    } else {
      more += words(b.text);
    }
    full = true;
  }
  return { text: lines.join('\n'), more };
}

/** The longest prefix of `line` that ends a sentence and fits `room` chars, or ''. */
function sentenceCut(line, room) {
  if (room <= 0) return '';
  const head = line.slice(0, room);
  let end = -1;
  for (const m of head.matchAll(/[.!?…](?=\s|$)/g)) end = m.index + 1;
  return end > 0 ? head.slice(0, end).trim() : '';
}

/**
 * Text blocks in tree order: each StaticText run is joined to the others of
 * its nearest block ancestor (or of its parent when it has none).
 * @returns {{role:string, text:string, anchor:number|undefined}[]}
 */
function collectBlocks(nodes, hidden) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const out = [];
  const index = new Map(); // block key → out entry
  const seen = new Set();
  // DFS carrying the nearest block and whether a field or hidden node is above.
  const stack = roots.reverse().map((n) => ({ n, block: null, skip: false }));
  while (stack.length) {
    const { n, block, skip } = stack.pop();
    if (!n || seen.has(n.nodeId)) continue;
    seen.add(n.nodeId);
    const role = roleOf(n);
    const isHidden = n.backendDOMNodeId !== undefined && hidden(n.backendDOMNodeId);
    const under = skip || n.ignored === true || FIELD_ROLES.has(role) || isHidden;
    const myBlock = BLOCKS.has(role) ? n : block;
    if (TEXT_ROLES.has(role) && !under) {
      const t = safeText(axVal(n.name) ?? '', BLOCK_MAX_CHARS);
      if (t) {
        const owner = myBlock ?? byId.get(n.parentId) ?? n;
        let e = index.get(owner.nodeId);
        if (!e) {
          e = { role: myBlock ? roleOf(myBlock) : 'text', text: '', anchor: owner.backendDOMNodeId ?? n.backendDOMNodeId };
          index.set(owner.nodeId, e);
          out.push(e);
        }
        if (e.text.length < BLOCK_MAX_CHARS) e.text = (e.text ? `${e.text} ${t}` : t).slice(0, BLOCK_MAX_CHARS);
      }
      continue; // InlineTextBox children repeat the same text
    }
    const kids = (n.childIds ?? []).map((id) => byId.get(id)).filter(Boolean);
    for (let j = kids.length - 1; j >= 0; j--) stack.push({ n: kids[j], block: myBlock, skip: under });
  }
  return out.map((e) => ({ ...e, text: e.text.replace(/\s+([.,;:!?])/g, '$1') }));
}

/**
 * The page text block for render(): '<page_text>…</page_text>', or '' when
 * there is no text. The prompt fences the whole page block, so page words
 * cannot close it.
 * @param {{text?: string, more?: number}} pt
 * @returns {string}
 */
export function renderPageText({ text = '', more = 0 } = {}) {
  if (!text) return '';
  const tail = more > 0 ? `\n…(${more} more words below)` : '';
  return `<page_text>\n${text}${tail}\n</page_text>`;
}
