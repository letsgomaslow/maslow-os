// App hints for the system prompt (WAVE1-FULL-PRODUCT.md §5.2, Lane D).
//
// hintsFor({origin, cls}) reads, in order:
// 1. web targets: the per-origin `hints` (and `label`) in config/apps.json;
// 2. config/desktop-apps.json, keyed by
//    - a Hyprland window class ("libreoffice-writer"), matched exactly, then case-insensitively;
//    - a class prefix ending in "*" ("chrome-www.canva.com__*", Chrome app windows);
//    - "web:<origin>" for sites that are not in apps.json (Canva, Miro, tldraw …).
// The text is owner-written guidance, still capped and safeText'd here, and
// the label goes through safeText (it reaches cards and the overlay).

import * as nodeFs from 'node:fs';
import { configPath } from '../paths.mjs';
import { safeText, hostOf, friendlyClass } from '../log.mjs';

/** Same cap as prompt.mjs MAX_HINTS_CHARS (lanes may not import prompt.mjs). */
export const HINTS_MAX = 600;
export const LABEL_MAX = 40;
const MAX_ENTRIES = 200;
const KEY_RE = /^(web:https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?|[A-Za-z0-9][A-Za-z0-9._ -]{0,127}\*?)$/;

/**
 * Read and validate config/desktop-apps.json. Missing or broken file → {}.
 * Entries that are not `{label?:string, hints?:string}` under a valid key are dropped.
 * @param {{fs?:typeof nodeFs, path?:string}} [opts]
 * @returns {Record<string, {label:string, hints:string}>}
 */
export function loadDesktopApps({ fs = nodeFs, path = configPath('desktop-apps.json') } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  return validDesktopApps(raw);
}

/** @param {unknown} raw @returns {Record<string, {label:string, hints:string}>} */
export function validDesktopApps(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('_') || !KEY_RE.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    if ((v.label !== undefined && typeof v.label !== 'string') || (v.hints !== undefined && typeof v.hints !== 'string')) continue;
    if (++n > MAX_ENTRIES) break;
    out[k] = { label: safeText(v.label ?? '', LABEL_MAX), hints: safeText(v.hints ?? '', HINTS_MAX) };
  }
  return out;
}

/**
 * Label and hints for a target.
 * @param {{origin?:string|null, cls?:string|null}} target  origin: 'https://host[:port]' (web); cls: window class (native)
 * @param {{apps?:object, desktopApps?:object}} [sources]  apps: parsed config/apps.json; desktopApps: loadDesktopApps()
 * @returns {{label:string, hints:string}}  label falls back to the host or the class as a person reads it; hints may be ''.
 */
export function hintsFor({ origin, cls } = {}, { apps = {}, desktopApps = {} } = {}) {
  const pick = (label, hints, fallback) => ({
    label: safeText(label || fallback || '', LABEL_MAX),
    hints: safeText(hints || '', HINTS_MAX),
  });
  if (typeof origin === 'string' && origin) {
    const a = apps && Object.hasOwn(apps, origin) ? apps[origin] : null;
    const d = desktopApps && Object.hasOwn(desktopApps, `web:${origin}`) ? desktopApps[`web:${origin}`] : null;
    const label = (typeof a?.label === 'string' && a.label) || d?.label;
    const hints = (typeof a?.hints === 'string' && a.hints) || d?.hints;
    return pick(label, hints, hostOf(origin) || origin);
  }
  if (typeof cls === 'string' && cls) {
    const d = classEntry(cls, desktopApps);
    return pick(d?.label, d?.hints, friendlyClass(cls));
  }
  return { label: '', hints: '' };
}

function classEntry(cls, desktopApps) {
  if (!desktopApps || typeof desktopApps !== 'object') return null;
  if (Object.hasOwn(desktopApps, cls) && !cls.startsWith('web:')) return desktopApps[cls];
  const lc = cls.toLowerCase();
  let best = null;
  let bestLen = -1;
  for (const [k, v] of Object.entries(desktopApps)) {
    if (k.startsWith('web:')) continue;
    if (k.endsWith('*')) {
      const p = k.slice(0, -1).toLowerCase();
      if (lc.startsWith(p) && p.length > bestLen) {
        best = v;
        bestLen = p.length;
      }
    } else if (k.toLowerCase() === lc) return v;
  }
  return best;
}
