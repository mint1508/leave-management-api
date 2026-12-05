import type { MigrationInterface, QueryRunner } from 'typeorm';

export class OutboxRetries1796515200000 implements MigrationInterface {
  name = 'OutboxRetries1796515200000';

  async up(q: QueryRunner): Promise<void> {
    // locked_until is the relay's lease while it publishes outside a transaction. An event the broker
    // keeps rejecting is parked after a few attempts instead of holding back everything behind it.
    await q.query(`
      ALTER TABLE outbox_events
        ADD COLUMN locked_until timestamptz,
        ADD COLUMN attempts int NOT NULL DEFAULT 0,
        ADD COLUMN last_error text,
        ADD COLUMN parked_at timestamptz`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE outbox_events
        DROP COLUMN parked_at,
        DROP COLUMN last_error,
        DROP COLUMN attempts,
        DROP COLUMN locked_until`);
  }
}
