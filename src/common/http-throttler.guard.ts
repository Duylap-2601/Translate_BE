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
}
