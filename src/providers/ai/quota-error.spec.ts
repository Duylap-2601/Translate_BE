import { describe, expect, it } from 'vitest';
import { isQuotaError } from './quota-error.js';

describe('isQuotaError (BR-014)', () => {
  it('trusts an HTTP 429 status', () => {
    expect(
      isQuotaError(Object.assign(new Error('provider noise'), { status: 429 })),
    ).toBe(true);
  });

  it('recognises the observed production quota body without a status', () => {
    expect(
      isQuotaError(
        new Error(
          '429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details."}}]',
        ),
      ),
    ).toBe(true);
  });

  it('recognises quota and rate-limit wording', () => {
    expect(isQuotaError(new Error('You exceeded your current quota'))).toBe(true);
    expect(isQuotaError(new Error('Rate limit reached for model x'))).toBe(true);
    expect(isQuotaError(new Error('rate_limit_exceeded'))).toBe(true);
  });

  it('ignores an unrelated 429 substring', () => {
    expect(
      isQuotaError(new Error('429 tokens left in the context window')),
    ).toBe(false);
    expect(
      isQuotaError(new Error('GET https://example.test/v1/429 failed')),
    ).toBe(false);
    expect(isQuotaError(new Error('{"usage":{"total_tokens":429}}'))).toBe(
      false,
    );
  });

  it('does not classify non-quota values', () => {
    expect(isQuotaError(undefined)).toBe(false);
    expect(isQuotaError('boom')).toBe(false);
    expect(isQuotaError({ status: 500 })).toBe(false);
    expect(isQuotaError(new Error('model_not_found'))).toBe(false);
  });
});