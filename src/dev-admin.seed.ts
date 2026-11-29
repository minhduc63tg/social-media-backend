import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { DataSource } from 'typeorm';

import { UserRole } from './common/enum/user-role.enum';
import { UserStatus } from './common/enum/user-status.enum';
import { User } from './module/user/user.entity';

const DEFAULT_ADMIN_USERNAME = 'admin';

/**
 * Tạo tài khoản admin cho môi trường dev. Chỉ chạy khi:
 * - ENABLE_DEV_ADMIN_SEED=true, và
 * - NODE_ENV khác production.
 * Không bao giờ ghi đè tài khoản đã tồn tại (không reset mật khẩu).
 * Mật khẩu lấy từ DEV_ADMIN_PASSWORD (mặc định admin123@).
 */
@Injectable()
export class DevAdminSeed implements OnApplicationBootstrap {
  private readonly logger = new Logger(DevAdminSeed.name);

  constructor(
    @InjectDataSource('mariadb')
    private readonly dataSource: DataSource,
  ) {}

  async onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'production' || process.env.ENABLE_DEV_ADMIN_SEED !== 'true') {
      return;
    }

    try {
      const usersRepository = this.dataSource.getRepository(User);
      const existing = await usersRepository.findOne({ where: { username: DEFAULT_ADMIN_USERNAME } });
      if (existing) {
        this.logger.log('Tài khoản admin dev đã tồn tại — bỏ qua seed.');
        return;
      }

      const password = await bcrypt.hash(process.env.DEV_ADMIN_PASSWORD || 'admin123@', 10);
      await usersRepository.save(
        usersRepository.create({
          username: DEFAULT_ADMIN_USERNAME,
          displayName: 'Quản trị viên',
          email: null,
          phone: null,
          password,
          avatarUrl: '',
          isVerified: true,
          refreshToken: null,
          role: UserRole.ADMIN,
          status: UserStatus.ACTIVE,
        }),
      );
      this.logger.log('Đã tạo tài khoản quản trị viên mặc định cho môi trường phát triển.');
    } catch (error) {
      this.logger.warn(`Không thể tạo tài khoản quản trị viên mặc định: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
