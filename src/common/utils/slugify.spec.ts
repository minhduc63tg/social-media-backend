import {
  extractHashtags,
  isLegacyGeneratedUsername,
  isValidUsernameFormat,
  normalizeHashtag,
  normalizeUsernameInput,
  postPathSegment,
  removeVietnameseTones,
  slugify,
  usernameBaseFrom,
} from './slugify';

describe('slugify tiếng Việt (W0)', () => {
  it('bỏ dấu, đ → d', () => {
    expect(removeVietnameseTones('Đường phố Hà Nội')).toBe('Duong pho Ha Noi');
    expect(slugify('Đường phố Hà Nội về đêm')).toBe('duong-pho-ha-noi-ve-dem');
  });

  it('lấy tối đa 8 từ đầu, bỏ ký tự đặc biệt, URL, hashtag', () => {
    expect(slugify('Một hai ba bốn năm sáu bảy tám chín mười')).toBe('mot-hai-ba-bon-nam-sau-bay-tam');
    expect(slugify('Xem https://example.com/a?b=1 nhé!!! #DuLich')).toBe('xem-nhe-dulich');
    expect(slugify('   ')).toBe('');
    expect(slugify('😀😀')).toBe('');
  });

  it('postPathSegment: id-slug, không có slug thì chỉ id', () => {
    expect(postPathSegment('abc123', 'Xin chào')).toBe('abc123-xin-chao');
    expect(postPathSegment('abc123', '')).toBe('abc123');
  });
});

describe('hashtag (W0)', () => {
  it('tách hashtag, chuẩn hóa chữ thường không dấu, không trùng', () => {
    expect(extractHashtags('Đi chơi #DuLịch #dulich #Hà_Nội nhé')).toEqual(['dulich', 'ha_noi']);
  });

  it('không bắt # giữa từ, trong URL, hoặc toàn số', () => {
    expect(extractHashtags('abc#def https://x.com/#anchor #2024 #a')).toEqual([]);
  });

  it('normalizeHashtag', () => {
    expect(normalizeHashtag('#Ẩm_Thực')).toBe('am_thuc');
    expect(normalizeHashtag('x')).toBe('');
  });
});

describe('username (W0)', () => {
  it('định dạng [a-z0-9._]{3,30}', () => {
    expect(isValidUsernameFormat('nguyen.an_99')).toBe(true);
    expect(isValidUsernameFormat('ab')).toBe(false);
    expect(isValidUsernameFormat('NguyenAn')).toBe(false);
    expect(isValidUsernameFormat('an-nguyen')).toBe(false);
    expect(isValidUsernameFormat('.an')).toBe(false);
    expect(isValidUsernameFormat('an..b')).toBe(false);
    expect(isValidUsernameFormat('a'.repeat(31))).toBe(false);
  });

  it('nhận dạng username tự sinh kiểu cũ', () => {
    expect(isLegacyGeneratedUsername('user_1732851234567')).toBe(true);
    expect(isLegacyGeneratedUsername('duc_1732851234567')).toBe(true);
    expect(isLegacyGeneratedUsername(null)).toBe(true);
    expect(isLegacyGeneratedUsername('nguyen_an')).toBe(false);
  });

  it('sinh gốc username từ tên hiển thị/email', () => {
    expect(usernameBaseFrom('Nguyễn Văn An')).toBe('nguyenvanan');
    expect(usernameBaseFrom('an.nguyen+test@gmail.com')).toBe('annguyentest');
    expect(usernameBaseFrom('Đỗ')).toBe('userdo');
    expect(usernameBaseFrom('admin')).toBe('useradmin');
    expect(isValidUsernameFormat(usernameBaseFrom('!!!'))).toBe(true);
  });

  it('chuẩn hóa chuỗi người dùng nhập', () => {
    expect(normalizeUsernameInput('@Nguyễn An')).toBe('nguyen.an');
    expect(normalizeUsernameInput('..a..b..')).toBe('a.b');
  });
});
