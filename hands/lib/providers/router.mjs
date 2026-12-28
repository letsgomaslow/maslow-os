// The brain router (decisions.md 2026-12-21; DESIGN.md §13; design/subscription-brain.md §5).
//
// Picks the brain for each run from settings and the current audience:
// - `public` (the default, and what every boot, idle timeout and sign-out
//   returns to) uses `settings.provider`, which must be an API-key brain.
//   claude-code and codex are refused here with BRAIN_NOT_ALLOWED /
//   SUBSCRIPTION_STAFF_ONLY, before any process is started or file read.
// - `staff` is one named operator who signed in through Hub. It may use a
//   subscription brain, but only after (a) a matching terms acceptance in
//   brain-terms.jsonl, (b) MemAvailable ≥ SUBSCRIPTION_MIN_AVAIL_MB, and (c) a
//   fresh operator dir the router created itself this session (0700, empty).
//   The staff session ends on done(), after STAFF_IDLE_S without activity
//   (never mid-run), at the STAFF_MAX_S hard maximum (decisions.md R2#9: no new
//   run starts after it, a run already going is let finish), on restart (stale operator dirs are swept at start), and on
//   close(). Ending it kills the CLI and `rm -rf`s the operator dir, which is
//   the sign-out: the router never runs `auth logout` and never reads the login.
// - wave 3 (WAVE3.md §3.2, §3.5): a `local` brain (planner or step) is refused
//   below LOCAL_MIN_AVAIL_MB with LOW_MEMORY. With `settings.brainSplit.enabled`
//   the run's brain becomes a split provider (planner = the normal brain, step =
//   `brainSplit.step`) when both pass providerAllowed for the audience and, for an
//   ERP target, both are `paid` or `local`; otherwise the run uses the planner
//   alone and one log line says why.
// - `owner` (2026-12-26) is what the desktop profile has instead of public: the
//   machine's own person, signed in to nothing here. `settings.provider` may be a
//   subscription brain then, with no STAFF_IDLE_S / STAFF_MAX_S sign-out. The gates
//   stay: a terms acceptance for that brain in brain-terms.jsonl (anyone's: one person
//   per desktop), MemAvailable ≥ SUBSCRIPTION_MIN_AVAIL_MB when the CLI starts, and the
//   owner's own brain dir. 2026-12-26 (E1): that dir is persistent, so the owner signs in once:
//   `${stateDir}/owner-brain` (ownerBrainDir), 0700, a real directory the engine's user owns,
//   still isolated from ~/.claude and ~/.codex (the CLI's HOME and config are inside it) and
//   hidden from run_command's sandbox with the rest of the state dir. A dir that is a symlink,
//   not ours or open to others is never used (that run takes the backup).
//   When a gate fails, or the CLI is not signed in (or its sign-in check fails at all), that
//   run takes `settings.backupProvider` (an API brain) and the provider says so (`fallback`).
//   The profile is read live: while the kiosk flag exists the audience is public, the
//   owner's CLI is stopped (its dir and sign-in stay for the desktop), and a subscription
//   `provider` gives way to the backup.
// - onboarding 2026-12-27 (owner, Rakesh): the owner's claude-code row may say `login: "computer"`, and
//   the CLI then uses the Claude Code login already signed in on this computer (ownerClaudeConfigDir,
//   the owner's ~/.claude) instead of a separate sign-in into the owner's brain dir. The brain dir still
//   holds the CLI's HOME, cwd, bridge and MCP config; only CLAUDE_CONFIG_DIR names the owner's dir
//   (subscription.mjs OWNER_LOGIN_ARGS / OWNER_LOGIN_ENV keep the rest of it inert). The router only
//   stats that dir: it never reads, copies, writes or removes anything in it, and no `rm` here takes a
//   path in it (staff dirs and runtime operator dirs only). Switching back or signing out is only not
//   naming it again. Staff, public and kiosk runs never get it.

