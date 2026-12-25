// Desktop input: pointer, keys and text for any app window
// (WAVE1-FULL-PRODUCT.md §3.3; Lane C).
//
// All points are Hyprland layout logical px. The engine checks the target and
// the point (Lane A checkTarget/checkPoint) and the risk first; this module
// only injects, one operation at a time, and keeps what the engine's guards
// need: injecting(), lastInjectAt() and expectedCursor().
//
// Backends (createDesktopInput({backend:'auto'})):
//   vpointer   zwlr_virtual_pointer_v1 over our own Wayland client (default)
//   ydotool    owner-installed fallback, desktop profile only
//   keys-only  no pointer: press and type_text only
// Keys always go through Hyprland send_key_state aimed at the window address
// (no focus change); text through `wtype -` after focusing the window and
// checking activewindow. The portal has no RemoteDesktop on xdph 1.5.
//
// No pointer press ever happens while `isBlocked()` (a card is open), and
// `checkPoint` (injected) runs after the pointer is in place and before
// every button press or wheel turn.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import * as paths from '../paths.mjs';
import { parseCombo } from './keys.mjs';
import { connectWayland } from './wayland.mjs';
import { createVirtualPointer, BTN, AXIS, AXIS_SOURCE_WHEEL, WHEEL_STEP } from './vpointer.mjs';
import { wtypeText, wtypeLines, checkText, normalizeLines } from './wtype.mjs';
import { detectYdotool, createYdotoolPointer } from './ydotool.mjs';

export const BACKENDS = Object.freeze(['vpointer', 'ydotool', 'keys-only']);
export const MOTION_MODES = Object.freeze(['layout', 'output', 'warp']);
/** Same value the integrator puts in protocol.mjs as INJECT_GUARD_MS. */
export const DEFAULT_INJECT_GUARD_MS = 300;
/** Cursor drift that means a person moved the mouse. */
export const CURSOR_TOLERANCE_PX = 2;
export const CALIBRATION_MAX_ERROR_PX = 2;
export const DRAG_STEP_MS = 8;
export const DRAG_STEP_PX = 12;
export const MAX_DRAG_POINTS = 50;      // from + 48 via + to
export const MAX_DRAG_MOVES = 600;
export const MAX_SCROLL_CLICKS = 10;
const SETTLE_MS = 25;                   // after a move, before a press
/** How far the read-back pointer may be from the aimed point before a press is refused (review #8). */
export const LAND_TOLERANCE_PX = 3;
const DOUBLE_GAP_MS = 60;
const SUBPIXEL = 8;                     // motion_absolute resolution: 1/8 logical px
const BUTTONS = Object.freeze(['left', 'right', 'middle']);

const fail = (code, msg) => Object.assign(new Error(msg), { code });

// ---------------------------------------------------------------- coordinates

/**
 * Monitors (hyprctl -j monitors) as logical rects. A monitor's logical size is
 * `(transform odd ? height : width) / scale`, at its `x, y`. Disabled ones are dropped.
 * @param {object[]} monitors
 * @returns {{name:string, x:number, y:number, w:number, h:number, scale:number, transform:number}[]}
 */
export function monitorRects(monitors) {
  const out = [];
  for (const m of Array.isArray(monitors) ? monitors : []) {
    if (!m || m.disabled === true) continue;
    const scale = Number(m.scale) > 0 ? Number(m.scale) : 1;
    const transform = Number.isInteger(m.transform) ? m.transform : 0;
    const odd = transform % 2 === 1;
    const pw = Number(odd ? m.height : m.width);
    const ph = Number(odd ? m.width : m.height);
    if (!(pw > 0 && ph > 0) || !Number.isFinite(m.x) || !Number.isFinite(m.y)) continue;
    out.push({ name: String(m.name ?? ''), x: m.x, y: m.y, w: Math.round(pw / scale), h: Math.round(ph / scale), scale, transform });
  }
  return out;
}

/** Union of the monitor rects (handles negative origins). null when empty. */
export function layoutBox(rects) {
  if (!rects?.length) return null;
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w));
  const y1 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The monitor rect containing `pt` (right/bottom edges exclusive), or null. */
export function monitorAt(rects, pt) {
  return rects.find((r) => pt.x >= r.x && pt.y >= r.y && pt.x < r.x + r.w && pt.y < r.y + r.h) ?? null;
}

