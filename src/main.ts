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
  setSocketUserResolver,
} from './common/socket/chat-socket';
import { UserService } from './module/user/user.service';
import { ConversationService } from './module/conversation/conversation.service';
import { UserStatus } from './common/enum/user-status.enum';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  const allowedOrigins = (
    process.env.CORS_ORIGINS ||
    process.env.FRONTEND_URL ||
    'http://localhost:5173,http://localhost:5174,http://localhost:8088,http://localhost:19006'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(json({ limit: '20mb' }));
  app.use(urlencoded({ extended: true, limit: '20mb' }));
  app.setGlobalPrefix('api');
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });
  app.useStaticAssets(join(process.cwd(), 'uploads'), { prefix: '/uploads/' });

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
  const revokedStatuses = [UserStatus.BLOCKED, UserStatus.HIDDEN, UserStatus.DELETED, UserStatus.LOCKED];
  setSocketUserResolver(async (userId) => {
    const user = await userService.findOne(userId);
    if (!user) return null;
    const isTempLocked = user.status === UserStatus.TEMP_LOCKED &&
      (!user.lockedUntil || new Date(user.lockedUntil).getTime() > Date.now());
    if (revokedStatuses.includes(user.status) || isTempLocked) return null;
    return { userId: user.userId, role: String(user.role || '') };
  });
  setMembershipChecker(async (conversationId, userId) => {
    if (!ObjectId.isValid(conversationId)) return false;
    await conversationService.ensureMembership(conversationId, userId);
    return true;
  });
  setChatSocketServer(io);
  registerChatSocketHandlers(io);

  const port = Number(process.env.PORT ?? 5000);
  await app.listen(port);
  console.log(`API listening on http://localhost:${port}/api`);
}
bootstrap();
