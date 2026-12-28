// May the Voice orb go full-screen on this machine (WAVE3.md §4.3, lane O1)?
//
// The engine writes the answer into voice.json as `orbFullscreen` (preset-state.mjs,
// integrator), and the orb patch reads only that boolean: a missing or damaged
// voice.json means "no" there (fail closed, voice-patch/orb/OrbPrefs.js).
//
// - desktop: always (the person chooses in Hub or on the orb);
// - kiosk: only when the owner turned on `settings.orb.kioskFullscreen` and the
//   preset is not `lockdown` (or an owner preset built on it);
// - anything else (an unknown profile): no. An unknown profile never loosens anything.

export const ORB_SETTING_DEFAULT = Object.freeze({ kioskFullscreen: false });

/**
 * @param {{profile?:string, presetId?:string|null, presetBase?:string|null, settings?:object|null}} o
 *   presetBase: the base of an owner preset (presets.mjs `custom[].base`), when there is one.
 * @returns {boolean}
 */
export function orbFullscreenAllowed({ profile, presetId = null, presetBase = null, settings = null } = {}) {
  if (profile === 'desktop') return true;
  if (profile !== 'kiosk') return false;
  if (presetId === 'lockdown' || presetBase === 'lockdown') return false;
  const orb = settings && typeof settings === 'object' ? settings.orb : null;
  return !!orb && typeof orb === 'object' && orb.kioskFullscreen === true;
}

/**
 * Problems with a settings `orb` value, for settings.mjs validate() (integrator).
 * Absent is fine (the default applies).
 * @param {unknown} v
 * @returns {string[]}
 */
export function orbSettingProblems(v) {
  if (v === undefined) return [];
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return ['orb: not an object'];
  const out = [];
  for (const k of Object.keys(v)) if (k !== 'kioskFullscreen') out.push(`orb.${k}: unknown key`);
  if (v.kioskFullscreen !== undefined && typeof v.kioskFullscreen !== 'boolean') out.push('orb.kioskFullscreen: not true or false');
  return out;
}
