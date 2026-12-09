import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * HTTP-only rate limiter.
 *
 * Nest applies global guards to `@SubscribeMessage` WebSocket handlers too. The
 * default `ThrottlerGuard` resolves no client IP there, so it falls back to a
 * single `undefined` tracker key shared by every socket: one bucket per handler
 * per process, not per client. Skipping non-HTTP contexts leaves WebSocket
 * traffic to its own per-socket limits.
 */
@Injectable()
export class HttpThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    return super.canActivate(context);
  }

  /**
   * Limit per account when the request is authenticated (the JWT guard runs
   * first), falling back to the client IP. An IP-only key let one caller rotate
   * addresses for unlimited provider spend, while several users behind one NAT
   * shared a single bucket.
   */
  protected async getTracker(req: Record<string, unknown>): Promise<string> {
    const user = 'user' in req ? req.user : undefined;
    if (
      typeof user === 'object' &&
      user !== null &&
      'id' in user &&
      typeof user.id === 'string' &&
      user.id.length > 0
    ) {
      return `user:${user.id}`;
    }
    const ip = 'ip' in req ? req.ip : undefined;
    return `ip:${typeof ip === 'string' && ip.length > 0 ? ip : 'unknown'}`;
  }
}
