/**
 * Parses the `TRUST_PROXY` value for Express's `trust proxy` setting.
 *
 * `false` (the default) ignores `X-Forwarded-For`, so a client cannot spoof its
 * own address and mint throttling buckets. Behind a known edge (Caddy, Render)
 * set it to the proxy hop count (e.g. `1`) or its IP/CIDR so `req.ip` is the
 * real client without trusting an arbitrary chain.
 */
const TRUST_PROXY_LIST =
  /^(?:loopback|[0-9a-fA-F:.]+)(?:\/\d{1,3})?(?:\s*,\s*(?:loopback|[0-9a-fA-F:.]+)(?:\/\d{1,3})?)*$/;

/** True for a value `parseTrustProxy` understands (validated at env load). */
export function isTrustProxyValue(value: string | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'true' || trimmed === 'false' || trimmed === '0') {
    return true;
  }
  if (/^\d+$/.test(trimmed)) {
    return true;
  }
  return TRUST_PROXY_LIST.test(trimmed);
}

export function parseTrustProxy(
  value: string | undefined,
): boolean | number | string {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '' || lower === 'false' || lower === '0') {
    return false;
  }
  if (lower === 'true') {
    return true;
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}