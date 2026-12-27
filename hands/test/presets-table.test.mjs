// Wave 2 lane `modes`: the preset table, owner-preset validation, the boot floor and the switch
// matrix (design/WAVE2.md §1.1-§1.3).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESET_IDS, BUILTIN_PRESETS, KIOSK_BOOT_PRESETS, MAX_CUSTOM_PRESETS,
  defaultsPresets, validatePresets, presetsFor, presetById, builtinForAccess, isNarrowerOrEqual,
  canSwitch, presetAllowsTarget, presetAllowsStart, presetBrainSlot, presetVoice, presetUi,
} from '../lib/access/presets.mjs';
import { MODES } from '../lib/protocol.mjs';
import { ACCESS_MODES, PROFILE_MODES, SLOT_WORKSPACE_IDS } from '../lib/access/modes.mjs';

const ids = (profile, settings) => presetsFor(profile, settings).map((p) => p.id);
const custom = (c, boot) => ({ presets: { ...(boot ? { boot } : {}), custom: [c] } });

test('the built-in table, per profile', () => {
  assert.deepEqual(PRESET_IDS, ['lockdown', 'browser', 'presenter', 'staff_desktop', 'desktop', 'open']);
  assert.deepEqual(KIOSK_BOOT_PRESETS, ['lockdown', 'browser']);
  assert.ok(Object.isFrozen(BUILTIN_PRESETS) && Object.isFrozen(BUILTIN_PRESETS.browser));
  assert.ok(Object.isFrozen(BUILTIN_PRESETS.browser.handsModes));
  assert.deepEqual(ids('kiosk'), ['lockdown', 'browser', 'presenter', 'staff_desktop']);
  assert.deepEqual(ids('desktop'), ['lockdown', 'browser', 'desktop', 'open']);
  assert.deepEqual(ids('nonsense'), ids('kiosk'), 'an unknown profile is a kiosk');

  const k = Object.fromEntries(presetsFor('kiosk').map((p) => [p.id, p]));
  const d = Object.fromEntries(presetsFor('desktop').map((p) => [p.id, p]));
  assert.equal(k.lockdown.label, 'Visitors, show only');
  assert.deepEqual(k.lockdown.handsModes, ['guide']);
  assert.equal(k.lockdown.access, 'browser');
  assert.deepEqual([k.lockdown.voice, k.lockdown.approvals, k.lockdown.mcp, k.lockdown.memory, k.lockdown.brains], ['narrow', 'none', 'off', 'off', 'public']);
  assert.deepEqual(k.browser.handsModes, ['guide', 'do', 'dry_run']);
  assert.equal(k.browser.voice, 'narrow', 'kiosk browser voice is narrow');
  assert.equal(d.browser.voice, 'full', 'desktop browser voice is full');
  assert.deepEqual([k.browser.approvals, k.browser.mcp, k.browser.memory, k.browser.brains], ['anyone', 'staff', 'record', 'staff']);
  assert.equal(k.presenter.access, 'presenter');
  assert.deepEqual(k.presenter.handsModes, ['guide', 'do']);
  assert.deepEqual(k.presenter.workspaces, [...SLOT_WORKSPACE_IDS]);
  assert.equal(k.presenter.needsPresenter, true);
  assert.equal(k.staff_desktop.access, 'full_desktop');
  assert.equal(k.staff_desktop.staff, true);
  assert.equal(k.staff_desktop.approvals, 'staff');
  assert.deepEqual(k.staff_desktop.handsModes, [...MODES]);
  assert.equal(k.staff_desktop.workspaces, null, 'workspace 1 is left to the access mode');
  assert.deepEqual([d.desktop.access, d.desktop.approvals, d.desktop.mcp, d.desktop.brains, d.desktop.voice], ['full_desktop', 'anyone', 'on', 'any', 'full']);
  for (const p of [...presetsFor('kiosk'), ...presetsFor('desktop')]) {
    assert.ok(ACCESS_MODES.includes(p.access));
    assert.equal(p.base, p.id);
    assert.equal(p.builtin, true);
  }
  // every built-in's access mode is one its profile has
  for (const prof of ['kiosk', 'desktop']) for (const p of presetsFor(prof)) assert.ok(PROFILE_MODES[prof].includes(p.access), `${prof} ${p.id}`);
  // presetsFor returns copies: mutating one does not touch the table
  k.browser.handsModes.push('x');
  assert.deepEqual(presetById('browser', 'kiosk').handsModes, ['guide', 'do', 'dry_run']);
});

