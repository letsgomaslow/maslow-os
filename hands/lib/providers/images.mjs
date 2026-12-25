// Image payloads per brain (WAVE1-FULL-PRODUCT.md §2.4).
//
// A provider-neutral history item may carry `image: {mime, data (base64), w, h}`
// next to its `text`. These builders turn one item into the content each API
// expects; whether a brain may receive images at all is perceive/policy.mjs
// imagesAllowed(), decided before the image is attached.
//
// - Claude Messages API: an image block before the text block.
// - OpenAI-compatible chat (OpenRouter, OpenAI): `[{type:"text"}, {type:"image_url"}]`
//   in the user message (never in a `tool` message).
// - MCP (the subscription bridge, brain-mcp.mjs): `[{type:"text"}, {type:"image", data, mimeType}]`.
// - Gemini: never (free tier).

export const IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg']);
export const OMITTED_NOTE = '(earlier screenshot omitted)';
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The item's image when it is well formed, else null (a bad image is dropped,
 * never sent half-formed).
 * @param {{image?: object}} item
 * @returns {{mime:string, data:string, w?:number, h?:number}|null}
 */
export function validImage(item) {
  const im = item?.image;
  if (!im || typeof im !== 'object') return null;
  if (!IMAGE_MIMES.includes(im.mime)) return null;
  if (typeof im.data !== 'string' || im.data.length < 8 || im.data.length % 4 !== 0 || !B64_RE.test(im.data)) return null;
  return im;
}

const textOf = (item) => String(item?.text ?? '') || ' ';

/**
 * Claude Messages API user content.
 * @param {{text?: string, image?: object}} item
 * @returns {object[]}
 */
export function claudeUserContent(item) {
  const im = validImage(item);
  const text = { type: 'text', text: textOf(item) };
  if (!im) return [text];
  return [{ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } }, text];
}

/**
 * OpenAI-compatible chat user `content`: the plain string when there is no
 * image (unchanged from today), else text and image_url parts.
 * @param {{text?: string, image?: object}} item
 * @returns {string|object[]}
 */
export function chatUserContent(item) {
  const im = validImage(item);
  if (!im) return String(item?.text ?? '');
  return [
    { type: 'text', text: textOf(item) },
    { type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } },
  ];
}

/**
 * MCP tool-result content.
 * @param {string} text
 * @param {{mime:string, data:string}|null} [image]
 * @returns {object[]}
 */
export function mcpContent(text, image) {
  const out = [{ type: 'text', text: String(text ?? '') }];
  const im = validImage({ image });
  if (im) out.push({ type: 'image', data: im.data, mimeType: im.mime });
  return out;
}

/**
 * History with only the newest image kept. Older items lose theirs and get
 * OMITTED_NOTE appended to their text. Returns a new array; items with
 * changes are copies, the rest are the same objects.
 * @param {object[]} history
 * @returns {object[]}
 */
export function keepNewestImage(history) {
  const list = Array.isArray(history) ? history : [];
  let newest = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.image) {
      newest = i;
      break;
    }
  }
  return list.map((item, i) => {
    if (!item?.image || i === newest) return item;
    const { image, ...rest } = item;
    const text = String(rest.text ?? '');
    return { ...rest, text: text ? `${text}\n${OMITTED_NOTE}` : OMITTED_NOTE };
  });
}
