// The desktop route (design/WAVE1-FULL-PRODUCT.md §1.3, §2, §3.3, §4): one run's view of a
// native app window (or any window in `presenter` / `full_desktop`), with the same shape as the
// CDP Browser in engine.mjs so RunManager drives both.
//
// Every observe and every act re-reads Hyprland and re-checks the pinned window in the mode
// (access/modes refreshTarget). Structure comes from AT-SPI (desktop profile only), pixels from
// grim of the window's rect (perception/capture), input from desktop/input (virtual pointer,
// Hyprland key dispatch, wtype). Every press runs checkPoint first, inside desktop/input.
// Nothing here talks to a brain: images and the crop check's `ask` come from runs.mjs, which
// decides with imagesAllowed().
//
// All live pieces are dependencies (`deps`), so tests drive the whole route with fakes on the
// kiosk: no input is ever injected and no screenshot taken there (house rules).

import { HandsError } from './socket.mjs';
import { safeText } from '../log.mjs';
import { SHOT_HIDE_MS, CURSOR_POLL_MS, CURSOR_MOVE_PX, INJECT_GUARD_MS } from '../protocol.mjs';
import { listTargets, refreshTarget, checkPoint as accessCheckPoint, effectiveAccess, FLOOR_DENY_CLASSES, isErpTarget, coverRects } from '../access/modes.mjs';
import { captureWindow as defaultCaptureWindow, toSpace, fromSpace, cropAround } from '../perceive/capture.mjs';
import { marksFromAtspi, renderMarks, passwordBoxes } from '../perceive/som.mjs';
import { createRouteRegistry } from '../perceive/routes.mjs';
import { cropCheck as defaultCropCheck } from '../perceive/crop-check.mjs';
import { inInjectGuard, toMonitorLocal, monitorRects } from '../desktop/input.mjs';

/** AT-SPI actions the sidecar may run for `click {i}` (Lane C allowlist). */
const NODE_ACTIONS = new Set(['click', 'press', 'activate', 'toggle', 'jump', 'select', 'expand or contract']);
/** Wheel steps per scroll_at amount unit. */
const WHEEL_PER_AMOUNT = 1;
/** How long the overlay gets to hide before grim runs (one or two frames). */
const HIDE_WAIT_MS = 50;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** Map a modes.mjs refusal to the run's end code. */
function endCode(reason) {
  if (reason === 'gone') return 'WINDOW_CLOSED';
  if (reason === 'changed') return 'TARGET_CHANGED';
  return 'NOT_IN_MODE';
}

/**
 * Snapshot rows from AT-SPI nodes, in the DOM snapshot's shape so the loop's fingerprint and
 * questionCard keep working: `elements` `[n, role, name, state]`, `_index` n → `{rect, attrs, node}`.
 * @param {object[]} nodes
 */
export function nodeRows(nodes) {
  const elements = [];
  const index = new Map();
  for (const node of nodes ?? []) {
    if (!Number.isInteger(node?.n)) continue;
    const state = {};
    for (const s of Array.isArray(node.states) ? node.states : []) if (['checked', 'selected', 'expanded', 'focused'].includes(s)) state[s] = true;
    elements.push([node.n, safeText(node.role, 30), safeText(node.name, 80), state]);
    index.set(node.n, { rect: node.rect, attrs: { tag: safeText(node.role, 30) }, backendNodeId: `atspi:${node.ref ?? node.n}`, node });
  }
  return { elements, index };
}

/**
 * Build the desktop opener.
 * @param {{env?:NodeJS.ProcessEnv, loadSettings:() => {settings:object}, deps:{
 *   hypr:(cmd:string) => Promise<any>,
 *   createInput:(o:object) => Promise<object>,
 *   atspi?:() => object|null,
 *   captureWindow?:Function, cropCheck?:Function, execFile?:Function,
 *   hints?:(t:object) => {label:string, hints:string},
 *   clock?:{now():number}, timers?:{setInterval:Function, clearInterval:Function},
 *   sleep?:(ms:number) => Promise<void>,
 *   demoPids?:(clients:any[]) => number[], erpHosts?:() => string[]}}} o
 */
