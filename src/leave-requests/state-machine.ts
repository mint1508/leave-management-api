import type { Role } from '../employees/employee.entity';

export const LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
export type LeaveAction = 'approve' | 'reject' | 'cancel';

const TRANSITIONS: Record<LeaveStatus, Partial<Record<LeaveAction, LeaveStatus>>> = {
  pending: { approve: 'approved', reject: 'rejected', cancel: 'cancelled' },
  approved: { cancel: 'cancelled' },
  rejected: {},
  cancelled: {},
};

export function nextStatus(current: LeaveStatus, action: LeaveAction): LeaveStatus | null {
  return TRANSITIONS[current][action] ?? null;
}

export interface Actor {
  id: string;
  role: Role;
}

/**
 * Who may act on a request. Returns a reason when the actor is not allowed, otherwise null.
 * Managers decide for their direct reports; HR can decide for anyone (the override), but nobody
 * decides their own request, so an HR person's request is decided by another HR person. Only the
 * requester can cancel.
 */
export function denyReason(action: LeaveAction, actor: Actor, requester: { id: string; managerId: string | null }): string | null {
  if (action === 'cancel') {
    return actor.id === requester.id ? null : 'Only the requester can cancel a leave request';
  }
  if (actor.id === requester.id) return 'You cannot approve or reject your own leave request';
  if (actor.role === 'hr') return null;
  if (actor.role === 'manager' && requester.managerId === actor.id) return null;
  return "Only the employee's manager or HR can approve or reject this request";
}

/** How a transition moves days between the pending and used buckets of a balance. */
export function balanceChange(from: LeaveStatus, to: LeaveStatus, days: number): { pending: number; used: number } {
  if (from === 'pending' && to === 'approved') return { pending: -days, used: days };
  if (from === 'pending') return { pending: -days, used: 0 };
  if (from === 'approved' && to === 'cancelled') return { pending: 0, used: -days };
  throw new Error(`No balance rule for ${from} -> ${to}`);
}
