import {
  registerChatSocketHandlers,
  resolvePresenceFor,
  setChatSocketServer,
  setPresenceAudienceResolver,
  setPresenceHidden,
  setSharedConversationChecker,
  setSocketUserResolver,
} from './chat-socket';

process.env.JWT_ACCESS_SECRET = 'test-access-secret';

/** Server socket.io giả: ghi lại presence:updated phát tới room nào. */
function fakeServer() {
  const emitted: Array<{ rooms: string[]; event: string; payload: any }> = [];
  let onConnection: ((socket: any) => void) | null = null;
  const server: any = {
    use: () => undefined,
    on: (event: string, fn: (socket: any) => void) => {
      if (event === 'connection') onConnection = fn;
    },
    to: (rooms: string | string[]) => ({ emit: (event: string, payload: any) => emitted.push({ rooms: ([] as string[]).concat(rooms), event, payload }) }),
    emit: (event: string, payload: any) => emitted.push({ rooms: ['*'], event, payload }),
  };
  return { server, emitted, connect: (socket: any) => onConnection?.(socket) };
}

const fakeSocket = (userId: number) => {
  const handlers: Record<string, (...args: any[]) => any> = {};
  return {
    id: `s-${userId}-${Math.random()}`,
    data: { userId, role: '' },
    handshake: { auth: {}, headers: {} },
    rooms: new Set<string>(),
    join() {},
    leave() {},
    on: (event: string, fn: any) => (handlers[event] = fn),
    to: () => ({ emit() {}, to: () => ({ emit() {} }) }),
    emit() {},
    handlers,
  } as any;
};
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe('Trạng thái hoạt động tôn trọng quyền riêng tư (G0)', () => {
  // 1 kết bạn với 2; 3 chung nhóm với 1; 4 là người lạ.
  beforeAll(() => {
    setSocketUserResolver(async (userId) => ({ userId, role: '' }));
    setPresenceAudienceResolver(async (userId) => (userId === 1 ? [2, 3] : userId === 2 ? [1] : []));
    setSharedConversationChecker(async (a, b) => [a, b].sort().join() === '1,3' || [a, b].sort().join() === '1,2');
  });

  it('presence:updated chỉ phát tới bạn bè + người chung hội thoại, không phát toàn cục', async () => {
    const { server, emitted, connect } = fakeServer();
    setChatSocketServer(server);
    registerChatSocketHandlers(server);
    connect(fakeSocket(1));
    await flush();
    const presence = emitted.filter((e) => e.event === 'presence:updated');
    expect(presence).toHaveLength(1);
    expect(presence[0].rooms.sort()).toEqual(['user:2', 'user:3']);
  });

  it('presence:check: bạn bè thấy online; người lạ không thấy và không gọi được', async () => {
    const forFriend = await resolvePresenceFor(2, 1);
    expect(forFriend.online).toBe(true);
    expect(forFriend.lastActiveAt).not.toBeNull();
    expect(forFriend.reachable).toBe(true);
    const forStranger = await resolvePresenceFor(4, 1);
    expect(forStranger).toMatchObject({ online: false, lastActiveAt: null, hidden: true, reachable: false });
  });

  it('tắt "Hiện trạng thái hoạt động": không ai thấy, nhưng người chung hội thoại vẫn GỌI được (reachable)', async () => {
    setPresenceHidden(1, true);
    const res = await resolvePresenceFor(3, 1);
    expect(res).toMatchObject({ online: false, lastActiveAt: null, hidden: true, reachable: true });
    // Chính mình vẫn thấy trạng thái của mình.
    expect((await resolvePresenceFor(1, 1)).online).toBe(true);

    const { server, emitted, connect } = fakeServer();
    setChatSocketServer(server);
    registerChatSocketHandlers(server);
    connect(fakeSocket(1));
    await flush();
    expect(emitted.filter((e) => e.event === 'presence:updated')).toHaveLength(0);
    setPresenceHidden(1, false);
  });
});
