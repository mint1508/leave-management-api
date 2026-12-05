import type { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1796428800000 implements MigrationInterface {
  name = 'InitialSchema1796428800000';

  async up(q: QueryRunner): Promise<void> {
    // btree_gist lets the exclusion constraint combine equality on employee_id with range overlap.
    await q.query(`CREATE EXTENSION IF NOT EXISTS btree_gist`);

    await q.query(`CREATE TYPE employee_role AS ENUM ('employee', 'manager', 'hr')`);
    await q.query(`CREATE TYPE accrual_method AS ENUM ('upfront', 'monthly')`);
    await q.query(`CREATE TYPE leave_status AS ENUM ('pending', 'approved', 'rejected', 'cancelled')`);

    await q.query(`
      CREATE TABLE teams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL UNIQUE
      )`);

    await q.query(`
      CREATE TABLE employees (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL UNIQUE CHECK (email = lower(email)),
        full_name text NOT NULL,
        role employee_role NOT NULL DEFAULT 'employee',
        team_id uuid NOT NULL REFERENCES teams (id),
        manager_id uuid REFERENCES employees (id),
        hired_on date NOT NULL,
        password_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK (manager_id <> id)
      )`);
    await q.query(`CREATE INDEX employees_manager_id_idx ON employees (manager_id)`);
    await q.query(`CREATE INDEX employees_team_id_idx ON employees (team_id)`);

    await q.query(`
      CREATE TABLE leave_policies (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        code text NOT NULL UNIQUE,
        name text NOT NULL,
        annual_allowance_days numeric(4,1) NOT NULL CHECK (annual_allowance_days >= 0),
        accrual accrual_method NOT NULL,
        carry_over_cap_days numeric(4,1) NOT NULL DEFAULT 0 CHECK (carry_over_cap_days >= 0),
        created_at timestamptz NOT NULL DEFAULT now()
      )`);

    // The CHECKs only stop a column going negative. The real invariant, used + pending <= entitled +
    // carried over, can't be a CHECK because entitlement is derived, not stored: reserve() enforces it
    // with a conditional UPDATE, and the year-end close never cuts carry-over below what is booked.
    await q.query(`
      CREATE TABLE leave_balances (
        employee_id uuid NOT NULL REFERENCES employees (id),
        policy_id uuid NOT NULL REFERENCES leave_policies (id),
        year int NOT NULL,
        carried_over_days numeric(5,1) NOT NULL DEFAULT 0 CHECK (carried_over_days >= 0),
        pending_days numeric(5,1) NOT NULL DEFAULT 0 CHECK (pending_days >= 0),
        used_days numeric(5,1) NOT NULL DEFAULT 0 CHECK (used_days >= 0),
        PRIMARY KEY (employee_id, policy_id, year)
      )`);

    await q.query(`
      CREATE TABLE leave_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id uuid NOT NULL REFERENCES employees (id),
        policy_id uuid NOT NULL REFERENCES leave_policies (id),
        start_date date NOT NULL,
        end_date date NOT NULL,
        days numeric(5,1) NOT NULL CHECK (days > 0),
        reason text,
        status leave_status NOT NULL DEFAULT 'pending',
        decided_by uuid REFERENCES employees (id),
        decided_at timestamptz,
        decision_note text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (end_date >= start_date),
        CONSTRAINT leave_requests_no_overlap EXCLUDE USING gist (
          employee_id WITH =,
          daterange(start_date, end_date, '[]') WITH &&
        ) WHERE (status IN ('pending', 'approved'))
      )`);
    await q.query(`CREATE INDEX leave_requests_employee_idx ON leave_requests (employee_id, created_at DESC)`);
    await q.query(`CREATE INDEX leave_requests_approved_dates_idx ON leave_requests (start_date, end_date) WHERE status = 'approved'`);

    await q.query(`
      CREATE TABLE outbox_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        aggregate_type text NOT NULL,
        aggregate_id uuid NOT NULL,
        event_type text NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        published_at timestamptz
      )`);
    await q.query(`CREATE INDEX outbox_events_unpublished_idx ON outbox_events (created_at) WHERE published_at IS NULL`);

    await q.query(`
      CREATE TABLE processed_events (
        consumer text NOT NULL,
        event_id uuid NOT NULL,
        processed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (consumer, event_id)
      )`);

    await q.query(`
      CREATE TABLE notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        recipient_id uuid NOT NULL REFERENCES employees (id),
        event_id uuid NOT NULL,
        type text NOT NULL,
        message text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`CREATE INDEX notifications_recipient_idx ON notifications (recipient_id, created_at DESC)`);
  }

  async down(q: QueryRunner): Promise<void> {
    for (const table of [
      'notifications',
      'processed_events',
      'outbox_events',
      'leave_requests',
      'leave_balances',
      'leave_policies',
      'employees',
      'teams',
    ]) {
      await q.query(`DROP TABLE ${table}`);
    }
    await q.query(`DROP TYPE leave_status`);
    await q.query(`DROP TYPE accrual_method`);
    await q.query(`DROP TYPE employee_role`);
  }
}
