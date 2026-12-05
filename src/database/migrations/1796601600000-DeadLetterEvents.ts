import type { MigrationInterface, QueryRunner } from 'typeorm';

export class DeadLetterEvents1796601600000 implements MigrationInterface {
  name = 'DeadLetterEvents1796601600000';

  async up(q: QueryRunner): Promise<void> {
    // Messages a consumer can never process (malformed, or refused by a constraint) are kept here
    // so the partition can move on. Raw bytes, since the value may not even be valid text.
    await q.query(`
      CREATE TABLE dead_letter_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        consumer text NOT NULL,
        topic text NOT NULL,
        partition int NOT NULL,
        message_offset bigint NOT NULL,
        key bytea,
        value bytea,
        error text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (consumer, topic, partition, message_offset)
      )`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE dead_letter_events`);
  }
}