test('defaults, presetById, builtinForAccess, presetVoice and presetUi', () => {
  assert.deepEqual(defaultsPresets('kiosk'), { boot: 'browser', custom: [] });
  // 2026-12-25 (owner): desktop is full control, so a desktop boots Open; a kiosk is unchanged
  assert.deepEqual(defaultsPresets('desktop'), { boot: 'open', custom: [] });
  assert.equal(presetById('presenter', 'desktop'), null);
  assert.equal(presetById('desktop', 'kiosk'), null);
  assert.equal(presetById(undefined, 'kiosk'), null);
  assert.equal(presetById('__proto__', 'kiosk'), null);
  assert.equal(builtinForAccess('browser', 'kiosk').id, 'browser');
  assert.equal(builtinForAccess('presenter', 'kiosk').id, 'presenter');
  assert.equal(builtinForAccess('presenter', 'desktop'), null);
  assert.equal(builtinForAccess('full_desktop', 'kiosk').id, 'staff_desktop');
  assert.equal(builtinForAccess('full_desktop', 'desktop').id, 'desktop');
  assert.equal(builtinForAccess('root', 'kiosk'), null);
  assert.equal(presetVoice(BUILTIN_PRESETS.browser, 'kiosk'), 'narrow');
  assert.equal(presetVoice(BUILTIN_PRESETS.browser, 'desktop'), 'full');
  assert.equal(presetVoice({ voice: 'loud' }, 'kiosk'), 'off', 'unknown is the narrowest');
  assert.equal(presetVoice(null, 'kiosk'), 'off');
  assert.deepEqual(presetUi(presetById('lockdown', 'kiosk')), { id: 'lockdown', label: 'Visitors, show only' });
  assert.deepEqual(presetUi(null), { id: null, label: '' });
});

test('owner presets: shape, ids, count and labels', () => {
  const ok = { id: 'c-front-desk', label: 'Front desk', base: 'browser', handsModes: ['guide'] };
  assert.deepEqual(validatePresets(undefined), []);
  assert.deepEqual(validatePresets({ custom: [ok] }), []);
  assert.deepEqual(validatePresets(null), ['presets: not an object']);
  assert.deepEqual(validatePresets([]), ['presets: not an object']);
  assert.deepEqual(validatePresets({ wide: true }), ['presets.wide: unknown key']);
  assert.deepEqual(validatePresets({ custom: {} }), ['presets.custom: not a list']);
  assert.deepEqual(validatePresets({ custom: [ok] }, { profile: 'tablet' }), ['profile: unknown']);
  const v = (c) => validatePresets({ custom: [c] });
  assert.match(v({ ...ok, id: 'front' }).join(), /id: must be c-/);
  assert.match(v({ ...ok, id: 'c-Front' }).join(), /id: must be c-/);
  assert.match(v({ ...ok, id: 'browser' }).join(), /id: must be c-/);
  assert.match(validatePresets({ custom: [ok, { ...ok }] }).join(), /custom\[1\]\.id: duplicate/);
  assert.match(v({ ...ok, label: '' }).join(), /label/);
  assert.match(v({ ...ok, label: 'x'.repeat(33) }).join(), /label/);
  assert.match(v({ ...ok, label: 'a\u0007b' }).join(), /label/);
  assert.match(v({ ...ok, base: 'c-other' }).join(), /base: not a built-in kiosk preset/);
  assert.match(v({ ...ok, base: 'desktop' }).join(), /base: not a built-in kiosk preset/);
  assert.match(v({ ...ok, access: 'full_desktop' }).join(), /access: unknown key/);
  assert.match(v({ ...ok, staff: false }).join(), /staff: unknown key/);
  assert.match(v({ ...ok, brains: 'public' }).join(), /brains: unknown key/);
  assert.match(v('x').join(), /not an object/);
  const seven = Array.from({ length: MAX_CUSTOM_PRESETS + 1 }, (_, i) => ({ ...ok, id: `c-p${i}` }));
  assert.match(validatePresets({ custom: seven }).join(), /more than 6/);
  assert.equal(presetsFor('kiosk', { presets: { custom: seven } }).length, 4 + MAX_CUSTOM_PRESETS, 'only the first six are offered');
});

