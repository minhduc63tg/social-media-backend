import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Post } from '../post/post.entity';
import { Comment } from '../comment/comment.entity';
import { User } from '../user/user.entity';
import { PostModule } from '../post/post.module';
import { UserModule } from '../user/user.module';
import { PublicController } from './public.controller';
import { PublicService } from './public.service';
import { SeoBackfill } from './seo-backfill';

@Module({
  imports: [
    TypeOrmModule.forFeature([Post, Comment], 'mongodb'),
    TypeOrmModule.forFeature([User], 'mariadb'),
    PostModule,
    UserModule,
  ],
  controllers: [PublicController],
  providers: [PublicService, SeoBackfill],
  exports: [PublicService],
})
export class PublicModule {}
