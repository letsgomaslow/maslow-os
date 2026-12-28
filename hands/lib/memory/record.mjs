// Saved steps, lane `memory` (design/WAVE2.md §2.1): a finished run becomes a procedure.
//
// The integrator calls `step()` after each settled step of a run and `finish()` when the
// run ends. Typed text stays in this closure only until finish(), which turns every typed
// value into a slot and drops the rest. Nothing is recorded for a run that failed, was
// stopped, ran in Guide or dry run, touched a login page, or has more than
// MAX_PROCEDURE_STEPS steps, or called a Maslow Connect tool (connections v1); refused and
// failed steps are left out of the procedure.

import { randomBytes } from 'node:crypto';
import { safeText } from '../log.mjs';
import {
  templateWith, keyOf, normalizeValue, containsValue, replaceValue, scrub, PLACEHOLDER_RE,
  MAX_TEMPLATE_CHARS,
} from './intent.mjs';
import { locatorFor, pathPatternOf } from './locate.mjs';
import { isConnectName } from '../connect/connect.mjs';

/** A procedure has at most this many steps (WAVE2 §2.1). */
export const MAX_PROCEDURE_STEPS = 40;
/** Longest step intent and title. */
export const INTENT_CHARS = 80;
/** Step kinds a procedure may hold (types.md Action kinds a Do run settles). */
export const STEP_KINDS = Object.freeze([
  'click', 'type', 'key', 'scroll', 'navigate', 'erp_read', 'ask', 'done',
  'click_at', 'drag', 'press', 'type_text', 'scroll_at', 'look', 'focus_window', 'lookup', 'tool',
]);
/** Typed values shorter than this are not checked for in the stored JSON. */
const GUARD_MIN_CHARS = 3;

/** String leaves of tool arguments (MCP and adapter tools), depth-limited. */
function stringLeaves(v, out = [], d = 0) {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object' && d < 6) for (const x of Array.isArray(v) ? v : Object.values(v)) stringLeaves(x, out, d + 1);
  return out;
}

/** Typed values of one action (the text it enters; every string an outside tool gets). */
function typedOf(action) {
  if ((action.kind === 'type' || action.kind === 'type_text') && typeof action.text === 'string') return [action.text];
  if (action.kind === 'tool') return stringLeaves(action.args ?? {});
  return [];
}

/**
 * @param {{appId:string, request:string, route?:'dom'|'desktop'|'mcp', clock?:{now():number}}} o
 * @returns {{step(s:{action:object, snapshot?:object, element?:object, label?:object|string|null,
 *                    assessment?:{level:string}, ok?:boolean}):void,
 *            finish(r:{ok:boolean, code?:string|null, mode:string}):object|null}}
 */