test('owner presets are narrowing only, field by field', () => {
  const v = (extra, base = 'browser', profile = 'kiosk') =>
    validatePresets({ custom: [{ id: 'c-x', label: 'X', base, ...extra }] }, { profile });
  // handsModes
  assert.deepEqual(v({ handsModes: ['guide', 'do'] }), []);
  assert.match(v({ handsModes: ['guide', 'do'] }, 'lockdown').join(), /handsModes: wider than lockdown/);
  assert.match(v({ handsModes: [] }).join(), /not a list of Hands modes/);
  assert.match(v({ handsModes: ['guide', 'guide'] }).join(), /not a list of Hands modes/);
  assert.match(v({ handsModes: ['root'] }).join(), /not a list of Hands modes/);
  assert.match(v({ handsModes: ['dry_run'] }, 'presenter').join(), /wider than presenter/);
  // workspaces
  assert.deepEqual(v({ workspaces: [4, 5] }, 'presenter'), []);
  assert.match(v({ workspaces: [4, 6] }, 'presenter').join(), /workspaces: wider than presenter/);
  assert.match(v({ workspaces: null }, 'presenter').join(), /workspaces: wider than presenter/);
  assert.deepEqual(v({ workspaces: [2, 3] }, 'staff_desktop'), [], 'any list narrows a null base');
  assert.deepEqual(v({ workspaces: null }, 'staff_desktop'), []);
  assert.match(v({ workspaces: [0] }, 'staff_desktop').join(), /not a list of workspace numbers/);
  assert.match(v({ workspaces: ['4'] }, 'staff_desktop').join(), /not a list of workspace numbers/);
  assert.match(v({ workspaces: 4 }, 'staff_desktop').join(), /not a list of workspace numbers/);
  // apps
  assert.deepEqual(v({ apps: ['cls:org.inkscape.Inkscape', 'web:https://www.canva.com'] }, 'staff_desktop'), []);
  assert.match(v({ apps: [''] }, 'staff_desktop').join(), /not a list of app ids/);
  assert.match(v({ apps: 'gimp' }, 'staff_desktop').join(), /not a list of app ids/);
  assert.match(v({ apps: ['a\nb'] }, 'staff_desktop').join(), /not a list of app ids/);
  // scales
  for (const [k, ok, bad, base] of [
    ['voice', 'off', 'full', 'browser'],
    ['voice', 'narrow', 'full', 'presenter'],
    ['approvals', 'staff', 'anyone', 'staff_desktop'],
    ['approvals', 'none', 'staff', 'lockdown'],
    ['mcp', 'off', 'on', 'browser'],
    ['memory', 'replay', 'record', 'lockdown'],
  ]) {
    if (ok !== bad) assert.match(v({ [k]: bad }, base).join(), new RegExp(`${k}: wider than ${base}`), `${k} ${bad} over ${base}`);
    if (!(base === 'lockdown' && k === 'memory')) assert.deepEqual(v({ [k]: ok }, base), [], `${k} ${ok} under ${base}`);
    assert.match(v({ [k]: 'sometimes' }, base).join(), new RegExp(`${k}: unknown value`));
  }
  assert.deepEqual(v({ memory: 'off' }, 'lockdown'), []);
  // the desktop browser's voice is full, so a desktop custom may keep it
  assert.deepEqual(v({ voice: 'full' }, 'browser', 'desktop'), []);
  assert.match(v({ voice: 'full' }, 'browser', 'kiosk').join(), /voice: wider than browser/);
  // the resolved preset takes the narrower values
  const p = presetById('c-x', 'kiosk', { presets: { custom: [{ id: 'c-x', label: ' Lobby​ ', base: 'presenter', workspaces: [5, 5], voice: 'off', handsModes: ['do', 'guide'] }] } });
  assert.equal(p.base, 'presenter');
  assert.equal(p.access, 'presenter');
  assert.equal(p.needsPresenter, true);
  assert.equal(p.builtin, false);
  assert.deepEqual(p.workspaces, [5]);
  assert.deepEqual(p.handsModes, ['guide', 'do']);
  assert.equal(p.voice, 'off');
  assert.ok(isNarrowerOrEqual(p, presetById('presenter', 'kiosk')));
  // an invalid owner preset is left out, never widened
  assert.equal(presetById('c-x', 'kiosk', custom({ id: 'c-x', label: 'X', base: 'lockdown', handsModes: ['do'] })), null);
});

