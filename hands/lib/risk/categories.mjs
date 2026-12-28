// Consequence categories, label keywords and card/blocked wording (DESIGN.md §2 Lane 4).
//
// Category names follow airglide's ConsequenceCategory (MIT, see
// THIRD_PARTY_NOTICES.md) plus the Hands additions in protocol.mjs. The label
// keyword lists are adapted from airglide's ReviewPolicy.swift; the bare
// "delete"/"remove" words are stricter here (a kiosk has no undo for a visitor).

import { CATEGORIES, CATEGORY_LABELS } from '../protocol.mjs';
import { FLOOR_LEVEL } from './floor.mjs';

export { CATEGORIES, CATEGORY_LABELS };

/** Level order, lowest first. */
export const LEVEL_RANK = Object.freeze({ auto: 0, confirm: 1, block: 2 });

/**
 * Tie-break between two results at the same level: the higher rank is the
 * more serious reading of the same target (e.g. a "Submit" label on a
 * `type=submit` button reads as outboundSend, which is touch only).
 */
export const CATEGORY_RANK = Object.freeze({
  standardInput: 0,
  dataRead: 1,
  navigation: 2,
  recordWrite: 3,
  historyDisclosure: 4,
  outboundSend: 5,
  credentialEntry: 6,
  systemOrExportEffect: 7,
  settingOrPermissionChange: 8,
  permanentDeletion: 9,
  financialTransaction: 10,
  // wave 1: an app grant is asked before anything the app step itself would ask
  appAccess: 4,
});

/** Default level for a category before settings.policy and the floor apply. */
export const DEFAULT_LEVEL = FLOOR_LEVEL;

// Adapted from airglide ReviewPolicy.swift keyword lists (MIT).
const OUTBOUND = ['send', 'send email', 'send message', 'send now', 'post', 'tweet', 'publish', 'submit',
  'share publicly', 'reply all', 'forward', 'broadcast'];
const DELETION = ['delete permanently', 'permanently delete', 'empty trash', 'erase', 'wipe', 'remove forever',
  'delete account', 'delete all', 'destroy',
  // Hands: stricter than airglide, bare words count too
  'delete', 'remove', 'trash'];
const FINANCIAL = ['buy', 'buy now', 'purchase', 'pay', 'pay now', 'checkout', 'check out', 'place order',
  'confirm order', 'confirm payment', 'complete purchase', 'subscribe', 'transfer', 'add to cart', 'donate'];
// airglide only counts its setting words with a settings context; Hands keeps the unambiguous ones.
const SETTING = ['site settings', 'privacy', 'permissions', 'reset settings', 'change password', 'sign out',
  'log out', 'logout', 'settings'];
const EXPORT = ['export', 'download', 'print'];

/** Keyword table in the order it is checked (most serious first). */
export const LABEL_KEYWORDS = Object.freeze([
  ['financialTransaction', Object.freeze(FINANCIAL)],
  ['permanentDeletion', Object.freeze(DELETION)],
  ['settingOrPermissionChange', Object.freeze(SETTING)],
  ['systemOrExportEffect', Object.freeze(EXPORT)],
  ['outboundSend', Object.freeze(OUTBOUND)],
]);