export function createDesktopOpener({ env = process.env, loadSettings, deps }) {
  const clock = deps.clock ?? Date;
  const timers = deps.timers ?? { setInterval, clearInterval };
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const capture = deps.captureWindow ?? defaultCaptureWindow;
  const crop = deps.cropCheck ?? defaultCropCheck;
  const routes = createRouteRegistry({ adapters: [] });

  /**
   * @param {{run:string, mode:string, target:object, access:{mode:string, profile:string},
   *   onEnd:(code:string, reason?:string) => void, onPersonMoved?:() => void,
   *   setShot?:(on:boolean) => void, cardOpen?:() => boolean, overlayRects?:() => object[],
   *   voiceAreas?:() => object|null,
   *   granted?:(t:object) => boolean, allowTarget?:(t:object) => {ok:boolean, reason?:string}}} o
   *   `granted`: the app grant is held for a window; without it a window's title stays out of the
   *   window list (review #6). Missing means none is.
   *   `voiceAreas`: the Voice orb's fresh areas report for this run, or null (modes.mjs
   *   voiceLayerRects); read again for every press check and capture.
   */
  return async function openDesktop(o) {
    const { access } = o;
    const settings = () => loadSettings().settings;
    let demoPids = [];
    // The demo / Hands Chrome never takes the desktop route (review #1, #13): demo is null, so its
    // windows (by class or by these pids) are `demo_off` and out of every mode here.
    // O2 review #2: `open` other than false keeps the kiosk app out (modes.mjs outsideReason)
    const ctx = () => ({ mode: access.mode, profile: access.profile, access: settings()?.access, open: access.open === false ? false : true, demo: null, demoPids });
    const acc = () => effectiveAccess(settings()?.access, access.profile);
    const erpHosts = () => {
      try {
        const h = deps.erpHosts?.();
        return Array.isArray(h) ? h : [];
      } catch {
        return [];
      }
    };
    const isErp = (t) => isErpTarget(t, acc(), { erpHosts: erpHosts() });
    const granted = (t) => {
      try {
        return o.granted?.(t) === true;
      } catch {
        return false;
      }
    };
    // wave 2 (WAVE2.md §1.1): the preset's workspaces and apps narrow the windows of the mode.
    const allowed = (t) => {
      if (!o.allowTarget) return { ok: true };
      try {
        const r = o.allowTarget(t);
        return r?.ok === true ? r : { ok: false, reason: safeText(r?.reason ?? 'preset_app', 40) };
      } catch {
        return { ok: false, reason: 'preset_app' };
      }
    };
    let target = { ...o.target, route: 'desktop' };
    let hy = null;
    /** The window list the brain last saw: focus_window's `w` is resolved in it (review #20). */
    let seen = [];
    let lastShot = null;
    let closed = false;

    const readHy = async () => {
      const [clients, monitors, workspaces] = await Promise.all([deps.hypr('clients'), deps.hypr('monitors'), deps.hypr('workspaces')]);
      try {
        demoPids = deps.demoPids?.(clients) ?? [];
      } catch {
        demoPids = [];
      }
      hy = { clients, monitors, workspaces };
      return hy;
    };
    const refresh = async () => {
      const r = refreshTarget(target, await readHy(), ctx());
      if (!r.ok) throw new HandsError(endCode(r.reason), safeText(r.reason, 40), { reason: r.reason });
      const pa = allowed({ ...r.target, route: 'desktop' });
      if (!pa.ok) throw new HandsError('NOT_IN_MODE', pa.reason, { reason: pa.reason });
      target = { ...r.target, route: 'desktop' };
      return target;
    };

    // Overlay input rects in the overlay's own px: checkPoint places them at the overlay layer's
    // position, i.e. on the monitor the overlay is on, whichever is focused (review #17).
    const overlayLayout = () => o.overlayRects?.() ?? [];
    const voiceNow = () => o.voiceAreas?.() ?? null;

    const input = await deps.createInput({
      profile: access.profile,
      isBlocked: () => closed || o.cardOpen?.() === true,
      checkPoint: async (pt) => {
        const [clients, layers] = await Promise.all([deps.hypr('clients'), deps.hypr('layers')]);
        const r = accessCheckPoint(pt, { target, clients, layers, overlayRects: overlayLayout(), voiceAreas: voiceNow() });
        return r;
      },
      layout: async () => (await deps.hypr('monitors')),
    });
    const atspi = access.profile === 'desktop' ? deps.atspi?.() ?? null : null;

    // §3.3: the person took the mouse → pause. Compared with where Hands last left the pointer.
    let ref = null;
    let refAt = -1;
    const poll = o.onPersonMoved ? timers.setInterval(async () => {
      if (closed || input.injecting?.() || inInjectGuard(input, clock.now(), INJECT_GUARD_MS)) return;
      const last = input.lastInjectAt?.() ?? 0;
      if (last !== refAt) {
        ref = input.expectedCursor?.() ?? null;
        refAt = last;
      }
      if (!ref) return;
      let pos;
      try {
        pos = await deps.hypr('cursorpos');
      } catch {
        return;
      }
      if (!isObj(pos) || closed) return;
      if (Math.hypot(pos.x - ref.x, pos.y - ref.y) > CURSOR_MOVE_PX) {
        ref = { x: pos.x, y: pos.y };
        o.onPersonMoved();
      }
    }, CURSOR_POLL_MS) : null;
    poll?.unref?.();

    const hideOverlay = async () => {
      o.setShot?.(true);
      await sleep(HIDE_WAIT_MS);
      return () => o.setShot?.(false);
    };

    const pointOf = (snap, x, y) => {
      const shot = snap?.shot ?? lastShot;
      if (!shot) throw new HandsError('INVALID_REQUEST', 'no screenshot to aim at: call look first');
      if (x < 0 || y < 0 || x >= shot.w || y >= shot.h) throw new HandsError('INVALID_REQUEST', 'that point is off the screenshot');
      const p = toSpace(shot, { x, y });
      return { x: Math.round(p.x), y: Math.round(p.y) };
    };
    const nodeOf = (snap, i) => snap?._index?.get?.(i)?.node ?? null;
    const centre = (r) => ({ x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2) });

    const me = {
      route: 'desktop',
      get target() { return target; },
      get workspace() { return target.workspace; },
      get windowAddress() { return target.address; },
      windowsAvailable: access.mode !== 'browser',
      input,

      /**
       * @param {{look?:boolean, imagesOk?:boolean|{ok:boolean,reason?:string}, maxEdge?:number, som?:boolean}} [opts]
       */
      async observe({ look = false, imagesOk = false, maxEdge, som = true } = {}) {
        await refresh();
        const a = acc();
        // An ERP window outside the Hands browser: its text and pixels never go to a brain from here
        // (the ERP is read only on the CDP route under the Odoo rules; input on it is refused anyway).
        // By title, or a Chrome --app window on an ERP host (review #5, #13).
        const erp = isErp(target);
        let tree = null;
        if (atspi && !erp) {
          try {
            tree = await atspi.snapshot({ pid: target.pid, title: target.title, rect: target.rect });
          } catch {
            tree = null;
          }
        }
        const nodes = tree?.ok !== false && Array.isArray(tree?.nodes) ? tree.nodes : [];
        const pick = routes.choose(target, { atspi: tree, lookRequested: look, imagesOk });
        const wide = { appLabel: target.label, windows: [] };
        const all = listTargets(hy, ctx()).filter((t) => allowed(t).ok);
        seen = all;
        // review #6: ERP windows are not listed, and a window's title is shown only once its app is
        // allowed (titles carry mail subjects, record names …).
        if (me.windowsAvailable) {
          wide.windows = all.filter((t) => t.address === target.address || !isErp(t))
            .map((t) => ({ ...t, title: granted(t) ? t.title : '', current: t.address === target.address }));
        }
        const hint = deps.hints?.(target);
        if (hint?.label) wide.appLabel = hint.label;
        let shot = null;
        const ok = imagesOk === true || imagesOk?.ok === true;
        if (erp) {
          wide.imageNote = 'an ERP window: use the ERP in the Hands browser';
        } else if (pick.withImage && ok) {
          const pw = passwordBoxes(nodes);
          // review #5: grim captures the screen, so whatever floats over the window is blacked out.
          let covers = null;
          try {
            covers = coverRects(target, { clients: hy?.clients, monitors: hy?.monitors, layers: await deps.hypr('layers'), voiceAreas: voiceNow() });
          } catch {
            covers = null;
          }
          if (!covers) {
            wide.imageNote = 'screenshot refused: layers';
          } else {
            // 2026-12-28: the window's own buffer by its toplevel handle (Hyprland stableId), so a
            // full-screen shell layer (the Voice orb) does not black it out; covers are for the
            // fallback capture from the screen.
            const sid = (hy?.clients ?? []).find((c) => c?.address === target.address)?.stableId;
            const toplevel = typeof sid === 'string' && /^[0-9a-f]{1,16}$/i.test(sid) ? sid : null;
            try {
              shot = await capture({ ...target, toplevel }, {
                maxEdge,
                marks: som ? (g) => marksFromAtspi(nodes, g) : null,
                redact: pw.rects,
                covers,
                refuse: {
                  erpTitles: a.erpTitles, denyTitles: a.denyTitles,
                  denyClasses: [...new Set([...FLOOR_DENY_CLASSES, ...a.denyClasses])],
                  password: tree?.passwordVisible === true || pw.withText,
                },
                execFile: deps.execFile,
                hideOverlay,
              });
            } catch (e) {
              if (e?.code !== 'IMAGE_REFUSED') throw e;
              wide.imageNote = `screenshot refused: ${safeText(e.reason, 20)}`;
            }
          }
        } else if (!ok && routes.choose(target, { atspi: tree, lookRequested: look, imagesOk: true }).withImage) {
          wide.imageNote = `screenshot not allowed: ${safeText(imagesOk?.reason ?? 'images off', 20)}`;
        }
        if (shot) {
          lastShot = shot;
          wide.image = { mime: shot.mime, data: shot.data, w: shot.w, h: shot.h };
          wide.marksText = renderMarks(shot.marks ?? []);
        } else {
          // Without a fresh image, marks are listed in window px (the brain clicks them by number).
          wide.marksText = nodes.length ? renderMarks(marksFromAtspi(nodes, { rect: target.rect, scale: 1 })) : '';
        }
        if (pick.blind) wide.imageNote = wide.imageNote ?? 'no structure and no screenshot';
        const { elements, index } = nodeRows(nodes);
        const focused = nodes.find((n) => (n.states ?? []).includes('focused')) ?? null;
        const snap = {
          route: 'desktop', url: '', origin: target.appId, title: target.title, cls: target.cls,
          elements, viewport: { w: target.rect.w, h: target.rect.h },
          focusedPassword: nodes.some((n) => n.password && (n.states ?? []).includes('focused')),
          focusedLabel: focused?.name ?? null,
          // A bare Enter is a new line only in a known multi-line editable text (effects.mjs, review #3)
          focusedKnown: !!focused,
          focusedMultiLine: !!focused && (focused.states ?? []).includes('multi line') && (focused.states ?? []).includes('editable'),
        };
        Object.defineProperty(snap, '_index', { value: index, enumerable: false });
        // never enumerable: a snapshot that is logged or serialised never carries the pixels
        Object.defineProperty(snap, 'wide', { value: wide, enumerable: false });
        Object.defineProperty(snap, 'shot', { value: shot, enumerable: false });
        return snap;
      },

      riskInfo: () => ({ appRules: null, cdpPort: null, backUrl: null, erpHosts: erpHosts() }),

      /** The press label (WAVE1 §4.3): AT-SPI at the point, else the crop check. */
      async labelAt(action, snap, { verifyClicks = true, ask = null } = {}) {
        if (action.kind === 'click') {
          const n = nodeOf(snap, action.i);
          return n ? { label: { source: 'atspi', text: safeText(n.name, 80) } } : null;
        }
        // The point is in the image the brain aimed at: this snapshot's, else the last one (a fresh
        // observe after Allow may carry none; AT-SPI answers live, review #14).
        const shot = snap?.shot ?? lastShot;
        if (!shot) return null;
        if (action.kind === 'drag') {
          // review #3: where a drag ends is read too (AT-SPI only; no crop check for drawing)
          if (!atspi) return null;
          try {
            const n = await atspi.elementAt({ pid: target.pid, title: target.title, rect: target.rect }, toSpace(shot, { x: action.to[0], y: action.to[1] }));
            return n?.name ? { label: { source: 'atspi', text: safeText(n.name, 80) } } : null;
          } catch {
            return null;
          }
        }
        if (action.kind !== 'click_at') return null;
        const p = toSpace(shot, { x: action.x, y: action.y });
        if (atspi) {
          try {
            const n = await atspi.elementAt({ pid: target.pid, title: target.title, rect: target.rect }, p);
            if (n?.name) return { label: { source: 'atspi', text: safeText(n.name, 80) } };
          } catch { /* fall through to the crop check */ }
        }
        if (!verifyClicks || typeof ask !== 'function') return null;
        const c = cropAround(shot, shot.img, { x: action.x, y: action.y });
        if (!c) return null;
        const r = await crop({ crop: c, ask });
        return r?.label ? { label: { source: 'crop', text: r.label } } : { unverified: true };
      },

      /** Where the Drop goes for a step: monitor-local logical px and the monitor name (§3.3). */
      screenPoint(action, snap) {
        let p = null;
        try {
          if (action.kind === 'click_at' || action.kind === 'scroll_at') p = pointOf(snap, action.x, action.y);
          else if (action.kind === 'drag') p = pointOf(snap, action.from[0], action.from[1]);
          else if (action.kind === 'click') {
            const n = nodeOf(snap, action.i);
            if (n?.rect) p = centre(n.rect);
          }
        } catch {
          return null;
        }
        if (!p) return null;
        const local = toMonitorLocal(p, monitorRects(hy?.monitors ?? []));
        return local ? { x: Math.round(local.x), y: Math.round(local.y), monitor: safeText(local.monitor ?? '', 40) } : null;
      },

      /** Window `w` of the list the brain last saw (review #20), not of a newer one. */
      windowAt(w) {
        return seen.find((t) => t.w === w) ?? null;
      },

      async act(action, { snapshot: snap }) {
        if (o.cardOpen?.()) throw new HandsError('NOT_ALLOWED', 'a card is open');
        await refresh();
        switch (action.kind) {
          case 'click': {
            const n = nodeOf(snap, action.i);
            if (!n) return { ok: false, error: 'no such control' };
            const act0 = (n.actions ?? [])[0];
            if (atspi && act0 && NODE_ACTIONS.has(String(act0).toLowerCase())) {
              await atspi.doAction(n, 0);
              return { ok: true };
            }
            if (!n.rect) return { ok: false, error: 'that control has no position' };
            await input.clickAt(centre(n.rect), { button: 'left', count: 1 });
            return { ok: true };
          }
          case 'click_at':
            await input.clickAt(pointOf(snap, action.x, action.y), { button: action.button ?? 'left', count: action.double ? 2 : 1 });
            return { ok: true };
          case 'drag': {
            const pts = [action.from, ...(action.via ?? []), action.to].map((q) => pointOf(snap, q[0], q[1]));
            await input.drag(pts);
            return { ok: true };
          }
          case 'scroll_at': {
            const steps = (action.amount ?? 3) * WHEEL_PER_AMOUNT;
            const d = { up: [0, -steps], down: [0, steps], left: [-steps, 0], right: [steps, 0] }[action.dir];
            await input.scrollAt(pointOf(snap, action.x, action.y), { dx: d[0], dy: d[1] });
            return { ok: true };
          }
          case 'press':
            await input.key(action.combo, { window: target.address });
            return { ok: true };
          case 'type_text': {
            if (snap?.focusedPassword) throw new HandsError('NOT_ALLOWED', 'password field');
            // wave 3 §1.4: line breaks only into a field AT-SPI marks multi-line (Shift+Enter between lines)
            const multiline = /\n/.test(action.text);
            if (multiline && snap?.focusedMultiLine !== true) return { ok: false, error: 'That field takes one line.' };
            await input.type(action.text, { window: target.address, multiline });
            return { ok: true, note: `typed ${Array.from(action.text).length} characters` };
          }
          case 'focus_window': {
            const t = me.windowAt(action.w);
            if (!t) return { ok: false, error: 'no such window' };
            // the window the person allowed, by address, checked again in the mode right now
            const r = refreshTarget(t, hy, ctx());
            if (!r.ok || !allowed({ ...r.target, route: 'desktop' }).ok) return { ok: false, error: 'that window is gone or no longer allowed' };
            target = { ...r.target, route: 'desktop' };
            lastShot = null;
            return { ok: true, note: `now working in ${safeText(t.label, 40)}` };
          }
          default:
            throw new HandsError('NOT_ALLOWED', 'not a desktop input');
        }
      },

      /** WAVE1 §3.3: an overlay answer or press while injecting, or just after, is not a finger. */
      inputGuard(now = clock.now()) {
        return input.injecting?.() === true || inInjectGuard(input, now, INJECT_GUARD_MS);
      },

      /** Before every act: the pinned window is still there, visible and in the mode. */
      async checkGate() {
        try {
          await refresh();
          return { ok: true };
        } catch (e) {
          return { ok: false, reason: safeText(e?.reason ?? e?.message ?? 'gone', 40), code: e?.code };
        }
      },

      async close() {
        closed = true;
        if (poll) timers.clearInterval(poll);
        try {
          await input.close?.();
        } catch { /* best effort */ }
        try {
          atspi?.forget?.();
        } catch { /* best effort */ }
      },
    };
    return me;
  };
}

/** For tests and the CDP route: image px of a Shot back from its space (re-export). */
export { fromSpace };
/** For prompt tests. */
export const SHOT_HIDE = SHOT_HIDE_MS;
