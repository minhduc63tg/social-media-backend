import { BadRequestException } from '@nestjs/common';
import { UserStatus } from '../../common/enum/user-status.enum';
import { acceptsQuestions, ageFrom, askEligibility, cleanText, normalizeProfileUrl, parseProfileExtras, publicProfileExtras } from './profile-extras';

const adult = { userId: 1, allowAnonymousQuestions: true, dateOfBirth: '2000-01-01', status: UserStatus.ACTIVE, lockedUntil: null } as any;

describe('normalizeProfileUrl (G1)', () => {
  it.each([
    ['https://example.com/a', 'https://example.com/a'],
    ['example.com', 'https://example.com/'],
    ['example.com:8080/x', 'https://example.com:8080/x'],
    ['http://sub.example.vn', 'http://sub.example.vn/'],
  ])('nhận %s', (raw, expected) => expect(normalizeProfileUrl(raw)).toBe(expected));

  it.each(['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://google.com@evil.com', 'localhost', 'http://127.0.0.1/x', '', 'không phải link'])(
    'từ chối %s',
    (raw) => expect(normalizeProfileUrl(raw)).toBeNull(),
  );
});

describe('parseProfileExtras (G1)', () => {
  it('chỉ trả field được gửi; chuỗi rỗng → null', () => {
    expect(parseProfileExtras({ allowSearchIndexing: true })).toEqual({});
    expect(parseProfileExtras({ bio: '  ', nowPlaying: 'Nắng ấm xa dần' })).toEqual({ bio: null, nowPlaying: 'Nắng ấm xa dần' });
  });

  it('giới hạn độ dài, số liên kết, màu chủ đề', () => {
    expect(() => parseProfileExtras({ bio: 'a'.repeat(161) })).toThrow('tối đa 160');
    expect(() => parseProfileExtras({ nowPlaying: 'a'.repeat(81) })).toThrow('tối đa 80');
    expect(() => parseProfileExtras({ profileTheme: 'đỏ' })).toThrow(BadRequestException);
    expect(() => parseProfileExtras({ profileLinks: Array(6).fill({ title: 'x', url: 'a.com' }) })).toThrow('Tối đa 5');
  });

  it('liên kết: bỏ field lạ, thiếu tiêu đề thì lấy tên miền, link xấu báo lỗi', () => {
    expect(parseProfileExtras({ profileLinks: [{ title: '', url: 'www.tiktok.com/@an', evil: 1 }] }).profileLinks).toEqual([
      { title: 'tiktok.com', url: 'https://www.tiktok.com/@an' },
    ]);
    expect(() => parseProfileExtras({ profileLinks: [{ title: 'x', url: 'javascript:alert(1)' }] })).toThrow('Liên kết không hợp lệ');
  });

  it('cleanText bỏ ký tự điều khiển/đảo chiều nhưng giữ emoji ghép', () => {
    expect(cleanText('a\u202Eb\u0000c')).toBe('a b c');
    expect(cleanText('👨‍👩‍👧  ok')).toBe('👨‍👩‍👧 ok');
    expect(cleanText('a\n\n\n\nb', { multiline: true })).toBe('a\n\nb');
  });
});

describe('Tuổi và nhận câu hỏi ẩn danh (G1)', () => {
  // 00:30 ngày 10/06/2026 giờ VN (17:30 UTC hôm trước).
  const now = new Date('2026-06-09T17:30:00Z');

  it('tính tuổi theo ngày Việt Nam, đúng ngày sinh nhật là đủ tuổi', () => {
    expect(ageFrom('2008-06-10', now)).toBe(18);
    expect(ageFrom('2008-06-11', now)).toBe(17);
  });

  it('thiếu/không hợp lệ/tương lai → null', () => {
    for (const value of [null, undefined, '', 'abc', '2090-01-01', new Date('x')]) expect(ageFrom(value as any, now)).toBeNull();
  });

  it('bật cờ nhưng dưới 18 hoặc chưa có ngày sinh → vẫn không nhận', () => {
    const teen = `${new Date().getFullYear() - 15}-01-01`;
    expect(acceptsQuestions(adult)).toBe(true);
    expect(acceptsQuestions({ ...adult, dateOfBirth: teen })).toBe(false);
    expect(acceptsQuestions({ ...adult, dateOfBirth: null })).toBe(false);
    expect(acceptsQuestions({ ...adult, allowAnonymousQuestions: false })).toBe(false);
    expect(acceptsQuestions({ ...adult, status: UserStatus.LOCKED })).toBe(false);
    expect(askEligibility({ dateOfBirth: teen } as any)).toBe('under_age');
    expect(askEligibility({ dateOfBirth: null } as any)).toBe('missing_dob');
  });

  it('dữ liệu công khai không có ngày sinh, và lọc lại link xấu đã lưu', () => {
    const extras = publicProfileExtras({ ...adult, profileTheme: 'lạ', profileLinks: [{ title: 'x', url: 'javascript:1' }, { title: 'y', url: 'https://y.com/' }] });
    expect(Object.keys(extras).sort()).toEqual(['acceptsQuestions', 'bio', 'nowPlaying', 'profileLinks', 'profileTheme']);
    expect(extras.profileLinks).toEqual([{ title: 'y', url: 'https://y.com/' }]);
    expect(extras.profileTheme).toBe('violet');
  });
});
