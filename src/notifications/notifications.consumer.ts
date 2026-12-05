import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Consumer, Kafka } from 'kafkajs';
import { parseLeaveEvent } from './notification-rules';
import { NotificationsService } from './notifications.service';
import { APP_CONFIG, type AppConfig } from '../config';
import { ensureTopic, KAFKA } from '../outbox/kafka';

/**
 * Runs in the API process for simplicity; it only depends on Kafka and the database, so it can
 * move to its own deployment without code changes.
 */
@Injectable()
export class NotificationsConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NotificationsConsumer.name);
  private consumer?: Consumer;

  constructor(
    @Inject(KAFKA) private readonly kafka: Kafka | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly notifications: NotificationsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.kafka) return;
    await ensureTopic(this.kafka, this.config.kafka.topic);
    this.consumer = this.kafka.consumer({ groupId: 'notifications' });
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: this.config.kafka.topic, fromBeginning: true });

    // eachMessage commits the offset only after the handler resolves. A thrown error (e.g. the
    // database is down) makes kafkajs retry the message instead of skipping it.
    void this.consumer.run({
      eachMessage: async ({ message, partition }) => {
        const event = parseLeaveEvent(message.value);
        if (!event) {
          this.logger.warn(`Skipping malformed message at partition ${partition} offset ${message.offset}`);
          return;
        }
        const fresh = await this.notifications.handle(event);
        if (!fresh) this.logger.debug(`Duplicate event ${event.id} ignored`);
      },
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer?.disconnect();
  }
}
