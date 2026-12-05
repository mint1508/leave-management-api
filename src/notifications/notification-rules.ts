import { LEAVE_STATUSES } from '../leave-requests/state-machine';
import { LEAVE_EVENT_TYPES, type LeaveEvent, type LeaveRequestPayload } from '../outbox/events';

export interface NewNotification {
  recipientId: string;
  type: string;
  message: string;
}

const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isText = (v: unknown) => typeof v === 'string' && v.length > 0;

/**
 * Returns null for anything that isn't a well-formed leave event, so it can be dead-lettered.
 * Every field is checked: a bad value that got through would fail in the database instead, and
 * look like an outage worth retrying.
 */
export function parseLeaveEvent(value: Buffer | string | null): LeaveEvent | null {
  if (!value) return null;
  let event: Partial<LeaveEvent>;
  try {
    event = JSON.parse(value.toString());
  } catch {
    return null;
  }
  const p = (event?.payload ?? {}) as Partial<LeaveRequestPayload>;
  const valid =
    isUuid(event?.id) &&
    LEAVE_EVENT_TYPES.includes(event.type as never) &&
    isText(event.occurredAt) &&
    isUuid(p.requestId) &&
    isUuid(p.employeeId) &&
    isText(p.employeeName) &&
    (p.managerId === null || isUuid(p.managerId)) &&
    isText(p.policyCode) &&
    isDate(p.startDate) &&
    isDate(p.endDate) &&
    typeof p.days === 'number' &&
    p.days > 0 &&
    LEAVE_STATUSES.includes(p.status as never) &&
    isUuid(p.actorId) &&
    (p.note === null || typeof p.note === 'string');
  return valid ? (event as LeaveEvent) : null;
}

/** Who hears about what. Managers learn about new and withdrawn requests; employees about decisions. */
export function notificationsFor(event: LeaveEvent): NewNotification[] {
  const p = event.payload;
  const span = p.startDate === p.endDate ? p.startDate : `${p.startDate} to ${p.endDate}`;
  const what = `${p.days} day(s) of ${p.policyCode} leave (${span})`;

  switch (event.type) {
    case 'leave_request.submitted':
      return p.managerId
        ? [{ recipientId: p.managerId, type: event.type, message: `${p.employeeName} requested ${what}` }]
        : [];
    case 'leave_request.approved':
    case 'leave_request.rejected': {
      const decision = event.type === 'leave_request.approved' ? 'approved' : 'rejected';
      const note = p.note ? `: ${p.note}` : '';
      return [{ recipientId: p.employeeId, type: event.type, message: `Your request for ${what} was ${decision}${note}` }];
    }
    case 'leave_request.cancelled':
      return p.managerId
        ? [{ recipientId: p.managerId, type: event.type, message: `${p.employeeName} cancelled ${what}` }]
        : [];
  }
}