test('every valid owner preset is narrower than or equal to its base (generated)', () => {
  const opts = {
    handsModes: [undefined, ['guide'], ['guide', 'do'], ['dry_run'], ['guide', 'do', 'dry_run']],
    workspaces: [undefined, null, [4], [4, 5, 7, 8], [2]],
    apps: [undefined, null, ['cls:gimp'], []],
    voice: [undefined, 'off', 'narrow', 'full'],
    approvals: [undefined, 'none', 'staff', 'anyone'],
    mcp: [undefined, 'off', 'staff', 'on'],
    memory: [undefined, 'off', 'replay', 'record'],
  };
  let seed = 7;
  const pick = (a) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return a[seed % a.length]; };
  let valid = 0;
  for (const profile of ['kiosk', 'desktop']) {
    for (const base of presetsFor(profile)) {
      for (let n = 0; n < 300; n++) {
        const c = { id: 'c-gen', label: 'Gen', base: base.id };
        for (const [k, vals] of Object.entries(opts)) { const x = pick(vals); if (x !== undefined) c[k] = x; }
        const problems = validatePresets({ custom: [c] }, { profile });
        const p = presetById('c-gen', profile, { presets: { custom: [c] } });
        if (problems.length) {
          assert.equal(p, null, JSON.stringify(c));
          continue;
        }
        valid++;
        assert.ok(isNarrowerOrEqual(p, base), `${profile} ${JSON.stringify(c)}`);
        assert.equal(p.access, base.access);
        assert.equal(p.staff, base.staff);
        assert.equal(p.needsPresenter, base.needsPresenter);
      }
    }
  }
  assert.ok(valid > 100, `enough valid samples (${valid})`);
});

test('boot floor', () => {
  assert.deepEqual(validatePresets({ boot: 'lockdown' }), []);
  assert.deepEqual(validatePresets({ boot: 'browser' }), []);
  assert.match(validatePresets({ boot: 'presenter' }).join(), /a kiosk boots to lockdown or browser/);
  assert.match(validatePresets({ boot: 'staff_desktop' }).join(), /a kiosk boots to lockdown or browser/);
  assert.match(validatePresets({ boot: 'desktop' }).join(), /not a kiosk preset/);
  assert.match(validatePresets({ boot: 7 }).join(), /not a kiosk preset/);
  assert.deepEqual(validatePresets({ boot: 'desktop' }, { profile: 'desktop' }), []);
  assert.deepEqual(validatePresets({ boot: 'lockdown' }, { profile: 'desktop' }), []);
  const lobby = { id: 'c-lobby', label: 'Lobby', base: 'browser', handsModes: ['guide'] };
  assert.deepEqual(validatePresets({ boot: 'c-lobby', custom: [lobby] }), [], 'an owner preset based on browser may boot');
  const stage = { id: 'c-stage', label: 'Stage', base: 'presenter', handsModes: ['guide'] };
  assert.match(validatePresets({ boot: 'c-stage', custom: [stage] }).join(), /a kiosk boots to lockdown or browser/);
  const broken = { id: 'c-lobby', label: 'Lobby', base: 'lockdown', handsModes: ['do'] };
  assert.match(validatePresets({ boot: 'c-lobby', custom: [broken] }).join(), /boot: not a kiosk preset/, 'an invalid owner preset cannot boot');
});

