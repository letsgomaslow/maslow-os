// Hyprland window <-> CDP target mapping and target choice
// (DESIGN.md §2 Lane 1, §8.1; design/chrome.md §3.2, §3.3).
//
// Hyprland is read through its request socket with `j/<cmd>` (what hyprctl
// does), resolved at call time by paths.hyprSocket(), so a stale
// HYPRLAND_INSTANCE_SIGNATURE cannot point us at a dead instance.

import { createConnection } from 'node:net';
import * as paths from '../paths.mjs';

/** Workspaces kiosk-presenter uses (kiosk/bin/kiosk-presenter: WS_BROWSER, WS_WEB). */
export const SLOT_WORKSPACES = Object.freeze({ browser: 4, web0: 5, web1: 7, web2: 8 });
/** Workspaces Hands never acts on: the kiosk app (1) and Voice only (6). */
export const REFUSED_WORKSPACES = Object.freeze([1, 6]);
export const PAYLOAD_CLASS = 'kiosk-payload';
export const DEMO_BROWSER_CLASS = 'kiosk-demo';

// `cursorpos` and `layers` (wave 1 §1.3): the mouse-move pause and checkPoint's layer test.
const HYPR_READ_CMDS = new Set(['clients', 'activeworkspace', 'activewindow', 'monitors', 'workspaces', 'cursorpos', 'layers']);
const HYPR_TIMEOUT_MS = 2000;
const HYPR_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One read-only Hyprland query as JSON (`clients`, `activeworkspace`,
 * `activewindow`, `monitors`, `workspaces`, `cursorpos`, `layers`). Anything
 * else is refused, so this can never dispatch.
 * @param {string} cmd
 * @param {{connect?: typeof createConnection, socketPath?: string|null, env?: NodeJS.ProcessEnv}} [deps]
 * @returns {Promise<any>}
 */
export function hypr(cmd, deps = {}) {
  if (!HYPR_READ_CMDS.has(cmd)) return Promise.reject(new Error(`hypr: ${cmd} not allowed`));
  const connect = deps.connect ?? createConnection;
  const path = deps.socketPath !== undefined ? deps.socketPath : paths.hyprSocket({ env: deps.env ?? process.env });
  if (!path) return Promise.reject(new Error('hypr: no Hyprland socket'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const s = connect(path);
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('hypr: timeout')), HYPR_TIMEOUT_MS);
    s.on('connect', () => s.write(`j/${cmd}`));
    s.on('data', (c) => {
      size += c.length;
      if (size > HYPR_MAX_BYTES) return finish(new Error('hypr: reply too large'));
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    });
    s.on('end', () => {
      try {
        finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        finish(new Error('hypr: bad reply'));
      }
    });
    s.on('error', () => finish(new Error('hypr: socket error')));
  });
}

/**
 * Chrome's Wayland app-id for an `--app=<url>` window:
 * `chrome-<host>_<path with / -> _>-Default`, query and fragment dropped.
 * `https://excalidraw.com/` -> `chrome-excalidraw.com__-Default`.
 * @param {string} url
 * @returns {string|null}
 */
export function appClass(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  return `chrome-${u.host}_${u.pathname.replaceAll('/', '_')}-Default`;
}

/** Slot name for a workspace id, or null. */
export function slotOfWorkspace(ws) {
  for (const [slot, id] of Object.entries(SLOT_WORKSPACES)) if (id === ws) return slot;
  return null;
}

/**
 * @typedef {{address:string, workspace:number, slot:string|null, class:string, title:string,
 *            at:[number,number], size:[number,number], targetId:string|null, url:string|null,
 *            ambiguous?:boolean}} MappedWindow
 */

/**
 * Match demo Chrome's Hyprland windows to CDP page targets by title.
 * App windows: Hyprland title == target title. Browser windows (class
 * kiosk-demo): Hyprland title == `<tab title> - Google Chrome`. Windows of
 * kiosk-payload or on workspace 1 are dropped whatever their pid. A tie (two
 * targets with the same title) is left unmapped with `ambiguous:true`, unless
 * `resolveTie` is given and names one.
 *
 * @param {{send: (method: string, params?: object) => Promise<any>}} client browser-level CdpClient
 * @param {{demoPid: number, hypr?: typeof hypr,
 *          resolveTie?: (win: object, candidates: object[]) => Promise<string|null>}} deps
 * @returns {Promise<{demoPid:number, windows: MappedWindow[]}>}
 */