/**
 * motion_absolute arguments for a layout point.
 *   layout: (x − box.x, y − box.y) in the union of all monitors
 *   output: (x − mon.x, y − mon.y) in the monitor under the point
 * Scaled by SUBPIXEL for sub-pixel precision. (verify: which one Hyprland uses.)
 * @returns {{x:number, y:number, w:number, h:number, monitor:string}}
 */
export function toMotion(pt, rects, mode = 'layout') {
  const mon = monitorAt(rects, pt);
  if (!mon) throw fail('NO_TARGET', 'point is not on any monitor');
  const ref = mode === 'output' ? mon : layoutBox(rects);
  return {
    x: Math.round((pt.x - ref.x) * SUBPIXEL),
    y: Math.round((pt.y - ref.y) * SUBPIXEL),
    w: Math.round(ref.w * SUBPIXEL),
    h: Math.round(ref.h * SUBPIXEL),
    monitor: mon.name,
  };
}

/** A layout point in monitor-local logical px (for the overlay's Drop: ui.cursor.monitor). */
export function toMonitorLocal(pt, rects) {
  const mon = monitorAt(rects, pt);
  if (!mon) return null;
  return { monitor: mon.name, x: pt.x - mon.x, y: pt.y - mon.y };
}

/** Points every DRAG_STEP_PX along a path (first point excluded, last included). */
export function interpolatePath(points, stepPx = DRAG_STEP_PX) {
  const out = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / stepPx));
    for (let k = 1; k <= n; k++) out.push({ x: Math.round(a.x + ((b.x - a.x) * k) / n), y: Math.round(a.y + ((b.y - a.y) * k) / n) });
  }
  return out;
}

function point(p) {
  const x = Array.isArray(p) ? p[0] : p?.x;
  const y = Array.isArray(p) ? p[1] : p?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw fail('INVALID_REQUEST', 'bad point');
  return { x: Math.round(x), y: Math.round(y) };
}

// ---------------------------------------------------------------- guards

/**
 * True when an overlay press or answer arriving at `t` (ms, same clock as the
 * input) must be ignored: an injection is in flight, or ended less than
 * `guardMs` ago. An injected click can then never count as a finger.
 */
export function inInjectGuard(input, t, guardMs = DEFAULT_INJECT_GUARD_MS) {
  if (!input) return false;
  if (input.injecting()) return true;
  const last = input.lastInjectAt();
  return Number.isFinite(last) && last > 0 && t >= last - guardMs && t < last + guardMs;
}

/**
 * True when `pos` (a cursorpos reading) is more than CURSOR_TOLERANCE_PX from
 * where Hands last put the pointer: a person took the mouse. False while
 * injecting (the pointer is on its way) or before Hands moved it.
 */
export function personMovedPointer(input, pos, tolPx = CURSOR_TOLERANCE_PX) {
  if (!input || input.injecting() || !pos) return false;
  const e = input.expectedCursor();
  if (!e || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return false;
  return Math.hypot(pos.x - e.x, pos.y - e.y) > tolPx;
}

// ---------------------------------------------------------------- calibration file

/** `$XDG_RUNTIME_DIR/maslow-hands/desktop-calibration.json` (tmpfs: gone after a reboot). */
export function calibrationPath(env = process.env) {
  return join(paths.runtimeDir(env), 'desktop-calibration.json');
}

export function saveCalibration(result, { env = process.env, fs = { writeFileSync, mkdirSync, renameSync } } = {}) {
  const p = calibrationPath(env);
  fs.mkdirSync(paths.runtimeDir(env), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ok: !!result.ok, mode: result.mode, errorPx: result.errorPx, backend: result.backend, monitors: result.monitors }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}

export function loadCalibration({ env = process.env, fs = { readFileSync } } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(calibrationPath(env), 'utf8'));
    if (MOTION_MODES.includes(j?.mode) && typeof j.ok === 'boolean') return j;
  } catch {
    // none yet
  }
  return null;
}

// ---------------------------------------------------------------- drivers

