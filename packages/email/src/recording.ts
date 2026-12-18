import { randomUUID } from 'node:crypto';
import type { OutboxItem } from './outbox';
import type { EmailMessage, EmailProvider, SendResult } from './provider';

/** What staging records per email: the dev-outbox item plus the shop it belongs to (for who may read it). */
export interface RecordedEmail extends OutboxItem {
  /** Shop the email was sent for (invites, customer notifications); null for account emails (password reset). */
  shopId: string | null;
}

/** Where a recording provider keeps emails (the API uses Redis, shared by every serverless instance). */
export interface RecordedEmailStore {
  push(item: RecordedEmail): Promise<void>;
}

/**
 * EMAIL_PROVIDER=disabled (staging only, see loadEmailConfig): nothing is sent. Each email is recorded in `store`
 * (capped, short-lived) so a signed-in tester can read their own invite/notification emails on /dev/outbox; without a
 * store only the subject and the recipient's domain are logged. Never throws for lack of a provider.
 */
export class RecordingEmailProvider implements EmailProvider {
  readonly name = 'disabled' as const;

  constructor(
    private readonly store: RecordedEmailStore | null,
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {}

  async send(message: EmailMessage, meta: { shopId?: string | null } = {}): Promise<SendResult> {
    const id = `staging_${randomUUID().replace(/-/g, '')}`;
    if (this.store) {
      await this.store.push({
        id,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
        createdAt: new Date().toISOString(),
        shopId: meta.shopId ?? null,
      });
    } else {
      this.log(`[email disabled] not sent: "${message.subject}" to ***@${message.to.split('@')[1] ?? '?'}`);
    }
    return { id };
  }
}
