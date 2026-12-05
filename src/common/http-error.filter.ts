import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
  path: string;
}

/** Messages for database constraints that encode business rules, keyed by constraint name. */
const CONSTRAINT_MESSAGES: Record<string, [HttpStatus, string]> = {
  leave_requests_no_overlap: [
    HttpStatus.CONFLICT,
    'The dates overlap another pending or approved leave request',
  ],
  employees_email_key: [HttpStatus.CONFLICT, 'An employee with this email already exists'],
  leave_policies_code_key: [HttpStatus.CONFLICT, 'A policy with this code already exists'],
};

/** Every error leaves the API in the same shape: { statusCode, error, message, path }. */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    const [status, message] = this.describe(exception);
    if (status >= 500) {
      this.logger.error(`${req.method} ${req.url}`, exception instanceof Error ? exception.stack : exception);
    }

    const body: ErrorBody = {
      statusCode: status,
      error: HttpStatus[status] ?? 'ERROR',
      message,
      path: req.url,
    };
    res.status(status).json(body);
  }

  private describe(exception: unknown): [number, string | string[]] {
    if (exception instanceof HttpException) {
      const response = exception.getResponse();
      const message =
        typeof response === 'object' && response !== null && 'message' in response
          ? (response as { message: string | string[] }).message
          : exception.message;
      return [exception.getStatus(), message];
    }

    if (exception instanceof QueryFailedError) {
      const { constraint } = exception.driverError as { constraint?: string };
      const known = constraint ? CONSTRAINT_MESSAGES[constraint] : undefined;
      if (known) return known;
    }

    return [HttpStatus.INTERNAL_SERVER_ERROR, 'Internal server error'];
  }
}
