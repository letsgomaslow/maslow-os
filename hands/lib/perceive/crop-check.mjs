// Independent click check by pixels (WAVE1-FULL-PRODUCT.md §4.3).
//
// When neither the DOM hit-test nor AT-SPI names what is under a click, a
// separate small vision call reads the control from a 192x96 crop centred on
// the point: no goal, no history, a fixed prompt. The reply is only ever
// classified with classifyLabel, so it can raise a step's risk level and never
// lower it. The caller sends it to the same tier-allowed brain (policy.mjs).

import { classifyLabel } from '../risk/categories.mjs';
import { safeText } from '../log.mjs';

export const CROP_PROMPT = 'Read the text on the control at the centre. Reply with only that text, or NONE.';
export const CROP_TIMEOUT_MS = 15000;
const LABEL_MAX = 60;

/**
 * Clean a model reply into a label, or null for NONE / nothing.
 * @param {unknown} reply
 * @returns {string|null}
 */
export function cropLabel(reply) {
  if (typeof reply !== 'string') return null;
  const first = reply.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  const t = safeText(first.replace(/^["'`“”‘’]+|["'`“”‘’.]+$/g, ''), LABEL_MAX);
  if (!t || /^none$/i.test(t)) return null;
  return t;
}

/**
 * @param {{crop: {mime:string, data:string, w:number, h:number}|null,
 *          ask: (imageItem: object, prompt: string, opts: {signal: AbortSignal}) => Promise<string>,
 *          timeoutMs?: number}} args
 * @returns {Promise<{label:string|null, category:string|null, unverified?:true}>}
 *   `unverified` when no check ran (no crop, no ask, error or timeout): the
 *   declared effect stands and the activity log says so.
 */
export async function cropCheck({ crop, ask, timeoutMs = CROP_TIMEOUT_MS } = {}) {
  const none = { label: null, category: null, unverified: true };
  if (!crop || typeof crop.data !== 'string' || !crop.data || typeof ask !== 'function') return none;
  const ac = new AbortController();
  let timer;
  try {
    const reply = await Promise.race([
      ask({ mime: crop.mime, data: crop.data, w: crop.w, h: crop.h }, CROP_PROMPT, { signal: ac.signal }),
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          ac.abort();
          rej(new Error('crop check timed out'));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    const label = cropLabel(reply);
    return { label, category: label ? classifyLabel(label) : null };
  } catch {
    return none;
  } finally {
    clearTimeout(timer);
  }
}
