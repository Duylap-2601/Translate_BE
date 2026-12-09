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

class ExposedTrackerGuard extends HttpThrottlerGuard {
  tracker(req: Record<string, unknown>): Promise<string> {
    return this.getTracker(req);
  }
}

function buildTrackerGuard(): ExposedTrackerGuard {
  // Same constructor-free trick as `buildGuard`: only prototype methods run.
  return Object.create(ExposedTrackerGuard.prototype) as ExposedTrackerGuard;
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

describe('HttpThrottlerGuard.getTracker', () => {
  it('keys the limit by account for an authenticated user', async () => {
    await expect(
      buildTrackerGuard().tracker({ user: { id: 'user-1' }, ip: '1.2.3.4' }),
    ).resolves.toBe('user:user-1');
  });

  it('falls back to the client IP when there is no authenticated user', async () => {
    await expect(
      buildTrackerGuard().tracker({ ip: '1.2.3.4' }),
    ).resolves.toBe('ip:1.2.3.4');
  });

  it('treats an empty user id or missing address as ip:unknown', async () => {
    await expect(
      buildTrackerGuard().tracker({ user: { id: '' } }),
    ).resolves.toBe('ip:unknown');
    await expect(buildTrackerGuard().tracker({})).resolves.toBe('ip:unknown');
  });
});
