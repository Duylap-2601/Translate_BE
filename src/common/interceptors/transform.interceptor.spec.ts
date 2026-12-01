import { describe, expect, it } from 'vitest';
import { of } from 'rxjs';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { TransformInterceptor } from './transform.interceptor.js';

describe('TransformInterceptor', () => {
  const interceptor = new TransformInterceptor();
  const context = {} as ExecutionContext;

  it('wraps handler output in a data envelope', async () => {
    const next: CallHandler = { handle: () => of({ id: '1' }) };

    const result = await new Promise((resolve) => {
      interceptor.intercept(context, next).subscribe(resolve);
    });

    expect(result).toEqual({ data: { id: '1' } });
  });

  it('wraps primitive values too', async () => {
    const next: CallHandler = { handle: () => of(42) };

    const result = await new Promise((resolve) => {
      interceptor.intercept(context, next).subscribe(resolve);
    });

    expect(result).toEqual({ data: 42 });
  });
});
