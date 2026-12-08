import { describe, expect, it } from 'vitest';
import { parseTrustProxy } from './trust-proxy.js';

describe('parseTrustProxy', () => {
  it.each<[string | undefined, boolean | number | string]>([
    [undefined, false],
    ['', false],
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', 1],
    ['2', 2],
    ['loopback', 'loopback'],
    ['172.18.0.0/16', '172.18.0.0/16'],
    ['127.0.0.1,172.18.0.0/16', '127.0.0.1,172.18.0.0/16'],
  ])('maps %j to %j', (input, expected) => {
    expect(parseTrustProxy(input)).toEqual(expected);
  });

  it('trims surrounding whitespace', () => {
    expect(parseTrustProxy(' 1 ')).toBe(1);
    expect(parseTrustProxy(' true ')).toBe(true);
  });
});
