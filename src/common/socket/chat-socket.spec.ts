import * as jwt from 'jsonwebtoken';
import {
  authenticateSocket,
  registerChatSocketHandlers,
  setChatSocketServer,
  setMembershipChecker,
  setSocketUserResolver,
} from './chat-socket';

const SECRET = 'test-access-secret';
process.env.JWT_ACCESS_SECRET = SECRET;

/** Chờ các handler async (bọc bởi safe()) chạy xong. */
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

type Emitted = { room: string; event: string; payload: any };

/** Socket giả đủ dùng cho handler: rooms, join/leave, on, to().emit. */
function createFakeSocket(userId: number, emitted: Emitted[]) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const socket: any = {
    id: `socket-${userId}`,
    data: { userId, role: '' },
    handshake: { auth: {}, headers: {} },
    rooms: new Set<string>(),
    join: (room: string) => socket.rooms.add(room),
    leave: (room: string) => socket.rooms.delete(room),
    on: (event: string, fn: (...args: any[]) => any) => {
      handlers[event] = fn;
    },
    emit: jest.fn(),
    disconnect: jest.fn(),
    to: (room: string) => {
      const target = {
        to: (_next: string) => target,
        emit: (event: string, payload: any) => emitted.push({ room, event, payload }),
      };
      return target;
    },
  };
  return { socket, handlers };
}

function createFakeServer() {
  const server: any = {
    use: jest.fn(),
    on: jest.fn(),
    emit: jest.fn(),
    to: () => ({ to: () => ({ emit: jest.fn() }), emit: jest.fn() }),
    in: () => ({ disconnectSockets: jest.fn(), socketsLeave: jest.fn() }),
  };
  return server;
}

describe('authenticateSocket (S1)', () => {
  const handshake = (auth: Record<string, unknown>, headers: Record<string, string> = {}) =>
    ({ handshake: { auth, headers }, data: {} }) as any;

  afterEach(() => setSocketUserResolver(async (userId) => ({ userId, role: 'USER' })));

  it('từ chối khi không có token, kể cả khi client tự gửi userId', async () => {
    const next = jest.fn();
    await authenticateSocket(handshake({ userId: 1 }), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'unauthorized' }));
  });

  it('từ chối token sai chữ ký', async () => {
    const next = jest.fn();
    const forged = jwt.sign({ id: 1 }, 'wrong-secret');
    await authenticateSocket(handshake({ token: forged }), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'unauthorized' }));
  });

  it('nhận token hợp lệ và lấy userId + role từ server, bỏ qua userId client gửi', async () => {
    setSocketUserResolver(async (userId) => ({ userId, role: 'moderator' }));
    const socket = handshake({ token: jwt.sign({ id: 7 }, SECRET), userId: 999 });
    const next = jest.fn();
    await authenticateSocket(socket, next);
    expect(next).toHaveBeenCalledWith();
    expect(socket.data).toEqual({ userId: 7, role: 'MODERATOR' });
  });

  it('nhận Bearer token qua header Authorization', async () => {
    const socket = handshake({}, { authorization: `Bearer ${jwt.sign({ id: 3 }, SECRET)}` });
    const next = jest.fn();
    await authenticateSocket(socket, next);
    expect(next).toHaveBeenCalledWith();
    expect(socket.data.userId).toBe(3);
  });

  it('từ chối tài khoản bị khóa (resolver trả null)', async () => {
    setSocketUserResolver(async () => null);
    const next = jest.fn();
    await authenticateSocket(handshake({ token: jwt.sign({ id: 5 }, SECRET) }), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'revoked' }));
  });
});

describe('phòng hội thoại và relay cuộc gọi (S2, S3)', () => {
  let connection: (socket: any) => void;

  beforeAll(() => {
    const server = createFakeServer();
    setChatSocketServer(server);
    registerChatSocketHandlers(server);
    connection = server.on.mock.calls.find((call: any[]) => call[0] === 'connection')[1];
    // Thành viên: user 1 và 2 thuộc "conv-a"; user 3 không thuộc.
    setMembershipChecker(async (conversationId, userId) => conversationId === 'conv-a' && [1, 2].includes(userId));
  });

  it('chỉ thành viên mới vào được room hội thoại', async () => {
    const emitted: Emitted[] = [];
    const member = createFakeSocket(1, emitted);
    const outsider = createFakeSocket(3, emitted);
    connection(member.socket);
    connection(outsider.socket);

    member.handlers['join-conversation']('conv-a');
    outsider.handlers['join-conversation']('conv-a');
    await flush();

    expect(member.socket.rooms.has('conv-a')).toBe(true);
    expect(outsider.socket.rooms.has('conv-a')).toBe(false);
    expect(outsider.socket.emit).toHaveBeenCalledWith('conversation:join-denied', { conversationId: 'conv-a' });
  });

  it('fromUserId luôn là user của socket, không lấy từ payload (chống giả mạo)', async () => {
    const emitted: Emitted[] = [];
    const caller = createFakeSocket(1, emitted);
    connection(caller.socket);

    caller.handlers['call:ice-candidate']({ conversationId: 'conv-a', targetUserId: 2, fromUserId: 999, candidate: {} });
    await flush();

    expect(emitted).toEqual([
      expect.objectContaining({ room: 'user:2', event: 'call:ice-candidate', payload: expect.objectContaining({ fromUserId: 1 }) }),
    ]);
  });

  it('không relay tín hiệu tới người ngoài hội thoại hoặc từ người ngoài', async () => {
    const emitted: Emitted[] = [];
    const member = createFakeSocket(1, emitted);
    const outsider = createFakeSocket(3, emitted);
    connection(member.socket);
    connection(outsider.socket);

    member.handlers['call:ice-candidate']({ conversationId: 'conv-a', targetUserId: 3, candidate: {} });
    outsider.handlers['call:ice-candidate']({ conversationId: 'conv-a', targetUserId: 1, candidate: {} });
    await flush();

    expect(emitted).toEqual([]);
  });

  it('client không tự phát được message:new / notification:new', () => {
    const { socket, handlers } = createFakeSocket(1, []);
    connection(socket);
    expect(handlers['message:new']).toBeUndefined();
    expect(handlers['notification:new']).toBeUndefined();
  });
});
