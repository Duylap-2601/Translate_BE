import { ExecutionContext } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpThrottlerGuard } from './http-throttler.guard.js';

function buildGuard(): HttpThrottlerGuard {
  // Skip the ThrottlerGuard constructor (injected options/storage/reflector);
  // canActivate only needs the prototype method chain.
  return Object.create(HttpThrottlerGuard.prototype) as HttpThrottlerGuard;
}

function contextOfType(type: 'ws' | 'http'): ExecutionContext {
  return { getType: () => type } as unknown as ExecutionContext;
}

describe('HttpThrottlerGuard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets non-HTTP (WebSocket) contexts through without throttling', async () => {
    const superSpy = vi
      .spyOn(ThrottlerGuard.prototype, 'canActivate')
      .mockResolvedValue(true);

    const result = await buildGuard().canActivate(contextOfType('ws'));

    expect(result).toBe(true);
    expect(superSpy).not.toHaveBeenCalled();
  });

  it('delegates HTTP contexts to the throttler', async () => {
    const superSpy = vi
      .spyOn(ThrottlerGuard.prototype, 'canActivate')
      .mockResolvedValue(false);

    const context = contextOfType('http');
    const result = await buildGuard().canActivate(context);

    expect(superSpy).toHaveBeenCalledWith(context);
    expect(result).toBe(false);
  });
});
