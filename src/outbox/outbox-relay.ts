import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { OutboxEvent } from './outbox-event.entity';
import { APP_CONFIG, type AppConfig } from '../config';

export interface OutboundMessage {
  key: string;
  value: string;
  headers: Record<string, string>;
}

export interface EventPublisher {
  publish(topic: string, messages: OutboundMessage[]): Promise<void>;
  disconnect(): Promise<void>;
}

export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export const OUTBOX_STORE = Symbol('OUTBOX_STORE');
const BATCH_SIZE = 100;

export interface OutboxStore {
  /**
   * Hands the oldest unpublished events to `publish` and marks them published only if it
   * resolves. Returns how many events were handled.
   */
  withUnpublishedBatch(limit: number, publish: (events: OutboxEvent[]) => Promise<void>): Promise<number>;
}

@Injectable()
export class TypeOrmOutboxStore implements OutboxStore {
  constructor(private readonly dataSource: DataSource) {}

  withUnpublishedBatch(limit: number, publish: (events: OutboxEvent[]) => Promise<void>): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      // SKIP LOCKED lets several app instances run the relay without publishing the same rows.
      const events = await manager
        .createQueryBuilder(OutboxEvent, 'e')
        .where('e.published_at IS NULL')
        .orderBy('e.created_at')
        .limit(limit)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();
      if (events.length === 0) return 0;

      await publish(events);
      await manager.update(OutboxEvent, { id: In(events.map((e) => e.id)) }, { publishedAt: () => 'now()' });
      return events.length;
    });
  }
}

export function toMessage(event: OutboxEvent): OutboundMessage {
  return {
    // Keyed by request id: every event for one request lands on the same partition, in order.
    key: event.aggregateId,
    value: JSON.stringify({
      id: event.id,
      type: event.eventType,
      occurredAt: event.createdAt.toISOString(),
      payload: event.payload,
    }),
    headers: { 'event-id': event.id, 'event-type': event.eventType },
  };
}

/**
 * Polls the outbox and publishes to Kafka. Delivery is at-least-once: if the process dies after
 * Kafka acked but before the commit, the batch is sent again, so consumers must be idempotent.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(
    @Inject(OUTBOX_STORE) private readonly store: OutboxStore,
    @Inject(EVENT_PUBLISHER) private readonly publisher: EventPublisher | null,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.publisher) {
      this.logger.warn('Kafka is not configured; outbox events will stay unpublished');
      return;
    }
    this.schedule(0);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    await this.publisher?.disconnect();
  }

  async relayOnce(limit = BATCH_SIZE): Promise<number> {
    const publisher = this.publisher;
    if (!publisher) return 0;
    return this.store.withUnpublishedBatch(limit, (events) =>
      publisher.publish(this.config.kafka.topic, events.map(toMessage)),
    );
  }

  /** Chained timeouts rather than setInterval, so a slow publish never overlaps the next tick. */
  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().finally(() => (this.running = undefined));
    }, delayMs);
  }

  private async tick(): Promise<void> {
    let delay = this.config.outboxPollMs;
    try {
      // A full batch means there is probably more waiting; go again straight away.
      if ((await this.relayOnce()) === BATCH_SIZE) delay = 0;
    } catch (err) {
      this.logger.error(`Publishing outbox events failed, retrying in ${delay}ms`, err instanceof Error ? err.stack : err);
    }
    this.schedule(delay);
  }
}
