import { BadRequestException } from '@nestjs/common';
import { PushService } from './push.service';

const TOKEN_A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaa]';
const TOKEN_B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbb]';

function makeService(opts: { tokens?: any[]; user?: any } = {}) {
  const tokens = [...(opts.tokens || [])];
  const tokenRepository: any = {
    findOne: jest.fn(async ({ where }: any) => tokens.find((t) => t.token === where.token) || null),
    find: jest.fn(async ({ where }: any) => {
      const ids: number[] = where.userId?._value || (where.userId !== undefined ? [where.userId] : []);
      return tokens.filter((t) => ids.includes(t.userId));
    }),
    create: (x: any) => x,
    save: jest.fn(async (x: any) => {
      if (!tokens.includes(x)) tokens.push({ id: tokens.length + 1, ...x });
      return x;
    }),
    delete: jest.fn(async () => undefined),
  };
  const userRepository: any = { findOne: jest.fn(async () => opts.user ?? { userId: 1, notificationMessages: true, notificationCalls: true }) };
  return { service: new PushService(tokenRepository, userRepository), tokenRepository, tokens };
}

describe('PushService (G0)', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.PUSH_ENABLED;
  });

  it('chỉ nhận Expo push token hợp lệ', async () => {
    const { service } = makeService();
    await expect(service.register(1, 'abc', 'android')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.register(1, TOKEN_A, 'android')).resolves.toEqual({ registered: true });
  });

  it('thiết bị đổi tài khoản → token chuyển sang người mới', async () => {
    const { service, tokens } = makeService({ tokens: [{ id: 1, userId: 1, token: TOKEN_A, platform: 'ios' }] });
    await service.register(2, TOKEN_A, 'ios');
    expect(tokens[0].userId).toBe(2);
  });

  it('gửi qua Expo và xóa token DeviceNotRegistered', async () => {
    const { service, tokenRepository } = makeService({ tokens: [{ id: 1, userId: 1, token: TOKEN_A }, { id: 2, userId: 1, token: TOKEN_B }] });
    const fetchMock = jest.fn(async () => ({ json: async () => ({ data: [{ status: 'ok' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }] }) }));
    global.fetch = fetchMock as any;
    const res = await service.notify(1, 'like', { title: 'A thích bài viết', body: '...', data: { postId: 'p1' } });
    expect(res.sent).toBe(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ to: TOKEN_A, title: 'A thích bài viết', data: { type: 'like', postId: 'p1' } });
    expect(tokenRepository.delete).toHaveBeenCalled();
  });

  it('tôn trọng cài đặt: tắt "Thông báo tin nhắn" → không push tin nhắn', async () => {
    const { service } = makeService({ tokens: [{ id: 1, userId: 1, token: TOKEN_A }], user: { userId: 1, notificationMessages: false } });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    expect(await service.notify(1, 'message', { title: 'Tin nhắn mới', body: 'hi' })).toEqual({ sent: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('PUSH_ENABLED=false → không gửi', async () => {
    process.env.PUSH_ENABLED = 'false';
    const { service } = makeService({ tokens: [{ id: 1, userId: 1, token: TOKEN_A }] });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    await service.notify(1, 'like', { title: 't', body: 'b' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
