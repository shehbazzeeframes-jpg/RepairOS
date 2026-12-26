import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { CONFIG, type AppConfig } from '../config';
import { IMPORT_QUEUE, type ImportJob, redisConnection } from '../jobs/transport';
import { ImportRunner } from './import-runner';

/**
 * Sprint 7 §3.3.2 with QUEUE_TRANSPORT=bullmq (local development, always-on hosts): the API process consumes the
 * `import` queue itself (the runner needs the API's line, tax and counter helpers, which apps/worker doesn't have).
 * One job at a time per process; the runner's per-batch advisory lock makes several API processes safe. Off with
 * IMPORT_WORKER=0 and in tests (they drive ImportRunner directly). On Vercel the `repairos-import` queue consumer
 * (apps/api/api/queues/import.js) runs the same runner.
 */
@Injectable()
export class ImportWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ImportWorker');
  private worker: Worker<ImportJob> | null = null;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(ImportRunner) private readonly runner: ImportRunner,
  ) {}

  onModuleInit(): void {
    if (!this.config.importWorker) return;
    this.worker = new Worker<ImportJob>(
      IMPORT_QUEUE,
      async (job) => {
        await this.runner.run(job.data);
      },
      { connection: { ...redisConnection(this.config.redisUrl), maxRetriesPerRequest: null }, concurrency: 1 },
    );
    this.worker.on('error', (err) => this.logger.warn(`import worker: ${err.message}`));
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
