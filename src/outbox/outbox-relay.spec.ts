import { Logger } from '@nestjs/common';
import {
  type EventPublisher,
  MAX_ATTEMPTS,
  MessagesRejectedError,
  type OutboundMessage,
  OutboxRelay,
  type OutboxStore,
  type PendingEvent,
} from './outbox-relay';
import type { AppConfig } from '../config';

interface StoredEvent extends PendingEvent {
  published: boolean;
  leased: boolean;
  attempts: number;
  lastError: string | null;
  parked: boolean;
}

/** Mimics the table: claimed events are leased until published or released. */
class InMemoryStore implements OutboxStore {
  constructor(public events: StoredEvent[]) {}

  async claim(limit: number): Promise<PendingEvent[]> {
    const batch = this.events.filter((e) => !e.published && !e.parked && !e.leased).slice(0, limit);
    batch.forEach((e) => (e.leased = true));
    return batch;
  }

  async markPublished(ids: string[]): Promise<void> {
    this.byIds(ids).forEach((e) => Object.assign(e, { published: true, leased: false }));
  }

  async release(ids: string[], error: string, countAttempt: boolean): Promise<string[]> {
    const parked: string[] = [];
    for (const e of this.byIds(ids)) {
      Object.assign(e, { leased: false, lastError: error, attempts: e.attempts + (countAttempt ? 1 : 0) });
      if (e.attempts >= MAX_ATTEMPTS) {
        e.parked = true;
        parked.push(e.id);
      }
    }
    return parked;
  }

  get(id: string): StoredEvent {
    return this.byIds([id])[0];
  }

  private byIds(ids: string[]): StoredEvent[] {
    return this.events.filter((e) => ids.includes(e.id));
  }
}

class FakePublisher implements EventPublisher {
  sent: OutboundMessage[] = [];
  down = false;
  /** Event ids the broker refuses, e.g. because they are too large. */
  poison = new Set<string>();

  async publish(_topic: string, messages: OutboundMessage[]): Promise<void> {
    if (this.down) throw new Error('broker unavailable');
    if (messages.some((m) => this.poison.has(m.headers['event-id']))) throw new MessagesRejectedError('message too large');
    this.sent.push(...messages);
  }

  async disconnect(): Promise<void> {}
}

function event(id: string, aggregateId = 'req-1'): StoredEvent {
  return {
    id,
    aggregateId,
    eventType: 'leave_request.submitted',
    payload: { requestId: aggregateId },
    createdAt: new Date('2031-03-01T09:00:00Z'),
    published: false,
    leased: false,
    attempts: 0,
    lastError: null,
    parked: false,
  };
}

const config = { kafka: { topic: 'leave-requests.v1' }, outboxPollMs: 1000 } as AppConfig;

/** Ticks like the poller (a failed tick is logged, the next one tries again) until nothing is left. */
async function drain(relay: OutboxRelay, maxTicks = 50): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if ((await relay.relayOnce().catch(() => -1)) === 0) return;
  }
}

describe('OutboxRelay', () => {
  beforeAll(() => Logger.overrideLogger(false));

  it('publishes unpublished events keyed by aggregate id and marks them', async () => {
    const store = new InMemoryStore([event('e1', 'req-1'), event('e2', 'req-2')]);
    const publisher = new FakePublisher();
    const relay = new OutboxRelay(store, publisher, config);

    expect(await relay.relayOnce()).toBe(2);

    const [first] = publisher.sent;
    expect(first.key).toBe('req-1');
    expect(first.headers).toEqual({ 'event-id': 'e1', 'event-type': 'leave_request.submitted' });
    expect(JSON.parse(first.value)).toMatchObject({ id: 'e1', type: 'leave_request.submitted', payload: { requestId: 'req-1' } });
    expect(store.events.every((e) => e.published && !e.leased)).toBe(true);
  });

  it('gives events back when the broker is unreachable, and sends them on the next run', async () => {
    const store = new InMemoryStore([event('e1')]);
    const publisher = new FakePublisher();
    const relay = new OutboxRelay(store, publisher, config);

    publisher.down = true;
    await expect(relay.relayOnce()).rejects.toThrow('broker unavailable');
    expect(store.get('e1')).toMatchObject({ published: false, leased: false, lastError: 'broker unavailable' });

    publisher.down = false;
    expect(await relay.relayOnce()).toBe(1);
    expect(publisher.sent[0].headers['event-id']).toBe('e1');
  });

  it('never parks anything during an outage, however long', async () => {
    const store = new InMemoryStore([event('e1')]);
    const publisher = new FakePublisher();
    publisher.down = true;

    await drain(new OutboxRelay(store, publisher, config));

    expect(store.get('e1')).toMatchObject({ attempts: 0, parked: false });
  });

  it('parks an event the broker keeps rejecting, without holding back the others', async () => {
    const store = new InMemoryStore([event('e1', 'req-1'), event('e2', 'req-2'), event('e3', 'req-3')]);
    const publisher = new FakePublisher();
    publisher.poison.add('e2');

    await drain(new OutboxRelay(store, publisher, config));

    expect(publisher.sent.map((m) => m.headers['event-id'])).toEqual(['e1', 'e3']);
    expect(store.get('e2')).toMatchObject({ parked: true, attempts: MAX_ATTEMPTS, lastError: 'message too large' });
    // Only the event at fault was charged.
    expect([store.get('e1').attempts, store.get('e3').attempts]).toEqual([0, 0]);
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
    expect(store.get('e1').leased).toBe(false);
  });
});
