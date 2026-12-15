import { BadRequestException } from '@nestjs/common';
import { MAX_META_BYTES, normalizeClientMessage } from './message-types';

const expectBad = (body: any, message?: RegExp) => {
  let error: unknown;
  try {
    normalizeClientMessage(body);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(BadRequestException);
  if (message) expect(String((error as Error).message)).toMatch(message);
};

describe('normalizeClientMessage (G0)', () => {
  it('giữ đúng các loại client hiện dùng (mobile + web)', () => {
    expect(normalizeClientMessage({ type: 'text', text: ' chào ' }).text).toBe('chào');
    expect(normalizeClientMessage({ type: 'image', text: '', mediaUrl: 'https://res.cloudinary.com/x/a.jpg', meta: { width: 10, height: 20 } }).meta).toEqual({ width: 10, height: 20 });
    expect(normalizeClientMessage({ type: 'video', mediaUrl: '/uploads/messages/a.mp4', meta: { duration: 3 } }).meta).toEqual({ duration: 3 });
    expect(normalizeClientMessage({ type: 'file', mediaUrl: 'uploads/messages/a.pdf', fileName: 'a.pdf', fileSize: 10 }).fileName).toBe('a.pdf');
    // App cũ gửi nhãn dán ở body.sticker.
    expect(normalizeClientMessage({ type: 'sticker', sticker: 'emoji:smile' }).meta).toEqual({ sticker: 'emoji:smile' });
  });

  it('client không tạo được tin hệ thống', () => {
    for (const type of ['system', 'call-history', 'plan', 'bill', 'game', 'moment_reply']) {
      expectBad({ type, text: 'x' }, /chỉ hệ thống/);
    }
    expectBad({ type: 'hack', text: 'x' }, /không hợp lệ/);
  });

  it('bỏ khóa lạ trong meta (không giả được system/replyTo/postContent)', () => {
    expect(normalizeClientMessage({ type: 'text', text: 'a', meta: { system: true, replyTo: { id: 'x' } } }).meta).toBeNull();
    const shared = normalizeClientMessage({ type: 'share_post', meta: { postId: '6b0cd679169f73d70b929424', postContent: 'giả', postAuthor: 'Admin' } });
    expect(shared.meta).toEqual({ postId: '6b0cd679169f73d70b929424' });
  });

  it('kiểm tra dữ liệu bắt buộc và giới hạn', () => {
    expectBad({ type: 'text', text: '   ' }, /không được để trống/);
    expectBad({ type: 'image', mediaUrl: '' }, /Thiếu tệp/);
    expectBad({ type: 'image', mediaUrl: 'javascript:alert(1)' }, /Đường dẫn/);
    expectBad({ type: 'share_post', meta: { postId: 'abc' } }, /postId/);
    expectBad({ type: 'sticker', meta: {} });
    expectBad({ type: 'text', text: 'a'.repeat(5001) }, /tối đa/);
    expectBad({ type: 'text', text: 'a', meta: { pad: 'x'.repeat(MAX_META_BYTES) } }, /quá lớn/);
  });

  it('không giữ media cho tin văn bản', () => {
    const m = normalizeClientMessage({ type: 'text', text: 'a', mediaUrl: 'https://x/y.png', fileName: 'y.png' });
    expect(m.mediaUrl).toBeNull();
    expect(m.fileName).toBeNull();
  });
});