import { randomBytes, createHash } from 'node:crypto';
import { join, isAbsolute, normalize, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import {
  mkdir as fsMkdir, rm as fsRm, lstat as fsLstat, readdir as fsReaddir, readFile as fsReadFile, realpath as fsRealpath,
} from 'node:fs/promises';
import { PROVIDER_INFO, PROVIDERS, REQUEST_AUDIENCES, STAFF_IDLE_S, STAFF_MAX_S, SUBSCRIPTION_MIN_AVAIL_MB } from '../protocol.mjs';
import { profileOf } from '../access/modes.mjs';
import { runtimeDir, operatorDir, brainTermsPath, stateDir } from '../paths.mjs';
import { providerAllowed } from '../risk/floor.mjs';
import { safeText, info as logInfo } from '../log.mjs';
import { ProviderError } from './errors.mjs';
import { createProvider as defaultCreateProvider } from './index.mjs';
import { operatorLayout, brainEnv, resolveBin } from './subscription.mjs';
import { LOCAL_MIN_AVAIL_MB } from './local.mjs';
import { createSplitProvider, splitAllowed, ERP_TIERS } from './split.mjs';

/** The owner's persistent brain dir (E1, 2026-12-26): the CLI's HOME and config live under it. */
export const ownerBrainDir = (env = process.env) => join(stateDir(env), 'owner-brain');

/** The owner's claude-code row asks for this computer's own Claude Code login (onboarding 2026-12-27). */
export const ownerLogin = (row) => row?.name === 'claude-code' && row?.login === 'computer';

/**
 * The owner's own Claude Code config dir: the engine's CLAUDE_CONFIG_DIR when it is an absolute path,
 * else ~/.claude. A path only; nothing in it is ever read here.
 */
export function ownerClaudeConfigDir(env = process.env) {
  const c = env.CLAUDE_CONFIG_DIR;
  if (typeof c === 'string' && isAbsolute(c)) return normalize(c);
  return join(env.HOME || homedir(), '.claude');
}

/** `a` and `b` are the same path or one is inside the other. */
const nested = (a, b) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep);

/** Reason word on the public-use refusal of a subscription brain. */
export const SUBSCRIPTION_STAFF_ONLY = 'SUBSCRIPTION_STAFF_ONLY';
const OPERATOR_DIR_RE = /^operator-[0-9a-f]{8,32}$/;

/**
 * The terms text Hub shows for each subscription brain (decisions.md rule 2).
 * Hub writes `termsVersion` and `termsUrlHash` = termsFor(brain) into
 * brain-terms.jsonl; a change to either here makes Hub show the screen again.
 */
export const BRAIN_TERMS = Object.freeze({
  'claude-code': Object.freeze({ version: '2026-12-21', url: 'https://code.claude.com/docs/en/legal-and-compliance' }),
  codex: Object.freeze({ version: '2026-12-21', url: 'https://openai.com/policies/row-terms-of-use/' }),
});

/**
 * `{termsVersion, termsUrlHash}` (sha256 hex of the URL) for a brain, or null.
 * @param {string} brain
 */
export function termsFor(brain) {
  const t = BRAIN_TERMS[brain];
  if (!t) return null;
  return { termsVersion: t.version, termsUrlHash: createHash('sha256').update(t.url).digest('hex') };
}

/**
 * The owner's desktop terms (onboarding 2026-12-27): Hub's DESKTOP_TERMS, the same rules worded for one
 * person's own computer, behind a new version. A draft until the owner signs it off: while
 * DESKTOP_TERMS_ENABLED is false (here and in Hub's hands.py) the owner is checked against BRAIN_TERMS
 * as before. Staff sessions always use BRAIN_TERMS.
 */
export const DESKTOP_TERMS_ENABLED = false;
export const DESKTOP_BRAIN_TERMS = Object.freeze({
  'claude-code': Object.freeze({ version: '2026-12-27-desktop', url: 'https://code.claude.com/docs/en/legal-and-compliance' }),
  codex: Object.freeze({ version: '2026-12-27-desktop', url: 'https://openai.com/policies/row-terms-of-use/' }),
});

/**
 * termsFor() for the owner audience: the desktop terms once enabled, else the kiosk ones.
 * @param {string} brain
 * @param {boolean} [enabled]
 */
export function ownerTermsFor(brain, enabled = DESKTOP_TERMS_ENABLED) {
  if (!enabled) return termsFor(brain);
  const t = DESKTOP_BRAIN_TERMS[brain];
  if (!t) return null;
  return { termsVersion: t.version, termsUrlHash: createHash('sha256').update(t.url).digest('hex') };
}

/**
 * Whether brain-terms.jsonl text holds an acceptance by this operator for this
 * brain with the current version and URL hash.
 * @param {string} jsonl
 * @param {string} operator
 * @param {string} brain
 */
export function termsAccepted(jsonl, operator, brain) {
  const want = termsFor(brain);
  if (!want) return false;
  return String(jsonl).split('\n').some((line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return false;
    }
    return e?.operator === operator && e.brain === brain
      && e.termsVersion === want.termsVersion && e.termsUrlHash === want.termsUrlHash;
  });
}

