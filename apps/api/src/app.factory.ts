import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { IDEMPOTENCY_KEY_HEADER, PUBLIC_RESPONSE_HEADERS, SHOP_ID_HEADER } from '@repairos/contracts';
import { observability } from '@repairos/observability/node';
import { createAlertThrottle } from '@repairos/observability';
import { Logger } from 'nestjs-pino';
import { type DestinationStream, pino } from 'pino';
import { pinoHttp } from 'pino-http';
import { AppModule, type AppModuleOverrides } from './app.module';
import { AUTH, type Auth } from './auth/auth';
import { authFront, authHandler } from './auth/auth-front';
import { invitePreviewRateLimit } from './auth/rate-limit';
import { SecurityEvents } from './auth/security-events';
import { InvitesService } from './staff/invites.service';
import { PrismaService } from './prisma/prisma.service';
import { originGuard } from './common/origin-guard';
import { ApiErrorFilter, sendApiError, toApiError } from './common/api-error.filter';
import { jsonBody } from './common/json-body';
import { apiSecurityHeaders, PERMISSIONS_POLICY } from './common/security-headers';
import { RateLimitStore } from './common/rate-limit-store';
import { serializeReq, serializeRes } from './common/log-redact';
import type { AppConfig } from './config';
import { JobsService } from './jobs/jobs.service';

/** Client-supplied request ids are kept only if short and safe to log. */
const REQUEST_ID = /^[\w-]{1,64}$/;

export interface CreateAppOptions {
  /** Where logs go (default stdout). Tests pass a stream to assert on what is logged. */
  logDestination?: DestinationStream;
  /** Sprint 3 B seams (public quote port, mocked provider fetch). */
  overrides?: AppModuleOverrides;
}

export function createLogger(config: AppConfig, destination?: DestinationStream) {
  const pretty = !destination && config.nodeEnv === 'development' && process.stdout.isTTY;
  const alerts = createAlertThrottle();
  const options = {
    level: config.logLevel,
    redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
    // Story §6.3 PB3.4: `ALERT …` lines (rate-limit fail-open, billing webhook unknown shop, report timeout, support
    // email failed, slow query…) are also sent to Sentry as messages (scrubbed; a no-op without SENTRY_DSN), each kind
    // at most once a minute per process (load test: an overloaded API logs thousands of identical alerts).
    hooks: {
      logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void, level: number) {
        const msg = args.find((a): a is string => typeof a === 'string');
        if (msg?.startsWith('ALERT ')) {
          const admitted = alerts.admit(msg);
          if (admitted) observability().captureMessage(admitted, level >= 50 ? 'error' : 'warning');
        }
        method.apply(this, args);
      },
    },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { singleLine: true } } } : {}),
  };
  return destination ? pino(options, destination) : pino(options);
}

/**
 * Builds and initialises the Nest app (used by main.ts and the tests).
 * Middleware order: pino-http → helmet → CORS → auth rate limits → Better Auth
 * → JSON body parser → Nest routes → error handler.
 */
