// Excalidraw app adapter: the quick demo route (WAVE1-FULL-PRODUCT.md §5.4, Lane D).
//
// Matches `web:https://excalidraw.com` and any apps.json origin with
// `"adapter":"excalidraw"`, on the CDP route only (it reads the page in Hands'
// isolated world).
// - observe: reads Excalidraw's own saved scene, `localStorage["excalidraw"]`
//   (elements) and `["excalidraw-state"]` (scrollX/Y, zoom), and lists up to
//   MAX_ITEMS live elements `{id6, type, text, x, y, w, h}` in screenshot px.
//   Excalidraw saves about 300 ms after a change: call observe at least
//   SETTLE_MS after the last act.
// - excalidraw_mermaid {mermaid} (effect edit): opens More tools → "Mermaid to
//   Excalidraw", puts the text in, presses Insert, and checks that the element
//   count went up. Every click goes through the actor (ctx.actor.clickSelector);
//   text goes in with ctx.actor.insertText (one line at a time, Enter between
//   lines with ctx.actor.keyCombo when there is one). If nothing was added it
//   returns {ok:false} and the brain falls back to drawing with drag.
// - excalidraw_read: the same element list, on demand.
// The selectors are candidates until PoC #3 confirms them on excalidraw.com.

import { safeText } from '../log.mjs';

export const EXCALIDRAW_ORIGIN = 'https://excalidraw.com';
export const MAX_ITEMS = 60;
export const SETTLE_MS = 400;
export const MERMAID_MAX = 2000;
export const MERMAID_KINDS = Object.freeze(['flowchart', 'graph', 'sequenceDiagram', 'classDiagram']);
/** Polls of the scene after Insert (Mermaid renders asynchronously). */
export const INSERT_POLLS = 8;
const INSERT_CHUNK = 450; // under act.mjs MAX_INSERT_CHARS (500)

/** UI elements, found in the isolated world by selector, then by role and text. */
export const UI = Object.freeze({
  dialogInput: {
    selectors: ['.ttd-dialog-input', '.ttd-dialog textarea', '.ttd-dialog .cm-content', '.ttd-dialog [contenteditable="true"]'],
  },
  moreTools: {
    selectors: ['.App-toolbar__extra-tools-trigger', 'button[aria-label="More tools"]', '[data-testid="toolbar-more-tools"]'],
  },
  mermaidItem: {
    selectors: ['[data-testid="toolbar-mermaid"]'],
    within: '.dropdown-menu, [role="menu"], .App-toolbar__extra-tools-dropdown',
    roles: '[role="menuitem"], .dropdown-menu-item, button',
    text: /mermaid/i,
  },
  insertButton: {
    selectors: ['.ttd-dialog-submit', '.ttd-dialog button[type="submit"]'],
    within: '.ttd-dialog, [role="dialog"]',
    roles: 'button',
    text: /^\s*insert\b/i,
  },
});

/**
 * Isolated-world expression: the live scene, or {ok:false}.
 * Returns {ok, count, shapes (count without text bound to a shape), els:[{id,type,text,x,y,w,h,container}], scrollX, scrollY, zoom, offX, offY}.
 */
export const SCENE_EXPR = `(() => {
  const parse = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
  const els = parse('excalidraw');
  const st = parse('excalidraw-state') || {};
  if (!Array.isArray(els)) return { ok: false, reason: 'no scene' };
  const live = els.filter((e) => e && typeof e === 'object' && !e.isDeleted);
  const canvas = document.querySelector('canvas.excalidraw__canvas.interactive') || document.querySelector('.excalidraw canvas');
  const r = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const z = st.zoom && typeof st.zoom === 'object' ? st.zoom.value : st.zoom;
  return {
    ok: true,
    count: live.length,
    shapes: live.filter((e) => !(e.type === 'text' && e.containerId)).length,
    els: live.slice(-${MAX_ITEMS * 2}).map((e) => ({
      id: String(e.id || '').slice(0, 6), type: String(e.type || '').slice(0, 20),
      text: typeof e.text === 'string' ? e.text.slice(0, 200) : '',
      x: num(e.x), y: num(e.y), w: num(e.width), h: num(e.height),
      container: e.containerId ? String(e.containerId).slice(0, 6) : '',
    })),
    scrollX: num(st.scrollX), scrollY: num(st.scrollY), zoom: num(z) || 1,
    offX: num(r.left), offY: num(r.top),
  };
})()`;

