import { UserStatus } from '../enum/user-status.enum';

/** Trạng thái làm tài khoản mất quyền đăng nhập / dùng phiên hiện có. */
export const REVOKED_ACCOUNT_STATUSES: readonly UserStatus[] = [
  UserStatus.BLOCKED,
  UserStatus.HIDDEN,
  UserStatus.DELETED,
  UserStatus.LOCKED,
];

/**
 * true nếu tài khoản còn dùng được: không bị khóa/xóa/ẩn, và không đang trong thời gian tạm khóa
 * (TEMP_LOCKED không có lockedUntil coi như khóa vô thời hạn).
 */
export function isAccountUsable(user: { status?: UserStatus | string | null; lockedUntil?: Date | string | null } | null | undefined) {
  if (!user) return false;
  const status = user.status as UserStatus;
  if (REVOKED_ACCOUNT_STATUSES.includes(status)) return false;
  if (status === UserStatus.TEMP_LOCKED) {
    return Boolean(user.lockedUntil) && new Date(user.lockedUntil as any).getTime() <= Date.now();
  }
  return true;
}