function vpointerDriver(vp, { hypr, clock, getMode }) {
  const t = () => clock.now();
  return {
    async moveTo(pt, rects) {
      const mode = getMode();
      if (mode === 'warp') {
        if (!monitorAt(rects, pt)) throw fail('NO_TARGET', 'point is not on any monitor');
        await hypr.dispatch('cursor_move', { x: pt.x, y: pt.y });
        return;
      }
      const m = toMotion(pt, rects, mode);
      vp.motionAbsolute(m.x, m.y, m.w, m.h, t());
      vp.frame();
    },
    async button(name, pressed) {
      vp.button(BTN[name], pressed, t());
      vp.frame();
    },
    async wheel(dx, dy) {
      vp.axisSource(AXIS_SOURCE_WHEEL);
      if (dy) vp.axisDiscrete(AXIS.vertical, dy * WHEEL_STEP, dy, t());
      if (dx) vp.axisDiscrete(AXIS.horizontal, dx * WHEEL_STEP, dx, t());
      vp.frame();
    },
    close: () => vp.close(),
  };
}

function ydotoolDriver(ydo, { hypr, getMode }) {
  return {
    async moveTo(pt, rects) {
      if (!monitorAt(rects, pt)) throw fail('NO_TARGET', 'point is not on any monitor');
      if (getMode() === 'warp') return hypr.dispatch('cursor_move', { x: pt.x, y: pt.y });
      const box = layoutBox(rects);
      return ydo.moveAbs(pt.x - box.x, pt.y - box.y);
    },
    button: (name, pressed) => ydo.button(name, pressed),
    wheel: (dx, dy) => ydo.wheel(dx, dy),
    close: () => ydo.close(),
  };
}

// ---------------------------------------------------------------- the input

/**
 * @typedef {{backend:string, caps:{pointer:boolean, keys:boolean, text:boolean},
 *   clickAt(pt:{x:number,y:number}, o?:{button?:string, count?:number}):Promise<{x:number,y:number}>,
 *   drag(points:({x:number,y:number}|[number,number])[]):Promise<{x:number,y:number}>,
 *   scrollAt(pt:{x:number,y:number}, o:{dx?:number, dy?:number}):Promise<{x:number,y:number}>,
 *   key(combo:string, o:{window:string}):Promise<void>,
 *   type(text:string, o:{window:string, multiline?:boolean}):Promise<void>,
 *   moveTo(pt:{x:number,y:number}):Promise<void>,
 *   mode():string, setMode(m:string):void, disablePointer(reason:string):void,
 *   injecting():boolean, lastInjectAt():number, expectedCursor():{x:number,y:number}|null,
 *   close():Promise<void>}} DesktopInput
 */

/**
 * Build the desktop input.
 * @param {{backend?:'auto'|'vpointer'|'ydotool'|'keys-only',
 *   hypr:{read:(cmd:string)=>Promise<any>, dispatch:(kind:string, args:object)=>Promise<void>},
 *   layout: object[] | {monitors:object[]} | (() => Promise<object[]>|object[]),
 *   clock?:{now():number, sleep?(ms:number):Promise<void>},
 *   spawn?:Function, execFile?:Function, env?:NodeJS.ProcessEnv,
 *   wayland?: object | (() => Promise<object>),
 *   profile?:'kiosk'|'desktop', calibration?:{ok:boolean, mode:string, backend?:string}|null,
 *   detectYdotool?:Function,
 *   isBlocked?:() => boolean,
 *   checkPoint?:(pt:{x:number,y:number}, o:{kind:string}) => Promise<{ok:boolean, reason?:string}>|{ok:boolean, reason?:string}}} o
 * @returns {Promise<DesktopInput>}
 */
