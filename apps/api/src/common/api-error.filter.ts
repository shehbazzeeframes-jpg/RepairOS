import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { type ApiError, API_ERROR_MESSAGES, SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS } from '@repairos/contracts';
import { InvalidStockMoveError, retryableSqlState } from '@repairos/db';
import { observability } from '@repairos/observability/node';
import type { Response } from 'express';
import { ApiException, STATUS_TO_CODE } from './errors';
import { redactSecrets } from './log-redact';

interface PrismaLikeError {
  name: string;
  code: string;
}
const isPrismaKnownError = (e: unknown): e is PrismaLikeError =>
  e instanceof Error && e.name === 'PrismaClientKnownRequestError' && typeof (e as { code?: unknown }).code === 'string';

/**
 * Postgres 42501 (insufficient_privilege): an RLS policy or a revoked grant blocked the query.
 * Model queries surface it as PrismaClientUnknownRequestError (code only in the message),
 * raw queries as P2010 with meta.code.
 */
export function isPrivilegeViolation(e: unknown): boolean {
  if (!(e instanceof Error) || !e.name.startsWith('PrismaClient')) return false;
  const meta = (e as { meta?: { code?: unknown } }).meta;
  return meta?.code === '42501' || /code: "42501"/.test(e.message);
}

const TX_START_TIMEOUT = /Unable to start a transaction in the given time/i;

/**
 * PERF-02: the request could not get a database connection or start its transaction in time (overload, not a bug):
 * P2024 "Timed out fetching a new connection from the connection pool", and P2028 "Unable to start a transaction in
 * the given time" (interactive `tx()` and the batch transaction of a scoped call). The transaction that hit the
 * timeout did not run, but an earlier one in the same request may have committed (review N4), so the message says the
 * request "may not have finished" rather than "nothing was done". Other P2028 errors (a transaction that expired while
 * running) stay 500.
 */
export function isDbOverloaded(e: unknown): boolean {
  if (!(e instanceof Error) || !e.name.startsWith('PrismaClient')) return false;
  const code = (e as { code?: unknown }).code;
  if (code === 'P2024') return true;
  return TX_START_TIMEOUT.test(e.message);
}

/** Fixed, parser-independent messages: never echo body-parser internals. */
const BODY_PARSER_MESSAGES: Record<string, string> = {
  'entity.parse.failed': 'Malformed JSON body',
  'entity.too.large': 'Request body too large',
  'encoding.unsupported': 'Unsupported request body encoding',
  'charset.unsupported': 'Unsupported request body charset',
  'request.aborted': 'Request body was not received completely',
};

/** body-parser errors carry `type` and `status`. */
const isBodyParserError = (e: unknown): e is Error & { type: string; status: number } =>
  e instanceof Error && typeof (e as { type?: unknown }).type === 'string' && typeof (e as { status?: unknown }).status === 'number';

