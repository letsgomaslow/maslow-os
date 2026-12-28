// The compiled-in policy floor (DESIGN.md §8.4, §8.5, §13, decisions.md).
// Settings can only make Hands stricter than this file; nothing at runtime can
// loosen it. Frozen shared contract: change only through the lead, with a review.

import { CATEGORIES, PROVIDERS, PROVIDER_INFO, AUDIENCES, DATA_TIERS, ERP_DATA_TIERS, MODES, MAX_ALLOWED_SITES } from '../protocol.mjs';

const freeze = (a) => Object.freeze(a);

/** Always `block`, whatever settings say (phase 1). */
export const BLOCK_ALWAYS = freeze(['financialTransaction', 'permanentDeletion', 'settingOrPermissionChange', 'systemOrExportEffect']);

/** The most `confirmByVoice` may ever contain. `outboundSend` is always touch only. */
export const VOICE_MAX = freeze(['recordWrite']);

/** Presets a kiosk may boot to (WAVE2.md §1.2; access/presets.mjs KIOSK_BOOT_PRESETS agrees). */
export const KIOSK_BOOT_PRESETS = freeze(['lockdown', 'browser']);
/**
 * The one wider preset a kiosk may boot to, and only when its settings choose it by name
 * (`presets.boot: "open"`, or an owner preset based on it): the owner's Open exploration mode
 * (decisions.md 2026-12-23 12:35). Nothing else ever boots a kiosk wider than `browser`.
 */
export const KIOSK_OPEN_BOOT = 'open';

/**
 * Open exploration mode (decisions.md 2026-12-23 12:35), the lead floor it keeps. On a page or
 * app that is not the ERP, a step in one of these categories asks (a tap, or a spoken yes)
 * instead of being refused, but only when what made it one is what the step says it does: a
 * button or menu label, or the effect a desktop step declares. A specific refusal stays a
 * refusal: a password or card field, a file upload, a key combination, a hard-denied host, a
 * login page, anything on the ERP (its Odoo rules are unchanged).
 */
export const OPEN_ASK_CATEGORIES = freeze(['financialTransaction', 'permanentDeletion', 'settingOrPermissionChange', 'systemOrExportEffect']);
const OPEN_ASK_REASON_RE = /^(?:label|label_(?:dom|atspi|crop|target|focused)|effect_(?:delete|pay|settings))$/;

/**
 * Does Open mode turn this refused finding into a question? (see OPEN_ASK_CATEGORIES)
 * @param {string} category
 * @param {string} reason the finding's reason (rules-generic `label`, effects `label_<source>` / `effect_<effect>`)
 */
export function openAsks(category, reason) {
  return OPEN_ASK_CATEGORIES.includes(category) && OPEN_ASK_REASON_RE.test(String(reason ?? ''));
}

/**
 * Web apps Open mode lets Hands use although HARD_DENY_ORIGINS lists them: the AI chat apps the
 * owner demos (exact origins; their subdomains, sign-in hosts and API consoles stay denied, and a
 * login page is still never typed into). Every other hard-denied origin stays denied in Open mode.
 */
export const OPEN_WEB_ORIGINS = freeze(['https://claude.ai', 'https://chatgpt.com']);

/** Categories whose confirm can only be answered by touch on the overlay. */
export const TOUCH_ONLY = freeze(['outboundSend', 'appAccess']);

/**
 * Lowest level each category may be assessed at. Rule modules may raise a
 * level (auto → confirm → block), never lower it below this.
 * `navigation` is auto only for an on-list link resolved by Hands (§8.5);
 * off-list, `target=_blank`, deny-path and tainted navigation are blocked by rules.
 */
export const FLOOR_LEVEL = Object.freeze({
  standardInput: 'auto',
  navigation: 'auto',
  dataRead: 'auto',
  recordWrite: 'confirm',
  outboundSend: 'confirm',
  historyDisclosure: 'confirm',
  credentialEntry: 'block',
  financialTransaction: 'block',
  permanentDeletion: 'block',
  settingOrPermissionChange: 'block',
  systemOrExportEffect: 'block',
  // wave 1 (WAVE1 §4.1): the first use of an app always asks, by touch only
  appAccess: 'confirm',
});

