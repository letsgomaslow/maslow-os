// Which brains may see pixels, and how big the pixels may be
// (WAVE1-FULL-PRODUCT.md §2.2, §2.4).
//
// Floor: images go only to a `dataTier:"paid"` API brain or to a subscription
// brain in the staff or owner audience, never to `free` or `unknown`, never to Gemini.
// ERP pixels never leave the machine. The integrator also ANDs
// `settings.perception.images`.

import { PROVIDER_INFO } from '../protocol.mjs';
import path from 'node:path';

export const MAX_EDGE_DEFAULT = 1280;
export const MAX_EDGE_MIN = 768;
export const MAX_EDGE_MAX = 1568;
export const MAX_IMAGE_BYTES = 1_500_000;
/** Tokens per image pixel, as estimated against `maxTokens` (§2.2). */
export const PIXELS_PER_TOKEN = 750;

/** API brains whose image support depends on the model (`check()` caches `images`). */
// wave 3: Groq and local models say per model whether they take images (table / probe)
const CAPS_REQUIRED = new Set(['openrouter', 'openai-api', 'groq', 'local']);
/** Brains that never get images, whatever their row says. */
const NEVER = new Set(['gemini']);

/**
 * `perception.maxEdge` clamped to its range, default when not a number.
 * @param {unknown} v
 */
export function clampMaxEdge(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return MAX_EDGE_DEFAULT;
  return Math.round(Math.min(MAX_EDGE_MAX, Math.max(MAX_EDGE_MIN, n)));
}

/**
 * Whether this run's brain may receive a screenshot now.
 * @param {{brainRow?: {name:string, model?:string, dataTier?:string}|null,
 *          providerCaps?: {images?: boolean}|null,
 *          audience?: 'public'|'staff'|'owner', tainted?: boolean, erpTarget?: boolean}} ctx
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
export function imagesAllowed({ brainRow, providerCaps, audience, tainted = false, erpTarget = false } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (erpTarget) return no('erp_target');
  const name = brainRow?.name;
  const info = typeof name === 'string' ? PROVIDER_INFO[name] : undefined;
  if (!info) return no('no_brain');
  if (NEVER.has(name)) return no('free_tier');
  if (providerCaps?.images === false) return no('no_vision');
  if (info.billing === 'none') return { ok: true }; // scripted: replays locally, nothing leaves
  if (info.billing === 'subscription') {
    if (audience !== 'staff' && audience !== 'owner') return no('not_staff');
    // The vendor CLI must be shown to pass MCP image content (laptop check, §9).
    if (providerCaps?.images !== true) return no('no_vision');
    return { ok: true };
  }
  // wave 3 §3.2: a local brain's tier is `local` (the image stays on this machine)
  if (brainRow.dataTier !== (info.billing === 'local' ? 'local' : 'paid')) return no(tainted ? 'tainted_tier' : 'tier');
  if (CAPS_REQUIRED.has(name) && providerCaps?.images !== true) return no('no_vision');
  return { ok: true };
}

/**
 * Token estimate for one image of w x h px (§2.2: w*h/750).
 * @param {number} w
 * @param {number} h
 */
export function estimateImageTokens(w, h) {
  if (!(w > 0 && h > 0)) return 0;
  return Math.ceil((w * h) / PIXELS_PER_TOKEN);
}

/**
 * The directory a dev engine may write screenshots to (`HANDS_DEV_SHOTS`), or
 * null. Refused: not a dev engine, a relative path, anything under
 * `$HOME/.config`, and anything inside one of `repoRoots`.
 * @param {{env?: object, dev?: boolean, home?: string, repoRoots?: string[]}} opts
 * @returns {string|null}
 */
export function devShotDir({ env = process.env, dev = false, home = env.HOME, repoRoots = [] } = {}) {
  const raw = env?.HANDS_DEV_SHOTS;
  if (!dev || typeof raw !== 'string' || !raw || !path.isAbsolute(raw)) return null;
  const dir = path.resolve(raw);
  const inside = (root) => {
    if (!root) return false;
    const r = path.resolve(root);
    return dir === r || dir.startsWith(r + path.sep);
  };
  if (home && inside(path.join(home, '.config'))) return null;
  if (repoRoots.some(inside)) return null;
  return dir;
}
