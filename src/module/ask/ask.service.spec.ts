import { ObjectId } from 'mongodb';
import { UserStatus } from '../../common/enum/user-status.enum';
import { AskService, senderKeyOf } from './ask.service';

const OWNER = { userId: 1, username: 'an', displayName: 'An', allowAnonymousQuestions: true, allowSearchIndexing: true, dateOfBirth: '2000-01-01', status: UserStatus.ACTIVE, lockedUntil: null };
const CLEAN = { flagged: false, severity: 'none', categories: [], reason: '', source: 'ai' };

/** Repository Mongo giả, đủ cho các truy vấn AskService dùng. */
function fakeRepo() {
  const rows: any[] = [];
  const value = (x: any) => (x instanceof ObjectId ? String(x) : x);
  const matches = (row: any, where: any): boolean =>
    Object.entries(where || {}).every(([key, cond]: [string, any]) => {
      if (key === '$or') return cond.some((c: any) => matches(row, c));
      if (cond && typeof cond === 'object' && '$gte' in cond) return row[key] >= cond.$gte;
      return value(row[key]) === value(cond);
    });
  return {
    rows,
    create: (x: any) => ({ ...x }),
    save: jest.fn(async (x: any) => {
      if (!x._id) x._id = new ObjectId();
      const index = rows.findIndex((r) => String(r._id) === String(x._id));
      if (index >= 0) rows[index] = x;
      else rows.push(x);
      return x;
    }),
    findOne: jest.fn(async ({ where }: any) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    }),
    find: jest.fn(async ({ where, skip = 0, take = 1000 }: any) => rows.filter((r) => matches(r, where)).slice(skip, skip + take)),
    count: jest.fn(async (where: any) => rows.filter((r) => matches(r, where)).length),
    deleteOne: jest.fn(async (where: any) => {
      const index = rows.findIndex((r) => matches(r, where));
      if (index >= 0) rows.splice(index, 1);
    }),
  };
}

function setup(opts: { owner?: any; moderation?: any; sender?: any; blockedBetween?: boolean } = {}) {
  const questions = fakeRepo();
  const blocks = fakeRepo();
  const owner = { ...OWNER, ...opts.owner };
  const users: Record<number, any> = { 1: owner, 9: { userId: 9, status: UserStatus.ACTIVE, ...opts.sender } };
  const notifications = { createNotification: jest.fn(async () => undefined) };
  const ai = { moderate: jest.fn(async () => opts.moderation || CLEAN) };
  const reports = { submitReport: jest.fn(async () => undefined) };
  const service = new AskService(
    questions as any,
    blocks as any,
    { findOne: async (id: number) => users[id] || null } as any,
    {
      findVisibleUserByUsername: async () => owner,
      toPublicAuthor: (u: any) => ({ userId: u.userId, username: u.username, allowSearchIndexing: u.allowSearchIndexing }),
    } as any,
    { isBlockedBetween: async () => Boolean(opts.blockedBetween) } as any,
    notifications as any,
    ai as any,
    reports as any,
  );
  return { service, questions, blocks, notifications, ai, reports };
}

const guest = (key = 'k1') => ({ key, userId: null });
const status = (code: number) => expect.objectContaining({ status: code });

