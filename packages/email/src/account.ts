/**
 * Sprint 7 account and support emails (story AS3, AS4, CS1, PB1.6; copy from docs/screens/sprint7.md §9.12).
 * Security notices never carry codes, tokens or IP addresses.
 */
import { emailLayout, escapeHtml, type RenderedEmail, subjectSafe } from './templates';

export type SecurityNoticeKind = 'two_factor_on' | 'two_factor_off' | 'backup_codes' | 'password_changed' | 'two_factor_reset';

const SECURITY_SUBJECTS: Record<SecurityNoticeKind, string> = {
  two_factor_on: 'Two-step verification turned on',
  two_factor_off: 'Two-step verification turned off',
  backup_codes: 'New backup codes created',
  password_changed: 'Your password was changed',
  two_factor_reset: 'Two-step verification was reset by RepairOS support',
};

const SECURITY_LINES: Record<SecurityNoticeKind, string> = {
  two_factor_on: 'Two-step verification was turned on for your RepairOS account',
  two_factor_off: 'Two-step verification was turned off for your RepairOS account',
  backup_codes: 'New backup codes were created for your RepairOS account. Your old backup codes no longer work',
  password_changed: 'The password of your RepairOS account was changed. Other devices were signed out',
  two_factor_reset: 'RepairOS support reset two-step verification on your account, as you asked. You were signed out everywhere',
};

export interface SecurityNoticeInput {
  kind: SecurityNoticeKind;
  name: string;
  /** e.g. "26 Dec 2026, 10:42 UTC" */
  when: string;
  /** "Chrome on Windows"; omitted when unknown or for support actions. */
  browser?: string | null;
  /** `${APP_URL}/forgot-password` */
  resetUrl: string;
  /** mailto: or the help contact page. */
  supportUrl: string;
}

/** AS3.1: one template for every security change; ends with "If this wasn't you…" and both links. */
export function securityNoticeEmail(i: SecurityNoticeInput): RenderedEmail {
  const e = escapeHtml;
  const subject = SECURITY_SUBJECTS[i.kind];
  const from = i.browser ? ` from ${i.browser}` : '';
  const line = `${SECURITY_LINES[i.kind]} on ${i.when}${from}.`;
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello ${e(i.name)},</p>`,
    `<p style="margin:0 0 12px 0;">${e(line)}</p>`,
    `<p style="margin:0;"><strong>If this wasn't you, reset your password and contact support.</strong></p>`,
  ].join('\n');
  const footerHtml = `<a href="${e(i.resetUrl)}">Reset your password</a> · <a href="${e(i.supportUrl)}">Contact support</a>`;
  const html = emailLayout({ preheader: subject, bodyHtml, footerHtml });
  const text = [
    `Hello ${i.name},`,
    '',
    line,
    '',
    "If this wasn't you, reset your password and contact support.",
    `Reset your password: ${i.resetUrl}`,
    `Contact support: ${i.supportUrl}`,
    '',
    '— RepairOS',
  ].join('\n');
  return { subject, html, text };
}

export interface VerifyEmailInput {
  name: string;
  /** Better Auth verify link (redirects to `/?verified=1`). */
  url: string;
}

/** AS4.1: sent on sign-up and on "Resend link". */
export function verifyEmailEmail(i: VerifyEmailInput): RenderedEmail {
  const e = escapeHtml;
  const subject = 'Verify your email for RepairOS';
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello ${e(i.name)},</p>`,
    `<p style="margin:0;">Confirm that this is your email address. You need a verified email to subscribe and to invite your team.</p>`,
  ].join('\n');
  const footerHtml = `This link expires in 24 hours.<br>If you didn't create a RepairOS account, you can ignore this email.`;
  const html = emailLayout({ preheader: subject, bodyHtml, button: { label: 'Verify email', url: i.url }, footerHtml });
  const text = [`Hello ${i.name},`, '', 'Confirm that this is your email address:', i.url, '', 'This link expires in 24 hours.', "If you didn't create a RepairOS account, you can ignore this email.", '', '— RepairOS'].join('\n');
  return { subject, html, text };
}

