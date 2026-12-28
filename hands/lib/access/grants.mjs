// App grants: the first use of an app needs a real tap or click on Allow (design/WAVE1-FULL-PRODUCT.md §4.1).
//
// An app is `cls:<hyprland class>` (native window) or `web:<origin>` (Chrome page). A grant holds
// for one scope; the engine builds the scope key with grantScope() (per_session: the staff session
// and, on a kiosk, the mode; every_run: the run id), so a new session, a mode change or a new run
// simply finds no grant. Grants live in memory, so an engine restart forgets them all. The file
// `$XDG_RUNTIME_DIR/maslow-hands/grants.json` (0600) mirrors the current list for Hub; it is never read back.

import * as nodeFs from 'node:fs';
import { join, dirname } from 'node:path';
import * as paths from '../paths.mjs';
import { safeText } from '../log.mjs';

export const GRANTS_FILE = 'grants.json';
export const MAX_GRANTS = 64;
const APP_ID_RE = /^(cls|web):[^\u0000-\u001f\u007f]{1,200}$/;
const NAME_MAX = 40;
const TITLE_MAX = 60;

/** Fixed card detail (§4.1); never page, window or model text. */
export const GRANT_DETAIL = 'It may look at this window and draw and type in it. It still asks before it sends, shares, deletes, pays or publishes.';

function originOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The app a target belongs to. A CDP target is its page origin (`opts.origin`, the live origin
 * when the engine knows it, else the target's own `web:` appId); everything else is its class.
 * @param {{route?:string, cls?:string, appId?:string}} target
 * @param {{origin?: string}} [opts]
 * @returns {string} `cls:…` or `web:…`; `cls:` alone when nothing is known (never granted)
 */
export function appIdOf(target, { origin } = {}) {
  if (target?.route === 'cdp') {
    const o = originOf(origin ?? '') ?? (String(target.appId ?? '').startsWith('web:') ? originOf(target.appId.slice(4)) : null);
    if (o) return `web:${o}`;
  }
  return `cls:${String(target?.cls ?? '').slice(0, 200)}`;
}

/** True for a well-formed app id. */
export function isAppId(id) {
  return typeof id === 'string' && APP_ID_RE.test(id);
}

/**
 * Scope key for createGrants (§4.1). `per_session`: grants last for the staff session (or the
 * visitor session when there is no staff session), and on a kiosk until the mode changes.
 * `every_run`: only for one run.
 * @param {{appGrant?:string, profile?:string, mode?:string, session?:string|null, run?:string|null}} o
 */
export function grantScope({ appGrant = 'per_session', profile = 'kiosk', mode = '', session = null, run = null } = {}) {
  if (appGrant === 'every_run') return `run:${run ?? 'none'}`;
  const base = `session:${session ?? 'visitor'}`;
  return profile === 'kiosk' ? `${base}|mode:${mode}` : base;
}

/**
 * @param {{env?: NodeJS.ProcessEnv, fs?: typeof nodeFs, clock?: () => number,
 *          scope: string|(() => string)}} deps scope key, or a getter read on every call
 */
export function createGrants({ env = process.env, fs = nodeFs, clock = Date.now, scope } = {}) {
  const path = join(paths.runtimeDir(env), GRANTS_FILE);
  const scopeNow = () => String((typeof scope === 'function' ? scope() : scope) ?? '');
  /** appId -> {scope, at, by} */
  const map = new Map();

  const current = () => {
    const s = scopeNow();
    for (const [id, g] of map) if (g.scope !== s) map.delete(id);
    return s;
  };

  function mirror() {
    try {
      fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ apps: list() }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, path);
    } catch {
      // Hub's view only; the in-memory map is what counts
    }
  }

  function has(appId) {
    if (!isAppId(appId) || appId === 'cls:') return false;
    const s = current();
    return map.get(appId)?.scope === s;
  }

  /**
   * Record a grant. Only a real touch or click on the overlay's Allow counts (`by:"touch"`);
   * the engine has already checked the inject guard and the card's nonce.
   */
  function grant(appId, { by } = {}) {
    if (by !== 'touch') return { ok: false, error: 'touch_only' };
    if (!isAppId(appId) || /^(cls|web):$/.test(appId)) return { ok: false, error: 'bad_app' };
    const s = current();
    if (!map.has(appId) && map.size >= MAX_GRANTS) return { ok: false, error: 'too_many' };
    map.set(appId, { scope: s, at: new Date(clock()).toISOString(), by });
    mirror();
    return { ok: true };
  }

  function forget(appId) {
    if (appId === 'all') map.clear();
    else map.delete(appId);
    mirror();
    return { ok: true };
  }

  /** Current-scope grants for Hub: `[{appId, at, by}]`, oldest first. */
  function list() {
    current();
    return [...map].map(([appId, g]) => ({ appId, at: g.at, by: g.by }));
  }

  mirror(); // a restart starts with an empty list on disk too
  return { has, grant, forget, list, path };
}

/** Page or window text never brings its own quote marks into a card. */
const unquote = (t) => String(t).replace(/["“”‘’'«»„‚`]/g, '').replace(/\s+/g, ' ').trim();

/** Display name of an app: the configured label, else the origin's host, else the class. */
export function appName(target, label) {
  const fromLabel = unquote(safeText(label ?? '', NAME_MAX));
  if (fromLabel) return fromLabel;
  const id = appIdOf(target);
  if (id.startsWith('web:')) {
    try {
      return safeText(new URL(id.slice(4)).host, NAME_MAX);
    } catch {
      // fall through
    }
  }
  return unquote(safeText(friendlyClass(id.slice(4)), NAME_MAX)) || 'this app';
}

/**
 * A window class as a person reads it: a reverse-DNS app id (three or more plain parts, as desktop
 * entries name them: `com.anthropic.Claude`, `org.gnome.TextEditor`) shows its last part; any other
 * class is kept (`firefox`, a Chrome app's `chrome-…__-Default`).
 */
function friendlyClass(cls) {
  return /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(cls) ? cls.slice(cls.lastIndexOf('.') + 1) : cls;
}

/**
 * The app-grant card (§4.1): "Let Hands use Canva?" with the fixed detail line.
 * `label` comes from desktop-apps.json / apps.json (Lane D hints), not from the model.
 * @param {object} target
 * @param {string} [label]
 * @returns {{title:string, detail:string}}
 */
export function grantCard(target, label) {
  return { title: safeText(`Let Hands use ${appName(target, label)}?`, TITLE_MAX), detail: GRANT_DETAIL };
}
