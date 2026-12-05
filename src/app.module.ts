import { Global, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { BalancesModule } from './balances/balances.module';
import { HttpErrorFilter } from './common/http-error.filter';
import { APP_CONFIG, type AppConfig, loadConfig } from './config';
import { dataSourceOptions } from './database/data-source';
import { EmployeesModule } from './employees/employees.module';
import { HealthController } from './health.controller';
import { LeavePoliciesModule } from './leave-policies/leave-policies.module';
import { LeaveRequestsModule } from './leave-requests/leave-requests.module';
import { NotificationsModule } from './notifications/notifications.module';
import { KafkaModule } from './outbox/kafka';
import { OutboxModule } from './outbox/outbox.module';
import { ReportingModule } from './reporting/reporting.module';

@Global()
@Module({
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }],
  exports: [APP_CONFIG],
})
class ConfigModule {}

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => dataSourceOptions(config.databaseUrl),
    }),
    KafkaModule,
    AuthModule,
    EmployeesModule,
    LeavePoliciesModule,
    BalancesModule,
    LeaveRequestsModule,
    OutboxModule,
    NotificationsModule,
    ReportingModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_FILTER, useClass: HttpErrorFilter }],
})
export class AppModule {}