test('canSwitch matrix', () => {
  const k = (id) => presetById(id, 'kiosk');
  const base = { profile: 'kiosk', staff: false, unlocked: false, presenterOn: false, maxMode: 'full_desktop' };
  // narrowing is always allowed, page locked or not
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, from: k('browser') }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, from: k('staff_desktop') }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('staff_desktop') }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('browser') }), { ok: true, narrowing: true }, 'same preset');
  // widening needs an unlocked page
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('lockdown') }), { ok: false, why: 'locked' });
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('lockdown'), unlocked: true }), { ok: true, narrowing: false });
  // staff_desktop's staff-only approvals count as anyone's (every touch is the operator's), so
  // presenter is narrower; it still needs the toggle
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('staff_desktop'), presenterOn: true }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('staff_desktop') }), { ok: false, why: 'needs_presenter' });
  // a non-staff preset with staff-only approvals is narrower than browser, so browser widens it
  const sa = presetById('c-sa', 'kiosk', custom({ id: 'c-sa', label: 'SA', base: 'browser', approvals: 'staff' }));
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: sa }), { ok: false, why: 'locked' });
  assert.deepEqual(canSwitch(sa, { ...base, from: k('browser') }), { ok: true, narrowing: true });
  // presenter needs the toggle, staff_desktop a staff session
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('browser'), unlocked: true }), { ok: false, why: 'needs_presenter' });
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('browser'), unlocked: true, presenterOn: true }), { ok: true, narrowing: false });
  assert.deepEqual(canSwitch(k('staff_desktop'), { ...base, from: k('browser'), unlocked: true }), { ok: false, why: 'needs_staff' });
  assert.deepEqual(canSwitch(k('staff_desktop'), { ...base, from: k('browser'), unlocked: true, staff: true }), { ok: true, narrowing: false });
  // nothing above maxMode, narrowing or not
  assert.deepEqual(canSwitch(k('staff_desktop'), { ...base, from: k('browser'), unlocked: true, staff: true, maxMode: 'presenter' }), { ok: false, why: 'above_max' });
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('browser'), unlocked: true, presenterOn: true, maxMode: 'browser' }), { ok: false, why: 'above_max' });
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('lockdown'), unlocked: true, maxMode: 'nonsense' }), { ok: true, narrowing: false }, 'bad maxMode is browser');
  // unknown targets and profiles
  assert.deepEqual(canSwitch(null, base), { ok: false, why: 'unknown' });
  assert.deepEqual(canSwitch('root', base), { ok: false, why: 'unknown' });
  assert.deepEqual(canSwitch('desktop', base), { ok: false, why: 'unknown' }, 'desktop is not a kiosk preset');
  assert.deepEqual(canSwitch('presenter', { ...base, profile: 'desktop', unlocked: true, presenterOn: true }), { ok: false, why: 'unknown' });
  assert.deepEqual(canSwitch({ ...k('browser'), base: 'root' }, base), { ok: false, why: 'unknown' });
  // ids work too; no `from` is never narrowing
  assert.deepEqual(canSwitch('lockdown', { ...base, from: 'browser' }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch('lockdown', base), { ok: false, why: 'locked' });
  // a forged staff:false on a staff_desktop-based object still needs staff
  assert.deepEqual(canSwitch({ ...k('staff_desktop'), staff: false }, { ...base, from: k('browser'), unlocked: true }), { ok: false, why: 'needs_staff' });
  // desktop profile
  const d = (id) => presetById(id, 'desktop');
  const db = { ...base, profile: 'desktop' };
  assert.deepEqual(canSwitch(d('lockdown'), { ...db, from: d('desktop') }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(d('desktop'), { ...db, from: d('lockdown') }), { ok: false, why: 'locked' });
  assert.deepEqual(canSwitch(d('desktop'), { ...db, from: d('lockdown'), unlocked: true }), { ok: true, narrowing: false });
  // an owner preset narrower than the current one is a narrowing switch
  const s = { presets: { custom: [{ id: 'c-quiet', label: 'Quiet', base: 'browser', voice: 'off', mcp: 'off' }] } };
  assert.deepEqual(canSwitch(presetById('c-quiet', 'kiosk', s), { ...base, from: k('browser') }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: presetById('c-quiet', 'kiosk', s) }), { ok: false, why: 'locked' });
});

