import { BadRequestException } from '@nestjs/common';

export const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 72; // giới hạn của bcrypt

/** Mật khẩu tối thiểu 8 ký tự, không chỉ toàn khoảng trắng, tối đa 72 ký tự (giới hạn của bcrypt). */
export function assertPasswordPolicy(password: unknown): string {
  const value = String(password ?? '');
  if (!value.trim() || value.length < MIN_PASSWORD_LENGTH) {
    throw new BadRequestException(`Mật khẩu cần tối thiểu ${MIN_PASSWORD_LENGTH} ký tự`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_LENGTH) {
    throw new BadRequestException('Mật khẩu quá dài');
  }
  return value;
}
