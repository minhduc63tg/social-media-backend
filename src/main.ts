import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import { Server } from 'socket.io';
import { json, urlencoded } from 'express';
import { ObjectId } from 'mongodb';
import {
  registerChatSocketHandlers,
  setChatSocketServer,
  setMembershipChecker,
  setPresenceAudienceResolver,
  setPresenceHidden,
  setPresencePersister,
  setSharedConversationChecker,
  setSocketUserResolver,
} from './common/socket/chat-socket';
import { FriendshipService } from './module/friendship/friendship.service';
import { UserService } from './module/user/user.service';
import { ConversationService } from './module/conversation/conversation.service';
import { ValidationPipe } from '@nestjs/common';
import { isAccountUsable } from './common/auth/account-status';
import { assertJwtSecretsConfigured } from './common/auth/jwt-secrets';
import { isInlineSafeFilePath } from './common/storage/upload-policy';
import { logStorageDriver } from './common/storage/storage';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  // Chạy sau khi ConfigModule đã nạp .env.
  assertJwtSecretsConfigured();
  logStorageDriver();
  const allowedOrigins = (
    process.env.CORS_ORIGINS ||
    process.env.FRONTEND_URL ||
    'http://localhost:5173,http://localhost:5174,http://localhost:8088,http://localhost:19006'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  // Tệp tối đa 15MB, mã hóa base64 thành ~20MB + phần JSON khác → để 25MB.
  app.use(json({ limit: '25mb' }));
  app.use(urlencoded({ extended: true, limit: '25mb' }));
  // Chỉ áp dụng cho @Body/@Query có kiểu là class DTO; `body: any` hay kiểu inline không bị ảnh hưởng.
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidUnknownValues: false,
  }));
  app.setGlobalPrefix('api');
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });
  app.useStaticAssets(join(process.cwd(), 'uploads'), {
    prefix: '/uploads/',
    dotfiles: 'deny',
    index: false,
    setHeaders: (res, filePath) => {
      // Không cho trình duyệt đoán kiểu và chạy nội dung tải lên (HTML/SVG/JS) trên origin của API.
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
      if (!isInlineSafeFilePath(filePath)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    },
  });

  const io = new Server(app.getHttpServer(), {
    cors: {
      origin: allowedOrigins,
      credentials: true,
    },
    transports: ['polling', 'websocket'],
    path: process.env.SOCKET_IO_PATH || '/socket.io',
  });
  const userService = app.get(UserService, { strict: false });
  const conversationService = app.get(ConversationService, { strict: false });
  setSocketUserResolver(async (userId) => {
    const user = await userService.findOne(userId);
    if (!user || !isAccountUsable(user)) return null;
    return { userId: user.userId, role: String(user.role || '') };
  });
  setMembershipChecker(async (conversationId, userId) => {
    if (!ObjectId.isValid(conversationId)) return false;
    await conversationService.ensureMembership(conversationId, userId);
    return true;
  });
  // Trạng thái hoạt động: chỉ bạn bè + người chung hội thoại thấy; tôn trọng privacyLastSeen.
  const friendshipService = app.get(FriendshipService, { strict: false });
  setPresenceAudienceResolver(async (userId) => {
    const [friends, coMembers] = await Promise.all([
      friendshipService.getAcceptedFriendIds(userId),
      conversationService.coMemberIds(userId),
    ]);
    return [...new Set([...friends, ...coMembers])];
  });
  setSharedConversationChecker((a, b) => conversationService.sharesConversation(a, b));
  setPresencePersister((userId) => userService.touchActivity(userId));
  for (const id of await userService.listPresenceHiddenUserIds()) setPresenceHidden(id, true);
  setChatSocketServer(io);
  registerChatSocketHandlers(io);

  const port = Number(process.env.PORT ?? 5000);
  await app.listen(port);
  console.log(`API listening on http://localhost:${port}/api`);
}
bootstrap();
