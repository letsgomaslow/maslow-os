// AT-SPI client: the structure route for native apps (WAVE1-FULL-PRODUCT.md
// §2.1, §2.3, §3.1; Lane C).
//
// Talks JSON lines to the long-lived sidecar `bin/hands-atspi` (python3 -I,
// gi Atspi). Started lazily on the first call (the integrator only calls it on
// the desktop profile) and restarted after a crash or a timeout.
//
// AT-SPI on Wayland has WINDOW coordinates only. They become layout px with
// the Hyprland rect: layout = window + rect.xy − inset, where the inset is
// the client-side decoration (shadow) around the window geometry, fitted
// from the frame size AT-SPI reports against Hyprland's size (symmetric;
// verify on a laptop with a GTK4 app).

import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SIDECAR_PATH = fileURLToPath(new URL('../../bin/hands-atspi', import.meta.url));
export const REQUEST_TIMEOUT_MS = 4000;
export const MAX_REPLY_CHARS = 4 * 1024 * 1024;
export const MAX_NODES = 300;

const fail = (code, msg) => Object.assign(new Error(msg), { code });

/**
 * The CSD inset (frame − Hyprland size) / 2 on each axis, never negative.
 * @param {{w:number,h:number}|null} frame  AT-SPI window extents
 * @param {{w:number,h:number}} rect        Hyprland window size
 */
export function fitInset(frame, rect) {
  if (!frame || !rect || !(frame.w > 0) || !(frame.h > 0)) return { x: 0, y: 0 };
  return { x: Math.max(0, Math.round((frame.w - rect.w) / 2)), y: Math.max(0, Math.round((frame.h - rect.h) / 2)) };
}

/** A window-coordinate rect in layout px. */
export function toLayout(r, rect, inset) {
  return { x: r.x + rect.x - inset.x, y: r.y + rect.y - inset.y, w: r.w, h: r.h };
}

function intersects(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function checkWin(win) {
  const pid = win?.pid;
  const r = win?.rect;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw fail('INVALID_REQUEST', 'atspi: bad pid');
  if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite) || r.w <= 0 || r.h <= 0) throw fail('INVALID_REQUEST', 'atspi: bad rect');
  return { pid, title: typeof win.title === 'string' ? win.title.slice(0, 512) : '', rect: r };
}

/** Sidecar node -> client node in layout px. */
function mapNode(n, rect, inset) {
  if (!n || !n.rect) return null;
  const out = {
    role: String(n.role ?? ''),
    name: String(n.name ?? ''),
    states: Array.isArray(n.states) ? n.states.map(String) : [],
    rect: toLayout(n.rect, rect, inset),
    actions: Array.isArray(n.actions) ? n.actions.map(String) : [],
    ref: String(n.ref ?? ''),
  };
  if (Number.isInteger(n.n)) out.n = n.n;
  if (n.role === 'password text') out.password = true;
  return out;
}

/**
 * @param {{spawn?: typeof nodeSpawn, python?: string, script?: string, env?: NodeJS.ProcessEnv,
 *          timeoutMs?: number}} [o]
 */