describe('AskService.send (G1)', () => {
  it('khách gửi được: vào hộp thư, báo cho chủ, không kèm danh tính', async () => {
    const { service, questions, notifications } = setup();
    await service.send('an', '  Bạn thích màu gì?  ', guest());
    expect(questions.rows[0]).toMatchObject({ toUserId: 1, text: 'Bạn thích màu gì?', status: 'pending', senderUserId: null });
    const payload = JSON.stringify(notifications.createNotification.mock.calls);
    expect(payload).toContain('ask_question');
    expect(payload).not.toContain('k1');
  });

  it('chưa bật, dưới 18 tuổi, hoặc chưa có ngày sinh → 403', async () => {
    const teen = `${new Date().getFullYear() - 16}-01-01`;
    for (const owner of [{ allowAnonymousQuestions: false }, { dateOfBirth: teen }, { dateOfBirth: null }]) {
      await expect(setup({ owner }).service.send('an', 'Hello', guest())).rejects.toEqual(status(403));
    }
  });

  it('nội dung độc hại: ẩn + không thông báo, người gửi vẫn thấy "Đã gửi"', async () => {
    const moderation = { flagged: true, severity: 'high', categories: ['harassment'], reason: 'Xúc phạm', source: 'ai' };
    const { service, questions, notifications } = setup({ moderation });
    expect(await service.send('an', 'xxx', guest())).toEqual({ message: 'Đã gửi câu hỏi ẩn danh' });
    expect(questions.rows[0].status).toBe('hidden');
    expect(notifications.createNotification).not.toHaveBeenCalled();
    // Mức nghiêm trọng cao → chủ cũng không đưa lên công khai được.
    await expect(service.update(1, String(questions.rows[0]._id), { status: 'pending' })).rejects.toEqual(status(403));
  });

  it('kiểm tra nội dung: rỗng, quá dài, không phải chuỗi → 400 và không gọi AI', async () => {
    const { service, ai } = setup();
    for (const text of ['', ' a ', 'a'.repeat(301), { $ne: 1 }, undefined]) await expect(service.send('an', text, guest())).rejects.toEqual(status(400));
    expect(ai.moderate).not.toHaveBeenCalled();
  });

  it('5 câu/giờ mỗi người gửi, 50 câu/ngày mỗi người nhận', async () => {
    const a = setup();
    for (let i = 0; i < 5; i++) await a.service.send('an', `Câu ${i}`, guest());
    await expect(a.service.send('an', 'Câu 6', guest())).rejects.toEqual(status(429));
    await expect(a.service.send('an', 'Người khác', guest('k2'))).resolves.toBeTruthy();

    const b = setup();
    for (let i = 0; i < 50; i++) await b.service.send('an', `Câu ${i}`, guest(`s${i}`));
    await expect(b.service.send('an', 'Câu 51', guest('moi'))).rejects.toEqual(status(429));
  });

  it('đăng nhập: không tự hỏi mình; bị chặn hoặc bị hạn chế → 403; đổi thiết bị vẫn tính chung giới hạn', async () => {
    await expect(setup().service.send('an', 'Tự hỏi', { key: 'k', userId: 1 })).rejects.toEqual(status(400));
    await expect(setup({ blockedBetween: true }).service.send('an', 'Hello', { key: 'k', userId: 9 })).rejects.toEqual(status(403));
    await expect(setup({ sender: { status: UserStatus.RESTRICTED } }).service.send('an', 'Hello', { key: 'k', userId: 9 })).rejects.toEqual(status(403));
    const { service } = setup();
    for (let i = 0; i < 5; i++) await service.send('an', `Câu ${i}`, { key: `may${i}`, userId: 9 });
    await expect(service.send('an', 'Câu 6', { key: 'may-moi', userId: 9 })).rejects.toEqual(status(429));
    // Người khác dùng chung wifi + cùng loại máy (trùng mã thiết bị) không bị tính lây.
    await expect(service.send('an', 'Chung wifi', { key: 'may0', userId: 10 })).resolves.toBeTruthy();
    await expect(service.send('an', 'Khách chung wifi', guest('may0'))).resolves.toBeTruthy();
  });
});

