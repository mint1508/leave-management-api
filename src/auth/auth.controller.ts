import { Body, Controller, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { ApiTags } from '@nestjs/swagger';
import { IsEmail, IsString } from 'class-validator';
import { Repository } from 'typeorm';
import { Public } from './auth-user';
import { verifyPassword } from './password';
import { Employee } from '../employees/employee.entity';

class LoginDto {
  /** @example employee@example.com */
  @IsEmail()
  email: string;

  /** @example demo1234 */
  @IsString()
  password: string;
}

class TokenDto {
  accessToken: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    @InjectRepository(Employee) private readonly employees: Repository<Employee>,
    private readonly jwt: JwtService,
  ) {}

  /** Exchange email and password for a bearer token. */
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto): Promise<TokenDto> {
    const employee = await this.employees
      .createQueryBuilder('e')
      .addSelect('e.passwordHash')
      .where('e.email = :email', { email: dto.email.toLowerCase() })
      .getOne();

    // Same error for unknown email and wrong password, so the endpoint doesn't reveal accounts.
    if (!employee?.passwordHash || !(await verifyPassword(dto.password, employee.passwordHash))) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return { accessToken: await this.jwt.signAsync({ sub: employee.id, role: employee.role }) };
  }
}