export async function mapWindows(client, { demoPid, hypr: hyprFn = hypr, resolveTie } = {}) {
  const [clients, { targetInfos = [] }] = await Promise.all([hyprFn('clients'), client.send('Target.getTargets')]);
  const pages = targetInfos.filter((t) => t.type === 'page');
  const used = new Set();
  const windows = [];
  for (const c of Array.isArray(clients) ? clients : []) {
    const ws = c?.workspace?.id;
    if (c?.pid !== demoPid || c.class === PAYLOAD_CLASS || ws === 1) continue;
    const browserWin = c.class === DEMO_BROWSER_CLASS;
    const title = String(c.title ?? '');
    const candidates = pages.filter((t) => !used.has(t.targetId) && (browserWin ? `${t.title} - Google Chrome` === title : t.title === title));
    let target = candidates.length === 1 ? candidates[0] : null;
    let ambiguous = candidates.length > 1;
    if (ambiguous && resolveTie) {
      const id = await resolveTie(c, candidates);
      target = candidates.find((t) => t.targetId === id) ?? null;
      ambiguous = !target;
    }
    if (target) used.add(target.targetId);
    const win = {
      address: String(c.address ?? ''),
      workspace: ws,
      slot: slotOfWorkspace(ws),
      class: String(c.class ?? ''),
      title,
      at: [Number(c.at?.[0] ?? 0), Number(c.at?.[1] ?? 0)],
      size: [Number(c.size?.[0] ?? 0), Number(c.size?.[1] ?? 0)],
      targetId: target?.targetId ?? null,
      url: target?.url ?? null,
    };
    if (ambiguous) win.ambiguous = true;
    windows.push(win);
  }
  return { demoPid, windows };
}

/**
 * Tie breaker (design/chrome.md §3.2): set each candidate's document.title to a
 * nonce for a moment, see which Hyprland window shows it, restore the title.
 * It writes to the page title for one frame, so the read-only probe never uses it.
 * This is the one main-world write besides the pointer watcher and
 * callKwInPage (DESIGN.md §0 exception, to be noted by the lead).
 * @param {{attach: (targetId: string) => Promise<{send: Function, detach: Function}>}} client
 * @param {{hypr?: typeof hypr, nonce?: () => string, sleep?: (ms: number) => Promise<void>}} [deps]
 * @returns {(win: object, candidates: object[]) => Promise<string|null>}
 */
export function titleNonceResolver(client, { hypr: hyprFn = hypr, nonce, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const mk = nonce ?? (() => 'hands-' + Math.random().toString(16).slice(2, 8));
  return async (win, candidates) => {
    for (const t of candidates) {
      const tag = mk();
      const session = await client.attach(t.targetId);
      try {
        const set = `(() => { const o = document.title; document.title = ${JSON.stringify(tag)}; return o; })()`;
        const { result } = await session.send('Runtime.evaluate', { expression: set, returnByValue: true });
        const old = typeof result?.value === 'string' ? result.value : '';
        let hit = false;
        try {
          for (let i = 0; i < 3 && !hit; i++) {
            await sleep(100);
            const cs = await hyprFn('clients');
            hit = cs.some((c) => c.address === win.address && String(c.title).includes(tag));
          }
        } finally {
          // Restored even when hyprctl fails, so the nonce never stays as the page title.
          await session.send('Runtime.evaluate', { expression: `document.title = ${JSON.stringify(old)}`, returnByValue: true }).catch(() => {});
        }
        if (hit) return t.targetId;
      } finally {
        await session.detach().catch(() => {});
      }
    }
    return null;
  };
}

/**
 * Choose the one window a run may act on. Refuses workspaces 1 and 6, any
 * workspace that is not a demo slot (4, 5, 7, 8), and kiosk-payload. Default workspace: `activeWorkspace`. With
 * `requireVisible`, a workspace that is not the active one is refused
 * (Chrome throttles hidden pages; Hands never acts on them).
 * @param {{windows: MappedWindow[]}} map
 * @param {{workspace?: number, slot?: string, activeWorkspace?: number, requireVisible?: boolean}} [opts]
 * @returns {{ok: true, window: MappedWindow} | {ok: false, code: 'NOT_A_DEMO_WINDOW'|'NO_TARGET', reason: string}}
 */
export function pickTarget(map, { workspace, slot, activeWorkspace, requireVisible = true } = {}) {
  let ws = workspace;
  if (ws === undefined && slot !== undefined) {
    if (!(slot in SLOT_WORKSPACES)) return { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'unknown_slot' };
    ws = SLOT_WORKSPACES[slot];
  }
  ws ??= activeWorkspace;
  if (!Number.isInteger(ws)) return { ok: false, code: 'NO_TARGET', reason: 'no_workspace' };
  if (REFUSED_WORKSPACES.includes(ws)) return { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: `workspace_${ws}` };
  // decisions.md Q3: demo windows live on the slot workspaces (4, 5, 7, 8) only.
  if (!Object.values(SLOT_WORKSPACES).includes(ws)) return { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'not_a_slot' };
  if (requireVisible && activeWorkspace !== ws) return { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'not_visible' };
  const here = (map?.windows ?? []).filter((w) => w.workspace === ws && w.class !== PAYLOAD_CLASS);
  if (!here.length) return { ok: false, code: 'NOT_A_DEMO_WINDOW', reason: 'no_demo_window' };
  const mapped = here.filter((w) => w.targetId && !w.ambiguous);
  if (here.length > 1 || mapped.length !== 1) {
    return { ok: false, code: 'NO_TARGET', reason: here.some((w) => w.ambiguous) ? 'ambiguous' : here.length > 1 ? 'several_windows' : 'unmapped' };
  }
  return { ok: true, window: mapped[0] };
}
