import { type EventPublisher, type OutboundMessage, OutboxRelay, type OutboxStore } from './outbox-relay';
import type { OutboxEvent } from './outbox-event.entity';
import type { AppConfig } from '../config';

/** Mimics the transactional contract: rows are marked published only if publish resolves. */
class InMemoryStore implements OutboxStore {
  constructor(public events: OutboxEvent[]) {}

  async withUnpublishedBatch(limit: number, publish: (events: OutboxEvent[]) => Promise<void>): Promise<number> {
    const batch = this.events.filter((e) => !e.publishedAt).slice(0, limit);
    if (batch.length === 0) return 0;
    await publish(batch);
    batch.forEach((e) => (e.publishedAt = new Date()));
    return batch.length;
  }
}

class FakePublisher implements EventPublisher {
  sent: { topic: string; messages: OutboundMessage[] }[] = [];
  failNext = false;

  async publish(topic: string, messages: OutboundMessage[]): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('broker unavailable');
    }
    this.sent.push({ topic, messages });
  }

  async disconnect(): Promise<void> {}
}

function event(id: string, aggregateId = 'req-1'): OutboxEvent {
  return {
    id,
    aggregateType: 'leave_request',
    aggregateId,
    eventType: 'leave_request.submitted',
    payload: { requestId: aggregateId },
    createdAt: new Date('2031-03-01T09:00:00Z'),
    publishedAt: null,
  };
}

const config = { kafka: { topic: 'leave-requests.v1' }, outboxPollMs: 1000 } as AppConfig;

describe('OutboxRelay', () => {
  it('publishes unpublished events keyed by aggregate id and marks them', async () => {
    const store = new InMemoryStore([event('e1', 'req-1'), event('e2', 'req-2')]);
    const publisher = new FakePublisher();
    const relay = new OutboxRelay(store, publisher, config);

    expect(await relay.relayOnce()).toBe(2);

    expect(publisher.sent).toHaveLength(1);
    const [first] = publisher.sent[0].messages;
    expect(publisher.sent[0].topic).toBe('leave-requests.v1');
    expect(first.key).toBe('req-1');
    expect(first.headers).toEqual({ 'event-id': 'e1', 'event-type': 'leave_request.submitted' });
    expect(JSON.parse(first.value)).toMatchObject({ id: 'e1', type: 'leave_request.submitted', payload: { requestId: 'req-1' } });
    expect(store.events.every((e) => e.publishedAt)).toBe(true);
  });

  it('leaves events unpublished when the broker fails, and sends them on the next run', async () => {
    const store = new InMemoryStore([event('e1')]);
    const publisher = new FakePublisher();
    const relay = new OutboxRelay(store, publisher, config);

    publisher.failNext = true;
    await expect(relay.relayOnce()).rejects.toThrow('broker unavailable');
    expect(store.events[0].publishedAt).toBeNull();

    expect(await relay.relayOnce()).toBe(1);
    expect(publisher.sent[0].messages[0].headers['event-id']).toBe('e1');
  });

  it('does not call the broker when there is nothing to send', async () => {
    const publisher = new FakePublisher();
    const relay = new OutboxRelay(new InMemoryStore([]), publisher, config);

    expect(await relay.relayOnce()).toBe(0);
    expect(publisher.sent).toHaveLength(0);
  });

  it('respects the batch limit', async () => {
    const store = new InMemoryStore([event('e1'), event('e2'), event('e3')]);
    const relay = new OutboxRelay(store, new FakePublisher(), config);

    expect(await relay.relayOnce(2)).toBe(2);
    expect(await relay.relayOnce(2)).toBe(1);
  });

  it('is a no-op without a configured publisher', async () => {
    const store = new InMemoryStore([event('e1')]);
    const relay = new OutboxRelay(store, null, config);

    expect(await relay.relayOnce()).toBe(0);
    expect(store.events[0].publishedAt).toBeNull();
  });
});
