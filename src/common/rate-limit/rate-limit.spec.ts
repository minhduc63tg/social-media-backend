import { HttpException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { RATE_LIMIT_KEY, RateLimitInterceptor, RateLimitService, clientIpKey, rateLimitKey } from './rate-limit';

describe('RateLimitService (G0)', () => {
  it('cửa sổ trượt: chặn khi vượt, mở lại khi lượt cũ hết hạn', () => {
    const limiter = new RateLimitService();
    const t0 = 1_000_000;
    expect(limiter.hit('k', 2, 60, t0).allowed).toBe(true);
    expect(limiter.hit('k', 2, 60, t0 + 1000).allowed).toBe(true);
    const blocked = limiter.hit('k', 2, 60, t0 + 2000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(58);
    // Lượt bị từ chối không được tính: sau khi lượt đầu hết hạn là gửi được.
    expect(limiter.hit('k', 2, 60, t0 + 60_001).allowed).toBe(true);
  });

  it('khóa theo user đăng nhập, khách theo IP đã băm (không chứa IP thô)', () => {
    const rule = { scope: 's', max: 1, windowSec: 1, by: 'user-or-ip' as const };
    expect(rateLimitKey(rule, { user: { id: 7 } })).toBe('s:u:7');
    const guestKey = rateLimitKey(rule, { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' } });
    expect(guestKey.startsWith('s:ip:')).toBe(true);
    expect(guestKey).not.toContain('203.0.113.9');
    expect(clientIpKey({ headers: { 'x-forwarded-for': '203.0.113.9' } })).toBe(clientIpKey({ headers: {}, ip: '203.0.113.9' }));
    expect(rateLimitKey({ ...rule, by: 'ip' }, { user: { id: 7 }, ip: '1.2.3.4' }).startsWith('s:ip:')).toBe(true);
  });
});

describe('RateLimitInterceptor (G0)', () => {
  const makeContext = (headers: Record<string, string> = {}) => {
    const response = { headers: {} as Record<string, string>, setHeader(k: string, v: string) { this.headers[k] = v; } };
    return {
      response,
      ctx: {
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({ getRequest: () => ({ user: { id: 1 }, headers }), getResponse: () => response }),
      } as any,
    };
  };
  const reflector: any = { getAllAndOverride: (key: string) => (key === RATE_LIMIT_KEY ? { scope: 'x', max: 1, windowSec: 60 } : undefined) };

  it('trả 429 kèm Retry-After và thông báo tiếng Việt', async () => {
    const interceptor = new RateLimitInterceptor(reflector, new RateLimitService());
    const next = { handle: () => of('ok') };
    const first = makeContext();
    await expect(lastValueFrom(interceptor.intercept(first.ctx, next))).resolves.toBe('ok');
    const second = makeContext();
    let error: any;
    try {
      interceptor.intercept(second.ctx, next);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse().message).toMatch(/thử lại sau/);
    expect(second.response.headers['Retry-After']).toBeDefined();
  });

  it('route không gắn @RateLimit thì bỏ qua', async () => {
    const interceptor = new RateLimitInterceptor({ getAllAndOverride: () => undefined } as any, new RateLimitService());
    const { ctx } = makeContext();
    for (let i = 0; i < 5; i++) await expect(lastValueFrom(interceptor.intercept(ctx, { handle: () => of(i) }))).resolves.toBe(i);
  });
});