/**
 * Owner audience (one person per desktop): an acceptance of the current terms for this brain by
 * anyone counts. Hub's terms screen writes the operator it was given (the owner's name or `owner`).
 * @param {string} jsonl
 * @param {string} brain
 * @param {boolean} [enabled]  DESKTOP_TERMS_ENABLED (tests pass both)
 */
export function ownerTermsAccepted(jsonl, brain, enabled = DESKTOP_TERMS_ENABLED) {
  const want = ownerTermsFor(brain, enabled);
  if (!want) return false;
  return String(jsonl).split('\n').some((line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return false;
    }
    return typeof e?.operator === 'string' && e.operator !== '' && e.brain === brain
      && e.termsVersion === want.termsVersion && e.termsUrlHash === want.termsUrlHash;
  });
}

/** Why an owner's run took the backup brain (status and run events carry the word). */
export const FALLBACK_REASONS = Object.freeze(['terms_not_accepted', 'low_memory', 'not_signed_in', 'usage_limit', 'unavailable']);

/** MemAvailable in MB from /proc/meminfo text, or 0. */
export function memAvailableMb(meminfo) {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(String(meminfo));
  return m ? Math.floor(Number(m[1]) / 1024) : 0;
}

/**
 * @typedef {{audience:'public'|'staff'|'owner', operator:string|null, provider:string|null, since:number}} RouterState
 */

/**
 * @param {{loadSettings:() => object,
 *          deps?:{createProvider?:Function, keyring?:object, fetch?:typeof fetch,
 *                 clock?:{now():number}, env?:NodeJS.ProcessEnv,
 *                 fs?:{mkdir?:Function, rm?:Function, lstat?:Function, readdir?:Function, readFile?:Function, realpath?:Function},
 *                 readMeminfo?:() => Promise<string>, readTerms?:() => Promise<string>,
 *                 randomTag?:() => string, timers?:{setTimeout:Function, clearTimeout:Function},
 *                 subscription?:object, onChange?:(s:RouterState) => void, dev?:boolean, uid?:number,
 *                 profile?:() => 'kiosk'|'desktop'}}} opts
 *   `subscription` is passed to subscription brains as factory deps (spawn, execFile, bins … — fakes in tests).
 *   `profile` defaults to access/modes.mjs profileOf(settings, env): the kiosk flag wins.
 */
