/**
 * BR-014: true when a provider error means quota/rate-limit exhaustion.
 *
 * `status === 429` on the SDK error is authoritative. Otherwise we only trust
 * message text that names quota/rate limiting, or an explicit code field, so a
 * token count such as `429` inside an unrelated JSON body cannot be mistaken
 * for a quota failure.
 */
export function isQuotaError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    if ((error as { status?: unknown }).status === 429) {
      return true;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  if (/quota|rate[ _-]?limit/i.test(message)) {
    return true;
  }
  return /"code"\s*:\s*429\b|error code\W{0,4}429\b/i.test(message);
}