const LEVEL_RANK = { auto: 0, confirm: 1, block: 2 };

/**
 * Raise `level` to the floor for `category`. Unknown categories become `block`.
 * @param {string} category
 * @param {'auto'|'confirm'|'block'} level
 * @returns {'auto'|'confirm'|'block'}
 */
export function applyFloor(category, level) {
  const floor = FLOOR_LEVEL[category];
  if (!floor || !(level in LEVEL_RANK)) return 'block';
  return LEVEL_RANK[level] >= LEVEL_RANK[floor] ? level : floor;
}

/** Long edge of a screenshot sent to a brain (WAVE1 §2.2). */
export const IMAGE_EDGE_RANGE = freeze([768, 1568]);
/** Largest per-run budgets settings may ask for (WAVE1 §4.6; access/modes.mjs BUDGET_CAPS agrees). */
export const BUDGET_FLOOR_CAPS = Object.freeze({ maxSteps: 200, maxTokens: 2_000_000, hardCapS: 3600 });

/**
 * May a brain with this data tier see ERP pages? `paid` (no-retention terms) or, from wave 3
 * (§3.2), `local` (a loopback model server: the data never leaves this machine).
 * @param {string|undefined} tier
 */
export function erpTierOk(tier) {
  return ERP_DATA_TIERS.includes(tier);
}

/** Owner 2026-12-27 (decisions.md): the subscription brains whose plan may hold account data. */
export const PLAN_ACCOUNT_BRAINS = freeze(['claude-code']);

/**
 * May this brain receive account data (a Maslow Connect read, connections v1)? Every ERP tier
 * (`paid`, `local`), and, by the owner's decision of 2026-12-27, the owner's own Claude Code plan,
 * only for the owner audience on the desktop profile. A brain recorded `free` (Groq's free plan, any
 * training or retention terms) never is, and neither is `unknown` on any other brain. ERP pages
 * keep erpTierOk: this does not let the plan brain see the ERP.
 * @param {{name?:string, dataTier?:string}|null|undefined} brain
 * @param {{audience?:string, profile?:string}} [ctx]
 */
export function accountTierOk(brain, { audience, profile } = {}) {
  if (erpTierOk(brain?.dataTier)) return true;
  return PLAN_ACCOUNT_BRAINS.includes(brain?.name) && brain.dataTier !== 'free'
    && audience === 'owner' && profile === 'desktop';
}

/**
 * Who may receive a screenshot (WAVE1 §2.4 floor): a `paid` API brain, a `local` brain (wave 3; the
 * image stays on the machine), or a subscription brain for the staff or owner audience; never
 * `free`/`unknown`, never Gemini; ERP pixels are never sent to any brain.
 * perceive/policy.mjs imagesAllowed() is the full check (it also needs the model's vision caps).
 * @param {{name?:string, dataTier?:string}|null} brain
 * @param {{audience?:string, erpTarget?:boolean}} [ctx]
 */
export function imageTierAllowed(brain, { audience = 'public', erpTarget = false } = {}) {
  const info = PROVIDER_INFO[brain?.name];
  if (!info || erpTarget || brain.name === 'gemini') return false;
  if (info.billing === 'none') return true;
  if (info.billing === 'subscription') return audience === 'staff' || audience === 'owner';
  if (info.billing === 'local') return brain.dataTier === 'local';
  return brain.dataTier === 'paid';
}

/** Schemes Hands never opens, follows or allows (§8.4). */
export const DENY_SCHEMES = freeze(['chrome:', 'devtools:', 'chrome-extension:', 'file:', 'data:', 'blob:', 'javascript:', 'view-source:']);