/** Lower-case, punctuation trimmed at the ends, whitespace collapsed. */
export function normalizeLabel(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KEYWORD_RES = LABEL_KEYWORDS.map(([cat, words]) => [
  cat,
  new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${words.map(escapeRe).join('|')})(?:$|[^\\p{L}\\p{N}])`, 'u'),
]);

/**
 * Category a visible label implies, or null when it implies nothing special.
 * Whole-word match, so "Payment terms" is not "pay" and "Transfers" is not "transfer".
 * @param {string} label
 * @returns {string|null}
 */
export function classifyLabel(label) {
  const t = normalizeLabel(label);
  if (!t) return null;
  for (const [cat, re] of KEYWORD_RES) if (re.test(t)) return cat;
  return null;
}

// Pixel and desktop steps (review 2026-12-21 #3): under an app grant the label read at the press
// point is the only thing between a prompt-injected brain and a share or a permission grant, and
// there is no network write gate behind it on the desktop route. These words are classified there
// on top of LABEL_KEYWORDS; the DOM route keeps the narrower list (its netgate stays behind it).
const WIDE_PERMISSION = ['allow', 'authorize', 'authorise', 'grant access', 'allow access', 'give access', 'grant permission',
  'grant permissions', 'connect account', 'link account'];
const WIDE_OUTBOUND = ['share', 'invite', 'copy link', 'get link', 'share link', 'public link', 'make public', 'anyone with the link',
  'publish to web', 'upload', 'attach', 'reply', 'comment', 'add people', 'add collaborator', 'add collaborators', 'collaborate',
  'paper plane', 'send icon', 'share icon', 'accept', 'approve', 'join', 'continue as'];

/** Extra keyword table for pixel and desktop steps, checked after LABEL_KEYWORDS. */
export const WIDE_LABEL_KEYWORDS = Object.freeze([
  ['settingOrPermissionChange', Object.freeze(WIDE_PERMISSION)],
  ['outboundSend', Object.freeze(WIDE_OUTBOUND)],
]);
const WIDE_RES = WIDE_LABEL_KEYWORDS.map(([cat, words]) => [
  cat,
  new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${words.map(escapeRe).join('|')})(?:$|[^\\p{L}\\p{N}])`, 'u'),
]);

/**
 * classifyLabel plus the pixel/desktop words (share, invite, upload, allow, authorize …).
 * Used by access/effects.mjs for labels read at a press point and the brain's own `target`.
 * @param {string} label
 * @returns {string|null}
 */
export function classifyWideLabel(label) {
  const base = classifyLabel(label);
  if (base) return base;
  const t = normalizeLabel(label);
  if (!t) return null;
  for (const [cat, re] of WIDE_RES) if (re.test(t)) return cat;
  return null;
}

/** Labels of buttons that only move around the page (generic origins). */
const SAFE_EXACT = new Set(['close', 'cancel', 'back', 'go back', 'previous', 'next', 'more', 'show more', 'less',
  'show less', 'menu', 'open menu', 'search', 'filter', 'filters', 'sort', 'expand', 'collapse', 'details',
  'view', 'open', 'help', 'home', 'dismiss', 'discard', 'clear', 'zoom in', 'zoom out', 'scroll to top']);
const SAFE_PREFIX = ['show ', 'view ', 'open ', 'go to ', 'see ', 'expand ', 'collapse ', 'search '];

/** True when a button label only navigates or reveals (never used on its own to allow a write). */
export function isSafeButtonLabel(label) {
  const t = normalizeLabel(label);
  if (!t) return false;
  if (classifyLabel(t)) return false;
  return SAFE_EXACT.has(t) || SAFE_PREFIX.some((p) => t.startsWith(p));
}

/** What the orb says when a step is blocked; never page or model text. */
const BLOCKED_SAY = Object.freeze({
  financialTransaction: "I can't make payments or postings here.",
  permanentDeletion: "I can't delete things here.",
  settingOrPermissionChange: "I can't change settings here.",
  systemOrExportEffect: "I can't export or print here.",
  credentialEntry: "I can't type passwords. Please sign in yourself.",
  outboundSend: "I can't send that here.",
  recordWrite: "I can't save that here.",
  historyDisclosure: "I can't show that history here.",
  navigation: "I can't open that page.",
  dataRead: "I can't read that here.",
  standardInput: "I can't do that here.",
});

/**
 * Fixed spoken text for a `blocked` event.
 * @param {string} category
 */
export function blockedSay(category) {
  return BLOCKED_SAY[category] ?? BLOCKED_SAY.standardInput;
}
