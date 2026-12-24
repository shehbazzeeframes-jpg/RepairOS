import { emailLayout, escapeHtml, type RenderedEmail, subjectSafe } from './templates';

/**
 * Sprint 6 B1.5 trial emails to a shop's owners (sent once each by the daily job): 3 days before the trial ends and on
 * the day it ended. RepairOS sends these itself because Stripe knows nothing about the trial (F18). Stripe sends every
 * other billing email (receipts, failed payments, expiring cards). Everything is escaped; no prices (R1, G27).
 */
export interface TrialEmailInput {
  shopName: string;
  /** The trial's last day, already formatted in the shop's locale ("27 Dec" / "Dec 27"). */
  endDateText: string;
  /** APP_URL without a trailing slash. */
  appUrl: string;
}

export function billingLink(appUrl: string): string {
  return `${appUrl.replace(/\/+$/, '')}/settings/billing`;
}

const footer = (shopName: string) =>
  `You get this because you're an owner of ${escapeHtml(shopName)} on RepairOS.<br>Sent by RepairOS`;

/** "Your RepairOS trial ends on 27 Dec". */
export function trialEndingEmail(i: TrialEmailInput): RenderedEmail {
  const shop = subjectSafe(i.shopName, 'your shop');
  const subject = `Your RepairOS trial ends on ${i.endDateText}`;
  const url = billingLink(i.appUrl);
  const e = escapeHtml;
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello,</p>`,
    `<p style="margin:0 0 12px 0;">The free trial of <strong>${e(i.shopName)}</strong> ends on <strong>${e(i.endDateText)}</strong>.</p>`,
    `<p style="margin:0;">Subscribe to keep using RepairOS after that. If you don't, the shop becomes read-only: your data stays exactly as it is, and you can still see, print and export everything.</p>`,
  ].join('\n');
  const html = emailLayout({
    preheader: `Subscribe to keep ${shop} working`,
    bodyHtml,
    button: { label: 'Subscribe', url },
    footerHtml: footer(i.shopName),
  });
  const text = [
    'Hello,',
    '',
    `The free trial of ${i.shopName} ends on ${i.endDateText}.`,
    "Subscribe to keep using RepairOS after that. If you don't, the shop becomes read-only: your data stays exactly as it is, and you can still see, print and export everything.",
    '',
    'Subscribe:',
    url,
    '',
    `You get this because you're an owner of ${i.shopName} on RepairOS.`,
    '— Sent by RepairOS',
  ].join('\n');
  return { subject, html, text };
}

/** "Your trial has ended. Your data is safe: subscribe to keep working." */
export function trialEndedEmail(i: TrialEmailInput): RenderedEmail {
  const shop = subjectSafe(i.shopName, 'your shop');
  const subject = `Your RepairOS trial for ${shop} has ended`;
  const url = billingLink(i.appUrl);
  const e = escapeHtml;
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello,</p>`,
    `<p style="margin:0 0 12px 0;">Your trial has ended. Your data is safe: subscribe to keep working.</p>`,
    `<p style="margin:0;"><strong>${e(i.shopName)}</strong> is now read-only. Everyone can still sign in, see, print and export everything, but nothing new can be added or changed until you subscribe.</p>`,
  ].join('\n');
  const html = emailLayout({
    preheader: 'Your data is safe: subscribe to keep working',
    bodyHtml,
    button: { label: 'Subscribe', url },
    footerHtml: footer(i.shopName),
  });
  const text = [
    'Hello,',
    '',
    'Your trial has ended. Your data is safe: subscribe to keep working.',
    `${i.shopName} is now read-only. Everyone can still sign in, see, print and export everything, but nothing new can be added or changed until you subscribe.`,
    '',
    'Subscribe:',
    url,
    '',
    `You get this because you're an owner of ${i.shopName} on RepairOS.`,
    '— Sent by RepairOS',
  ].join('\n');
  return { subject, html, text };
}
