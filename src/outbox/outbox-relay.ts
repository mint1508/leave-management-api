import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { OutboxEvent } from './outbox-event.entity';
import { APP_CONFIG, type AppConfig } from '../config';

export interface OutboundMessage {
  key: string;
  value: string;
  headers: Record<string, string>;
}

export interface EventPublisher {
  /** Throws MessagesRejectedError when the broker refuses the messages; any other error means it is unreachable. */
  publish(topic: string, messages: OutboundMessage[]): Promise<void>;
  disconnect(): Promise<void>;
}

/** The broker refused these messages (too large, invalid, ...): retrying them as they are won't help. */
export class MessagesRejectedError extends Error {}

export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export const OUTBOX_STORE = Symbol('OUTBOX_STORE');
const BATCH_SIZE = 100;
/** Rejections an event gets before it is parked. */
export const MAX_ATTEMPTS = 5;
/** Longer than a publish can take, kafkajs retries included. */
const LEASE = '60 seconds';

export type PendingEvent = Pick<OutboxEvent, 'id' | 'aggregateId' | 'eventType' | 'payload' | 'createdAt'>;

export interface OutboxStore {
  /** Leases up to `limit` of the oldest unpublished events, oldest first. Other relays skip them. */
  claim(limit: number): Promise<PendingEvent[]>;
  markPublished(ids: string[]): Promise<void>;
  /**
   * Ends the lease without publishing. With `countAttempt`, the attempt is recorded and events that
   * reached MAX_ATTEMPTS are parked; returns their ids.
   */
  release(ids: string[], error: string, countAttempt: boolean): Promise<string[]>;
}

/**
 * No transaction spans the publish: claiming is one short statement (FOR UPDATE SKIP LOCKED, so
 * concurrent relays take different rows) that sets a lease, and the result is recorded afterwards.
 */
@Injectable()
export class TypeOrmOutboxStore implements OutboxStore {
  constructor(private readonly dataSource: DataSource) {}

  claim(limit: number): Promise<PendingEvent[]> {
    return this.dataSource.query(
      `WITH claimed AS (
         UPDATE outbox_events SET locked_until = now() + $2::interval
          WHERE id IN (SELECT id FROM outbox_events
                        WHERE published_at IS NULL AND parked_at IS NULL
                          AND (locked_until IS NULL OR locked_until < now())
                        ORDER BY created_at
                        LIMIT $1
                        FOR UPDATE SKIP LOCKED)
          RETURNING *)
       SELECT id, aggregate_id AS "aggregateId", event_type AS "eventType", payload, created_at AS "createdAt"
         FROM claimed
        ORDER BY created_at`,
      [limit, LEASE],
    );
  }

  async markPublished(ids: string[]): Promise<void> {
    await this.dataSource.query(`UPDATE outbox_events SET published_at = now(), locked_until = NULL WHERE id = ANY($1)`, [ids]);
  }

  async release(ids: string[], error: string, countAttempt: boolean): Promise<string[]> {
    const [rows]: [{ id: string; parked_at: Date | null }[], number] = await this.dataSource.query(
      `UPDATE outbox_events
          SET locked_until = NULL,
              last_error = $2,
              attempts = attempts + $3,
              parked_at = CASE WHEN attempts + $3 >= $4 THEN now() END
        WHERE id = ANY($1)
        RETURNING id, parked_at`,
      [ids, error, countAttempt ? 1 : 0, MAX_ATTEMPTS],
    );
    return rows.filter((r) => r.parked_at).map((r) => r.id);
  }
}

export function toMessage(event: PendingEvent): OutboundMessage {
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
 * Kafka acked but before the rows were marked, the lease runs out and they are sent again, so
 * consumers must be idempotent.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private isolating = false;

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
    if (!this.config.outboxRelayEnabled) {
      this.logger.log('Outbox relay is disabled on this instance');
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

    // After the broker rejects a batch, events go one at a time until one is accepted, so only the
    // event at fault is charged an attempt and, eventually, parked.
    const events = await this.store.claim(this.isolating ? 1 : limit);
    if (events.length === 0) return 0;
    const ids = events.map((e) => e.id);

    try {
      await publisher.publish(this.config.kafka.topic, events.map(toMessage));
    } catch (err) {
      const rejected = err instanceof MessagesRejectedError;
      // An unreachable broker is no event's fault, so an outage never parks anything.
      const parked = await this.store.release(ids, err instanceof Error ? err.message : String(err), rejected && ids.length === 1);
      for (const id of parked) this.logger.error(`Parked outbox event ${id} after ${MAX_ATTEMPTS} rejected attempts`);
      this.isolating = rejected;
      throw err;
    }
    await this.store.markPublished(ids);
    this.isolating = false;
    return events.length;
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
      this.logger.error(`Publishing outbox events failed, retrying in ${delay}ms: ${err instanceof Error ? err.message : err}`);
    }
    this.schedule(delay);
  }
}
