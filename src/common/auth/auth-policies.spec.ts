import { assertPasswordPolicy } from './password-policy';
import { isAccountUsable } from './account-status';
import { UserStatus } from '../enum/user-status.enum';

describe('assertPasswordPolicy (S13)', () => {
  it('yêu cầu tối thiểu 8 ký tự, không chỉ toàn khoảng trắng', () => {
    expect(() => assertPasswordPolicy('1234567')).toThrow();
    expect(() => assertPasswordPolicy('        ')).toThrow();
    expect(() => assertPasswordPolicy(undefined)).toThrow();
    expect(assertPasswordPolicy('12345678')).toBe('12345678');
  });

  it('từ chối mật khẩu dài quá giới hạn của bcrypt', () => {
    expect(() => assertPasswordPolicy('a'.repeat(73))).toThrow();
  });
});

describe('isAccountUsable', () => {
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 60_000);

  it('tài khoản bình thường / bị cảnh cáo / hạn chế vẫn đăng nhập được', () => {
    expect(isAccountUsable({ status: UserStatus.ACTIVE })).toBe(true);
    expect(isAccountUsable({ status: UserStatus.WARNING })).toBe(true);
    expect(isAccountUsable({ status: UserStatus.RESTRICTED })).toBe(true);
  });

  it('tài khoản khóa / xóa / ẩn thì không', () => {
    for (const status of [UserStatus.LOCKED, UserStatus.DELETED, UserStatus.BLOCKED, UserStatus.HIDDEN]) {
      expect(isAccountUsable({ status })).toBe(false);
    }
    expect(isAccountUsable(null)).toBe(false);
  });

  it('tạm khóa: chỉ dùng lại được khi đã hết hạn', () => {
    expect(isAccountUsable({ status: UserStatus.TEMP_LOCKED, lockedUntil: future })).toBe(false);
    expect(isAccountUsable({ status: UserStatus.TEMP_LOCKED, lockedUntil: past })).toBe(true);
    expect(isAccountUsable({ status: UserStatus.TEMP_LOCKED, lockedUntil: null })).toBe(false);
  });
});