/** Maps every error to the contracts' ApiError shape. */
export function toApiError(exception: unknown): ApiError {
  if (exception instanceof ApiException) return exception.getResponse() as ApiError;

  if (exception instanceof HttpException) {
    const statusCode = exception.getStatus();
    const res = exception.getResponse();
    const raw = typeof res === 'string' ? res : (res as { message?: unknown }).message;
    const message = Array.isArray(raw) ? raw.join('; ') : typeof raw === 'string' ? raw : exception.message;
    return { statusCode, code: STATUS_TO_CODE[statusCode] ?? (statusCode >= 500 ? 'INTERNAL' : 'VALIDATION_FAILED'), message };
  }

  if (isBodyParserError(exception)) {
    const message = BODY_PARSER_MESSAGES[exception.type] ?? 'Invalid request body';
    return { statusCode: exception.status, code: STATUS_TO_CODE[exception.status] ?? 'VALIDATION_FAILED', message };
  }

  // Review S4-9: a stock write that would take on-hand past ±99,999 is the user's input, not a server fault.
  if (exception instanceof InvalidStockMoveError && exception.reason === 'overflow') {
    return {
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      message: 'Stock on hand must stay between -99,999 and 99,999.',
      issues: [{ path: ['quantity'], message: 'Stock on hand must stay between -99,999 and 99,999' }],
    };
  }

  if (isDbOverloaded(exception)) {
    return { statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: API_ERROR_MESSAGES.SERVICE_UNAVAILABLE! };
  }

  // Treated as "not found" so the response never confirms another shop's data exists.
  if (isPrivilegeViolation(exception)) return { statusCode: 404, code: 'NOT_FOUND', message: 'Not found' };

  // Still deadlocked / not serializable after the transaction retries (PrismaService.forShop): nothing was written.
  if (retryableSqlState(exception) !== null) {
    return { statusCode: 409, code: 'CONFLICT', message: 'Someone else changed this at the same time. Try again.' };
  }

  if (isPrismaKnownError(exception)) {
    if (exception.code === 'P2002') return { statusCode: 409, code: 'CONFLICT', message: 'Already exists' };
    if (exception.code === 'P2025') return { statusCode: 404, code: 'NOT_FOUND', message: 'Not found' };
  }

  return { statusCode: 500, code: 'INTERNAL', message: 'Something went wrong' };
}

/**
 * Sprint 6 (P3.2, G18): every error body carries the request id that pino-http set as the `x-request-id` response
 * header (exposed through CORS), so the web's "Page could not load" can show it for support.
 */
export function sendApiError(res: Response, body: ApiError): void {
  // PERF-02: every 503 SERVICE_UNAVAILABLE tells the client when to retry.
  if (body.code === 'SERVICE_UNAVAILABLE' && !res.getHeader('Retry-After')) res.setHeader('Retry-After', String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS));
  const id = res.getHeader('x-request-id');
  res.status(body.statusCode).json(typeof id === 'string' ? { ...body, requestId: id } : body);
}

@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiErrorFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const body = toApiError(exception);
    if (isPrivilegeViolation(exception)) {
      const req = host.switchToHttp().getRequest<{ method?: string; url?: string; auth?: { user?: { id?: string }; activeShop?: unknown } }>();
      this.logger.warn(
        `SECURITY: database privilege/RLS violation on ${req.method} ${redactSecrets(req.url ?? '')} user=${req.auth?.user?.id ?? 'anonymous'} ` +
          `activeShop=${JSON.stringify(req.auth?.activeShop ?? null)}: ${exception instanceof Error ? exception.message.split('\n').pop() : ''}`,
      );
    } else if (isDbOverloaded(exception)) {
      // Alert on this line (pool too small or saturated); not an error stack per request under load.
      const req = host.switchToHttp().getRequest<{ method?: string; route?: { path?: string } }>();
      this.logger.warn(
        `ALERT db-overloaded code=${String((exception as { code?: unknown }).code ?? '-')} ${req.method ?? ''} ${req.route?.path ?? ''}: ${exception instanceof Error ? exception.message.split('\n').pop() : ''}`,
      );
    } else if (retryableSqlState(exception) !== null) {
      this.logger.warn(`Transaction gave up after retries: ${exception instanceof Error ? exception.message.split('\n').pop() : ''}`);
    } else if (body.statusCode >= 500) {
      this.logger.error(redactSecrets(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception)));
    }
    const res = host.switchToHttp().getResponse<Response>();
    if (body.statusCode >= 500) {
      // Story §6.3 PB3.1/3.3: ids only (user, shop, role) + the request id the error page shows; scrubbed in beforeSend.
      const req = host.switchToHttp().getRequest<{ auth?: { user?: { id?: string }; activeShop?: { shopId?: string; role?: string } | null } }>();
      const id = res.getHeader?.('x-request-id');
      observability().captureException(exception, {
        requestId: typeof id === 'string' ? id : undefined,
        userId: req.auth?.user?.id,
        shopId: req.auth?.activeShop?.shopId,
        role: req.auth?.activeShop?.role,
      });
    }
    if (res.headersSent) return;
    sendApiError(res, body);
  }
}