/** Isolated-world expression: element count only. */
export const COUNT_EXPR = `(() => { try { const a = JSON.parse(localStorage.getItem('excalidraw') || 'null');
  return Array.isArray(a) ? a.filter((e) => e && !e.isDeleted).length : -1; } catch (e) { return -1; } })()`;

/** Isolated-world expression: select all text in the focused field (so insertText replaces the sample). */
export const SELECT_EXPR = `(() => {
  const a = document.activeElement;
  if (!a) return 'none';
  if (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type !== 'password')) { a.select(); return 'selected'; }
  if (a.isContentEditable) { const r = document.createRange(); r.selectNodeContents(a); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return 'selected'; }
  return 'none';
})()`;

/**
 * Isolated-world expression that finds one UI element and returns a unique CSS
 * path to it (no DOM change), or null.
 * @param {keyof typeof UI} key
 */
export function findExpr(key) {
  const d = UI[key];
  if (!d) throw new Error(`findExpr: unknown ${key}`);
  const def = JSON.stringify({
    selectors: d.selectors ?? [],
    within: d.within ?? '',
    roles: d.roles ?? '',
    text: d.text ? [d.text.source, d.text.flags] : null,
  });
  return `(() => {
  const d = ${def};
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const path = (el) => {
    const parts = [];
    while (el && el.nodeType === 1 && el.tagName !== 'HTML') {
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) { parts.unshift('#' + el.id); return parts.join(' > '); }
      const p = el.parentElement;
      if (!p) break;
      parts.unshift(el.tagName.toLowerCase() + ':nth-child(' + (Array.prototype.indexOf.call(p.children, el) + 1) + ')');
      el = p;
    }
    return 'html > ' + parts.join(' > ');
  };
  for (const s of d.selectors) {
    let el = null;
    try { el = Array.from(document.querySelectorAll(s)).find(vis) || null; } catch (e) { el = null; }
    if (el) return path(el);
  }
  if (d.text) {
    const re = new RegExp(d.text[0], d.text[1]);
    const scopes = d.within ? Array.from(document.querySelectorAll(d.within)) : [document];
    for (const sc of scopes) {
      const el = Array.from(sc.querySelectorAll(d.roles)).find((e) => vis(e) && re.test((e.getAttribute('aria-label') || e.textContent || '').trim()));
      if (el) return path(el);
    }
  }
  return null;
})()`;
}

const TOOL_DECLS = Object.freeze([
  Object.freeze({
    name: 'excalidraw_mermaid',
    description: 'Draw a diagram on the Excalidraw canvas from Mermaid text (flowchart, graph, sequenceDiagram or '
      + 'classDiagram), using Excalidraw\'s own "Mermaid to Excalidraw" dialog. The shapes stay editable. If it '
      + 'returns ok:false, draw with the pointer instead.',
    parameters: {
      type: 'object',
      properties: {
        mermaid: { type: 'string', description: `Mermaid source, at most ${MERMAID_MAX} characters, starting with flowchart, graph, sequenceDiagram or classDiagram.` },
      },
      required: ['mermaid'],
    },
  }),
  Object.freeze({
    name: 'excalidraw_read',
    description: 'List the shapes on the Excalidraw canvas (type, text, position in screenshot pixels).',
    parameters: { type: 'object', properties: {} },
  }),
]);

const EFFECTS = Object.freeze({ excalidraw_mermaid: 'edit', excalidraw_read: 'none' });

/**
 * Check Mermaid text. @returns {{ok:true, lines:string[]}|{ok:false, error:string}}
 */
