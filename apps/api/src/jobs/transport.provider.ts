import { Logger } from '@nestjs/common';
import { send as vercelSend } from '@vercel/queue';
import { CONFIG, type AppConfig } from '../config';
import { BullmqTransport, InlineTransport, type JobTransport, VercelQueueTransport } from './transport';

export const JOB_TRANSPORT = Symbol('JOB_TRANSPORT');

export const jobTransportFactory = {
  provide: JOB_TRANSPORT,
  inject: [CONFIG],
  useFactory: (config: AppConfig): JobTransport => {
    const logger = new Logger('Jobs');
    if (config.queueTransport === 'vercel') return new VercelQueueTransport(vercelSend);
    if (config.queueTransport === 'inline') return new InlineTransport();
    return new BullmqTransport(config.redisUrl, (m) => logger.warn(m));
  },
};

