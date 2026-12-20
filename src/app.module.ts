import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { UserModule } from "./module/user/user.module";
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { RateLimitInterceptor, RateLimitService } from './common/rate-limit/rate-limit';
import { AuthModule } from './module/auth/auth.module';
import { PostModule } from './module/post/post.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from './module/user/user.entity';
import { CommentModule } from './module/comment/comment.module';
import { ConversationModule } from './module/conversation/conversation.module';
import { FriendshipModule } from './module/friendship/friendship.module';
import { MessageModule } from './module/message/message.module';
import { NotificationModule } from './module/notification/notification.module';
import { ReportModule } from './module/report/report.module';
import { AiModule } from './module/ai/ai.module';
import { CallModule } from './module/call/call.module';
import { SystemSettingModule } from './module/system-setting/system-setting.module';
import { PublicModule } from './module/public/public.module';
import { CallLog } from './module/call/call-log.entity';
import { Message } from './module/message/message.entity';
import { Conversation } from './module/conversation/conversation.entity';
import { Friendship } from './module/friendship/friendship.entity';
import { Report } from './module/report/report.entity';
import { Comment } from './module/comment/comment.entity';
import { Notification } from './module/notification/notification.entity';
import { Post } from './module/post/post.entity';
import { SavedPost } from './module/post/saved-post.entity';
import { AiMessage } from './module/ai/ai-message.entity';
import { BlockedUser } from './module/friendship/blocked-user.entity';
import { DevAdminSeed } from './dev-admin.seed';
import { MongoIndexes } from './common/database/mongo-indexes';
import { AuditLog } from './module/audit-log/audit-log.entity';
import { SystemSetting } from './module/system-setting/system-setting.entity';
import { RefreshToken } from './module/auth/refresh-token.entity';
import { PushToken } from './module/push/push-token.entity';
import { PushModule } from './module/push/push.module';
import { AskModule } from './module/ask/ask.module';
import { AnonQuestion } from './module/ask/anon-question.entity';
import { AskBlock } from './module/ask/ask-block.entity';
import * as fs from 'fs';

function buildMariaUrl(): string {
  if (process.env.DATABASE_URL_MARIA) {
    assertNotLocalDatabaseInProduction(process.env.DATABASE_URL_MARIA, 'DATABASE_URL_MARIA');
    return process.env.DATABASE_URL_MARIA;
  }

  const host = process.env.DB_HOST || 'localhost';
  const port = process.env.DB_PORT || '3306';
  const user = process.env.DB_USER || 'root';
  const pass = process.env.DB_PASSWORD || 'root';
  const db = process.env.DB_NAME || 'zalo_app';
  assertNotLocalDatabaseInProduction(host, 'DB_HOST');
  return `mariadb://${user}:${pass}@${host}:${port}/${db}`;
}

function assertNotLocalDatabaseInProduction(value: string, key: string) {
  if (process.env.NODE_ENV !== 'production') {
    return;
  }

  if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(value)) {
    throw new Error(`${key} is pointing to a local database while NODE_ENV=production. Configure AWS RDS before deploying.`);
  }
}

/**
 * Tự tạo/đổi bảng theo entity. Tiện cho dev nhưng có thể làm mất dữ liệu khi đổi entity,
 * nên mặc định TẮT ở production. Ghi đè bằng DB_SYNCHRONIZE=true|false.
 */
function shouldSynchronizeSchema(): boolean {
  const flag = String(process.env.DB_SYNCHRONIZE || '').trim().toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

function buildMongoUrl(): string {
  if (process.env.DATABASE_URL_MONGO) {
    return process.env.DATABASE_URL_MONGO;
  }
  return process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/zalo_app';
}

function buildMariaSsl() {
  const caPath = process.env.DB_SSL_CA_PATH || 'global-bundle.pem';
  const shouldUseSsl = process.env.DB_SSL === 'true' || fs.existsSync(caPath);
  const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';

  if (!shouldUseSsl) {
    return undefined;
  }

  if (fs.existsSync(caPath)) {
    return {
      ca: fs.readFileSync(caPath),
      rejectUnauthorized,
    };
  }

  if (rejectUnauthorized) {
    throw new Error(`MariaDB SSL CA file not found: ${caPath}`);
  }

  return {
    rejectUnauthorized: false,
  };
}


@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    // Job định kỳ (dọn tin hết hạn; sau này: chuỗi lửa, Khoảnh khắc, Wrapped). Tắt bằng SCHEDULER_ENABLED=false.
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot({
      name: 'mariadb',
      type: 'mariadb',
      url: buildMariaUrl(),
      synchronize: shouldSynchronizeSchema(),
      entities: [User, Friendship, BlockedUser, Report, AuditLog, SystemSetting, SavedPost, RefreshToken, PushToken],
      ssl: buildMariaSsl(),
    }),
    TypeOrmModule.forRoot({
      name: 'mongodb',
      type: 'mongodb',
      url: buildMongoUrl(),
      synchronize: shouldSynchronizeSchema(),
      entities: [Comment, Conversation, Message, Notification, Post, AiMessage, CallLog, AnonQuestion, AskBlock],
    }),
    AuthModule,
    CommentModule,
    ConversationModule,
    FriendshipModule,
    MessageModule,
    NotificationModule,
    PostModule,
    ReportModule,
    UserModule,
    AiModule,
    CallModule,
    SystemSettingModule,
    PublicModule,
    PushModule,
    AskModule,
  ],
  controllers: [AppController],
  providers: [AppService, DevAdminSeed, MongoIndexes, RateLimitService, { provide: APP_INTERCEPTOR, useClass: RateLimitInterceptor }],
})

export class AppModule {

}