/** Origins never allowed (sign-in, Claude, payment hosts). */
export const HARD_DENY_ORIGINS = freeze([
  'https://accounts.google.com',
  'https://myaccount.google.com',
  'https://pay.google.com',
  'https://payments.google.com',
  'https://claude.ai',
  'https://console.anthropic.com',
  'https://chatgpt.com',
  'https://auth.openai.com',
  'https://platform.openai.com',
  'https://openrouter.ai',
  'https://checkout.stripe.com',
  'https://buy.stripe.com',
  'https://billing.stripe.com',
  'https://dashboard.stripe.com',
  'https://www.paypal.com',
  'https://paypal.com',
  'https://www.sandbox.paypal.com',
  'https://appleid.apple.com',
  'https://secure.authorize.net',
  'https://checkout.square.site',
  'https://squareup.com',
  'https://pay.amazon.com',
  'https://www.klarna.com',
  'https://checkout.shopify.com',
]);

/** Any subdomain of these hosts is also denied. */
export const HARD_DENY_HOST_SUFFIXES = freeze(['.claude.ai', '.stripe.com', '.paypal.com', '.chatgpt.com', '.openai.com']);

/** The one exception: an exact Claude artifact page, path only, no query or fragment. */
export const CLAUDE_ARTIFACT_PATH_RE = /^\/artifact\/[A-Za-z0-9-]{8,64}$/;

/** Local ports never allowed: saved kiosk payload and the fleet console. The live CDP port is passed in. */
export const RESERVED_LOCAL_PORTS = freeze([8673, 3000]);

/**
 * True for any name that reaches this machine: all of 127/8, `::1`, `::`,
 * `0.0.0.0`, IPv4-mapped loopback, and `localhost` (with a trailing dot or as a
 * `.localhost` subdomain). Takes `URL.hostname`, which has already normalised
 * forms such as `127.1` or `0x7f.1`. Reserved-port and CDP-port rules apply to
 * all of them.
 * @param {string} hostname
 */
export function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '0.0.0.0' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const v6 = h.replace(/^\[|\]$/g, '');
  return v6 === '::1' || v6 === '::' || /^::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0|127\.)/.test(v6);
}

/**
 * Why `url` is hard-denied, or null. Checks scheme, HARD_DENY_ORIGINS and host
 * suffixes; for claude.ai an exact `/artifact/<id>` path (no query/fragment) is
 * the only allowed form. `open` (Open mode only): the OPEN_WEB_ORIGINS are not denied.
 * @param {string} url full URL or origin
 * @param {{open?: boolean}} [o]
 * @returns {null|'bad_url'|'deny_scheme'|'hard_deny'}
 */
export function hardDenyReason(url, { open = false } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'bad_url';
  }
  if (DENY_SCHEMES.includes(u.protocol)) return 'deny_scheme';
  // Open mode: the listed chat apps' own origin only (not a subdomain, not another port)
  if (open === true && u.protocol === 'https:' && OPEN_WEB_ORIGINS.includes(u.origin)) return null;
  const host = u.hostname.toLowerCase();
  const claude = host === 'claude.ai' || host.endsWith('.claude.ai');
  if (claude && u.protocol === 'https:' && host === 'claude.ai' && !u.search && !u.hash && CLAUDE_ARTIFACT_PATH_RE.test(u.pathname)) {
    return null;
  }
  if (HARD_DENY_ORIGINS.includes(u.origin)) return 'hard_deny';
  if (HARD_DENY_HOST_SUFFIXES.some((s) => host.endsWith(s))) return 'hard_deny';
  return null;
}

/**
 * Floor check for one `allowedSites` origin (§8.4). Must be exactly
 * `scheme://host[:port]` (no path, query, fragment, user info, trailing slash
 * or `*`); `https`, or `http` only for a loopback host (isLoopbackHost) with an explicit
 * port; not hard-denied; never a reserved port or the live CDP port.
 * @param {string} origin
 * @param {{cdpPort?: number|null}} [ctx]
 * @returns {null|string} null when allowed, else a short reason
 */
