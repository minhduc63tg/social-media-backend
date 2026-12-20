import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '../ai/ai.module';
import { FriendshipModule } from '../friendship/friendship.module';
import { NotificationModule } from '../notification/notification.module';
import { PublicModule } from '../public/public.module';
import { ReportModule } from '../report/report.module';
import { UserModule } from '../user/user.module';
import { AnonQuestion } from './anon-question.entity';
import { AskBlock } from './ask-block.entity';
import { AskController, AskPublicController } from './ask.controller';
import { AskService } from './ask.service';

/** Hỏi ẩn danh (G1): khách gửi câu hỏi, chủ trả lời công khai trên /@username. */
@Module({
  imports: [
    TypeOrmModule.forFeature([AnonQuestion, AskBlock], 'mongodb'),
    AiModule,
    FriendshipModule,
    NotificationModule,
    PublicModule,
    ReportModule,
    UserModule,
  ],
  controllers: [AskPublicController, AskController],
  providers: [AskService],
})
export class AskModule {}
