import { Module } from "@nestjs/common";
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from "@nestjs/typeorm";
import { AiController } from "./ai.controller";
import { AiService } from "./ai.service";
import { ChatAnalysisService } from "./chat-analysis.service";
import { AiMessage } from "./ai-message.entity";
import { AiProviders } from './ai.provider';
import { AiTasksService } from './ai-tasks.service';

@Module({
  imports: [ConfigModule, TypeOrmModule.forFeature([AiMessage], 'mongodb')],
  controllers: [AiController],
  providers: [
    ...AiProviders,
    AiService,
    ChatAnalysisService,
    AiTasksService],
  // AiTasksService dùng cho các module khác (kiểm duyệt hỏi ẩn danh, đố vui, catch-up…).
  exports: [AiTasksService],
})
export class AiModule { }
