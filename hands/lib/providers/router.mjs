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

import { randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  mkdir as fsMkdir, rm as fsRm, lstat as fsLstat, readdir as fsReaddir, readFile as fsReadFile,
} from 'node:fs/promises';
import { PROVIDER_INFO, PROVIDERS, AUDIENCES, STAFF_IDLE_S, STAFF_MAX_S, SUBSCRIPTION_MIN_AVAIL_MB } from '../protocol.mjs';
import { runtimeDir, operatorDir, brainTermsPath } from '../paths.mjs';
import { providerAllowed } from '../risk/floor.mjs';
import { safeText, info as logInfo } from '../log.mjs';
import { ProviderError } from './errors.mjs';
import { createProvider as defaultCreateProvider } from './index.mjs';
import { operatorLayout, brainEnv, resolveBin } from './subscription.mjs';
import { LOCAL_MIN_AVAIL_MB } from './local.mjs';
import { createSplitProvider, splitAllowed, ERP_TIERS } from './split.mjs';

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

/** MemAvailable in MB from /proc/meminfo text, or 0. */
export function memAvailableMb(meminfo) {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(String(meminfo));
  return m ? Math.floor(Number(m[1]) / 1024) : 0;
}

/**
 * @typedef {{audience:'public'|'staff', operator:string|null, provider:string|null, since:number}} RouterState
 */

/**
 * @param {{loadSettings:() => object,
 *          deps?:{createProvider?:Function, keyring?:object, fetch?:typeof fetch,
 *                 clock?:{now():number}, env?:NodeJS.ProcessEnv,
 *                 fs?:{mkdir?:Function, rm?:Function, lstat?:Function, readdir?:Function, readFile?:Function},
 *                 readMeminfo?:() => Promise<string>, readTerms?:() => Promise<string>,
 *                 randomTag?:() => string, timers?:{setTimeout:Function, clearTimeout:Function},
 *                 subscription?:object, onChange?:(s:RouterState) => void, dev?:boolean, uid?:number}}} opts
 *   `subscription` is passed to subscription brains as factory deps (spawn, execFile, bins … — fakes in tests).
 */
export function createRouter({ loadSettings, deps = {} }) {
  const create = deps.createProvider ?? defaultCreateProvider;
  const clock = deps.clock ?? Date;
  const env = deps.env ?? process.env;
  const fs = {
    mkdir: fsMkdir, rm: fsRm, lstat: fsLstat, readdir: fsReaddir, readFile: fsReadFile, ...(deps.fs ?? {}),
  };
  const readMeminfo = deps.readMeminfo ?? (() => fs.readFile('/proc/meminfo', 'utf8'));
  const readTerms = deps.readTerms ?? (() => fs.readFile(brainTermsPath(env), 'utf8').catch(() => ''));
  const randomTag = deps.randomTag ?? (() => randomBytes(8).toString('hex'));
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const onChange = deps.onChange ?? (() => {});
  const uid = deps.uid ?? process.getuid?.();
  const log = deps.log ?? ((msg, fields) => logInfo(msg, fields));

  /** @type {RouterState} */
  let state = { audience: 'public', operator: null, provider: null, since: clock.now() };
  /** Staff session extras: operator dir and the long-lived subscription provider. */
  let staff = null; // {dir, ino, dev, provider:null|Provider}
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
    if (!rec || staff !== rec) return false;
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
   * End the staff session (if any) and return to public.
   * @param {string} [reason]  'done' | 'idle' | 'public' | 'shutdown' | 'restart' …
   */
  async function signOut(reason = 'done') {
    if (idleTimer) timers.clearTimeout(idleTimer);
    idleTimer = null;
    const wasStaff = state.audience === 'staff';
    await endStaff();
    if (wasStaff) lastSignOut = { reason, at: new Date(clock.now()).toISOString() };
    state = { audience: 'public', operator: null, provider: null, since: clock.now() };
    if (wasStaff) changed();
    return { ...state, reason };
  }

  /**
   * Handle the protocol `audience` op (types.md: `{audience:'public'}` or
   * `{audience:'staff', operator, provider}`), sent by Hub after its terms screen.
   * @returns {Promise<RouterState>}
   * @throws {ProviderError} BRAIN_NOT_ALLOWED, TERMS_NOT_ACCEPTED, LOW_MEMORY, PROVIDER_UNAVAILABLE
   */
  async function setAudience(req = {}) {
    if (!AUDIENCES.includes(req.audience)) throw new ProviderError('bad_audience', 'INVALID_REQUEST');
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
    const settings = loadSettings();
    const common = { keyring: deps.keyring, fetch: deps.fetch, clock: deps.clock, dev: deps.dev === true };

    // wave 2 (WAVE2.md §1.1 presetBrainSlot): a preset can hold a staff session to the public brain.
    if (state.audience === 'public' || slot === 'public') {
      const ps = settings?.provider;
      if (ps && PROVIDER_INFO[ps.name]?.billing === 'subscription') {
        throw new ProviderError(SUBSCRIPTION_STAFF_ONLY, 'BRAIN_NOT_ALLOWED');
      }
      if (ps?.name === 'local') await assertLocalMemory();
      return counted(await maybeSplit(create(ps, { ...common, audience: 'public' }), ps, 'public', erpTarget, common));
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
      return counted(await maybeSplit(create(ss, { ...common, audience: 'staff' }), ss, 'staff', erpTarget, common));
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
    return maybeSplit(runView(rec.provider), ss, 'staff', erpTarget, common);
  }

  return {
    /** Current audience, operator and staff brain. */
    state: () => ({ ...state }),
    setAudience,
    providerForRun,
    /**
     * Settings row ({name, model, dataTier}) of the brain providerForRun() would
     * use now. The ERP tier gate and status read this, so they judge the brain
     * that actually runs, not settings.providerFor's guess.
     */
    runSettings({ slot } = {}) {
      const settings = loadSettings();
      return state.audience === 'staff' && slot !== 'public' ? staffSettings(settings) : settings?.provider ?? null;
    },
    /**
     * wave 3 (WAVE3.md §3.5): the step brain's settings row when a run now would be split, else null.
     * Status shows both model names from this and runSettings(). `erpTarget` defaults to true, as
     * in providerForRun().
     */
    splitSettings({ slot, erpTarget = true } = {}) {
      const settings = loadSettings();
      const audience = state.audience === 'staff' && slot !== 'public' ? 'staff' : 'public';
      const planner = audience === 'staff' ? staffSettings(settings) : settings?.provider ?? null;
      const plan = splitPlan(settings, planner, audience, erpTarget);
      return plan.ok ? { ...plan.step } : null;
    },
    /** Why and when the last staff session ended ({reason, at}), or null. */
    lastSignOut: () => (lastSignOut ? { ...lastSignOut } : null),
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
      if (!staff || state.audience !== 'staff' || expired()) return null;
      const layout = operatorLayout(staff.dir);
      const out = { cwd: layout.cwd, env: brainEnv(state.provider, layout, env) };
      // The vendor's own sign-in, unmodified. Hub runs it in a terminal with exactly this env.
      const kind = state.provider === 'claude-code' ? 'claude' : 'codex';
      const bin = (deps.resolveBin ?? resolveBin)(kind, env.PATH ?? '');
      out.argv = bin ? (kind === 'claude' ? [bin, 'auth', 'login', '--claudeai'] : [bin, 'login', '--device-auth']) : null;
      return out;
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