test('presetAllowsTarget narrows targets by workspace and app', () => {
  const t = (o) => ({ cls: 'org.inkscape.Inkscape', appId: 'cls:org.inkscape.Inkscape', workspace: 4, route: 'desktop', ...o });
  const k = (id) => presetById(id, 'kiosk');
  assert.deepEqual(presetAllowsTarget(t(), k('browser')), { ok: true }, 'built-ins leave it to the access mode');
  assert.deepEqual(presetAllowsTarget(t({ workspace: 2 }), k('presenter')), { ok: false, reason: 'preset_workspace' });
  assert.deepEqual(presetAllowsTarget(t({ workspace: 7 }), k('presenter')), { ok: true });
  const s = { presets: { custom: [
    { id: 'c-ink', label: 'Ink', base: 'staff_desktop', apps: ['cls:org.inkscape.inkscape'], workspaces: [3, 4] },
    { id: 'c-web', label: 'Web', base: 'staff_desktop', apps: ['gimp', 'web:https://www.canva.com'] },
  ] } };
  const ink = presetById('c-ink', 'kiosk', s);
  const web = presetById('c-web', 'kiosk', s);
  assert.deepEqual(presetAllowsTarget(t(), ink), { ok: true }, 'class match is case-insensitive');
  assert.deepEqual(presetAllowsTarget(t({ workspace: 5 }), ink), { ok: false, reason: 'preset_workspace' });
  assert.deepEqual(presetAllowsTarget(t({ cls: 'gimp', appId: 'cls:gimp' }), ink), { ok: false, reason: 'preset_app' });
  assert.deepEqual(presetAllowsTarget(t({ cls: 'Gimp', appId: 'cls:Gimp' }), web), { ok: true }, 'bare class entry');
  // CDP targets: governed by the site list unless the list names web origins
  const cdp = (origin) => t({ cls: 'kiosk-demo', appId: `web:${origin}`, route: 'cdp' });
  assert.deepEqual(presetAllowsTarget(cdp('https://erp.example.com'), ink), { ok: true });
  assert.deepEqual(presetAllowsTarget(cdp('https://www.canva.com'), web), { ok: true });
  assert.deepEqual(presetAllowsTarget(cdp('https://miro.com'), web), { ok: false, reason: 'preset_app' });
  // a web entry never admits a desktop window
  assert.deepEqual(presetAllowsTarget(t({ cls: 'www.canva.com', appId: 'cls:www.canva.com' }), presetById('c-web', 'kiosk', s)), { ok: false, reason: 'preset_app' });
  // fail closed
  assert.deepEqual(presetAllowsTarget(t(), null), { ok: false, reason: 'preset_app' });
  assert.deepEqual(presetAllowsTarget(null, k('browser')), { ok: false, reason: 'preset_app' });
  assert.deepEqual(presetAllowsTarget(t(), { ...k('browser'), apps: 'all' }), { ok: false, reason: 'preset_app' });
  assert.deepEqual(presetAllowsTarget(t(), { ...k('browser'), workspaces: 'all' }), { ok: false, reason: 'preset_workspace' });
});

test('presetAllowsStart: Hands modes and voice', () => {
  const k = (id) => presetById(id, 'kiosk');
  const no = (reason) => ({ ok: false, code: 'PRESET_LIMIT', reason });
  assert.deepEqual(presetAllowsStart({ mode: 'guide', source: 'touch' }, k('lockdown')), { ok: true });
  assert.deepEqual(presetAllowsStart({ mode: 'guide', source: 'voice' }, k('lockdown')), { ok: true }, 'narrow voice may start Guide');
  assert.deepEqual(presetAllowsStart({ mode: 'do', source: 'touch' }, k('lockdown')), no('preset_mode'));
  assert.deepEqual(presetAllowsStart({ mode: 'dry_run', source: 'cli' }, k('lockdown')), no('preset_mode'));
  assert.deepEqual(presetAllowsStart({ mode: 'do', source: 'voice' }, k('browser')), { ok: true });
  assert.deepEqual(presetAllowsStart({ mode: 'dry_run', source: 'cli' }, k('presenter')), no('preset_mode'));
  assert.deepEqual(presetAllowsStart({ mode: 'dry_run', source: 'mcp' }, k('staff_desktop')), { ok: true });
  const quiet = presetById('c-q', 'kiosk', custom({ id: 'c-q', label: 'Q', base: 'browser', voice: 'off' }));
  assert.deepEqual(presetAllowsStart({ mode: 'guide', source: 'voice' }, quiet), no('preset_voice'));
  assert.deepEqual(presetAllowsStart({ mode: 'guide', source: 'touch' }, quiet), { ok: true });
  assert.deepEqual(presetAllowsStart({ mode: 'guide', source: 'voice' }, { ...k('browser'), voice: { kiosk: 'full' } }), no('preset_voice'), 'unresolved voice is off');
  assert.deepEqual(presetAllowsStart({ mode: 'root', source: 'touch' }, k('browser')), no('preset_mode'));
  assert.deepEqual(presetAllowsStart({ mode: 'do', source: 'radio' }, k('browser')), no('preset_source'));
  assert.deepEqual(presetAllowsStart({ mode: 'do', source: 'touch' }, null), no('preset_unknown'));
  assert.deepEqual(presetAllowsStart(undefined, k('browser')), no('preset_source'));
});

