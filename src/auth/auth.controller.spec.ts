import { UnauthorizedException } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { Repository } from 'typeorm';
import { AuthController } from './auth.controller';
import * as password from './password';
import type { Employee } from '../employees/employee.entity';

function controllerFinding(employee: Partial<Employee> | null): AuthController {
  const query = { addSelect: () => query, where: () => query, getOne: async () => employee };
  const employees = { createQueryBuilder: () => query } as unknown as Repository<Employee>;
  const jwt = { signAsync: async () => 'token' } as unknown as JwtService;
  return new AuthController(employees, jwt);
}

describe('AuthController.login', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does the same scrypt work for an unknown email as for a wrong password', async () => {
    const verify = jest.spyOn(password, 'verifyPassword');

    await expect(controllerFinding(null).login({ email: 'nobody@example.com', password: 'guess' })).rejects.toThrow(
      UnauthorizedException,
    );
    expect(verify).toHaveBeenCalledWith('guess', password.DUMMY_HASH);
    expect(await verify.mock.results[0].value).toBe(false);
  });

  it('issues a token for the right password only', async () => {
    const passwordHash = await password.hashPassword('demo1234');
    const controller = controllerFinding({ id: 'e1', role: 'employee', passwordHash });

    await expect(controller.login({ email: 'an@example.com', password: 'demo1234' })).resolves.toEqual({ accessToken: 'token' });
    await expect(controller.login({ email: 'an@example.com', password: 'wrong' })).rejects.toThrow(UnauthorizedException);
  });
});
