import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { Public } from './auth/auth-user';
import { type KafkaStatus, NotificationsConsumer } from './notifications/notifications.consumer';

interface Health {
  status: 'ok';
  kafka: KafkaStatus;
  /** Events not yet published, and events parked after the broker kept rejecting them. */
  outbox: { waiting: number; parked: number };
}

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly consumer: NotificationsConsumer,
  ) {}

  /** 200 whenever the database answers. The API works without Kafka; `kafka` and `outbox` show whether events flow. */
  @Public()
  @Get()
  async check(): Promise<Health> {
    const [outbox] = await this.dataSource.query(
      `SELECT count(*) FILTER (WHERE parked_at IS NULL)::int AS waiting,
              count(*) FILTER (WHERE parked_at IS NOT NULL)::int AS parked
         FROM outbox_events
        WHERE published_at IS NULL`,
    );
    return { status: 'ok', kafka: this.consumer.status, outbox };
  }
}
