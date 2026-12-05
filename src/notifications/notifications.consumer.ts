import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Consumer, EachMessagePayload, Kafka } from 'kafkajs';
import { QueryFailedError } from 'typeorm';
import { parseLeaveEvent } from './notification-rules';
import { CONSUMER, NotificationsService } from './notifications.service';
import { APP_CONFIG, type AppConfig } from '../config';
import { createKafka, ensureTopic, KAFKA } from '../outbox/kafka';

export type KafkaStatus = 'disabled' | 'connecting' | 'connected' | 'stopped';

/** Data the database refuses (class 22 data exception, 23 constraint violation) fails the same way every time. */
function isPermanent(err: unknown): boolean {
  return err instanceof QueryFailedError && /^2[23]/.test((err.driverError as { code?: string }).code ?? '');
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Runs in the API process for simplicity; it only depends on Kafka and the database, so it can
 * move to its own deployment without code changes.
 */
@Injectable()
export class NotificationsConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NotificationsConsumer.name);
  private consumer?: Consumer;
  private starting?: Promise<void>;
  private stopped = false;
  private wake?: () => void;
  status: KafkaStatus = 'disabled';

  constructor(
    @Inject(KAFKA) private readonly kafka: Kafka | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.kafka) return;
    // Not awaited: a Kafka outage must not keep the API from starting. Events wait in the outbox.
    this.status = 'connecting';
    this.starting = this.connectWithRetry(this.kafka);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.starting;
    await this.consumer?.disconnect();
  }

  /**
   * eachMessage commits the offset only after this resolves. It throws only for errors worth
   * retrying (e.g. the database is down), so kafkajs redelivers; a message that can never be
   * processed is dead-lettered instead, or it would block its partition forever.
   */
  async process({ topic, partition, message }: Pick<EachMessagePayload, 'topic' | 'partition' | 'message'>): Promise<void> {
    const deadLetter = (error: string) => {
      this.logger.warn(`Dead-lettering ${topic}/${partition} offset ${message.offset}: ${error}`);
      return this.notifications.deadLetter({ topic, partition, offset: message.offset, key: message.key, value: message.value, error });
    };

    const event = parseLeaveEvent(message.value);
    if (!event) return deadLetter('Not a well-formed leave event');
    try {
      const fresh = await this.notifications.handle(event);
      if (!fresh) this.logger.debug(`Duplicate event ${event.id} ignored`);
    } catch (err) {
      if (!isPermanent(err)) throw err;
      await deadLetter(errorText(err));
    }
  }

  private async connectWithRetry(kafka: Kafka): Promise<void> {
    // Fails at once while the broker is down, so this loop does the waiting and shutdown never
    // sits behind kafkajs's own connection retries.
    const probe = createKafka(this.config, { retries: 0 });
    for (let attempt = 0; !this.stopped; attempt++) {
      try {
        await ensureTopic(probe, this.config.kafka.topic);
        await this.subscribe(kafka);
        return;
      } catch (err) {
        const delayMs = Math.min(30_000, 1000 * 2 ** attempt);
        this.logger.warn(`Kafka is not reachable (${errorText(err)}); retrying in ${delayMs / 1000}s`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }

  private async subscribe(kafka: Kafka): Promise<void> {
    const consumer = kafka.consumer({ groupId: CONSUMER });
    // After a crash kafkajs restarts the consumer itself if the error was retriable.
    consumer.on(consumer.events.GROUP_JOIN, () => (this.status = 'connected'));
    consumer.on(consumer.events.CRASH, ({ payload }) => (this.status = payload.restart ? 'connecting' : 'stopped'));
    try {
      await consumer.connect();
      await consumer.subscribe({ topic: this.config.kafka.topic, fromBeginning: true });
      await consumer.run({ eachMessage: (payload) => this.process(payload) });
      this.consumer = consumer;
    } catch (err) {
      await consumer.disconnect().catch(() => undefined);
      throw err;
    }
  }
}