export function checkMermaid(src) {
  if (typeof src !== 'string') return { ok: false, error: 'mermaid must be text' };
  if (src.length > MERMAID_MAX) return { ok: false, error: `mermaid is over ${MERMAID_MAX} characters` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(src)) {
    return { ok: false, error: 'mermaid has control characters' };
  }
  const lines = src.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\t/g, '  ').trimEnd()).filter((l) => l.trim());
  if (!lines.length) return { ok: false, error: 'mermaid is empty' };
  const first = lines[0].trim().split(/[\s;]/)[0];
  if (!MERMAID_KINDS.includes(first)) return { ok: false, error: `mermaid must start with ${MERMAID_KINDS.join(', ')}` };
  if (lines.length > 200) return { ok: false, error: 'mermaid has too many lines' };
  return { ok: true, lines: lines.map((l) => l.trim()) };
}

/** Scene data (SCENE_EXPR result) → items in screenshot px, bound text merged into its container. */
export function sceneItems(scene, toImage) {
  if (!scene?.ok || !Array.isArray(scene.els)) return [];
  const conv = typeof toImage === 'function' ? toImage : (p) => p;
  const zoom = scene.zoom || 1;
  const vp = (x, y) => ({ x: (x + scene.scrollX) * zoom + (scene.offX || 0), y: (y + scene.scrollY) * zoom + (scene.offY || 0) });
  const byId = new Map(scene.els.map((e) => [e.id, e]));
  const textOf = new Map();
  for (const e of scene.els) {
    if (e.type === 'text' && e.container && byId.has(e.container)) {
      textOf.set(e.container, [textOf.get(e.container), e.text].filter(Boolean).join(' '));
    }
  }
  const items = [];
  for (const e of scene.els) {
    if (e.type === 'text' && e.container && byId.has(e.container)) continue;
    const a = conv(vp(e.x, e.y));
    const b = conv(vp(e.x + e.w, e.y + e.h));
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    items.push({
      id6: e.id,
      type: e.type,
      text: safeText(textOf.get(e.id) ?? e.text ?? '', 80),
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(Math.abs(b.x - a.x)),
      h: Math.round(Math.abs(b.y - a.y)),
    });
  }
  return items.slice(-MAX_ITEMS);
}

function itemsText(items, count) {
  if (!items.length) return `Excalidraw scene: ${count ? `${count} shapes, none listed` : 'empty canvas'}.`;
  const head = `Excalidraw scene: ${count} shape${count === 1 ? '' : 's'}`
    + `${items.length < count ? ` (newest ${items.length} listed)` : ''}. Positions are screenshot pixels, x,y = top left.`;
  return [head, ...items.map((i) => `#${i.id6} ${i.type}${i.text ? ` ${JSON.stringify(i.text)}` : ''} at ${i.x},${i.y} size ${i.w}x${i.h}`)].join('\n');
}

/**
 * Build the adapter. `apps` (parsed config/apps.json) adds origins marked `"adapter":"excalidraw"`.
 * @param {{apps?:Record<string, {adapter?:string}>}} [opts]
 */
