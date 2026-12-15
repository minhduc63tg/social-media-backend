import { Module } from "@nestjs/common";
import { NotificationController } from "./notification.controller";
import { NotificationService } from "./notification.service";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Notification } from "./notification.entity";
import { PushModule } from "../push/push.module";

@Module({
    imports: [TypeOrmModule.forFeature([Notification], 'mongodb'), PushModule],
    controllers: [NotificationController],
    providers: [NotificationService],
    exports: [NotificationService, TypeOrmModule],
})
export class NotificationModule { }