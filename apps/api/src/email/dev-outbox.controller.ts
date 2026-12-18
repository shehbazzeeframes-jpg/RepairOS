import { Controller, Get, Inject, Param } from '@nestjs/common';
import { type OutboxItem, readOutboxItem } from '@repairos/email';
import { listMessagingOutbox, type MessagingOutboxItem } from '@repairos/messaging';
import { type AuthContext, MaybeAuth, OptionalAuth } from '../auth/auth-context';
import { ApiException, notFound } from '../common/errors';
import { CONFIG, type AppConfig, isDevNodeEnv } from '../config';
import { RedisService } from '../files/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import { canReadRecordedEmail, StagingOutboxStore } from './staging-outbox.store';

/**
 * Outbox viewer, read by the web app's /dev/outbox page and E2E tests. Not in contracts:
 *   GET /api/dev/outbox      → { items: (OutboxItem & { channel })[] } newest first, at most 50 (email, SMS, WhatsApp)
 *   GET /api/dev/outbox/:id  → OutboxItem
 * Two modes, 404 otherwise:
 *  - dev (D6/M2): DEV_OUTBOX=1, the email provider is the file outbox and NODE_ENV is development or test. Public.
 *  - staging: REPAIROS_ENV=staging with EMAIL_PROVIDER=disabled. Emails that were recorded instead of sent; sign-in
 *    required, and each viewer sees only emails addressed to them or sent for a shop they own or manage.
 */
export function isDevOutboxEnabled(config: Pick<AppConfig, 'devOutbox' | 'nodeEnv' | 'email'>): boolean {
  return config.devOutbox && config.email.provider === 'outbox' && isDevNodeEnv(config.nodeEnv);
}

export function isStagingOutboxEnabled(config: Pick<AppConfig, 'staging' | 'email'>): boolean {
  return config.staging && config.email.provider === 'disabled';
}

@Controller('dev/outbox')
export class DevOutboxController {
  private readonly staging: StagingOutboxStore;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) redis: RedisService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {
    this.staging = new StagingOutboxStore(redis);
  }

  @OptionalAuth()
  @Get()
  async list(@MaybeAuth() auth: AuthContext | null): Promise<{ items: MessagingOutboxItem[] }> {
    if (isStagingOutboxEnabled(this.config)) {
      const items = await this.visibleStagingItems(auth);
      return { items: items.slice(0, 50).map(({ shopId: _shopId, ...item }) => ({ ...item, channel: 'email' as const })) };
    }
    if (!isDevOutboxEnabled(this.config)) throw notFound();
    // Sprint 3 B: SMS/WhatsApp outbox files share the folder; every item carries `channel` (email | sms | whatsapp).
    return { items: await listMessagingOutbox(this.config.email.outboxDir, { limit: 50 }) };
  }

  @OptionalAuth()
  @Get(':id')
  async get(@Param('id') id: string, @MaybeAuth() auth: AuthContext | null): Promise<OutboxItem> {
    if (isStagingOutboxEnabled(this.config)) {
      const found = (await this.visibleStagingItems(auth)).find((i) => i.id === id);
      if (!found) throw notFound();
      const { shopId: _shopId, ...item } = found;
      return item;
    }
    if (!isDevOutboxEnabled(this.config)) throw notFound();
    const item = await readOutboxItem(this.config.email.outboxDir, id);
    if (!item) throw notFound();
    return item;
  }

  private async visibleStagingItems(auth: AuthContext | null) {
    if (!auth) throw new ApiException(401, 'UNAUTHENTICATED', 'Sign in required');
    const memberships = await this.prisma.membershipsOf(auth.user.id);
    const managedShopIds = memberships.filter((m) => m.status === 'ACTIVE' && (m.role === 'OWNER' || m.role === 'MANAGER')).map((m) => m.shopId);
    const viewer = { email: auth.user.email, managedShopIds };
    return (await this.staging.list()).filter((i) => canReadRecordedEmail(i, viewer));
  }
}
