import { Global, Logger, Module } from '@nestjs/common';
import { Kafka, logLevel, Partitioners, type Producer, type RetryOptions } from 'kafkajs';
import { EVENT_PUBLISHER, type EventPublisher, MessagesRejectedError, type OutboundMessage } from './outbox-relay';
import { APP_CONFIG, type AppConfig } from '../config';

export const KAFKA = Symbol('KAFKA');

export class KafkaPublisher implements EventPublisher {
  private readonly producer: Producer;
  private connected?: Promise<void>;

  constructor(kafka: Kafka) {
    // Idempotent producer: broker-side dedupe of retried sends within a producer session.
    this.producer = kafka.producer({
      idempotent: true,
      maxInFlightRequests: 1,
      createPartitioner: Partitioners.DefaultPartitioner,
    });
  }

  async publish(topic: string, messages: OutboundMessage[]): Promise<void> {
    this.connected ??= this.producer.connect().catch((err) => {
      this.connected = undefined;
      throw err;
    });
    try {
      await this.connected;
      await this.producer.send({ topic, acks: -1, messages });
    } catch (err) {
      // kafkajs retries connection and leadership errors itself and then gives up with
      // NumberOfRetriesExceeded; that means the broker is unwell. Any other error is a refusal.
      const { name, retriable } = err as { name?: string; retriable?: boolean };
      if (name === 'KafkaJSNumberOfRetriesExceeded' || retriable) throw err;
      throw new MessagesRejectedError(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }

  async disconnect(): Promise<void> {
    if (this.connected) await this.producer.disconnect();
  }
}

export function createKafka({ kafka }: AppConfig, retry?: RetryOptions): Kafka {
  const logger = new Logger('Kafka');
  return new Kafka({
    clientId: kafka.clientId,
    brokers: kafka.brokers,
    retry,
    logLevel: logLevel.WARN,
    logCreator: () => ({ level, log }) => {
      const text = `${log.message}${log.error ? `: ${log.error}` : ''}`;
      if (level <= logLevel.ERROR) logger.error(text);
      else logger.warn(text);
    },
  });
}

/**
 * Creates the topic if it is missing, so `docker compose up` works on an empty broker. In a real
 * environment topics would be owned by infrastructure code, with partitions and retention set there.
 */
export async function ensureTopic(kafka: Kafka, topic: string): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({ topics: [{ topic, numPartitions: 3 }], waitForLeaders: true });
  } catch (err) {
    // The relay's first send can auto-create the topic between our metadata check and create.
    const errors = (err as { errors?: { type?: string }[] }).errors ?? [];
    if (!errors.some((e) => e.type === 'TOPIC_ALREADY_EXISTS')) throw err;
  } finally {
    await admin.disconnect();
  }
}

/** Kafka is optional: without KAFKA_BROKERS the API still works, events just stay in the outbox. */
@Global()
@Module({
  providers: [
    {
      provide: KAFKA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): Kafka | null => (config.kafka.brokers.length ? createKafka(config) : null),
    },
    {
      provide: EVENT_PUBLISHER,
      inject: [KAFKA],
      useFactory: (kafka: Kafka | null): EventPublisher | null => (kafka ? new KafkaPublisher(kafka) : null),
    },
  ],
  exports: [KAFKA, EVENT_PUBLISHER],
})
export class KafkaModule {}
