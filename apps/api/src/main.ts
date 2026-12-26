import { initNodeSentry } from '@repairos/observability/node';
import { createApp } from './app.factory';
import { assertRedisVersion } from './common/redis-version';
import { loadConfig } from './config';

async function bootstrap() {
  // Story §6.3: Sentry first (a no-op without SENTRY_DSN), so a bad production env is reported too.
  initNodeSentry({ service: 'api' });
  const config = loadConfig();
  // Review L6: refuse to run on Redis < 7 (the shared rate limits need EXPIRE NX).
  await assertRedisVersion(config.redisUrl);
  const app = await createApp(config);
  app.enableShutdownHooks();
  await app.listen(config.port);
  console.log(`RepairOS API listening on http://localhost:${config.port}/api (v${config.version})`);
}

bootstrap().catch(async (err: unknown) => {
  console.error(err);
  const { observability } = await import('@repairos/observability/node');
  observability().captureException(err, { tags: { phase: 'startup' } });
  await observability().flush(2000);
  process.exit(1);
});
