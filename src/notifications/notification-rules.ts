import { LEAVE_EVENT_TYPES, type LeaveEvent } from '../outbox/events';

export interface NewNotification {
  recipientId: string;
  type: string;
  message: string;
}

/** Returns null for anything that isn't a well-formed leave event, so it can be skipped. */
export function parseLeaveEvent(value: Buffer | string | null): LeaveEvent | null {
  if (!value) return null;
  try {
    const event = JSON.parse(value.toString()) as Partial<LeaveEvent>;
    if (typeof event.id !== 'string' || !event.payload) return null;
    if (!LEAVE_EVENT_TYPES.includes(event.type as never)) return null;
    return event as LeaveEvent;
  } catch {
    return null;
  }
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
