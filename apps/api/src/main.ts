import { createApp } from './app.factory';
import { assertRedisVersion } from './common/redis-version';
import { loadConfig } from './config';

async function bootstrap() {
  const config = loadConfig();
  // Review L6: refuse to run on Redis < 7 (the shared rate limits need EXPIRE NX).
  await assertRedisVersion(config.redisUrl);
  const app = await createApp(config);
  app.enableShutdownHooks();
  await app.listen(config.port);
  console.log(`RepairOS API listening on http://localhost:${config.port}/api (v${config.version})`);
}

bootstrap().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