export function createRecorder({ appId, request, route = 'dom', clock = { now: () => Date.now() } } = {}) {
  let raw = [];
  let refused = null;
  let origin = null;
  let firstUrl = '';
  let appVersion = null;
  const toolVia = route === 'mcp' || String(appId ?? '').startsWith('mcp:') ? 'mcp' : 'adapter';

  return {
    step({ action, snapshot, element, label, assessment, ok } = {}) {
      if (refused || !action || !STEP_KINDS.includes(action.kind)) return;
      // A login page is never part of a procedure, and neither is the run around it.
      if (snapshot?.login) {
        refused = 'login_page';
        return;
      }
      // connections v1 (M1): a Maslow Connect tool's arguments and results are the owner's account
      // data; such a step is never saved, and neither is the run around it
      if (action.kind === 'tool' && isConnectName(action.name)) {
        refused = 'connect';
        return;
      }
      // Refused and failed steps are left out (the brain tried something else).
      if (assessment?.level === 'block' || ok === false) return;
      if (raw.length >= MAX_PROCEDURE_STEPS + 1) {
        refused = 'too_long';
        return;
      }
      if (origin === null && typeof snapshot?.origin === 'string') {
        origin = snapshot.origin;
        firstUrl = typeof snapshot.url === 'string' ? snapshot.url : '';
        if (typeof snapshot.appVersion === 'string') appVersion = safeText(snapshot.appVersion, 32) || null;
      }
      // The locator is taken now: the snapshot is the one the step was done on.
      const locator = locatorFor(action, { snapshot, element, label, toolVia });
      raw.push({
        action: { ...action, args: action.args ? structuredClone(action.args) : undefined },
        locator,
        url: typeof snapshot?.url === 'string' ? snapshot.url : '',
        write: assessment?.level === 'confirm',
      });
    },

    finish({ ok, code = null, mode } = {}) {
      const steps = raw;
      raw = [];
      if (!ok || code || mode !== 'do' || refused || !steps.length) return null;
      return build(steps);
    },
  };

  function build(rawSteps) {
    if (rawSteps.at(-1).action.kind !== 'done') rawSteps.push({ action: { kind: 'done' }, locator: { via: 'nav' }, url: '', write: false });
    if (rawSteps.length > MAX_PROCEDURE_STEPS) return null;
    const typed = rawSteps.flatMap((r) => typedOf(r.action)).filter((v) => typeof v === 'string' && v.trim());
    const t = templateWith(request, typed);
    if (t.unlearnable.length || !t.template || t.template.length > MAX_TEMPLATE_CHARS) return null;

    const slotByValue = new Map(t.slots.map((s) => [normalizeValue(s.value), s.name]));
    const askByValue = new Map();
    const slotFor = (v) => {
      const k = normalizeValue(v);
      if (slotByValue.has(k)) return slotByValue.get(k);
      if (!askByValue.has(k)) askByValue.set(k, `ask${askByValue.size + 1}`);
      return askByValue.get(k);
    };
    const slotValues = t.slots.map((s) => s.value);
    const all = [...typed, ...slotValues];
    const longestFirst = (xs) => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
    const replaceables = longestFirst(all);
    const mentions = (s) => replaceables.some((v) => containsValue(s, v));
    /** A name with every typed or slot value replaced by its slot. */
    const templated = (s) => {
      let out = String(s);
      for (const v of replaceables) if (containsValue(out, v)) out = replaceValue(out, v, `{${slotFor(v)}}`);
      return out;
    };
    /** A tool argument value: whole strings become slots; numbers equal to a slot value too. */
    const argTemplate = (v, d = 0) => {
      if (typeof v === 'string') return `{${slotFor(v)}}`;
      if (typeof v === 'number' && slotByValue.has(normalizeValue(String(v)))) return { $slot: slotByValue.get(normalizeValue(String(v))), type: 'number' };
      if (Array.isArray(v)) return d < 6 ? v.map((x) => argTemplate(x, d + 1)) : [];
      if (v && typeof v === 'object') return d < 6 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, argTemplate(x, d + 1)])) : {};
      return v;
    };

    const steps = rawSteps.map((r, j) => {
      const a = r.action;
      let locator = { ...r.locator };
      if (locator.via === 'dom' || locator.via === 'atspi') {
        locator.name = templated(locator.name);
        if (locator.attrs) locator.attrs = Object.fromEntries(Object.entries(locator.attrs).filter(([, v]) => !mentions(v)));
        if (Array.isArray(locator.path) && locator.path.some(([, n]) => mentions(n))) locator.path = [];
      }
      const args = {};
      switch (a.kind) {
        case 'type':
        case 'type_text':
          args.text = `{${slotFor(a.text)}}`;
          if (a.kind === 'type_text') args.effect = a.effect;
          break;
        case 'key':
          args.key = a.key;
          break;
        case 'press':
          args.combo = a.combo;
          args.effect = a.effect;
          break;
        case 'scroll':
          args.dir = a.dir;
          break;
        case 'navigate':
          if (a.link === 'start') args.link = 'start';
          break;
        case 'click':
        case 'click_at':
          if (typeof a.effect === 'string') args.effect = a.effect;
          break;
        case 'tool':
          args.tool = a.name;
          args.toolArgs = argTemplate(a.args ?? {});
          break;
        default:
          break;
      }
      if (locator.via === 'brain') {
        // Nothing of a brain step is replayed: keep only what it was for.
        for (const k of Object.keys(args)) delete args[k];
        locator = { via: 'brain' };
      }
      const pathPattern = r.url ? pathPatternOf(r.url, { values: all }) : '';
      return {
        n: j + 1,
        kind: a.kind,
        write: r.write === true,
        locator,
        args,
        expect: pathPattern ? { pathPattern } : {},
        intent: safeText(scrub(a.say ?? '', all), INTENT_CHARS),
      };
    });

    // Nothing to replay: every step would go back to the brain.
    if (!steps.some((s) => s.kind !== 'done' && s.locator.via !== 'brain')) return null;

    const now = new Date(clock.now()).toISOString();
    const kinds = Object.fromEntries(t.slots.map((s) => [s.name, s.kind]));
    const p = {
      v: 1,
      id: `p_${randomBytes(6).toString('hex')}`,
      appId: String(appId),
      key: keyOf(String(appId), t.template),
      title: safeText(t.template.replace(PLACEHOLDER_RE, '…'), INTENT_CHARS),
      intent: { template: t.template, slots: t.slots.map((s) => s.name), kinds },
      match: { origin: origin ?? String(appId), pathPattern: firstUrl ? pathPatternOf(firstUrl, { values: all }) : '', appVersion },
      steps,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      uses: 0,
      heals: 0,
      lastOk: null,
    };
    // Belt and braces: no typed text anywhere in what is stored.
    const json = JSON.stringify({ title: p.title, intent: p.intent, match: p.match, steps: p.steps });
    if (typed.some((v) => v.trim().length >= GUARD_MIN_CHARS && containsValue(json, v.trim()))) return null;
    return p;
  }
}
