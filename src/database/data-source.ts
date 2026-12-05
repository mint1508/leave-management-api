import { DataSource, type DataSourceOptions } from 'typeorm';
import { LeaveBalance } from '../balances/leave-balance.entity';
import { Employee } from '../employees/employee.entity';
import { Team } from '../employees/team.entity';
import { LeavePolicy } from '../leave-policies/leave-policy.entity';
import { LeaveRequest } from '../leave-requests/leave-request.entity';
import { Notification } from '../notifications/notification.entity';
import { OutboxEvent } from '../outbox/outbox-event.entity';
import { InitialSchema1796428800000 } from './migrations/1796428800000-InitialSchema';
import { OutboxRetries1796515200000 } from './migrations/1796515200000-OutboxRetries';

export const entities = [Team, Employee, LeavePolicy, LeaveBalance, LeaveRequest, OutboxEvent, Notification];

export function dataSourceOptions(url: string): DataSourceOptions {
  return {
    type: 'postgres',
    url,
    entities,
    migrations: [InitialSchema1796428800000, OutboxRetries1796515200000],
    synchronize: false,
  };
}

/** Used by the TypeORM CLI, e.g. `npx typeorm migration:generate -d dist/database/data-source.js`. */
export default new DataSource(dataSourceOptions(process.env.DATABASE_URL ?? ''));
