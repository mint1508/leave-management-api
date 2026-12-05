import { balanceChange, denyReason, nextStatus } from './state-machine';

describe('nextStatus', () => {
  it.each([
    ['pending', 'approve', 'approved'],
    ['pending', 'reject', 'rejected'],
    ['pending', 'cancel', 'cancelled'],
    ['approved', 'cancel', 'cancelled'],
  ] as const)('%s + %s -> %s', (from, action, to) => {
    expect(nextStatus(from, action)).toBe(to);
  });

  it.each([
    ['approved', 'approve'],
    ['approved', 'reject'],
    ['rejected', 'approve'],
    ['rejected', 'cancel'],
    ['cancelled', 'approve'],
    ['cancelled', 'cancel'],
  ] as const)('rejects %s + %s', (from, action) => {
    expect(nextStatus(from, action)).toBeNull();
  });
});

describe('denyReason', () => {
  const requester = { id: 'emp', managerId: 'mgr' };

  it('lets the direct manager decide', () => {
    expect(denyReason('approve', { id: 'mgr', role: 'manager' }, requester)).toBeNull();
    expect(denyReason('reject', { id: 'mgr', role: 'manager' }, requester)).toBeNull();
  });

  it('stops other managers', () => {
    expect(denyReason('approve', { id: 'other-mgr', role: 'manager' }, requester)).toMatch(/manager or HR/);
  });

  it('lets HR override for anyone', () => {
    expect(denyReason('approve', { id: 'hr', role: 'hr' }, requester)).toBeNull();
  });

  it('stops anyone deciding their own request, including HR', () => {
    expect(denyReason('approve', { id: 'hr', role: 'hr' }, { id: 'hr', managerId: null })).toMatch(/own/);
  });

  it('stops employees approving', () => {
    expect(denyReason('approve', { id: 'peer', role: 'employee' }, requester)).not.toBeNull();
  });

  it('only lets the requester cancel', () => {
    expect(denyReason('cancel', { id: 'emp', role: 'employee' }, requester)).toBeNull();
    expect(denyReason('cancel', { id: 'mgr', role: 'manager' }, requester)).not.toBeNull();
  });
});

describe('balanceChange', () => {
  it('moves reserved days to used on approval', () => {
    expect(balanceChange('pending', 'approved', 3)).toEqual({ pending: -3, used: 3 });
  });

  it('releases the reservation on rejection or cancellation', () => {
    expect(balanceChange('pending', 'rejected', 3)).toEqual({ pending: -3, used: 0 });
    expect(balanceChange('pending', 'cancelled', 3)).toEqual({ pending: -3, used: 0 });
  });

  it('gives days back when approved leave is cancelled', () => {
    expect(balanceChange('approved', 'cancelled', 3)).toEqual({ pending: 0, used: -3 });
  });
});
