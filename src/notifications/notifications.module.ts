import { Controller, Get, Module, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from './notification.entity';
import { NotificationsConsumer } from './notifications.consumer';
import { NotificationsService } from './notifications.service';
import { type AuthUser, CurrentUser } from '../auth/auth-user';
import { PageQuery } from '../common/pagination';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  /** Your notifications, newest first. Written by the Kafka consumer, not by the request path. */
  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: PageQuery) {
    return this.notifications.listFor(user, query);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Notification])],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationsConsumer],
  exports: [NotificationsService, NotificationsConsumer],
})
export class NotificationsModule {}
