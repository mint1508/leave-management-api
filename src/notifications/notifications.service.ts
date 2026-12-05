import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { notificationsFor } from './notification-rules';
import { Notification } from './notification.entity';
import type { AuthUser } from '../auth/auth-user';
import { type Page, type PageQuery, toPage } from '../common/pagination';
import type { LeaveEvent } from '../outbox/events';

export const CONSUMER = 'notifications';

export interface DeadLetter {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
  error: string;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Notification) private readonly notifications: Repository<Notification>,
  ) {}

  /**
   * Idempotent: the processed_events insert and the notifications commit together, so a
   * redelivered event (relay retry, consumer rebalance) is recognised and skipped.
   * Returns false for a duplicate.
   */
  handle(event: LeaveEvent): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const claimed: unknown[] = await manager.query(
        `INSERT INTO processed_events (consumer, event_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING event_id`,
        [CONSUMER, event.id],
      );
      if (claimed.length === 0) return false;

      const rows = notificationsFor(event).map((n) => ({ ...n, eventId: event.id }));
      if (rows.length) await manager.insert(Notification, rows);
      return true;
    });
  }

  /** Keeps a message that can never be processed. Idempotent, since the same offset may be redelivered. */
  async deadLetter(m: DeadLetter): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO dead_letter_events (consumer, topic, partition, message_offset, key, value, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [CONSUMER, m.topic, m.partition, m.offset, m.key, m.value, m.error],
    );
  }

  async listFor(user: AuthUser, query: PageQuery): Promise<Page<Notification>> {
    const result = await this.notifications.findAndCount({
      where: { recipientId: user.id },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.pageSize,
    });
    return toPage(result, query);
  }
}