export function originViolation(origin, { cdpPort = null } = {}) {
  if (typeof origin !== 'string' || origin.length > 200) return 'not_a_string';
  if (origin.includes('*')) return 'wildcard';
  let u;
  try {
    u = new URL(origin);
  } catch {
    return 'bad_url';
  }
  if (u.origin !== origin) return 'not_exact_origin';
  const host = u.hostname.toLowerCase();
  const local = isLoopbackHost(host);
  if (u.protocol === 'http:') {
    if (!local) return 'http_not_local';
    if (!u.port) return 'local_needs_port';
  } else if (u.protocol !== 'https:') {
    return 'scheme';
  }
  const deny = hardDenyReason(origin);
  if (deny) return deny;
  if (local) {
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (RESERVED_LOCAL_PORTS.includes(port)) return 'reserved_port';
    if (cdpPort && port === Number(cdpPort)) return 'cdp_port';
  }
  return null;
}

/**
 * Whether a brain may run for an audience. Subscription brains are for staff or the desktop's
 * owner, never public (decisions.md rule 3; owner 2026-12-26); `scripted` only when `dev`
 * (tests, eval, HANDS_DEV=1).
 * @param {string} provider
 * @param {'public'|'staff'|'owner'} audience
 * @param {{dev?: boolean}} [ctx]
 */
export function providerAllowed(provider, audience, { dev = false } = {}) {
  const info = PROVIDER_INFO[provider];
  if (!info || !AUDIENCES.includes(audience)) return false;
  if (info.billing === 'subscription') return audience === 'staff' || audience === 'owner';
  if (info.billing === 'none') return dev;
  return true;
}

/**
 * Every way `settings` would sit below the floor. Empty means it is at or
 * above the floor. Covers: mode, allowedSites (≤ 20, exact origins, no
 * duplicates, originViolation), confirmByVoice ⊆ VOICE_MAX, provider, staffProvider and
 * backupProvider (known names; `provider` a subscription brain only on the desktop profile, where
 * the owner uses it; `backupProvider` never one), dataTier, and any `policy` override that would lower a category below
 * FLOOR_LEVEL. Schema checks beyond the floor (labels, revision …) are
 * settings.mjs's job.
 * @param {object} settings
 * @param {{cdpPort?: number|null}} [ctx]
 * @returns {string[]} violations, e.g. "allowedSites[1]: wildcard"
 */