export async function createDesktopInput(o = {}) {
  const backendWanted = o.backend ?? 'auto';
  if (backendWanted !== 'auto' && !BACKENDS.includes(backendWanted)) throw fail('INVALID_REQUEST', 'unknown input backend');
  const hypr = o.hypr;
  if (typeof hypr?.read !== 'function' || typeof hypr?.dispatch !== 'function') throw fail('INVALID_REQUEST', 'desktop input needs hypr.read and hypr.dispatch');
  const clock = o.clock ?? Date;
  const sleep = clock.sleep ? (ms) => clock.sleep(ms) : (ms) => new Promise((r) => setTimeout(r, ms));
  const profile = o.profile ?? 'kiosk';
  const isBlocked = o.isBlocked ?? (() => false);
  const checkPoint = o.checkPoint ?? null;
  let mode = MOTION_MODES.includes(o.calibration?.mode) ? o.calibration.mode : 'layout';

  let backend = 'keys-only';
  let driver = null;
  let wl = null;
  const notes = [];
  const getMode = () => mode;

  async function tryVpointer() {
    try {
      wl = typeof o.wayland === 'function' ? await o.wayland() : o.wayland ?? (await connectWayland({ env: o.env ?? process.env }));
      const vp = await createVirtualPointer({ wayland: wl });
      driver = vpointerDriver(vp, { hypr, clock, getMode });
      backend = 'vpointer';
      return true;
    } catch (e) {
      notes.push(`vpointer: ${e.message}`);
      try { wl?.close?.(); } catch { /* ignore */ }
      wl = null;
      return false;
    }
  }
  async function tryYdotool() {
    if (profile !== 'desktop') {
      notes.push('ydotool: desktop profile only');
      return false;
    }
    const d = await (o.detectYdotool ?? detectYdotool)({ execFile: o.execFile, env: o.env ?? process.env });
    if (!d.ok) {
      notes.push(`ydotool: ${d.reason}`);
      return false;
    }
    driver = ydotoolDriver(createYdotoolPointer({ socket: d.socket, execFile: o.execFile, env: o.env ?? process.env }), { hypr, getMode });
    backend = 'ydotool';
    return true;
  }

  if (backendWanted === 'vpointer') {
    if (!(await tryVpointer())) throw fail('NOT_ALLOWED', notes.at(-1));
  } else if (backendWanted === 'ydotool') {
    if (!(await tryYdotool())) throw fail('NOT_ALLOWED', notes.at(-1));
  } else if (backendWanted === 'auto') {
    // A failed calibration of the virtual pointer (saved for this boot) moves to ydotool.
    const vpFailed = o.calibration && o.calibration.ok === false && o.calibration.backend === 'vpointer';
    if (vpFailed) notes.push('vpointer: failed calibration this boot');
    if (vpFailed || !(await tryVpointer())) await tryYdotool();
  }

  const caps = { pointer: !!driver, keys: true, text: true };
  let inFlight = 0;
  let lastAt = 0;
  let expected = null;
  let chain = Promise.resolve();

  async function rects() {
    const l = o.layout;
    const mons = typeof l === 'function' ? await l() : Array.isArray(l) ? l : l?.monitors;
    const r = monitorRects(mons);
    if (!r.length) throw fail('NO_TARGET', 'no monitors');
    return r;
  }

  /** Run one injection: serialised, refused while a card is open, timed for the guard. */
  function inject(fn) {
    const run = async () => {
      if (isBlocked()) throw fail('NOT_ALLOWED', 'a card is open: no input');
      inFlight++;
      lastAt = clock.now();
      try {
        return await fn();
      } finally {
        lastAt = clock.now();
        inFlight--;
      }
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }

  function needPointer() {
    if (!driver || !caps.pointer) throw fail('NOT_ALLOWED', 'no pointer backend on this machine');
  }

  async function moveTo(pt, rs) {
    await driver.moveTo(pt, rs);
    expected = { ...pt };
  }

  async function gate(pt, kind) {
    if (isBlocked()) throw fail('NOT_ALLOWED', 'a card is open: no input');
    if (!checkPoint) return;
    const r = await checkPoint(pt, { kind });
    if (!r?.ok) throw fail('COVERED', `point refused: ${r?.reason ?? 'unknown'}`);
  }

  /**
   * review #8: where the pointer really is, read back before any press. checkPoint approved the
   * aimed point; an uncalibrated or wrongly mapped pointer (after a reboot, a rotated or second
   * monitor) may be somewhere else, so a press there is refused, and the landed point is checked
   * too.
   */
  async function landed(p, kind) {
    let got = null;
    try {
      got = await hypr.read('cursorpos');
    } catch {
      got = null;
    }
    if (!got || !Number.isFinite(got.x) || !Number.isFinite(got.y)) throw fail('COVERED', 'pointer position unknown: no press');
    const d = Math.hypot(got.x - p.x, got.y - p.y);
    if (d > LAND_TOLERANCE_PX) {
      notes.push(`pointer landed ${Math.round(d)} px off (${mode})`);
      throw fail('COVERED', `the pointer landed ${Math.round(d)} px from the point: no press`);
    }
    if (d >= 1) await gate({ x: got.x, y: got.y }, kind);
    return got;
  }

  function windowAddress(w) {
    const s = String(w ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{1,16}$/.test(s)) throw fail('INVALID_REQUEST', 'keys and text need the target window address');
    return s;
  }

  const input = {
    get backend() { return backend; },
    caps,
    notes: () => [...notes],
    mode: () => mode,
    setMode(m) {
      if (!MOTION_MODES.includes(m)) throw fail('INVALID_REQUEST', 'bad motion mode');
      mode = m;
    },
    disablePointer(reason = 'calibration failed') {
      caps.pointer = false;
      notes.push(`pointer disabled: ${reason}`);
    },

    /** Move only (calibration, the Drop pointer). No press. */
    moveTo: (pt) => inject(async () => {
      if (!driver) throw fail('NOT_ALLOWED', 'no pointer backend on this machine');
      await moveTo(point(pt), await rects());
    }),

    clickAt: (pt, { button = 'left', count = 1 } = {}) => inject(async () => {
      needPointer();
      const p = point(pt);
      if (!BUTTONS.includes(button)) throw fail('INVALID_REQUEST', 'bad button');
      if (count !== 1 && count !== 2) throw fail('INVALID_REQUEST', 'bad click count');
      const rs = await rects();
      await moveTo(p, rs);
      await sleep(SETTLE_MS);
      await gate(p, 'click');
      await landed(p, 'click');
      for (let i = 0; i < count; i++) {
        if (i) {
          await sleep(DOUBLE_GAP_MS);
          await gate(p, 'click');
        }
        await driver.button(button, true);
        try {
          await sleep(10);
        } finally {
          await driver.button(button, false);
        }
      }
      return p;
    }),

    drag: (points) => inject(async () => {
      needPointer();
      if (!Array.isArray(points) || points.length < 2 || points.length > MAX_DRAG_POINTS) throw fail('INVALID_REQUEST', 'a drag needs 2 to 50 points');
      const ps = points.map(point);
      const path = interpolatePath(ps);
      if (path.length > MAX_DRAG_MOVES) throw fail('INVALID_REQUEST', 'drag path too long');
      const rs = await rects();
      for (const p of ps) if (!monitorAt(rs, p)) throw fail('NO_TARGET', 'drag point is not on any monitor');
      await moveTo(ps[0], rs);
      await sleep(SETTLE_MS);
      await gate(ps[0], 'drag');
      await landed(ps[0], 'drag');
      await driver.button('left', true);
      try {
        for (const p of path) {
          await moveTo(p, rs);
          await sleep(DRAG_STEP_MS);
        }
        await gate(ps.at(-1), 'drag');
        await landed(ps.at(-1), 'drag');
      } finally {
        // Never leave the button held, whatever failed.
        await driver.button('left', false);
      }
      return ps.at(-1);
    }),

    scrollAt: (pt, { dx = 0, dy = 0 } = {}) => inject(async () => {
      needPointer();
      const p = point(pt);
      if (![dx, dy].every((v) => Number.isInteger(v) && Math.abs(v) <= MAX_SCROLL_CLICKS) || (!dx && !dy)) {
        throw fail('INVALID_REQUEST', 'scroll: 1 to 10 clicks');
      }
      const rs = await rects();
      await moveTo(p, rs);
      await sleep(SETTLE_MS);
      await gate(p, 'scroll');
      await landed(p, 'scroll');
      await driver.wheel(dx, dy);
      return p;
    }),

    /** A key combo sent to the window by address (no focus change). */
    key: (combo, { window } = {}) => inject(async () => {
      const c = parseCombo(combo);
      if (c.error) throw fail('INVALID_REQUEST', `key: ${c.error}`);
      const address = windowAddress(window);
      await hypr.dispatch('send_key_state', { address, mods: c.mods, key: c.key, state: 'down' });
      try {
        await sleep(10);
      } finally {
        await hypr.dispatch('send_key_state', { address, mods: c.mods, key: c.key, state: 'up' });
      }
    }),

    /**
     * Focus the window, check it is the active one, then type through `wtype -`.
     * `multiline` (WAVE3 §1.4; the caller has checked the focused field is
     * multi-line, e.g. AT-SPI multi_line): line breaks are typed as Shift+Return.
     */
    type: (raw, { window, multiline = false } = {}) => inject(async () => {
      // CRLF/CR become LF before the check (R1-F8); single-line text keeps refusing any line break.
      const text = multiline === true ? normalizeLines(raw) : raw;
      const bad = checkText(text, { multiline: multiline === true });
      if (bad) throw fail('INVALID_REQUEST', `type: ${bad}`);
      const address = windowAddress(window);
      await hypr.dispatch('focus_window', { address });
      await sleep(SETTLE_MS);
      // review #18: a focus dispatch may warp the cursor to the window (unless cursor:no_warps).
      // That move is Hands', not the person's: it becomes the place the mouse watch compares with.
      try {
        const pos = await hypr.read('cursorpos');
        if (Number.isFinite(pos?.x) && Number.isFinite(pos?.y)) expected = { x: pos.x, y: pos.y };
      } catch { /* the watch keeps the last point */ }
      const active = await hypr.read('activewindow');
      if (String(active?.address ?? '').toLowerCase() !== address) throw fail('TARGET_CHANGED', 'the target window did not take focus');
      if (isBlocked()) throw fail('NOT_ALLOWED', 'a card is open: no input');
      if (multiline === true) await wtypeLines(text, { spawn: o.spawn, env: o.env ?? process.env });
      else await wtypeText(text, { spawn: o.spawn, env: o.env ?? process.env });
    }),

    injecting: () => inFlight > 0,
    lastInjectAt: () => lastAt,
    expectedCursor: () => (expected ? { ...expected } : null),

    async close() {
      await chain;
      try { driver?.close?.(); } catch { /* ignore */ }
      try { wl?.close?.(); } catch { /* ignore */ }
      driver = null;
      caps.pointer = false;
    },
  };
  return input;
}

/**
 * Check where the pointer really lands: two points per monitor, read back with
 * `cursorpos`. Tries the motion modes in order and keeps the first within
 * CALIBRATION_MAX_ERROR_PX. When none is, the pointer is disabled. Moves the
 * pointer only (no press) and puts it back where it was. Laptop only.
 * @param {DesktopInput} input
 * @param {{hypr:{read:(cmd:string)=>Promise<any>}, monitors:object[], modes?:string[],
 *          sleep?:(ms:number)=>Promise<void>, save?:(r:object)=>void}} o
 * @returns {Promise<{ok:boolean, errorPx:number, mode:'layout'|'output'|'warp', backend:string,
 *          monitors:{name:string, errorPx:number}[]}>}
 */
export async function calibrate(input, { hypr, monitors, modes, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), save } = {}) {
  const rs = monitorRects(monitors);
  if (!rs.length) throw fail('NO_TARGET', 'no monitors');
  const tryModes = (modes ?? (input.backend === 'vpointer' ? ['layout', 'output', 'warp'] : ['layout', 'warp'])).filter((m) => MOTION_MODES.includes(m));
  let start = null;
  try {
    start = await hypr.read('cursorpos');
  } catch {
    // not fatal
  }
  let best = null;
  for (const m of tryModes) {
    input.setMode(m);
    const per = [];
    let worst = 0;
    for (const r of rs) {
      let e = 0;
      for (const f of [0.25, 0.75]) {
        const pt = { x: Math.round(r.x + r.w * f), y: Math.round(r.y + r.h * f) };
        let got = null;
        try {
          await input.moveTo(pt);
          await sleep(30);
          got = await hypr.read('cursorpos');
        } catch {
          got = null;
        }
        const d = got && Number.isFinite(got.x) && Number.isFinite(got.y) ? Math.hypot(got.x - pt.x, got.y - pt.y) : Infinity;
        e = Math.max(e, d);
      }
      per.push({ name: r.name, errorPx: Number.isFinite(e) ? Math.round(e * 10) / 10 : -1 });
      worst = Math.max(worst, e);
    }
    const res = { ok: worst <= CALIBRATION_MAX_ERROR_PX, errorPx: Number.isFinite(worst) ? Math.round(worst * 10) / 10 : -1, mode: m, backend: input.backend, monitors: per };
    if (!best || (res.errorPx >= 0 && (best.errorPx < 0 || res.errorPx < best.errorPx))) best = res;
    if (res.ok) {
      best = res;
      break;
    }
  }
  if (best.ok) input.setMode(best.mode);
  else input.disablePointer(`calibration error ${best.errorPx} px`);
  if (start && Number.isFinite(start.x) && best.ok) {
    try { await input.moveTo({ x: start.x, y: start.y }); } catch { /* ignore */ }
  }
  if (save) save(best);
  return best;
}
