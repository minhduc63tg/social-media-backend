import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PushToken } from './push-token.entity';
import { User } from '../user/user.entity';
import { PushService } from './push.service';
import { PushController } from './push.controller';

@Module({
  imports: [TypeOrmModule.forFeature([PushToken, User], 'mariadb')],
  controllers: [PushController],
  providers: [PushService],
  exports: [PushService],
})
export class PushModule {}