export function floorViolations(settings, ctx = {}) {
  const v = [];
  if (settings === null || typeof settings !== 'object') return ['settings: not an object'];
  if (settings.mode !== undefined && !MODES.includes(settings.mode)) v.push('mode: unknown');

  const sites = settings.allowedSites ?? [];
  if (!Array.isArray(sites)) v.push('allowedSites: not a list');
  else {
    if (sites.length > MAX_ALLOWED_SITES) v.push(`allowedSites: more than ${MAX_ALLOWED_SITES}`);
    const seen = new Set();
    sites.forEach((s, i) => {
      const origin = typeof s === 'string' ? s : s?.origin;
      const why = originViolation(origin, ctx);
      if (why) v.push(`allowedSites[${i}]: ${why}`);
      else if (seen.has(origin)) v.push(`allowedSites[${i}]: duplicate`);
      seen.add(origin);
    });
  }

  const voice = settings.confirmByVoice ?? [];
  if (!Array.isArray(voice)) v.push('confirmByVoice: not a list');
  else voice.forEach((c) => {
    if (!VOICE_MAX.includes(c)) v.push(`confirmByVoice: ${typeof c === 'string' ? c : '?'} not allowed`);
  });

  const checkProvider = (key, p, publicOnly) => {
    if (p === undefined || p === null) return;
    if (typeof p !== 'object' || !PROVIDERS.includes(p.name)) return v.push(`${key}: unknown provider`);
    if (publicOnly && PROVIDER_INFO[p.name].billing === 'subscription') v.push(`${key}: subscription brain in public use`);
    if (p.dataTier !== undefined && !DATA_TIERS.includes(p.dataTier)) v.push(`${key}.dataTier: unknown`);
  };
  // owner 2026-12-26: a desktop's own brain may be its owner's subscription; a kiosk's stays public.
  // While the kiosk flag exists the router never runs it in public use (it takes backupProvider).
  checkProvider('provider', settings.provider, settings.profile !== 'desktop');
  checkProvider('staffProvider', settings.staffProvider, false);
  checkProvider('backupProvider', settings.backupProvider, true);

  // wave 1 (WAVE1 §1.1, §2.2, §4.6): a kiosk always boots to the narrowest mode; images stay within
  // their size range; budgets never pass the caps. (access/modes.mjs and settings.mjs check the rest.)
  if (settings.profile !== undefined && !['kiosk', 'desktop'].includes(settings.profile)) v.push('profile: unknown');
  const kiosk = settings.profile === undefined || settings.profile === 'kiosk';
  const access = settings.access;
  if (kiosk && access && typeof access === 'object' && access.bootMode !== undefined && access.bootMode !== 'browser') {
    v.push('access.bootMode: a kiosk always boots to browser');
  }
  if (kiosk && access && typeof access === 'object' && access.kioskAppAllowed === true && access.maxMode !== 'full_desktop') {
    v.push('access.kioskAppAllowed: only with maxMode full_desktop');
  }
  // wave 2 (WAVE2.md §1.2, §2.2, §4.2): a kiosk boots to a preset no wider than Browser only (an
  // owner preset must be based on lockdown or browser); a kiosk reviews saved steps in Hub; the
  // built-in connectors (Canva, Miro) are staff only. presets.mjs validatePresets checks the rest.
  const presets = settings.presets;
  if (kiosk && presets && typeof presets === 'object' && presets.boot !== undefined) {
    const custom = Array.isArray(presets.custom) ? presets.custom.find((c) => c && c.id === presets.boot) : null;
    const base = custom ? custom.base : presets.boot;
    // decisions.md 2026-12-23 12:35: `open` only when the settings name it (or a preset based on it)
    if (!KIOSK_BOOT_PRESETS.includes(base) && base !== KIOSK_OPEN_BOOT) v.push('presets.boot: a kiosk boots to lockdown or browser (or open, chosen by name)');
  }
  if (kiosk && settings.memory && typeof settings.memory === 'object' && settings.memory.review !== undefined && settings.memory.review !== 'hub') {
    v.push('memory.review: a kiosk reviews saved steps in Hub');
  }
  if (Array.isArray(settings.mcpServers)) {
    settings.mcpServers.forEach((m, i) => {
      if (m && typeof m === 'object' && m.catalog !== undefined && m.audience !== 'staff') v.push(`mcpServers[${i}]: a connector is staff only`);
    });
  }
  const me = settings.perception?.maxEdge;
  if (me !== undefined && !(Number.isInteger(me) && me >= IMAGE_EDGE_RANGE[0] && me <= IMAGE_EDGE_RANGE[1])) {
    v.push(`perception.maxEdge: ${IMAGE_EDGE_RANGE[0]}-${IMAGE_EDGE_RANGE[1]}`);
  }
  for (const [route, b] of Object.entries(settings.budgets ?? {})) {
    if (!b || typeof b !== 'object') continue;
    for (const [k, cap] of Object.entries(BUDGET_FLOOR_CAPS)) {
      if (b[k] !== undefined && !(Number.isSafeInteger(b[k]) && b[k] > 0 && b[k] <= cap)) v.push(`budgets.${route}.${k}: 1-${cap}`);
    }
  }

  if (settings.policy !== undefined) {
    if (settings.policy === null || typeof settings.policy !== 'object') v.push('policy: not an object');
    else for (const [cat, level] of Object.entries(settings.policy)) {
      if (!CATEGORIES.includes(cat)) v.push(`policy.${cat}: unknown category`);
      else if (applyFloor(cat, level) !== level) v.push(`policy.${cat}: below floor`);
    }
  }
  return v;
}

/**
 * True when `settings` is at or above the floor (no violations).
 * @param {object} settings
 * @param {{cdpPort?: number|null}} [ctx]
 */
export function isStricter(settings, ctx = {}) {
  return floorViolations(settings, ctx).length === 0;
}
