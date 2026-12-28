// Best perception route per app (WAVE1-FULL-PRODUCT.md §2.1).
//
// 1. App tools: an adapter for this app (passed in; Lane D's Excalidraw
//    adapter, later others), offered as extra tools.
// 2. Structure: the DOM element list (Chrome) or the AT-SPI tree (desktop).
// 3. Pixels: a screenshot of the target with Set-of-Mark labels.
// The routes combine; choose() says which structure source to use and
// whether this observation also carries an image.

/** Share of the viewport covered by canvas/svg/iframe at which an image is added. */
export const PIXEL_COVERAGE_MIN = 0.3;
/** Fewer actionable elements (or AT-SPI nodes with boxes) than this adds an image. */
export const MIN_ACTIONABLE = 5;

/**
 * Isolated-world expression: the share (0..1) of the viewport covered by
 * canvas, svg and iframe elements, as a union (sampled on a 32x32 grid), so
 * overlapping layers are not counted twice. Small svgs (icons) are ignored.
 * Read-only: no page JS runs, no layout is changed.
 */
export const PIXEL_COVERAGE_EXPR = `(() => {
  const W = innerWidth, H = innerHeight;
  if (!(W > 0 && H > 0)) return 0;
  const rects = [];
  for (const el of document.querySelectorAll('canvas, svg, iframe, embed, object')) {
    if (el.tagName.toLowerCase() === 'svg' && el.ownerSVGElement) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 48 || r.height < 48) continue;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) continue;
    rects.push([Math.max(0, r.left), Math.max(0, r.top), Math.min(W, r.right), Math.min(H, r.bottom)]);
    if (rects.length >= 200) break;
  }
  if (!rects.length) return 0;
  const N = 32;
  let hit = 0;
  for (let i = 0; i < N; i++) {
    const y = (i + 0.5) * H / N;
    for (let j = 0; j < N; j++) {
      const x = (j + 0.5) * W / N;
      for (const r of rects) if (x >= r[0] && x < r[2] && y >= r[1] && y < r[3]) { hit++; break; }
    }
  }
  return hit / (N * N);
})()`;

/** Snapshot roles a brain can act on (the rest are structure). */
const ACTIONABLE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox',
  'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem',
  'cell', 'gridcell']);

/** Count of actionable snapshot elements. */
export function actionableCount(snapshot) {
  let n = 0;
  for (const el of snapshot?.elements ?? []) if (ACTIONABLE.has(el?.[1])) n++;
  return n;
}

/** Count of AT-SPI nodes with a usable box. */
export function atspiBoxCount(atspi) {
  if (!atspi || atspi.ok === false) return 0;
  let n = 0;
  for (const node of atspi.nodes ?? []) {
    const r = node?.rect;
    if (r && r.w > 0 && r.h > 0) n++;
  }
  return n;
}

function adapterMatches(a, target) {
  if (!a || typeof a !== 'object') return false;
  if (typeof a.matches === 'function') {
    try {
      if (a.matches(target)) return true;
    } catch {
      return false;
    }
  }
  return Array.isArray(a.appIds) && typeof target?.appId === 'string' && a.appIds.includes(target.appId);
}

/**
 * @param {{adapters?: object[]|Record<string, object>}} [deps]
 *   adapters: objects with `matches(target)` and/or `appIds:['web:<origin>'|'cls:<class>']`,
 *   or a map `{appId: adapter}`.
 */
export function createRouteRegistry({ adapters = [] } = {}) {
  const byId = new Map();
  const list = [];
  if (Array.isArray(adapters)) list.push(...adapters.filter(Boolean));
  else if (adapters && typeof adapters === 'object') {
    for (const [id, a] of Object.entries(adapters)) if (a) byId.set(id, a);
  }

  /**
   * The adapter for a target (Lane A Target: `{route, appId, cls, …}`), or null.
   * @param {object} target
   */
  function adapterFor(target) {
    if (!target) return null;
    if (typeof target.appId === 'string' && byId.has(target.appId)) return byId.get(target.appId);
    return list.find((a) => adapterMatches(a, target)) ?? null;
  }

  /**
   * Pick the structure source and whether to add an image this turn.
   * @param {{route:'cdp'|'desktop', appId?:string}} target
   * @param {{snapshot?:object|null, coverage?:number|null, atspi?:object|null,
   *          lookRequested?:boolean, imagesOk?:boolean|{ok:boolean, reason?:string}}} ctx
   * @returns {{route:'dom'|'atspi'|'pixels', adapter?:object, withImage:boolean, blind:boolean, why:string[]}}
   *   blind: no structure and no image (the observation has nothing to act on).
   */
  function choose(target, { snapshot = null, coverage = null, atspi = null, lookRequested = false, imagesOk = false } = {}) {
    const why = [];
    const adapter = adapterFor(target);
    if (adapter) why.push(`adapter ${String(adapter.id ?? 'app')}`);
    let route;
    let wants = false;
    if (target?.route === 'desktop') {
      const boxes = atspiBoxCount(atspi);
      if (boxes >= MIN_ACTIONABLE) route = 'atspi';
      else {
        route = boxes > 0 ? 'atspi' : 'pixels';
        wants = true;
        why.push(atspi && atspi.ok !== false ? `few atspi nodes (${boxes})` : 'no atspi');
      }
    } else {
      route = 'dom';
      const cov = Number.isFinite(coverage) ? coverage : snapshot?.canvas ? 0.5 : 0;
      if (cov >= PIXEL_COVERAGE_MIN) {
        wants = true;
        why.push(`canvas ${Math.round(cov * 100)}%`);
      }
      const n = actionableCount(snapshot);
      if (n < MIN_ACTIONABLE) {
        wants = true;
        why.push(`few elements (${n})`);
      }
    }
    if (lookRequested) {
      wants = true;
      why.push('look');
    }
    const ok = typeof imagesOk === 'object' && imagesOk !== null ? imagesOk.ok === true : imagesOk === true;
    if (wants && !ok) {
      const reason = typeof imagesOk === 'object' && imagesOk?.reason ? `: ${imagesOk.reason}` : '';
      why.push(`no image${reason}`);
    }
    const withImage = wants && ok;
    if (!wants) why.push('text only');
    const out = { route, withImage, blind: route === 'pixels' && !withImage, why };
    if (adapter) out.adapter = adapter;
    return out;
  }

  return { adapterFor, choose };
}
