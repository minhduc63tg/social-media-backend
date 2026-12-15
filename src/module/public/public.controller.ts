import { Controller, Get, Param, ParseIntPipe, Query, Res, UseGuards } from '@nestjs/common';
import { RateLimit } from '../../common/rate-limit/rate-limit';
import type { Response } from 'express';
import { OptionalJwtAuthGuard } from '../../common/auth/optional-jwt-auth.guard';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { PublicService } from './public.service';

/**
 * API công khai cho web (SEO): chỉ trả trường an toàn, không cần đăng nhập.
 * Có token → kèm dữ liệu riêng của người xem (viewerReaction) và không cho cache dùng chung.
 */
@Controller('public')
@UseGuards(OptionalJwtAuthGuard)
export class PublicController {
  constructor(private readonly publicService: PublicService) {}

  private cache(res: Response, user: unknown, maxAge = 60) {
    res.setHeader('Cache-Control', user ? 'private, no-store' : `public, max-age=${maxAge}, stale-while-revalidate=${maxAge * 5}`);
    if (user) res.setHeader('Vary', 'Authorization');
  }

  @Get('users/by-id/:id')
  async userById(@CurrentUser() user: any, @Param('id', ParseIntPipe) id: number, @Res({ passthrough: true }) res: Response) {
    this.cache(res, user);
    return this.publicService.getUserById(id);
  }

  @Get('users/:username')
  async user(@CurrentUser() user: any, @Param('username') username: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, user);
    return this.publicService.getUserProfile(username);
  }

  @Get('users/:username/posts')
  async userPosts(
    @CurrentUser() user: any,
    @Param('username') username: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.cache(res, user);
    return this.publicService.listUserPosts(username, { page: Number(page), limit: Number(limit), cursor }, user);
  }

  @Get('posts')
  async latest(
    @CurrentUser() user: any,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.cache(res, user);
    return this.publicService.listLatest({ page: Number(page), limit: Number(limit), cursor }, user);
  }

  @Get('posts/:id')
  async post(@CurrentUser() user: any, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, user);
    return this.publicService.getPost(id, user);
  }

  @Get('posts/:id/comments')
  async comments(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.cache(res, user);
    return this.publicService.listComments(id, { page: Number(page), limit: Number(limit) }, user);
  }

  @Get('hashtags/trending')
  async trending(@CurrentUser() user: any, @Query('limit') limit: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, user, 300);
    return this.publicService.trendingHashtags(Number(limit || 20));
  }

  @Get('hashtags/:tag/posts')
  async hashtagPosts(
    @CurrentUser() user: any,
    @Param('tag') tag: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Query('cursor') cursor: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.cache(res, user);
    return this.publicService.listHashtagPosts(tag, { page: Number(page), limit: Number(limit), cursor }, user);
  }

  @RateLimit('public:search', 60, 60, 'ip')
  @Get('search')
  async search(
    @CurrentUser() user: any,
    @Query('q') q: string,
    @Query('type') type: string,
    @Query('page') page: string,
    @Query('limit') limit: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.cache(res, user);
    return this.publicService.search(q, type === 'users' ? 'users' : 'posts', { page: Number(page), limit: Number(limit) }, user);
  }

  @Get('sitemap/stats')
  async sitemapStats(@Res({ passthrough: true }) res: Response) {
    this.cache(res, null, 600);
    return this.publicService.sitemapStats();
  }

  @Get('sitemap/posts')
  async sitemapPosts(@Query('page') page: string, @Query('limit') limit: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, null, 600);
    return this.publicService.sitemapPosts(Number(page), Number(limit));
  }

  @Get('sitemap/users')
  async sitemapUsers(@Query('page') page: string, @Query('limit') limit: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, null, 600);
    return this.publicService.sitemapUsers(Number(page), Number(limit));
  }

  @Get('sitemap/hashtags')
  async sitemapHashtags(@Query('page') page: string, @Query('limit') limit: string, @Res({ passthrough: true }) res: Response) {
    this.cache(res, null, 600);
    return this.publicService.sitemapHashtags(Number(page), Number(limit));
  }
}