export function createAtspi(o = {}) {
  const spawn = o.spawn ?? nodeSpawn;
  const python = o.python ?? '/usr/bin/python3';
  const script = o.script ?? SIDECAR_PATH;
  const env = o.env ?? process.env;
  const timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let child = null;
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  /** inset per `${pid}\n${title}`, from the last snapshot */
  const insets = new Map();

  function childEnv() {
    const out = {};
    for (const k of ['PATH', 'HOME', 'LANG', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY']) {
      if (env[k]) out[k] = env[k];
    }
    return out;
  }

  function stop(err) {
    const c = child;
    child = null;
    buf = '';
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
    if (c) {
      try { c.kill('SIGKILL'); } catch { /* gone */ }
    }
  }

  function start() {
    const c = spawn(python, ['-I', script], { stdio: ['pipe', 'pipe', 'ignore'], env: childEnv(), shell: false });
    child = c;
    c.on('error', () => { if (child === c) stop(fail('INTERNAL', 'atspi: sidecar could not start')); });
    c.on('exit', () => { if (child === c) stop(fail('INTERNAL', 'atspi: sidecar exited')); });
    c.stdin.on('error', () => {});
    c.stdout.setEncoding?.('utf8');
    c.stdout.on('data', (chunk) => {
      if (child !== c) return;
      buf += String(chunk);
      if (buf.length > MAX_REPLY_CHARS) return stop(fail('INTERNAL', 'atspi: reply too large'));
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === null && msg.ok === false) {
          // startup failure (no gi / no Atspi): fail everything waiting
          return stop(fail('INTERNAL', `atspi: ${String(msg.error ?? 'unavailable').slice(0, 160)}`));
        }
        const p = pending.get(msg?.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(fail('NO_TARGET', `atspi: ${String(msg.error ?? 'failed').slice(0, 160)}`));
      }
    });
    return c;
  }

  function call(op, args) {
    if (!child) start();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(fail('INTERNAL', 'atspi: timeout'));
        // A hung sidecar (a hung app on the bus) is restarted on the next call.
        stop(fail('INTERNAL', 'atspi: restarted after a timeout'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
      } catch {
        stop(fail('INTERNAL', 'atspi: sidecar not writable'));
      }
    });
  }

  const key = (w) => `${w.pid}\n${w.title}`;

  async function insetFor(w) {
    const k = key(w);
    if (insets.has(k)) return insets.get(k);
    const r = await call('frame', { pid: w.pid, title: w.title });
    const inset = fitInset(r.frame, w.rect);
    insets.set(k, inset);
    return inset;
  }

  return {
    /** Is the sidecar up? (starts it) */
    ping: () => call('ping', {}).then((r) => r.version),

    /**
     * The window's accessible nodes in layout px, numbered from 1, clipped to
     * the Hyprland rect. Never throws for a missing app: returns {ok:false}.
     * @param {{pid:number, title:string, rect:{x:number,y:number,w:number,h:number}}} win
     */
    async snapshot(win, { max = MAX_NODES } = {}) {
      let w;
      try {
        w = checkWin(win);
        const r = await call('snapshot', { pid: w.pid, title: w.title, max: Math.min(max, MAX_NODES) });
        const inset = fitInset(r.frame, w.rect);
        insets.set(key(w), inset);
        const nodes = [];
        let focused = null;
        for (const n of Array.isArray(r.nodes) ? r.nodes : []) {
          const m = mapNode(n, w.rect, inset);
          if (!m || !intersects(m.rect, w.rect)) continue;
          m.n = nodes.length + 1;
          if (n.n === r.focused) focused = m.n;
          nodes.push(m);
        }
        const passwordRects = (Array.isArray(r.passwordRects) ? r.passwordRects : []).map((pr) => toLayout(pr, w.rect, inset));
        return { ok: true, nodes, focused, passwordVisible: r.passwordVisible === true, passwordRects, truncated: r.truncated === true };
      } catch (e) {
        return { ok: false, nodes: [], focused: null, passwordVisible: false, passwordRects: [], error: e.message };
      }
    },

    /**
     * The deepest showing node at a layout point, or null.
     * @param {{pid:number, title:string, rect:object}} win
     * @param {{x:number, y:number}} pt layout px
     */
    async elementAt(win, pt) {
      const w = checkWin(win);
      if (!Number.isFinite(pt?.x) || !Number.isFinite(pt?.y)) throw fail('INVALID_REQUEST', 'atspi: bad point');
      const inset = await insetFor(w);
      const r = await call('at', { pid: w.pid, title: w.title, x: Math.round(pt.x - w.rect.x + inset.x), y: Math.round(pt.y - w.rect.y + inset.y) });
      return r.node ? mapNode(r.node, w.rect, inset) : null;
    },

    /**
     * Run action `index` (default 0) on a node from snapshot()/elementAt().
     * The sidecar re-resolves the node and refuses if its role or name
     * changed, or if the action is not click/press/activate/toggle/jump/select.
     * @param {{ref:string, role?:string, name?:string}|string} node
     */
    async doAction(node, index = 0) {
      const ref = typeof node === 'string' ? node : node?.ref;
      if (typeof ref !== 'string' || !/^\d+:\d+:[\d.]*$/.test(ref)) throw fail('INVALID_REQUEST', 'atspi: bad node ref');
      if (!Number.isInteger(index) || index < 0 || index > 7) throw fail('INVALID_REQUEST', 'atspi: bad action index');
      const expect = typeof node === 'object' ? { role: node.role ?? null, name: node.name ?? null } : null;
      const r = await call('action', { ref, index, expect });
      return { action: r.action, done: r.done === true };
    },

    /** Forget cached insets (after a window resize). */
    forget: () => insets.clear(),

    close() {
      stop(fail('INTERNAL', 'atspi: closed'));
    },
  };
}
