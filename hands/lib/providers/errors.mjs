// The one error shape every provider throws (types.md `Provider`, DESIGN.md §2 Lane 3).
//
// A provider error carries a code and a short reason word, nothing else: no
// `cause`, no request object, no headers, no response body. Those can hold the
// API key or page text, and errors travel into logs and run events.

/** Reason words a provider error may carry besides an HTTP status number. */
export const PROVIDER_REASONS = Object.freeze([
  'no_key', 'keyring_locked', 'error', 'bad_model', 'bad_response', 'timeout', 'aborted', 'unavailable',
  // wave 3 (final judge F1, F2): a "local" model that runs in a cloud; a request over a free plan's size limit
  'cloud_model', 'too_large', 'rate_limited',
]);

/**
 * `{code:'PROVIDER', error}` (or another provider code such as
 * `PROVIDER_UNAVAILABLE`, `BRAIN_NOT_ALLOWED`). The message is built only from
 * the code and the reason, so it can never echo a request.
 */
export class ProviderError extends Error {
  /**
   * @param {string|number} error HTTP status, an Error name, or one of PROVIDER_REASONS
   * @param {string} [code='PROVIDER'] one of protocol ERROR_CODES
   */
  constructor(error, code = 'PROVIDER') {
    const reason = typeof error === 'number' ? error : safeReason(error);
    super(`${code}: ${reason}`);
    this.name = 'ProviderError';
    this.code = code;
    this.error = reason;
  }

  /** JSON form used if the error is ever serialised: code and reason only. */
  toJSON() {
    return { code: this.code, error: this.error };
  }
}

/** Reason words are identifiers; anything else (an Error message, a URL) becomes 'error'. */
function safeReason(x) {
  return typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(x) ? x : 'error';
}

/**
 * Map anything a fetch or a reader threw to a ProviderError, keeping only the
 * Error's `name` (TypeError, TimeoutError, AbortError …). Never the message or cause.
 * @param {unknown} e
 * @returns {ProviderError}
 */
export function toProviderError(e) {
  if (e instanceof ProviderError) return e;
  const name = e && typeof e === 'object' ? e.name : undefined;
  if (name === 'TimeoutError') return new ProviderError('timeout');
  if (name === 'AbortError') return new ProviderError('aborted');
  return new ProviderError(typeof name === 'string' ? name : 'error');
}