export function createRouter({ loadSettings, deps = {} }) {
  const create = deps.createProvider ?? defaultCreateProvider;
  const clock = deps.clock ?? Date;
  const env = deps.env ?? process.env;
  const fs = {
    mkdir: fsMkdir, rm: fsRm, lstat: fsLstat, readdir: fsReaddir, readFile: fsReadFile, realpath: fsRealpath, ...(deps.fs ?? {}),
  };
  const readMeminfo = deps.readMeminfo ?? (() => fs.readFile('/proc/meminfo', 'utf8'));
  const readTerms = deps.readTerms ?? (() => fs.readFile(brainTermsPath(env), 'utf8').catch(() => ''));
  const randomTag = deps.randomTag ?? (() => randomBytes(8).toString('hex'));
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const onChange = deps.onChange ?? (() => {});
  const uid = deps.uid ?? process.getuid?.();
  const log = deps.log ?? ((msg, fields) => logInfo(msg, fields));
  const profile = deps.profile ?? (() => profileOf(loadSettings(), env));
  /** What the router returns to when no staff session is on: owner on a desktop, else public. */
  const base = () => {
    try {
      return profile() === 'desktop' ? 'owner' : 'public';
    } catch {
      return 'public';
    }
  };
  const baseState = () => ({ audience: base(), operator: null, provider: null, since: clock.now() });

  /** @type {RouterState} The profile's audience from the start (onboarding 2026-12-27): status never
   * flashes `public` on a desktop before start(). base() fails closed to public. */
  let state = baseState();
  /** Staff session extras: operator dir and the long-lived subscription provider. */
  let staff = null; // {dir, ino, dev, provider:null|Provider}
  /** Owner extras, made at the first subscription run: as staff, plus the row the CLI was started with. */
  let owner = null; // {dir, ino, dev, provider:null|Provider, row:null|object, ready:boolean}
  /** The last owner run that took the backup brain: {from, to, model, reason, at}, or null. */
  let lastFallback = null;
  let busy = 0;
  let idleTimer = null;
  /** Why and when the last staff session ended, for Hub ("sign in again"). */
  let lastSignOut = null;

  const changed = () => onChange({ ...state, lastSignOut });

  /** The staff session has reached its hard maximum (R2#9). */
  const expired = () => state.audience === 'staff' && clock.now() - state.since >= STAFF_MAX_S * 1000;

  // One timer covers both limits: it fires at the idle timeout or at the hard
  // maximum, whichever comes first. Touches re-arm only the idle part.
  function armIdle() {
    if (idleTimer) timers.clearTimeout(idleTimer);
    idleTimer = null;
    if (state.audience !== 'staff') return;
    const left = state.since + STAFF_MAX_S * 1000 - clock.now();
    const ms = Math.max(0, Math.min(STAFF_IDLE_S * 1000, left));
    idleTimer = timers.setTimeout(() => {
      idleTimer = null;
      if (busy > 0) return armIdle(); // never sign out mid-run; try again later
      signOut(expired() ? 'max_session' : 'idle').catch(() => {});
      return undefined;
    }, ms);
    idleTimer?.unref?.();
  }

  async function makeOperatorDir() {
    const root = runtimeDir(env);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const dir = operatorDir(randomTag(), env);
    // Non-recursive: fails if it already exists, so the dir is always one we made now.
    await fs.mkdir(dir, { mode: 0o700 });
    const layout = operatorLayout(dir);
    for (const d of [layout.home, layout.cwd, layout.config, join(layout.home, 'tmp')]) {
      await fs.mkdir(d, { recursive: true, mode: 0o700 });
    }
    const st = await fs.lstat(dir);
    return { dir, ino: st.ino, dev: st.dev };
  }

  /** The operator dir is still the one created this session: same inode, a real dir, 0700, ours. */
  async function verifyDir(rec) {
    if (!rec || (staff !== rec && owner !== rec)) return false;
    try {
      const st = await fs.lstat(rec.dir);
      return st.isDirectory() && !st.isSymbolicLink() && st.ino === rec.ino && st.dev === rec.dev
        && (st.mode & 0o077) === 0 && (uid === undefined || st.uid === uid);
    } catch {
      return false;
    }
  }

  async function endStaff() {
    const rec = staff;
    staff = null;
    if (!rec) return;
    if (rec.provider) {
      try {
        await rec.provider.shutdown?.();
      } catch { /* best effort */ }
    }
    await fs.rm(rec.dir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * The owner's persistent dir, made 0700 the first time. Never used when it is a symlink, not a
   * directory, not ours, or open to group or others.
   */
  async function makeOwnerDir() {
    const dir = ownerBrainDir(env);
    await fs.mkdir(stateDir(env), { recursive: true, mode: 0o700 });
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || (uid !== undefined && st.uid !== uid)) {
      throw new Error('owner brain dir is not private');
    }
    const layout = operatorLayout(dir);
    for (const d of [layout.home, layout.cwd, layout.config, join(layout.home, 'tmp')]) {
      await fs.mkdir(d, { recursive: true, mode: 0o700 });
    }
    return { dir, ino: st.ino, dev: st.dev };
  }

  /** The owner's CLI stops (kiosk flag, restart, shutdown); the dir and its sign-in stay (E1). */
  async function endOwner() {
    const rec = owner;
    owner = null;
    if (!rec) return;
    try {
      await rec.provider?.shutdown?.();
    } catch { /* best effort */ }
  }

  /**
   * Outside a staff session, follow the profile: owner on a desktop, public while the kiosk flag
   * exists. Leaving owner ends the owner's CLI at once (public use never keeps it).
   */
  function sync() {
    if (state.audience === 'staff') return;
    const b = base();
    if (b !== 'owner' && owner) endOwner().catch(() => {});
    if (state.audience === b) return;
    state = baseState();
    changed();
  }

  /**
   * End the staff session (if any) and return to the profile's audience (public, or owner on a desktop).
   * @param {string} [reason]  'done' | 'idle' | 'public' | 'shutdown' | 'restart' …
   */
  async function signOut(reason = 'done') {
    if (idleTimer) timers.clearTimeout(idleTimer);
    idleTimer = null;
    const was = state.audience;
    await endStaff();
    const next = baseState();
    if (reason === 'restart' || reason === 'shutdown' || next.audience !== 'owner') await endOwner();
    if (was === 'staff') lastSignOut = { reason, at: new Date(clock.now()).toISOString() };
    state = next;
    // a restart always reports its audience, even when the router already started in it
    if (was !== state.audience || reason === 'restart') changed();
    return { ...state, reason };
  }

  /**
   * Handle the protocol `audience` op (types.md: `{audience:'public'}` or
   * `{audience:'staff', operator, provider}`), sent by Hub after its terms screen.
   * @returns {Promise<RouterState>}
   * @throws {ProviderError} BRAIN_NOT_ALLOWED, TERMS_NOT_ACCEPTED, LOW_MEMORY, PROVIDER_UNAVAILABLE
   */
  async function setAudience(req = {}) {
    if (!REQUEST_AUDIENCES.includes(req.audience)) throw new ProviderError('bad_audience', 'INVALID_REQUEST');
    if (req.audience === 'public') {
      await signOut('public');
      return { ...state };
    }
    const operator = safeText(req.operator, 60);
    const name = req.provider;
    if (!operator) throw new ProviderError('no_operator', 'INVALID_REQUEST');
    if (!PROVIDERS.includes(name)) throw new ProviderError('unknown', 'PROVIDER_UNAVAILABLE');
    if (!providerAllowed(name, 'staff', { dev: deps.dev === true })) throw new ProviderError(name.replace(/-/g, '_'), 'BRAIN_NOT_ALLOWED');

    // One person, one login: a new operator (or brain) ends the previous session first.
    if (state.audience === 'staff') await signOut('switch');
    // A desktop's owner CLI stops while staff works (memory); its dir and sign-in stay for later.
    if (owner?.provider) {
      try {
        await owner.provider.shutdown?.();
      } catch { /* best effort */ }
      owner.provider = null;
      owner.ready = false;
    }

    if (PROVIDER_INFO[name].billing === 'subscription') {
      if (!termsAccepted(await readTerms(), operator, name)) throw new ProviderError(name.replace(/-/g, '_'), 'TERMS_NOT_ACCEPTED');
      let mem = 0;
      try {
        mem = memAvailableMb(await readMeminfo());
      } catch { /* unknown counts as low */ }
      if (mem < SUBSCRIPTION_MIN_AVAIL_MB) throw new ProviderError('low_memory', 'LOW_MEMORY');
      staff = { ...(await makeOperatorDir()), provider: null };
    }
    state = { audience: 'staff', operator, provider: name, since: clock.now() };
    armIdle();
    changed();
    return { ...state };
  }

  /** A usable backup row: an API (or local) brain, never a subscription one; else null. */
  function backupRow(settings) {
    const b = settings?.backupProvider;
    const info = PROVIDER_INFO[b?.name];
    return b && info && info.billing !== 'subscription' && info.billing !== 'none' ? b : null;
  }

  /** The public brain: `provider`, or `backupProvider` when `provider` is a subscription brain (a desktop's, kiosk flag on). */
  function publicRow(settings) {
    const ps = settings?.provider ?? null;
    if (ps && PROVIDER_INFO[ps.name]?.billing === 'subscription') return backupRow(settings) ?? ps;
    return ps;
  }

  /** Settings row for the staff brain: `staffProvider` when it names that brain. */
  function staffSettings(settings) {
    const sp = settings?.staffProvider;
    if (sp && sp.name === state.provider) return sp;
    if (settings?.provider?.name === state.provider) return settings.provider;
    return { name: state.provider, model: '', dataTier: 'unknown' };
  }

  /** Per-run view of the session's subscription provider: close() ends the run, not the CLI. */
  function runView(p) {
    let closed = false;
    busy += 1;
    return {
      name: p.name,
      model: p.model,
      check: () => p.check(),
      next: (input) => p.next(input),
      async close() {
        if (closed) return;
        closed = true;
        busy = Math.max(0, busy - 1);
        await p.close();
        armIdle();
      },
    };
  }

  /**
   * The provider with `row`: the settings row it was made from. A run's gates judge this row for
   * the whole run, so a settings change mid-run never changes the tier of the brain already running.
   */
  function ranOn(p, row) {
    return { ...p, row: row && typeof row === 'object' ? { ...row } : null };
  }

  function counted(p) {
    let closed = false;
    busy += 1;
    return {
      ...p,
      async close() {
        if (closed) return;
        closed = true;
        busy = Math.max(0, busy - 1);
        await p.close();
        if (state.audience === 'staff') armIdle();
      },
    };
  }

  /** LOW_MEMORY unless MemAvailable allows a local model (WAVE3.md §3.2; NYC has about 3.7 GB). */
  async function assertLocalMemory() {
    let mem = 0;
    try {
      mem = memAvailableMb(await readMeminfo());
    } catch { /* unknown counts as low */ }
    if (mem < LOCAL_MIN_AVAIL_MB) throw new ProviderError('low_memory', 'LOW_MEMORY');
  }

  /** MemAvailable is below what a subscription CLI needs (unknown counts as low). */
  async function memLow() {
    try {
      return memAvailableMb(await readMeminfo()) < SUBSCRIPTION_MIN_AVAIL_MB;
    } catch {
      return true;
    }
  }

  /** The owner's brain dir (persistent, E1), opened now if this engine has not yet. */
  async function ownerRec() {
    if (owner && (await verifyDir(owner))) return owner;
    await endOwner();
    owner = { ...(await makeOwnerDir()), provider: null, row: null, ready: false };
    return owner;
  }

  const sameRow = (a, b) => a?.name === b?.name && (a?.model ?? '') === (b?.model ?? '') && (a?.effort ?? '') === (b?.effort ?? '')
    && (a?.login ?? '') === (b?.login ?? '');

  /**
   * The owner's Claude Code config dir, resolved, when the CLI may be named it (onboarding 2026-12-27): a
   * real directory the engine's user owns, closed to writes by others, and apart from Hands' own state and
   * runtime dirs (so no sweep or sign-out of ours can reach it, nor it ours). Else null. Metadata only.
   */
  async function ownerClaudeConfig() {
    try {
      const real = await fs.realpath(ownerClaudeConfigDir(env));
      const st = await fs.lstat(real);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o022) !== 0 || (uid !== undefined && st.uid !== uid)) return null;
      for (const root of [stateDir(env), runtimeDir(env)]) {
        const r = resolve(root);
        if (nested(real, r) || nested(real, await fs.realpath(r).catch(() => r))) return null;
      }
      return real;
    } catch {
      return null;
    }
  }

  /**
   * The owner's subscription brain for one run, or the reason it cannot start (a FALLBACK_REASONS word).
   * @returns {Promise<{p:object}|{reason:string, code:string}>}
   */
  async function ownerSubscription(ps, common) {
    if (!ownerTermsAccepted(await readTerms(), ps.name)) return { reason: 'terms_not_accepted', code: 'TERMS_NOT_ACCEPTED' };
    let rec;
    try {
      rec = await ownerRec();
    } catch {
      return { reason: 'unavailable', code: 'PROVIDER_UNAVAILABLE' };
    }
    // this computer's own login (2026-12-27): the CLI is named the owner's config dir, which must pass now
    let claudeConfig = null;
    if (ownerLogin(ps)) {
      claudeConfig = await ownerClaudeConfig();
      if (!claudeConfig) return { reason: 'unavailable', code: 'PROVIDER_UNAVAILABLE' };
    }
    if (rec.provider && !sameRow(rec.row, ps)) {
      // the owner picked another model, brain or login: a new CLI, same dir (and the same sign-in)
      try {
        await rec.provider.shutdown?.();
      } catch { /* best effort */ }
      rec.provider = null;
      rec.ready = false;
    }
    if (!rec.provider) {
      // the CLI starts only now, so memory is checked now
      if (await memLow()) return { reason: 'low_memory', code: 'LOW_MEMORY' };
      const cfg = claudeConfig;
      const brain = {
        dir: rec.dir,
        operator: 'owner',
        verify: async () => (await verifyDir(rec)) && (!cfg || (await ownerClaudeConfig()) === cfg),
        ...(cfg ? { claudeConfig: cfg } : {}),
      };
      rec.provider = create(ps, { ...common, audience: 'owner', brain, subscription: { ...(deps.subscription ?? {}), profile: 'desktop' } });
      rec.row = { ...ps };
    }
    if (!rec.ready) {
      // a fresh dir has no sign-in until the owner runs the vendor's own (signInEnv); ask the CLI once
      let st = 'ready';
      try {
        st = typeof rec.provider.check === 'function' ? await rec.provider.check() : 'ready';
      } catch {
        st = 'error';
      }
      // 2026-12-26 review: anything but ready (an error, an answer we do not know) takes the backup
      if (st !== 'ready') {
        const reason = FALLBACK_REASONS.includes(st) ? st : 'unavailable';
        return { reason, code: reason === 'unavailable' ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER' };
      }
      rec.ready = true;
    }
    return { p: rec.provider };
  }

  /**
   * The split plan for a run: `{ok:true, step}` or `{ok:false, reason}` (WAVE3.md §3.5).
   * `reason` is `off` when brainSplit is not enabled.
   */
  function splitPlan(settings, planner, audience, erpTarget) {
    const bs = settings?.brainSplit;
    if (bs?.enabled !== true) return { ok: false, reason: 'off' };
    const step = bs.step ?? null;
    const ok = splitAllowed({
      planner, step, audience, erpTarget,
      providerAllowed: (n, a) => providerAllowed(n, a, { dev: deps.dev === true }),
    });
    return ok.ok ? { ok: true, step } : ok;
  }

  /** Wrap the run's provider in a split when the plan allows; otherwise return it as is. */
  async function maybeSplit(p, plannerRow, audience, erpTarget, common) {
    const plan = splitPlan(loadSettings(), plannerRow, audience, erpTarget);
    if (!plan.ok) {
      if (plan.reason !== 'off') log('brain split off for this run', { reason: plan.reason });
      return p;
    }
    let step;
    try {
      if (plan.step.name === 'local') await assertLocalMemory();
      step = create(plan.step, { ...common, audience });
    } catch (e) {
      log('brain split off for this run', { reason: e instanceof ProviderError ? `${e.code}:${e.error}` : 'step_error' });
      return p;
    }
    return createSplitProvider({ planner: p, step, stepErpOk: ERP_TIERS.includes(plan.step.dataTier) });
  }

  /**
   * The Provider for one run. Call close() on it at run end. `slot:'public'` (a preset's brains)
   * gives the public brain even in a staff session. `erpTarget` (the run starts on the ERP) keeps
   * a split off unless both brains are `paid` or `local`; it defaults to true (fail closed, judge
   * P1-J3), so a caller that does not know passes nothing and a free step brain stays off.
   * @param {{slot?:'public'|'staff', erpTarget?:boolean}} [o]
   * @returns {Promise<import('./index.mjs').Provider>}
   * @throws {ProviderError}
   */
  async function providerForRun({ slot, erpTarget = true } = {}) {
    sync();
    const settings = loadSettings();
    const common = { keyring: deps.keyring, fetch: deps.fetch, clock: deps.clock, dev: deps.dev === true };

    // wave 2 (WAVE2.md §1.1 presetBrainSlot): a preset can hold a staff session to the public brain.
    if (state.audience === 'public' || slot === 'public') {
      const ps = publicRow(settings);
      if (ps && PROVIDER_INFO[ps.name]?.billing === 'subscription') {
        throw new ProviderError(SUBSCRIPTION_STAFF_ONLY, 'BRAIN_NOT_ALLOWED');
      }
      if (ps?.name === 'local') await assertLocalMemory();
      return ranOn(counted(await maybeSplit(create(ps, { ...common, audience: 'public' }), ps, 'public', erpTarget, common)), ps);
    }

    if (state.audience === 'owner') {
      const ps = settings?.provider;
      if (PROVIDER_INFO[ps?.name]?.billing !== 'subscription') {
        if (ps?.name === 'local') await assertLocalMemory();
        return ranOn(counted(await maybeSplit(create(ps, { ...common, audience: 'owner' }), ps, 'owner', erpTarget, common)), ps);
      }
      const got = await ownerSubscription(ps, common);
      if (got.p) {
        lastFallback = null;
        return ranOn(await maybeSplit(runView(got.p), ps, 'owner', erpTarget, common), ps);
      }
      // the owner's plan cannot take this run: the backup brain does, and says so (never just fail)
      const bk = backupRow(settings);
      if (!bk) throw new ProviderError(got.reason === 'terms_not_accepted' ? ps.name.replace(/-/g, '_') : got.reason, got.code);
      if (bk.name === 'local') await assertLocalMemory();
      const fallback = { from: ps.name, to: bk.name, model: bk.model ?? '', reason: got.reason };
      lastFallback = { ...fallback, at: new Date(clock.now()).toISOString() };
      log('owner brain fell back for this run', { from: ps.name, to: bk.name, reason: got.reason });
      const p = counted(await maybeSplit(create(bk, { ...common, audience: 'owner' }), bk, 'owner', erpTarget, common));
      return { ...ranOn(p, bk), fallback };
    }

    if (expired()) {
      // R2#9: after 4 hours the operator signs in again, whatever the touches said.
      if (busy === 0) await signOut('max_session');
      else armIdle();
      throw new ProviderError('max_session', 'BRAIN_NOT_ALLOWED');
    }
    const ss = staffSettings(settings);
    if (PROVIDER_INFO[ss.name]?.billing !== 'subscription') {
      if (ss.name === 'local') await assertLocalMemory();
      return ranOn(counted(await maybeSplit(create(ss, { ...common, audience: 'staff' }), ss, 'staff', erpTarget, common)), ss);
    }
    const rec = staff;
    if (!rec || !(await verifyDir(rec))) {
      await signOut('dir_changed');
      throw new ProviderError('unavailable', 'PROVIDER_UNAVAILABLE');
    }
    if (!rec.provider) {
      // Memory may have dropped since sign-in; the CLI starts only now.
      let mem = 0;
      try {
        mem = memAvailableMb(await readMeminfo());
      } catch { /* unknown counts as low */ }
      if (mem < SUBSCRIPTION_MIN_AVAIL_MB) throw new ProviderError('low_memory', 'LOW_MEMORY');
      const brain = { dir: rec.dir, operator: state.operator, verify: () => verifyDir(rec) };
      rec.provider = create(ss, { ...common, audience: 'staff', brain, subscription: deps.subscription });
    }
    return ranOn(await maybeSplit(runView(rec.provider), ss, 'staff', erpTarget, common), ss);
  }

  return {
    /** Current audience, operator and staff brain. */
    state: () => {
      sync();
      return { ...state };
    },
    setAudience,
    providerForRun,
    /**
     * Settings row ({name, model, dataTier}) of the brain providerForRun() would
     * use now. The ERP tier gate and status read this, so they judge the brain
     * that actually runs, not settings.providerFor's guess.
     */
    runSettings({ slot } = {}) {
      sync();
      const settings = loadSettings();
      if (slot === 'public') return publicRow(settings);
      if (state.audience === 'staff') return staffSettings(settings);
      return state.audience === 'owner' ? settings?.provider ?? null : publicRow(settings);
    },
    /**
     * wave 3 (WAVE3.md §3.5): the step brain's settings row when a run now would be split, else null.
     * Status shows both model names from this and runSettings(). `erpTarget` defaults to true, as
     * in providerForRun().
     */
    splitSettings({ slot, erpTarget = true } = {}) {
      sync();
      const settings = loadSettings();
      const audience = slot === 'public' ? 'public' : state.audience;
      const planner = audience === 'staff' ? staffSettings(settings) : audience === 'owner' ? settings?.provider ?? null : publicRow(settings);
      const plan = splitPlan(settings, planner, audience, erpTarget);
      return plan.ok ? { ...plan.step } : null;
    },
    /** Why and when the last staff session ended ({reason, at}), or null. */
    lastSignOut: () => (lastSignOut ? { ...lastSignOut } : null),
    /** The latest owner run that took the backup brain ({from, to, model, reason, at}), or null once the plan runs again. */
    lastFallback: () => (lastFallback ? { ...lastFallback } : null),
    /** A trusted touch or a run step: restarts the staff idle timer (never past the hard maximum). */
    touch() {
      if (state.audience === 'staff') armIdle();
    },
    /** The operator pressed Done in Hub. */
    done: () => signOut('done'),
    signOut,
    /**
     * Environment for Hub to run the vendor's own sign-in (`claude auth login`,
     * `codex login --device-auth`) into the operator dir, or null outside a
     * subscription staff session. Hands never sees what is typed there.
     */
    signInEnv() {
      sync();
      let rec;
      let name;
      if (state.audience === 'owner') {
        // owner: the dir prepareOwner() made, for the subscription brain the settings name. Never on this
        // computer's own login (2026-12-27): the owner signs in to their own `claude`, not into a dir of ours.
        const row = loadSettings()?.provider;
        name = row?.name;
        if (!owner || PROVIDER_INFO[name]?.billing !== 'subscription' || ownerLogin(row)) return null;
        rec = owner;
        rec.ready = false; // ask the CLI again on the next run
      } else {
        if (!staff || state.audience !== 'staff' || expired()) return null;
        rec = staff;
        name = state.provider;
      }
      const layout = operatorLayout(rec.dir);
      const out = { cwd: layout.cwd, env: brainEnv(name, layout, env) };
      // The vendor's own sign-in, unmodified. Hub runs it in a terminal with exactly this env.
      const kind = name === 'claude-code' ? 'claude' : 'codex';
      const bin = (deps.resolveBin ?? resolveBin)(kind, env.PATH ?? '');
      out.argv = bin ? (kind === 'claude' ? [bin, 'auth', 'login', '--claudeai'] : [bin, 'login', '--device-auth']) : null;
      return out;
    },
    /**
     * Owner audience: make the owner's operator dir now (if there is none), so Hub can run the
     * vendor's sign-in before the first run. False outside owner or without a subscription brain.
     */
    async prepareOwner() {
      sync();
      if (state.audience !== 'owner' || PROVIDER_INFO[loadSettings()?.provider?.name]?.billing !== 'subscription') return false;
      await ownerRec();
      return true;
    },
    /** Engine start: sweep operator dirs left by an earlier engine (restart = sign-out). */
    async start() {
      let names = [];
      try {
        names = await fs.readdir(runtimeDir(env));
      } catch { /* no runtime dir yet */ }
      for (const n of names) {
        if (OPERATOR_DIR_RE.test(n)) await fs.rm(join(runtimeDir(env), n), { recursive: true, force: true }).catch(() => {});
      }
      await signOut('restart');
    },
    /** Engine stop. */
    close: () => signOut('shutdown'),
  };
}