export function createExcalidrawAdapter({ apps = {} } = {}) {
  const ids = new Set([`web:${EXCALIDRAW_ORIGIN}`]);
  for (const [origin, a] of Object.entries(apps ?? {})) if (a && a.adapter === 'excalidraw') ids.add(`web:${origin}`);

  async function read(ctx) {
    const scene = await ctx.isolatedEval(SCENE_EXPR);
    if (!scene?.ok) return { ok: false, text: 'Excalidraw scene: not readable here.', items: [], count: 0 };
    const items = sceneItems(scene, ctx.toImage);
    const shapes = Number.isInteger(scene.shapes) ? scene.shapes : scene.count;
    return { ok: true, text: itemsText(items, shapes), items, count: scene.count };
  }

  async function count(ctx) {
    const n = await ctx.isolatedEval(COUNT_EXPR);
    return Number.isInteger(n) ? n : -1;
  }

  async function click(ctx, key) {
    const sel = await ctx.isolatedEval(findExpr(key));
    if (typeof sel !== 'string' || !sel) return false;
    await ctx.actor.clickSelector(sel);
    return true;
  }

  async function typeLines(ctx, lines) {
    const enter = typeof ctx.actor.keyCombo === 'function';
    // Without an Enter key, Mermaid's ';' statement separator keeps it one line
    // (flowchart/graph/sequenceDiagram); classDiagram needs real line breaks.
    const parts = enter ? lines : [lines.join('; ')];
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await ctx.actor.keyCombo('Enter');
      const chars = Array.from(parts[i]);
      for (let j = 0; j < chars.length; j += INSERT_CHUNK) await ctx.actor.insertText(chars.slice(j, j + INSERT_CHUNK).join(''));
    }
  }

  async function mermaid(args, ctx) {
    const chk = checkMermaid(args?.mermaid);
    if (!chk.ok) return { ok: false, error: 'INVALID_REQUEST', note: chk.error };
    if (chk.lines[0].startsWith('classDiagram') && typeof ctx.actor.keyCombo !== 'function') {
      return { ok: false, error: 'UNSUPPORTED', note: 'classDiagram needs line breaks here. Use a flowchart, or draw with the pointer.' };
    }
    const before = await count(ctx);
    if (before < 0) return { ok: false, error: 'NO_SCENE', note: 'This page has no Excalidraw scene. Draw with the pointer.' };
    const ui = (note) => ({ ok: false, error: 'UI_NOT_FOUND', note: `${note} Draw with the pointer instead.` });

    let input = await ctx.isolatedEval(findExpr('dialogInput'));
    if (typeof input !== 'string') {
      if (!(await click(ctx, 'moreTools'))) return ui('The More tools button was not found.');
      await ctx.wait(150);
      if (!(await click(ctx, 'mermaidItem'))) return ui('The Mermaid to Excalidraw menu item was not found.');
      for (let i = 0; i < 5 && typeof input !== 'string'; i++) {
        await ctx.wait(200);
        input = await ctx.isolatedEval(findExpr('dialogInput'));
      }
      if (typeof input !== 'string') return ui('The Mermaid dialog did not open.');
    }
    await ctx.actor.clickSelector(input);
    const sel = await ctx.isolatedEval(SELECT_EXPR);
    if (sel !== 'selected' && typeof ctx.actor.keyCombo === 'function') await ctx.actor.keyCombo('ctrl+a');
    await typeLines(ctx, chk.lines);
    await ctx.wait(SETTLE_MS); // the dialog renders a preview first
    if (!(await click(ctx, 'insertButton'))) return ui('The Insert button was not found.');

    for (let i = 0; i < INSERT_POLLS; i++) {
      await ctx.wait(SETTLE_MS);
      const after = await count(ctx);
      if (after > before) return { ok: true, note: `Added ${after - before} elements to the canvas.` };
    }
    return { ok: false, error: 'NO_CHANGE', note: 'Nothing was added (the Mermaid text may not parse). Draw with the pointer instead.' };
  }

  return {
    id: 'excalidraw',
    label: 'Excalidraw',
    /** @param {{appId?:string, route?:string}} target  a Lane A Target */
    matches(target) {
      if (!target || typeof target.appId !== 'string') return false;
      if (target.route !== undefined && target.route !== 'cdp') return false;
      return ids.has(target.appId);
    },
    tools: () => TOOL_DECLS,
    /** 'edit' for excalidraw_mermaid, 'none' for excalidraw_read, null for others. */
    effectOf: (name) => EFFECTS[name] ?? null,
    /**
     * @param {{isolatedEval:(expr:string) => Promise<any>, toImage?:(p:{x:number,y:number}) => {x:number,y:number}}} ctx
     * @returns {Promise<{text:string, items:object[]}>}
     */
    async observe(ctx) {
      const r = await read(ctx);
      return { text: r.text, items: r.items };
    },
    /**
     * @param {string} name
     * @param {object} args
     * @param {{isolatedEval:Function, actor:{clickSelector:Function, insertText:Function, keyCombo?:Function},
     *          wait:(ms:number) => Promise<void>, toImage?:Function}} ctx
     * @returns {Promise<{ok:boolean, note?:string, error?:string}>}
     */
    async call(name, args, ctx) {
      if (name === 'excalidraw_read') {
        const r = await read(ctx);
        return r.ok ? { ok: true, note: r.text } : { ok: false, error: 'NO_SCENE', note: r.text };
      }
      if (name === 'excalidraw_mermaid') return mermaid(args, ctx);
      return { ok: false, error: 'UNKNOWN_TOOL' };
    },
  };
}

/** The adapter for excalidraw.com alone (no apps.json origins). */
export const excalidraw = createExcalidrawAdapter();
