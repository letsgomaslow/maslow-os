// Speech to text through OpenRouter (HUB-PLAN-2026-12-24 §2 "OpenRouter speech", Phase 4.2).
//
// `POST https://openrouter.ai/api/v1/audio/transcriptions`, multipart: `model`, `file` (the WAV),
// and `provider`, the same zero-data-retention guard every brain request carries
// (providers/openrouter.mjs PROVIDER_GUARD). The host is hard-coded, redirects are refused, and an
// error reply's body is never read (providers/http.mjs requestJson). The transcript is returned to
// the caller and never logged.

import { PROVIDER_GUARD, OPENROUTER_HOST, validModelId } from '../providers/openrouter.mjs';
import { requestJson } from '../providers/http.mjs';
import { ProviderError } from '../providers/errors.mjs';

export const STT_URL = `https://${OPENROUTER_HOST}/api/v1/audio/transcriptions`;
/** A transcription of up to 60 s of speech should come back well inside this. */
export const STT_TIMEOUT_MS = 30_000;
/** Largest reply parsed (characters). */
export const MAX_STT_REPLY_CHARS = 64 * 1024;

/**
 * Transcribe one WAV recording.
 * @param {{wav:Buffer, model:string, key:string, fetch?:typeof fetch, signal?:AbortSignal, timeoutMs?:number}} o
 * @returns {Promise<string>} the text, whitespace folded (may be empty)
 * @throws {ProviderError} `bad_model`, `no_key`, a status number, `timeout`, `aborted`, `bad_response`
 */
export async function transcribe({ wav, model, key, fetch: fetchFn = globalThis.fetch, signal, timeoutMs = STT_TIMEOUT_MS }) {
  if (!validModelId(model)) throw new ProviderError('bad_model');
  if (typeof key !== 'string' || !key) throw new ProviderError('no_key');
  const form = new FormData();
  form.append('model', model);
  form.append('provider', JSON.stringify(PROVIDER_GUARD));
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  const j = await requestJson(fetchFn, STT_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'x-title': 'Maslow Hands' },
    body: form,
  }, { timeoutMs, signal, maxChars: MAX_STT_REPLY_CHARS });
  if (j === null || typeof j !== 'object' || (j.text !== undefined && typeof j.text !== 'string')) throw new ProviderError('bad_response');
  return String(j.text ?? '').replace(/\s+/g, ' ').trim();
}
