import { notificationsFor, parseLeaveEvent } from './notification-rules';
import type { LeaveEvent, LeaveEventType } from '../outbox/events';

const EMPLOYEE_ID = '7b0c9a4e-2222-4c1e-9d55-000000000001';
const MANAGER_ID = '7b0c9a4e-2222-4c1e-9d55-000000000002';

function event(type: LeaveEventType, overrides: Partial<LeaveEvent['payload']> = {}): LeaveEvent {
  return {
    id: '7b0c9a4e-1111-4c1e-9d55-000000000001',
    type,
    occurredAt: '2031-03-01T09:00:00.000Z',
    payload: {
      requestId: '7b0c9a4e-3333-4c1e-9d55-000000000001',
      employeeId: EMPLOYEE_ID,
      employeeName: 'An Vo',
      managerId: MANAGER_ID,
      policyCode: 'ANNUAL',
      startDate: '2031-03-03',
      endDate: '2031-03-05',
      days: 3,
      status: 'pending',
      actorId: EMPLOYEE_ID,
      note: null,
      ...overrides,
    },
  };
}

describe('notificationsFor', () => {
  it('tells the manager about a new request', () => {
    expect(notificationsFor(event('leave_request.submitted'))).toEqual([
      {
        recipientId: MANAGER_ID,
        type: 'leave_request.submitted',
        message: 'An Vo requested 3 day(s) of ANNUAL leave (2031-03-03 to 2031-03-05)',
      },
    ]);
  });

  it('tells the employee about a decision, including the note', () => {
    const [n] = notificationsFor(event('leave_request.rejected', { note: 'Release week' }));
    expect(n.recipientId).toBe(EMPLOYEE_ID);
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
  const approved = event('leave_request.approved');
  const raw = (value: unknown) => JSON.stringify(value);

  it('parses a valid event', () => {
    expect(parseLeaveEvent(Buffer.from(raw(approved)))?.type).toBe('leave_request.approved');
    expect(parseLeaveEvent(raw(event('leave_request.submitted', { managerId: null, note: 'x' })))).not.toBeNull();
  });

  it.each([
    ['empty', null],
    ['not JSON', 'nope'],
    ['JSON null', 'null'],
    ['unknown type', raw({ ...approved, type: 'something.else' })],
    ['missing id', raw({ ...approved, id: undefined })],
    ['an id that is not a uuid', raw({ ...approved, id: 'not-a-uuid' })],
    ['a missing employeeId', raw({ ...approved, payload: { ...approved.payload, employeeId: undefined } })],
    ['no payload', raw({ ...approved, payload: undefined })],
    ['a malformed date', raw({ ...approved, payload: { ...approved.payload, startDate: '3 March' } })],
    ['zero days', raw({ ...approved, payload: { ...approved.payload, days: 0 } })],
  ])('rejects %s', (_label, value) => {
    expect(parseLeaveEvent(value)).toBeNull();
  });
});