export async function createApp(input: AppConfig, options: CreateAppOptions = {}): Promise<NestExpressApplication> {
  // Review fix 1: the notification engine's provider always follows config.billing.provider (one source of truth,
  // even when a caller or test overrides only `billing`).
  const config: AppConfig = { ...input, notify: { ...input.notify, billingProvider: input.billing.provider } };
  const logger = createLogger(config, options.logDestination);
  for (const warning of [...config.billing.warnings, ...(config.warnings ?? [])]) logger.warn(`[config] ${warning}`);
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot(config, logger, options.overrides),
    {
      bodyParser: false, // Better Auth reads the raw request; JSON parsing is added after it.
      bufferLogs: true,
      // A failed start (e.g. a Stripe price lookup key missing, F24) rejects instead of exiting the process: main.ts
      // logs and exits, the serverless entry retries on the next invocation.
      abortOnError: false,
    },
  );
  app.useLogger(app.get(Logger));
  app.flushLogs();

  const server = app.getHttpAdapter().getInstance() as express.Express;
  server.disable('x-powered-by');
  // Which proxies may set X-Forwarded-For (TRUST_PROXY; default loopback = the web app's local proxy).
  server.set('trust proxy', config.trustProxy);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const header = req.headers['x-request-id'];
        const id = typeof header === 'string' && REQUEST_ID.test(header) ? header : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      autoLogging: { ignore: (req) => req.url === '/api/health' },
      // BUG-01: invite/reset tokens are masked in URLs, `referer` is dropped (see common/log-redact.ts).
      serializers: { req: serializeReq, res: serializeRes },
    }),
  );
  // Sprint 7 S8 / SEC-05: explicit API headers (JSON and files only: nothing here is a page). HSTS only in production.
  app.use(helmet(apiSecurityHeaders(config.nodeEnv)));
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  });
  app.enableCors({
    origin: config.appUrl,
    credentials: true,
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization', 'X-Request-Id', SHOP_ID_HEADER, IDEMPOTENCY_KEY_HEADER],
    exposedHeaders: [SHOP_ID_HEADER, 'X-Request-Id', 'Content-Disposition', 'Retry-After'],
  });
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ApiErrorFilter());

  // Backlog B32: the Sprint 1 auth limiters count in the shared Redis store (every API instance sees the same counts).
  const limits = app.get(RateLimitStore);
  const storeFor = (name: string) => limits.expressStore(name);
  app.use(invitePreviewRateLimit(config.invitePreviewRateLimit, storeFor));

  // Sprint 7 (SEC-03/07, S1, PB1, AS1): the auth front, then Better Auth itself (see auth/auth-front.ts).
  const invites = app.get(InvitesService);
  const frontDeps = {
    config,
    auth: app.get<Auth>(AUTH),
    prisma: app.get(PrismaService),
    limits,
    security: app.get(SecurityEvents),
    pendingInviteEmail: (token: string) => invites.pendingEmail(token),
  };
  app.use(authFront(frontDeps));
  server.all('/api/auth/{*path}', authHandler(frontDeps));

  // SEC-04: state-changing requests must come from the web app (Origin / Sec-Fetch-Site) and carry JSON or multipart.
  app.use(originGuard(config.appUrl));

  // Sprint 3 B: public pages/API answer with SEC1.5 headers (errors too); webhooks keep the raw body for signature
  // checks; the no-JS quote form and RFC 8058 one-click unsubscribe post urlencoded bodies.
  app.use('/api/public', (_req: Request, res: Response, next: NextFunction) => {
    for (const [k, v] of Object.entries(PUBLIC_RESPONSE_HEADERS)) res.setHeader(k, v);
    next();
  });
  app.use('/api/webhooks', express.raw({ type: () => true, limit: '256kb' }));
  // Sprint 6 (B5.1): the Stripe webhook (signature over the exact bytes).
  app.use('/api/billing/webhooks', express.raw({ type: () => true, limit: '256kb' }));
  app.use('/api/public', express.urlencoded({ extended: false, limit: '16kb' }));

  app.use(jsonBody('1mb'));

  // Serverless notifications (QUEUE_TRANSPORT=vercel): after a successful write, kick a notification tick if the
  // ticket-event outbox has rows waiting (the BullMQ worker ticks on its own, so this is a no-op there).
  const jobs = app.get(JobsService);
  if (jobs.transport.kind !== 'bullmq') {
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/^\/api\/(auth|cron|dev)\//.test(req.path)) {
        res.on('finish', () => {
          if (res.statusCode < 400) jobs.track(jobs.kickIfPending());
        });
      }
      next();
    });
  }

  await app.init();

  // Errors raised outside Nest's router (e.g. body-parser) still get the ApiError shape.
  server.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const body = toApiError(err);
    if (body.statusCode >= 500) observability().captureException(err, { requestId: String(res.getHeader('x-request-id') ?? '') || undefined });
    sendApiError(res, body);
  });

  return app;
}
