import { Module } from "@nestjs/common";
import { MessageController } from "./message.controller";
import { MessageService } from "./message.service";
import { Message } from "./message.entity";
import { TypeOrmModule } from "@nestjs/typeorm";
import { ConversationModule } from "../conversation/conversation.module";
import { UserModule } from "../user/user.module";
import { NotificationModule } from "../notification/notification.module";
import { FriendshipModule } from "../friendship/friendship.module";
import { PostModule } from "../post/post.module";
import { MessageCleanupJob } from "./message-cleanup.job";

@Module({
    imports: [TypeOrmModule.forFeature([Message], 'mongodb'), ConversationModule, UserModule, NotificationModule, FriendshipModule, PostModule],
    controllers: [MessageController],
    providers: [MessageService, MessageCleanupJob],
    exports: [MessageService, TypeOrmModule],
})
export class MessageModule {}
