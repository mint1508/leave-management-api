import { Module } from '@nestjs/common';
import { OUTBOX_STORE, OutboxRelay, TypeOrmOutboxStore } from './outbox-relay';

@Module({
  providers: [{ provide: OUTBOX_STORE, useClass: TypeOrmOutboxStore }, OutboxRelay],
  exports: [OutboxRelay],
})
export class OutboxModule {}
