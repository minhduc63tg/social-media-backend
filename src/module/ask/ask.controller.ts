import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../common/auth/optional-jwt-auth.guard';
import { RateLimit } from '../../common/rate-limit/rate-limit';
import { AskService, senderKeyOf } from './ask.service';

/** Hỏi ẩn danh — phần ai cũng gọi được (kể cả khách). */
@Controller('public/users/:username')
@UseGuards(OptionalJwtAuthGuard)
export class AskPublicController {
  constructor(private readonly askService: AskService) {}

  /**
   * Giới hạn chính nằm ở AskService (5 câu/giờ mỗi người gửi, 50 câu/ngày mỗi người nhận).
   * Lớp theo IP này chặn việc đổi trình duyệt liên tục để lách, mà vẫn đủ rộng cho mạng dùng chung.
   */
  @RateLimit('ask:send', 30, 3600, 'ip')
  @Post('questions')
  send(@CurrentUser() user: any, @Param('username') username: string, @Body() body: any, @Req() req: Request) {
    return this.askService.send(username, body?.text, { key: senderKeyOf(req), userId: Number(user?.id || 0) || null });
  }

  @Get('answers')
  answers(
    @Param('username') username: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return this.askService.listAnswers(username, page, limit);
  }

  @Get('answers/:id')
  answer(@Param('username') username: string, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return this.askService.getAnswer(username, id);
  }
}

/** Hộp thư câu hỏi của chính mình. */
@Controller('social/ask')
@UseGuards(JwtAuthGuard)
export class AskController {
  constructor(private readonly askService: AskService) {}

  @Get('inbox')
  inbox(@CurrentUser() user: any, @Query('status') status?: string, @Query('page') page?: string) {
    return this.askService.inbox(Number(user.id), status, page);
  }

  @RateLimit('ask:update', 60, 60)
  @Patch('inbox/:id')
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() body: any) {
    return this.askService.update(Number(user.id), id, body);
  }

  @Delete('inbox/:id')
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.askService.remove(Number(user.id), id);
  }

  @Post('inbox/:id/block')
  block(@CurrentUser() user: any, @Param('id') id: string) {
    return this.askService.blockSender(Number(user.id), id);
  }

  @RateLimit('report:create', 10, 3600)
  @Post('inbox/:id/report')
  report(@CurrentUser() user: any, @Param('id') id: string, @Body() body: any) {
    return this.askService.report(Number(user.id), id, body);
  }

  @Get('blocked')
  blocked(@CurrentUser() user: any) {
    return this.askService.listBlocked(Number(user.id));
  }

  @Delete('blocked/:id')
  unblock(@CurrentUser() user: any, @Param('id') id: string) {
    return this.askService.unblock(Number(user.id), id);
  }
}