test('presetBrainSlot', () => {
  const k = (id) => presetById(id, 'kiosk');
  assert.equal(presetBrainSlot(k('lockdown'), { audience: 'staff', staff: true }), 'public');
  assert.equal(presetBrainSlot(k('browser'), { audience: 'public', staff: true }), 'public');
  assert.equal(presetBrainSlot(k('browser'), { audience: 'staff', staff: false }), 'public');
  assert.equal(presetBrainSlot(k('browser'), { audience: 'staff', staff: true }), 'staff');
  assert.equal(presetBrainSlot(k('staff_desktop'), { audience: 'staff', staff: true }), 'staff');
  assert.equal(presetBrainSlot(presetById('desktop', 'desktop'), { audience: 'staff' }), 'staff');
  assert.equal(presetBrainSlot(presetById('desktop', 'desktop'), { audience: 'public' }), 'public');
  assert.equal(presetBrainSlot(null, { audience: 'staff', staff: true }), 'public');
  assert.equal(presetBrainSlot({ brains: 'root' }, { audience: 'staff', staff: true }), 'public');
  // owner 2026-12-26: the owner's brain for every preset but a public one
  assert.equal(presetBrainSlot(presetById('desktop', 'desktop'), { audience: 'owner' }), 'owner');
  assert.equal(presetBrainSlot(presetById('open', 'desktop'), { audience: 'owner' }), 'owner');
  assert.equal(presetBrainSlot(presetById('browser', 'desktop'), { audience: 'owner' }), 'owner');
  assert.equal(presetBrainSlot(presetById('lockdown', 'desktop'), { audience: 'owner' }), 'public');
});

test('review wave 2 #5: Lock down now works from a preset with a workspace or app list', () => {
  const k = (id) => presetById(id, 'kiosk');
  const base = { profile: 'kiosk', staff: false, unlocked: false, presenterOn: false, maxMode: 'full_desktop' };
  // presenter lists workspaces: lockdown and browser are still narrowings, page locked
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, from: k('presenter') }), { ok: true, narrowing: true });
  assert.ok(isNarrowerOrEqual({ ...k('browser'), handsModes: ['guide', 'do'] }, k('presenter')), 'the workspace list no longer blocks it');
  // Browser only still adds Dry run, which Presenter does not have: that part needs an unlocked page
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: k('presenter') }), { ok: false, why: 'locked' });
  // owner presets with app lists, on the browser access mode and on a wider one
  const sites = presetById('c-sites', 'kiosk', custom({ id: 'c-sites', label: 'Sites', base: 'browser', apps: ['web:https://a.example'] }));
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, from: sites }), { ok: true, narrowing: true }, 'show only is within any list');
  assert.deepEqual(canSwitch(k('browser'), { ...base, from: sites }), { ok: false, why: 'locked' }, 'browser reaches every allowed site');
  const st = { staff: true };
  const gimp = presetById('c-gimp', 'kiosk', custom({ id: 'c-gimp', label: 'Gimp', base: 'staff_desktop', apps: ['cls:gimp'], workspaces: [2] }));
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, ...st, from: gimp }), { ok: true, narrowing: true });
  assert.deepEqual(canSwitch(k('browser'), { ...base, ...st, from: gimp }), { ok: true, narrowing: true }, 'a desktop app list does not limit the browser');
  const gimpWeb = presetById('c-gw', 'kiosk', custom({ id: 'c-gw', label: 'GW', base: 'staff_desktop', apps: ['cls:gimp', 'web:https://a.example'] }));
  assert.deepEqual(canSwitch(k('browser'), { ...base, ...st, from: gimpWeb }), { ok: false, why: 'locked' }, 'a site list does');
  assert.deepEqual(canSwitch(k('lockdown'), { ...base, ...st, from: gimpWeb }), { ok: true, narrowing: true });
  // a null list on a middle access mode is not within a wider preset's list
  assert.equal(isNarrowerOrEqual(k('presenter'), gimp), false);
  // the other way round stays a widening
  assert.deepEqual(canSwitch(k('presenter'), { ...base, from: k('lockdown'), presenterOn: true }), { ok: false, why: 'locked' });
});
