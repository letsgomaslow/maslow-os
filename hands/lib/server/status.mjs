// status.json for Hub (DESIGN.md §4.2; types.md `Status`).
//
// Written atomically (temp file + rename, 0600) on every change. While a run
// is active it is also rewritten every STATUS_HEARTBEAT_S so Hub can tell a
// hung engine (updatedAt older than STATUS_STALE_S) from a quiet one; an idle
// engine writes nothing on a timer.

import * as nodeFs from 'node:fs';
import { dirname } from 'node:path';
import { STATUS_HEARTBEAT_S, STATUS_STATES, SETTINGS_WAVE, SPEECH_STATES, SPEECH_HEARD_MAX, LIVE_STATES, PENDING_CONFIRM_MAX } from '../protocol.mjs';
import { safeText } from '../log.mjs';

/**
 * Write `obj` as JSON to `path` atomically, mode 0600, directory 0700.
 * @param {object} obj
 * @param {{path:string, fs?:object, pid?:number}} opts
 */
export function writeStatus(obj, { path, fs = nodeFs, pid = process.pid }) {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, path);
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * status.speech.pending_confirm as Hub and the overlay get it: {summary, expires_at} (engine clock
 * ms), the summary plain text and capped, or null when it is not one.
 * @param {unknown} pc
 */
export function pendingConfirm(pc) {
  if (!pc || typeof pc !== 'object' || typeof pc.summary !== 'string' || !pc.summary || !Number.isFinite(pc.expires_at)) return null;
  return { summary: safeText(pc.summary, PENDING_CONFIRM_MAX), expires_at: pc.expires_at };
}

/**
 * The engine's status record and its writer.
 * @param {{path:string, version?:string, fs?:object, pid?:number, clock?:{now():number},
 *          timers?:{setInterval:Function, clearInterval:Function}, onError?:(e:unknown) => void}} opts
 * @returns {{update(patch:object):object, view(patch?:object):object, get():object, runActive(on:boolean):void, close():void}}
 */
export function createStatus({ path, version = '0.1.0', fs = nodeFs, pid = process.pid, clock = Date, timers = { setInterval, clearInterval }, onError = () => {} }) {
  const now = clock.now();
  /** @type {object} types.md Status */
  let status = {
    schemaVersion: 1,
    pid,
    version,
    // final judge F3: the settings this engine reads; Hub keeps newer options locked without it
    settingsWave: SETTINGS_WAVE,
    // voice-wire review2 N2: this engine reads `speech.live`; Hub writes that block only when it says so
    speechLive: true,
    // connections v1 (C3): this engine reads mcpServers' source/connectId/audience owner and
    // knowledge.mcpShare; Hub writes them only when it says so
    connectKeys: true,
    // onboarding 2026-12-27: this engine reads `provider.login` ("computer": the owner's own Claude Code
    // login, router.mjs ownerLogin); Hub writes it only when it says so
    claudeLogin: true,
    state: 'idle',
    startedAt: iso(now),
    updatedAt: iso(now),
    settingsRevision: null,
    settingsError: null,
    audience: 'public',
    operator: null,
    browser: { state: 'not_running' },
    provider: { name: '', model: '', state: 'unchecked', checkedAt: null },
    run: null,
    // HUB-PLAN-2026-12-24 Phase 4: push-to-talk (lib/speech/index.mjs)
    speech: { enabled: false, state: 'idle', heard: null, error: null },
  };
  let beat = null;

  function merge(patch) {
    const next = { ...status, ...patch };
    if (!STATUS_STATES.includes(next.state)) next.state = 'error';
    if (next.settingsError) next.settingsError = safeText(next.settingsError, 120);
    if (next.operator) next.operator = safeText(next.operator, 60);
    if (next.run) next.run = { ...next.run, summary: next.run.summary ? safeText(next.run.summary, 40) : null };
    if (next.speech) {
      const sp = next.speech;
      next.speech = {
        enabled: sp.enabled === true,
        state: SPEECH_STATES.includes(sp.state) ? sp.state : 'error',
        heard: typeof sp.heard === 'string' && sp.heard ? safeText(sp.heard, SPEECH_HEARD_MAX) : null,
        error: typeof sp.error === 'string' && sp.error ? safeText(sp.error, 30) : null,
        // Hands Live (WIRING.md 1): the realtime session's state, and a spoken start or change waiting for a yes
        ...(sp.live !== undefined ? { live: LIVE_STATES.includes(sp.live) ? sp.live : 'off' } : {}),
        ...(pendingConfirm(sp.pending_confirm) ? { pending_confirm: pendingConfirm(sp.pending_confirm) } : {}),
      };
    }
    return next;
  }

  function flush() {
    status.updatedAt = iso(clock.now());
    try {
      writeStatus(status, { path, fs, pid });
    } catch (e) {
      onError(e); // a full disk must not stop the engine
    }
  }

  return {
    /**
     * Merge `patch` (shallow; `run` replaced whole) and write. Strings that
     * reach Hub are safeText'd here; `run.summary` must be a category word.
     */
    update(patch) {
      status = merge(patch);
      flush();
      return { ...status };
    },
    /** What update(patch) would hold, without writing (for `status` polls). */
    view: (patch = {}) => JSON.parse(JSON.stringify(merge(patch))),
    get: () => JSON.parse(JSON.stringify(status)),
    /** Start or stop the 10 s rewrite (only while a run is active). */
    runActive(on) {
      if (on && !beat) {
        beat = timers.setInterval(flush, STATUS_HEARTBEAT_S * 1000);
        beat?.unref?.();
      } else if (!on && beat) {
        timers.clearInterval(beat);
        beat = null;
      }
    },
    close() {
      if (beat) timers.clearInterval(beat);
      beat = null;
    },
  };
}
