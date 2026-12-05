import { Logger } from '@nestjs/common';
import type { KafkaMessage } from 'kafkajs';
import { QueryFailedError } from 'typeorm';
import { NotificationsConsumer } from './notifications.consumer';
import type { DeadLetter, NotificationsService } from './notifications.service';
import type { AppConfig } from '../config';
import type { LeaveEvent } from '../outbox/events';

const ID = '7b0c9a4e-1111-4c1e-9d55-000000000001';
const event: LeaveEvent = {
  id: ID,
  type: 'leave_request.approved',
  occurredAt: '2031-03-01T09:00:00.000Z',
  payload: {
    requestId: ID,
    employeeId: ID,
    employeeName: 'An Vo',
    managerId: null,
    policyCode: 'ANNUAL',
    startDate: '2031-03-03',
    endDate: '2031-03-03',
    days: 1,
    status: 'approved',
    actorId: ID,
    note: null,
  },
};

class FakeNotifications {
  handled: LeaveEvent[] = [];
  deadLetters: DeadLetter[] = [];
  failWith?: Error;

  async handle(e: LeaveEvent): Promise<boolean> {
    if (this.failWith) throw this.failWith;
    this.handled.push(e);
    return true;
  }

  async deadLetter(m: DeadLetter): Promise<void> {
    this.deadLetters.push(m);
  }
}

const dbError = (code: string) => new QueryFailedError('INSERT …', [], Object.assign(new Error(`failed with ${code}`), { code }));

describe('NotificationsConsumer.process', () => {
  let notifications: FakeNotifications;
  let consumer: NotificationsConsumer;
  const deliver = (value: string) =>
    consumer.process({ topic: 'leave-requests.v1', partition: 2, message: { offset: '41', key: null, value: Buffer.from(value) } as KafkaMessage });

  beforeAll(() => Logger.overrideLogger(false));
  beforeEach(() => {
    notifications = new FakeNotifications();
    consumer = new NotificationsConsumer(null, {} as AppConfig, notifications as unknown as NotificationsService);
  });

  it('hands a well-formed event to the service', async () => {
    await deliver(JSON.stringify(event));
    expect(notifications.handled).toEqual([event]);
    expect(notifications.deadLetters).toEqual([]);
  });

  it('dead-letters a malformed message instead of throwing, so the offset moves on', async () => {
    await deliver(JSON.stringify({ ...event, id: 'not-a-uuid' }));
    expect(notifications.handled).toEqual([]);
    expect(notifications.deadLetters).toEqual([
      expect.objectContaining({ topic: 'leave-requests.v1', partition: 2, offset: '41', error: 'Not a well-formed leave event' }),
    ]);
  });

  it('dead-letters an event the database refuses, e.g. an unknown employee', async () => {
    notifications.failWith = dbError('23503');
    await deliver(JSON.stringify(event));
    expect(notifications.deadLetters).toEqual([expect.objectContaining({ error: 'failed with 23503' })]);
  });

  it('throws on anything else, so kafkajs retries the message', async () => {
    notifications.failWith = new Error('Connection terminated unexpectedly');
    await expect(deliver(JSON.stringify(event))).rejects.toThrow('Connection terminated');

    notifications.failWith = dbError('57P01'); // admin shutdown
    await expect(deliver(JSON.stringify(event))).rejects.toThrow(QueryFailedError);
    expect(notifications.deadLetters).toEqual([]);
  });
});
