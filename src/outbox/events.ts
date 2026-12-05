import type { EntityManager } from 'typeorm';
import { OutboxEvent } from './outbox-event.entity';
import type { LeaveStatus } from '../leave-requests/state-machine';

export const LEAVE_EVENT_TYPES = [
  'leave_request.submitted',
  'leave_request.approved',
  'leave_request.rejected',
  'leave_request.cancelled',
] as const;
export type LeaveEventType = (typeof LEAVE_EVENT_TYPES)[number];

/** Self-contained, so consumers don't need to call back into this service. */
export interface LeaveRequestPayload {
  requestId: string;
  employeeId: string;
  employeeName: string;
  managerId: string | null;
  policyCode: string;
  startDate: string;
  endDate: string;
  days: number;
  status: LeaveStatus;
  actorId: string;
  note: string | null;
}

/** What goes on the wire. `id` is the outbox row id and is what consumers deduplicate on. */
export interface LeaveEvent {
  id: string;
  type: LeaveEventType;
  occurredAt: string;
  payload: LeaveRequestPayload;
}

/**
 * Records the event in the caller's transaction. It becomes visible to the relay only if the
 * state change it describes commits.
 */
export async function recordEvent(manager: EntityManager, type: LeaveEventType, payload: LeaveRequestPayload): Promise<void> {
  await manager.insert(OutboxEvent, {
    aggregateType: 'leave_request',
    aggregateId: payload.requestId,
    eventType: type,
    payload,
  });
}
