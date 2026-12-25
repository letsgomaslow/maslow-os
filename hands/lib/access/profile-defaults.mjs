// Defaults that differ between a kiosk and a person's own computer
// (WAVE3.md §2.3, lane R2; owner decisions of 2026-12-22).
//
// Anything that is not exactly 'desktop' gets the kiosk value: a kiosk's
// defaults are the strict ones, so an unknown profile never loosens anything.
// The floor (risk/floor.mjs VOICE_MAX, TOUCH_ONLY) is not changed here: sends,
// payments, deletions and new-app permission still need a tap, and every ERP
// write still needs a real touch within 60 s.

import { VISITOR_IDLE_S, MAX_RUNS_PER_HOUR } from '../protocol.mjs';

const isDesktop = (profile) => profile === 'desktop';

export const KIOSK_RUNS_PER_HOUR = MAX_RUNS_PER_HOUR; // 30
export const DESKTOP_RUNS_PER_HOUR = 120;

/**
 * How long a run may go without a touch before it stops, in ms; null means
 * never (watchPointer then gets no onIdle). The hard cap and the card timeout
 * still apply on every profile.
 * @param {{profile?:string}} o
 * @returns {number|null}
 */
export function idleStopMs({ profile } = {}) {
  return isDesktop(profile) ? null : VISITOR_IDLE_S * 1000;
}

/**
 * Categories a voice "yes" may approve by default: saves and edits on a
 * desktop, nothing on a kiosk. A fresh array each call.
 * @param {string} profile
 * @returns {string[]}
 */
export function confirmByVoiceDefault(profile) {
  return isDesktop(profile) ? ['recordWrite'] : [];
}

/**
 * Runs that may start in one hour.
 * @param {string} profile
 * @returns {number}
 */
export function runsPerHour(profile) {
  return isDesktop(profile) ? DESKTOP_RUNS_PER_HOUR : KIOSK_RUNS_PER_HOUR;
}

/**
 * The prompt's description of who Hands works for and where.
 * @param {string} profile
 * @param {'dom'|'cdp'|'desktop'} [route]  'desktop' drives app windows, otherwise one web page.
 * @returns {string}
 */
export function audienceLine(profile, route = 'dom') {
  const what = route === 'desktop' ? 'You operate one app window' : 'You operate one web page';
  return isDesktop(profile)
    ? `You are Maslow Hands. ${what} on the person's own computer; they asked by voice or typing.`
    : `You are Maslow Hands. ${what} on a public kiosk screen for a visitor who asked by voice.`;
}
