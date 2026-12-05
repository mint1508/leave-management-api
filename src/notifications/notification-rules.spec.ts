import { notificationsFor, parseLeaveEvent } from './notification-rules';
import type { LeaveEvent, LeaveEventType } from '../outbox/events';

function event(type: LeaveEventType, overrides: Partial<LeaveEvent['payload']> = {}): LeaveEvent {
  return {
    id: '7b0c9a4e-1111-4c1e-9d55-000000000001',
    type,
    occurredAt: '2031-03-01T09:00:00.000Z',
    payload: {
      requestId: 'req-1',
      employeeId: 'emp-1',
      employeeName: 'An Vo',
      managerId: 'mgr-1',
      policyCode: 'ANNUAL',
      startDate: '2031-03-03',
      endDate: '2031-03-05',
      days: 3,
      status: 'pending',
      actorId: 'emp-1',
      note: null,
      ...overrides,
    },
  };
}

describe('notificationsFor', () => {
  it('tells the manager about a new request', () => {
    expect(notificationsFor(event('leave_request.submitted'))).toEqual([
      {
        recipientId: 'mgr-1',
        type: 'leave_request.submitted',
        message: 'An Vo requested 3 day(s) of ANNUAL leave (2031-03-03 to 2031-03-05)',
      },
    ]);
  });

  it('tells the employee about a decision, including the note', () => {
    const [n] = notificationsFor(event('leave_request.rejected', { note: 'Release week' }));
    expect(n.recipientId).toBe('emp-1');
    expect(n.message).toBe('Your request for 3 day(s) of ANNUAL leave (2031-03-03 to 2031-03-05) was rejected: Release week');
  });

  it('sends nothing to a missing manager', () => {
    expect(notificationsFor(event('leave_request.submitted', { managerId: null }))).toEqual([]);
  });

  it('shows a single date for one-day leave', () => {
    const [n] = notificationsFor(event('leave_request.approved', { endDate: '2031-03-03', days: 1 }));
    expect(n.message).toContain('(2031-03-03)');
  });
});

describe('parseLeaveEvent', () => {
  it('parses a valid event', () => {
    const raw = Buffer.from(JSON.stringify(event('leave_request.approved')));
    expect(parseLeaveEvent(raw)?.type).toBe('leave_request.approved');
  });

  it.each([
    ['empty', null],
    ['not JSON', 'nope'],
    ['unknown type', JSON.stringify({ ...event('leave_request.approved'), type: 'something.else' })],
    ['missing id', JSON.stringify({ ...event('leave_request.approved'), id: undefined })],
  ])('rejects %s', (_label, raw) => {
    expect(parseLeaveEvent(raw)).toBeNull();
  });
});
