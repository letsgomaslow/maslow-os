// Page CSS px -> panel logical px for the overlay (DESIGN.md §2 Lane 1;
// design/chrome.md §6). The panel is 540x960 logical at monitor scale 2 and
// DPR 2, so at 100 % zoom 1 CSS px = 1 logical px. The monitor transform is
// already applied in logical space: no rotation maths.

/**
 * @typedef {{iw:number, ih:number, ow?:number, oh?:number, dpr:number,
 *            vx?:number, vy?:number, vs?:number}} PageMetrics
 *   inner/outer window size, devicePixelRatio, visualViewport offset and scale
 * @typedef {{at:[number,number], size?:[number,number]}} WindowGeom Hyprland window position (logical px)
 */

const num = (v, d) => (Number.isFinite(v) ? v : d);

/**
 * Zoom and the window-content offset (Chrome's title bar / tab strip) in logical px.
 * Uses outerWidth/outerHeight when they look sane; otherwise the Hyprland
 * window size (chrome.md §6: on Wayland outer* may not be reliable).
 * @param {PageMetrics} m
 * @param {WindowGeom} win
 * @param {number} [monitorScale=2]
 */
export function frameOffset(m, win, monitorScale = 2) {
  const zoom = num(m.dpr, monitorScale) / monitorScale;
  const contentW = m.iw * zoom;
  const contentH = m.ih * zoom;
  let ow = m.ow;
  let oh = m.oh;
  const sane = (o, c) => Number.isFinite(o) && o >= c - 0.5;
  if (!sane(ow, contentW) || !sane(oh, contentH)) {
    ow = num(win.size?.[0], contentW);
    oh = num(win.size?.[1], contentH);
  }
  const offX = Math.max(0, (ow - contentW) / 2);
  const offY = Math.max(0, oh - contentH - offX);
  return { zoom, offX, offY };
}

/**
 * One CSS point of the main frame to panel logical px (rounded).
 * screen = at + off + (css - visualViewport.offset) * vvScale * zoom
 * @param {{x:number, y:number}} p
 * @param {PageMetrics} m
 * @param {WindowGeom} win
 * @param {number} [monitorScale=2]
 * @returns {{x:number, y:number}}
 */
export function toScreen(p, m, win, monitorScale = 2) {
  const { zoom, offX, offY } = frameOffset(m, win, monitorScale);
  const vs = num(m.vs, 1);
  return {
    x: Math.round(num(win.at?.[0], 0) + offX + (p.x - num(m.vx, 0)) * vs * zoom),
    y: Math.round(num(win.at?.[1], 0) + offY + (p.y - num(m.vy, 0)) * vs * zoom),
  };
}

/**
 * A CSS rect to a panel logical rect (rounded; width/height scaled too).
 * @param {{x:number, y:number, w:number, h:number}} r
 * @param {PageMetrics} m
 * @param {WindowGeom} win
 * @param {number} [monitorScale=2]
 * @returns {{x:number, y:number, w:number, h:number}}
 */
export function rectToScreen(r, m, win, monitorScale = 2) {
  const { zoom } = frameOffset(m, win, monitorScale);
  const s = num(m.vs, 1) * zoom;
  const tl = toScreen({ x: r.x, y: r.y }, m, win, monitorScale);
  return { x: tl.x, y: tl.y, w: Math.round(r.w * s), h: Math.round(r.h * s) };
}
