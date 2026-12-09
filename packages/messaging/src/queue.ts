import type { OutgoingMessage } from './provider';

/** BullMQ queue for outgoing SMS/WhatsApp; processed by the worker (see README "Wiring"). */
export const MESSAGING_QUEUE = 'messaging';
export const SEND_MESSAGE_JOB = 'send-message';

export interface SendMessageJobData {
  /** MessageLog row to update with the provider id / status / error. */
  messageLogId: string;
  shopId: string;
  message: OutgoingMessage;
}

/**
 * 5 attempts, exponential backoff from 10 s. The processor rethrows only `MessagingSendError.retryable` errors and
 * wraps the rest in BullMQ's `UnrecoverableError`, so an invalid number is not retried five times (and billed).
 */
export const MESSAGING_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 10_000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};