/** SEC-06: someone tried to sign up with an address that already has an account (the sign-up answer is the same). */
export function accountExistsEmail(i: { name: string; signInUrl: string; resetUrl: string }): RenderedEmail {
  const e = escapeHtml;
  const subject = 'Someone tried to create a RepairOS account with your email';
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello ${e(i.name)},</p>`,
    `<p style="margin:0 0 12px 0;">Someone tried to sign up for RepairOS with this email address. You already have an account, so nothing was created.</p>`,
    `<p style="margin:0;">If it was you, sign in instead. If you forgot your password, reset it.</p>`,
  ].join('\n');
  const footerHtml = `<a href="${e(i.resetUrl)}">Reset your password</a><br>If it wasn't you, you can ignore this email.`;
  const html = emailLayout({ preheader: subject, bodyHtml, button: { label: 'Sign in', url: i.signInUrl }, footerHtml });
  const text = [`Hello ${i.name},`, '', 'Someone tried to sign up for RepairOS with this email address. You already have an account, so nothing was created.', '', `Sign in: ${i.signInUrl}`, `Reset your password: ${i.resetUrl}`, '', "If it wasn't you, you can ignore this email.", '', '— RepairOS'].join('\n');
  return { subject, html, text };
}

export interface SupportRequestEmailInput {
  requestId: string;
  topicLabel: string;
  message: string;
  userName: string;
  userEmail: string;
  /** Context lines, e.g. [["Shop", "Fix It (shop_123)"], ["Role", "Owner"], …]. */
  context: [string, string][];
}

/** CS1.3: to the support inbox (reply-to = the user). */
export function supportRequestEmail(i: SupportRequestEmailInput): RenderedEmail {
  const e = escapeHtml;
  const subject = `[Support] ${i.topicLabel}: ${subjectSafe(i.message.split('\n')[0] ?? '', 'New request', 60)}`;
  const rows = i.context.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#5b6475;">${e(k)}</td><td>${e(v)}</td></tr>`).join('');
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;"><strong>${e(i.topicLabel)}</strong> from ${e(i.userName)} (${e(i.userEmail)})</p>`,
    `<p style="margin:0 0 12px 0;white-space:pre-wrap;">${e(i.message)}</p>`,
    `<table role="presentation" style="font-size:13px;">${rows}</table>`,
  ].join('\n');
  const html = emailLayout({ preheader: subject, bodyHtml, footerHtml: `Request ${e(i.requestId)}. Reply to this email to answer ${e(i.userName)}.` });
  const text = [`${i.topicLabel} from ${i.userName} (${i.userEmail})`, '', i.message, '', ...i.context.map(([k, v]) => `${k}: ${v}`), '', `Request ${i.requestId}`].join('\n');
  return { subject, html, text };
}

/** CS1.3: the user's copy. */
export function supportRequestCopyEmail(i: { userName: string; topicLabel: string; message: string }): RenderedEmail {
  const e = escapeHtml;
  const subject = 'We got your message';
  const bodyHtml = [
    `<p style="margin:0 0 12px 0;">Hello ${e(i.userName)},</p>`,
    `<p style="margin:0 0 12px 0;">Thanks for contacting RepairOS support. We'll reply by email. This is a copy of your message (${e(i.topicLabel)}):</p>`,
    `<p style="margin:0;white-space:pre-wrap;color:#5b6475;">${e(i.message)}</p>`,
  ].join('\n');
  const html = emailLayout({ preheader: subject, bodyHtml, footerHtml: 'Reply to our email with screenshots if they help.' });
  const text = [`Hello ${i.userName},`, '', `Thanks for contacting RepairOS support. We'll reply by email. This is a copy of your message (${i.topicLabel}):`, '', i.message, '', '— RepairOS'].join('\n');
  return { subject, html, text };
}

/** PB1.6: an early-access request, to the support inbox (reply-to = the requester). */
export function earlyAccessEmail(i: { name: string; shopName: string; email: string; country: string; currentTool: string | null; staffCount: string }): RenderedEmail {
  const e = escapeHtml;
  const subject = `[Early access] ${subjectSafe(i.shopName, 'A shop', 60)} (${i.country})`;
  const lines: [string, string][] = [
    ['Name', i.name],
    ['Shop', i.shopName],
    ['Email', i.email],
    ['Country', i.country],
    ['Current tool', i.currentTool ?? '—'],
    ['Staff', i.staffCount],
  ];
  const bodyHtml = `<table role="presentation" style="font-size:14px;">${lines.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#5b6475;">${e(k)}</td><td>${e(v)}</td></tr>`).join('')}</table>`;
  const html = emailLayout({ preheader: subject, bodyHtml, footerHtml: 'Reply to this email to answer the shop.' });
  const text = lines.map(([k, v]) => `${k}: ${v}`).join('\n');
  return { subject, html, text };
}