describe('Hộp thư (G1)', () => {
  const send = async (ctx: ReturnType<typeof setup>, key = 'bi-mat-key', userId: number | null = 9) => {
    await ctx.service.send('an', 'Câu hỏi', { key, userId });
    return String(ctx.questions.rows[ctx.questions.rows.length - 1]._id);
  };

  it('không bao giờ trả người gửi cho chủ hộp thư hay ra công khai', async () => {
    const ctx = setup();
    const id = await send(ctx);
    const inbox = await ctx.service.inbox(1, 'pending');
    const { question } = await ctx.service.update(1, id, { answer: 'Trả lời nè' });
    const all = JSON.stringify([inbox, question, await ctx.service.listAnswers('an'), await ctx.service.getAnswer('an', id), await ctx.service.blockSender(1, id), await ctx.service.listBlocked(1)]);
    expect(all).not.toMatch(/bi-mat-key|sender/i);
    expect(inbox.counts).toEqual({ pending: 1, answered: 0, hidden: 0 });
  });

  it('chỉ câu đã trả lời mới công khai; ẩn thì 404, bỏ ẩn thì hiện lại', async () => {
    const ctx = setup();
    const id = await send(ctx);
    await expect(ctx.service.getAnswer('an', id)).rejects.toEqual(status(404));
    await ctx.service.update(1, id, { answer: 'Trả lời' });
    expect((await ctx.service.getAnswer('an', id)).isIndexable).toBe(true);
    await ctx.service.update(1, id, { status: 'hidden' });
    await expect(ctx.service.getAnswer('an', id)).rejects.toEqual(status(404));
    expect((await ctx.service.update(1, id, { status: 'pending' })).question.status).toBe('answered');
  });

  it('người khác không đọc/sửa/xóa được câu hỏi; id sai → 404', async () => {
    const ctx = setup();
    const id = await send(ctx);
    for (const run of [() => ctx.service.update(2, id, { answer: 'hi' }), () => ctx.service.remove(2, id), () => ctx.service.blockSender(2, id), () => ctx.service.report(2, id, {}), () => ctx.service.remove(1, 'abc')]) {
      await expect(run()).rejects.toEqual(status(404));
    }
  });

  it('chặn: người gửi bị từ chối theo thiết bị lẫn tài khoản; không lộ hai câu cùng một người', async () => {
    const ctx = setup();
    const first = await send(ctx);
    const second = await send(ctx);
    expect(await ctx.service.blockSender(1, first)).toEqual(await ctx.service.blockSender(1, second));
    const { blocked } = await ctx.service.listBlocked(1);
    expect(blocked).toHaveLength(2);
    await expect(ctx.service.send('an', 'Lại là mình', { key: 'bi-mat-key', userId: null })).rejects.toEqual(status(403));
    await expect(ctx.service.send('an', 'Máy khác', { key: 'may-khac', userId: 9 })).rejects.toEqual(status(403));
    for (const b of blocked) await ctx.service.unblock(1, b.id);
    await expect(ctx.service.send('an', 'Máy khác', { key: 'may-khac', userId: 9 })).resolves.toBeTruthy();
  });

  it('báo cáo → vào hàng kiểm duyệt và ẩn; kiểm duyệt viên đã gỡ thì chủ không khôi phục được', async () => {
    const ctx = setup();
    const id = await send(ctx);
    await ctx.service.report(1, id, { reason: 'Quấy rối' });
    expect(ctx.reports.submitReport).toHaveBeenCalledWith(1, expect.objectContaining({ targetType: 'question', targetId: id }));
    expect(ctx.questions.rows[0].status).toBe('hidden');
    ctx.questions.rows[0].moderatedByStaff = true;
    await expect(ctx.service.update(1, id, { status: 'pending' })).rejects.toEqual(status(403));
  });

  it('tắt nhận câu hỏi → câu cũ vẫn xem được nhưng không cho index', async () => {
    const ctx = setup({ owner: { allowAnonymousQuestions: false } });
    ctx.questions.rows.push({ _id: new ObjectId(), toUserId: 1, text: 'Cũ', status: 'answered', answer: 'Ừ', answeredAt: new Date() });
    const res = await ctx.service.listAnswers('an');
    expect(res.total).toBe(1);
    expect(res.isIndexable).toBe(false);
  });
});

describe('senderKeyOf', () => {
  const req = (ip: string, ua: string) => ({ headers: { 'x-forwarded-for': ip, 'user-agent': ua } });
  it('ổn định theo IP + trình duyệt, không chứa IP thô', () => {
    const key = senderKeyOf(req('203.0.113.7', 'Chrome'));
    expect(key).toBe(senderKeyOf(req('203.0.113.7', 'Chrome')));
    expect(key).not.toBe(senderKeyOf(req('203.0.113.8', 'Chrome')));
    expect(key).not.toBe(senderKeyOf(req('203.0.113.7', 'Safari')));
    expect(key).not.toContain('203');
  });
});
