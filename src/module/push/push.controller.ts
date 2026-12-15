import { Body, Controller, Delete, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { RateLimit } from '../../common/rate-limit/rate-limit';
import { PushService } from './push.service';

@Controller('social/push-tokens')
@UseGuards(JwtAuthGuard)
export class PushController {
  constructor(private readonly pushService: PushService) {}

  /** App mobile gửi Expo push token sau khi đăng nhập (và mỗi lần mở app). */
  @Post()
  @RateLimit('push:register', 30, 3600)
  register(@CurrentUser() user: any, @Body() body: { token?: string; platform?: string }) {
    return this.pushService.register(Number(user.id), String(body?.token || ''), body?.platform);
  }

  /** Gọi khi đăng xuất trên thiết bị này. */
  @Delete()
  unregister(@CurrentUser() user: any, @Body() body: { token?: string }) {
    return this.pushService.unregister(Number(user.id), String(body?.token || ''));
  }
}
