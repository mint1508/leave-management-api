import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Roles } from './auth-user';
import { RolesGuard } from './roles.guard';
import type { Role } from '../employees/employee.entity';

class Controller {
  open() {}
  @Roles('manager', 'hr')
  restricted() {}
}

function contextFor(handler: keyof Controller, role?: Role): ExecutionContext {
  return {
    getHandler: () => Controller.prototype[handler],
    getClass: () => Controller,
    switchToHttp: () => ({ getRequest: () => ({ user: role ? { id: 'u1', role } : undefined }) }),
  } as unknown as ExecutionContext;
}

describe('RolesGuard', () => {
  const guard = new RolesGuard(new Reflector());

  it('allows any authenticated user when no roles are declared', () => {
    expect(guard.canActivate(contextFor('open', 'employee'))).toBe(true);
  });

  it('allows a listed role', () => {
    expect(guard.canActivate(contextFor('restricted', 'manager'))).toBe(true);
    expect(guard.canActivate(contextFor('restricted', 'hr'))).toBe(true);
  });

  it('forbids a role that is not listed', () => {
    expect(() => guard.canActivate(contextFor('restricted', 'employee'))).toThrow(ForbiddenException);
  });

  it('forbids when there is no user on the request', () => {
    expect(() => guard.canActivate(contextFor('restricted'))).toThrow(ForbiddenException);
  });
});
