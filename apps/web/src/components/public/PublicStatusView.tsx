'use client';

/*
 * Public repair status page /s/[token] (spec sprint3 §12, from the prototype): no app shell,
 * mobile-first single column, the latest quote revision with inline Approve / Decline (R14), the
 * superseded-link note (R8), and the dead-end states (invalid/revoked/expired are the same page).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Layout } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ChatBubbleLeftRightIcon,
  CheckCircleIcon,
  ClockIcon,
  LinkSlashIcon,
  MapPinIcon,
  PhoneIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/24/outline';
import {
  PUBLIC_PATHS,
  PublicDecisionResponse,
  PublicStatusPage,
  type PublicDecisionInput,
} from '@repairos/contracts';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { TotalsBlock } from '@/components/quote/QuoteParts';
import { PhotoGrid } from '@/components/ui/PhotoGrid';
import { apiFetch } from '@/lib/api';
import { errorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { PROGRESS_LABELS, nbTicket, nextUrlExpiry, publicQuery, statusSentence, statusTone, stepLabel } from '@/lib/public-status';
import { apiPath } from '@/lib/sprint3-queries';

/** Class of the Approve/Decline buttons that need JavaScript; hidden by the <noscript> style. */
const JS_ONLY = 'repairos-js-only';

/** Tokens for the no-JS form's native fields (Astryx inputs are controlled and drop `name`, so can't post a form). */
const nativeField: CSSProperties = {
  font: 'inherit',
  padding: 'var(--spacing-2) var(--spacing-3)',
  border: 'var(--border-width) solid var(--color-border)',
  borderRadius: 'var(--radius-container)',
  background: 'var(--color-background-surface)',
  color: 'inherit',
  width: '100%',
};
const nativeCheck: CSSProperties = { width: 'var(--spacing-5)', height: 'var(--spacing-5)', flex: 'none', margin: 0 };
const nativeLabel: CSSProperties = { display: 'flex', gap: 'var(--spacing-2)', alignItems: 'flex-start' };
const nativeStack: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 'var(--spacing-1)' };

/**
 * Approve / Decline without JavaScript (SEC1.7 form fallback): plain forms that POST urlencoded to the API's decision
 * path (`application/x-www-form-urlencoded`; the API records the decision and answers 303 to `/s/{token}#quote`).
 * Inside <noscript>, so browsers with JavaScript never see them. Native fields because they must post by `name`.
 */
export function NoScriptDecision({ token, revisionId, total, via }: { token: string; revisionId: string; total: string; via: string | null }) {
  const action = apiPath(PUBLIC_PATHS.decision, { token, revisionId });
  const viaField = via && ['s', 'w', 'e', 'p', 'c'].includes(via) ? <input type="hidden" name="via" value={via} /> : null;
  return (
    <noscript>
      {/* Hides the buttons that need JavaScript (they would do nothing). */}
      <style>{`.${JS_ONLY}{display:none!important}`}</style>
      <VStack gap={5}>
        <form method="post" action={action} aria-label="Approve quote">
          {viaField}
          <VStack gap={3}>
            <label style={nativeLabel}>
              <input type="checkbox" name="accept" value="on" required style={nativeCheck} />
              <Text>{`I approve this repair for ${total} and accept the repair terms`}</Text>
            </label>
            <label style={nativeStack}>
              <Text weight="medium">Your name (optional)</Text>
              <input type="text" name="name" maxLength={80} autoComplete="name" style={nativeField} />
            </label>
            <Button label="Approve quote" variant="primary" type="submit" name="decision" value="APPROVED" width="100%" size="lg" />
          </VStack>
        </form>
        <form method="post" action={action} aria-label="Decline quote">
          {viaField}
          <VStack gap={3}>
            <label style={nativeStack}>
              <Text weight="medium">Why are you declining? (optional)</Text>
              <textarea name="reason" maxLength={500} rows={3} style={nativeField} />
            </label>
            <Button label="Decline quote" variant="secondary" type="submit" name="decision" value="DECLINED" width="100%" size="lg" />
          </VStack>
        </form>
      </VStack>
    </noscript>
  );
}

export type PublicLoad = { kind: 'ok'; page: PublicStatusPage } | { kind: 'invalid' } | { kind: 'rate-limited' } | { kind: 'unknown' };

const logoStyle: CSSProperties = {
  width: 'var(--spacing-10)',
  height: 'var(--spacing-10)',
  borderRadius: 'var(--radius-container)',
  objectFit: 'contain',
};

function fmtDate(iso: string, p: PublicStatusPage, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(p.shop.locale, { timeZone: p.shop.timezone, ...opts }).format(new Date(iso));
}

function ShopHeader({ p }: { p: PublicStatusPage }) {
  return (
    <HStack gap={3} vAlign="center">
      {p.shop.logo ? (
        // Signed URL of the shop logo (re-encoded PNG); no next/image (5-minute URLs).
        // eslint-disable-next-line @next/next/no-img-element
        <img src={p.shop.logo.url} alt="" style={logoStyle} />
      ) : null}
      <VStack gap={0}>
        <Text weight="semibold" type="large">
          {p.shop.name}
        </Text>
        <Text type="supporting" color="secondary">
          Repair status
        </Text>
      </VStack>
    </HStack>
  );
}

function ContactCard({ p }: { p: PublicStatusPage }) {
  return (
    <Card padding={4} variant="muted">
      <VStack gap={3} as="section" aria-labelledby="contact-heading">
        <Heading level={2} id="contact-heading">
          Questions?
        </Heading>
        <Text>{`Call ${p.shop.name}${p.shop.whatsappUrl ? ' or message us on WhatsApp' : ''}. Have your ticket number ready: ${nbTicket(p.ticket.numberLabel)}.`}</Text>
        <VStack gap={2}>
          {p.shop.phone && p.shop.phoneHref ? (
            <Button label={`Call ${p.shop.phone}`} href={p.shop.phoneHref} icon={<Icon icon={PhoneIcon} />} width="100%" size="lg" />
          ) : null}
          {p.shop.whatsappUrl ? (
            <Button
              label="WhatsApp us"
              href={p.shop.whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              icon={<Icon icon={ChatBubbleLeftRightIcon} />}
              width="100%"
              size="lg"
            />
          ) : null}
        </VStack>
        {p.shop.addressLines.length || p.shop.hoursToday ? (
          <HStack gap={2} vAlign="start">
            <Icon icon={MapPinIcon} color="secondary" size="sm" />
            <VStack gap={0.5}>
              {p.shop.addressLines.length ? <Text type="supporting">{p.shop.addressLines.join(', ')}</Text> : null}
              <Text type="supporting" color="secondary">{`Open today ${p.shop.hoursToday}`}</Text>
            </VStack>
          </HStack>
        ) : null}
      </VStack>
    </Card>
  );
}

export function PublicDeadEnd({ kind }: { kind: 'invalid' | 'rate-limited' }) {
  return (
    <Layout height="auto" contentWidth={592}>
      <VStack padding={4} gap={6}>
        <EmptyState
          headingLevel={1}
          icon={<Icon icon={kind === 'rate-limited' ? ClockIcon : LinkSlashIcon} size="lg" color="secondary" />}
          title={kind === 'rate-limited' ? 'Too many requests' : 'This link is no longer valid'}
          description={kind === 'rate-limited' ? 'Please wait a minute, then refresh this page.' : 'Ask the shop for a new link.'}
        />
      </VStack>
    </Layout>
  );
}

/** Loads the page in the browser when the server couldn't (and refreshes signed URLs). */
export function PublicStatusPageClient({
  token,
  v,
  q,
  initial,
}: {
  token: string;
  v: string | null;
  q: string | null;
  initial: PublicLoad;
}) {
  const [load, setLoad] = useState<PublicLoad>(initial);
  const [notice, setNotice] = useState<string | null>(null);
  const search = publicQuery({ v, q });
  const refetch = async (withNotice?: string) => {
    try {
      const page = await apiFetch(`${apiPath(PUBLIC_PATHS.page, { token })}${search}`, PublicStatusPage, { cache: 'no-store' });
      setLoad({ kind: 'ok', page });
      if (withNotice) setNotice(withNotice);
    } catch (e) {
      const code = errorCode(e);
      setLoad(code === 'RATE_LIMITED' ? { kind: 'rate-limited' } : code === 'PUBLIC_LINK_NOT_FOUND' || code === 'NOT_FOUND' ? { kind: 'invalid' } : { kind: 'unknown' });
    }
  };
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    if (initial.kind === 'unknown') void refetchRef.current();
  }, [initial.kind]);
  // <html lang> is set from the shop locale by the server render; when the browser loaded the page, set it here.
  const locale = load.kind === 'ok' ? load.page.shop.locale : null;
  useEffect(() => {
    if (locale && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) document.documentElement.lang = locale;
  }, [locale]);
  // Signed photo/logo URLs last 5 minutes: fetch fresh ones shortly before they expire.
  const expiry = load.kind === 'ok' ? nextUrlExpiry(load.page) : null;
  useEffect(() => {
    if (expiry === null) return;
    const t = window.setTimeout(() => void refetchRef.current(), Math.max(10_000, expiry - Date.now() - 30_000));
    return () => window.clearTimeout(t);
  }, [expiry]);

  if (load.kind === 'unknown')
    return (
      <Layout height="auto" contentWidth={592}>
        <VStack padding={8} hAlign="center" gap={3} aria-busy="true">
          <Spinner label="Loading your repair" />
        </VStack>
      </Layout>
    );
  if (load.kind !== 'ok') return <PublicDeadEnd kind={load.kind} />;
  return <PublicStatusView key={load.page.quote?.revisionId ?? 'none'} p={load.page} token={token} via={v} notice={notice} onReload={refetch} />;
}

export function PublicStatusView({
  p,
  token,
  via,
  notice,
  onReload,
}: {
  p: PublicStatusPage;
  token: string;
  via: string | null;
  notice: string | null;
  onReload: (notice?: string) => Promise<void>;
}) {
  const money = (minor: number) => formatMoney(minor, { currency: p.shop.currency, locale: p.shop.locale });
  const q = p.quote;
  const [mode, setMode] = useState<'idle' | 'approve' | 'decline'>('idle');
  const [accepted, setAccepted] = useState(false);
  const [name, setName] = useState(p.greetingName ?? '');
  const [reason, setReason] = useState('');
  const [showError, setShowError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [thanks, setThanks] = useState<PublicDecisionResponse | null>(null);
  const quoteRef = useRef<HTMLElement>(null);
  const state = thanks ? thanks.decision : (q?.state ?? null);
  const tone = statusTone(p.ticket.status.step, state);

  const submit = async (decision: 'APPROVED' | 'DECLINED') => {
    if (!q) return;
    if (decision === 'APPROVED' && !accepted) {
      setShowError(true);
      return;
    }
    setBusy(true);
    setError(null);
    const body: PublicDecisionInput = {
      decision,
      ...(decision === 'APPROVED' ? { accept: true, name: name.trim() || null } : { reason: reason.trim() || null }),
      ...(via && ['s', 'w', 'e', 'p', 'c'].includes(via) ? { via: via as PublicDecisionInput['via'] } : {}),
    };
    try {
      const r = await apiFetch(apiPath(PUBLIC_PATHS.decision, { token, revisionId: q.revisionId }), PublicDecisionResponse, {
        method: 'POST',
        json: body,
      });
      setThanks(r);
      setMode('idle');
      quoteRef.current?.scrollIntoView({ block: 'start' });
    } catch (e) {
      const code = errorCode(e);
      if (code === 'QUOTE_REVISION_SUPERSEDED' || code === 'QUOTE_NOT_PENDING') await onReload('This quote was updated – see the latest below.');
      else if (code === 'RATE_LIMITED') setError('Too many tries. Please wait a minute and try again.');
      else setError("Couldn't send your answer. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = thanks?.decision === 'APPROVED' ? 'Approved – repair starting' : p.ticket.status.name;
  return (
    <Layout height="auto" contentWidth={592}>
      <VStack gap={5} padding={4}>
        <ShopHeader p={p} />
        <VStack gap={1}>
          {p.greetingName ? <Text color="secondary">{`Hi ${p.greetingName},`}</Text> : null}
          <Heading level={1}>{`Your ${p.ticket.deviceLabel} repair`}</Heading>
          <Text type="supporting" color="secondary">{`Ticket ${nbTicket(p.ticket.numberLabel)}`}</Text>
        </VStack>
        {notice ? <Banner status="info" title={notice} /> : null}

        <Card padding={4}>
          <VStack gap={4} as="section" aria-labelledby="status-heading">
            <VStack gap={2}>
              <Heading level={2} id="status-heading">
                Status
              </Heading>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Badge
                  variant={tone}
                  icon={<Icon icon={tone === 'success' ? CheckCircleIcon : tone === 'warning' ? ClockIcon : WrenchScrewdriverIcon} />}
                  label={statusLabel}
                />
                <Text type="supporting" color="secondary">
                  {`since ${fmtDate(p.ticket.status.changedAt, p, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`}
                </Text>
              </HStack>
              <Text aria-live="polite">
                {thanks
                  ? thanks.decision === 'APPROVED'
                    ? 'Thanks for approving. We’ll start the repair shortly.'
                    : 'You declined the quote. We’ll be in touch about what happens next.'
                  : statusSentence(p)}
              </Text>
            </VStack>
            <Stepper
              activeStep={p.ticket.status.progressIndex}
              label="Repair progress"
              density="compact"
              horizontalOptions={{ minimumStepWidth: 112, collapsedVariant: 'withLabel' }}
            >
              {PROGRESS_LABELS.map((label, i) => (
                <Step key={label} step={i} label={i === 3 && p.ticket.status.step === 'CANCELLED' ? stepLabel('CANCELLED') : label} />
              ))}
            </Stepper>
            {p.ticket.due ? (
              <HStack gap={2} vAlign="center">
                <Icon icon={ClockIcon} color="secondary" size="sm" />
                <Text>{`Ready by ${fmtDate(p.ticket.due.dueAt, p, { weekday: 'short', day: 'numeric', month: 'short', ...(p.ticket.due.dueHasTime ? { hour: 'numeric', minute: '2-digit' } : {}) })}`}</Text>
              </HStack>
            ) : null}
            {p.ticket.closed ? (
              <Text color="secondary">
                {`${p.ticket.closed.step === 'COLLECTED' ? 'Collected' : 'Cancelled'} on ${fmtDate(p.ticket.closed.at, p, { day: 'numeric', month: 'short', year: 'numeric' })}`}
              </Text>
            ) : null}
          </VStack>
        </Card>

        {q ? (
          <Card padding={4}>
            <VStack gap={4} as="section" aria-labelledby="quote-heading" ref={quoteRef} id="quote">
              <HStack gap={2} hAlign="between" vAlign="center" wrap="wrap">
                <Heading level={2} id="quote-heading">
                  Your quote
                </Heading>
                <Text type="supporting" color="secondary">
                  {state === 'PENDING' ? `Valid until ${fmtDate(q.expiresAt, p, { day: 'numeric', month: 'short', year: 'numeric' })}` : `Quote ${q.label}`}
                </Text>
              </HStack>
              {thanks ? (
                <Banner
                  status="success"
                  title={thanks.message || `Thanks – ${p.shop.name} has been told.`}
                  description={thanks.decision === 'APPROVED' ? 'We’ll start the repair and let you know when it’s ready.' : 'They’ll contact you about what happens next.'}
                />
              ) : q.state === 'PENDING' && q.linkedRevisionSuperseded ? (
                <Banner status="info" title={`${p.shop.name} updated your quote`} description={`This is quote ${q.label.replace(/^Q/, '')}, the latest. The earlier one can no longer be approved.`} />
              ) : q.state === 'EXPIRED' ? (
                <Banner
                  status="warning"
                  title={`This quote expired on ${fmtDate(q.expiresAt, p, { day: 'numeric', month: 'short', year: 'numeric' })}.`}
                  description={`Contact ${p.shop.name} for an updated price.`}
                />
              ) : q.decision ? (
                <Banner
                  status={q.decision.decision === 'APPROVED' ? 'success' : 'info'}
                  title={`You ${q.decision.decision === 'APPROVED' ? 'approved' : 'declined'} this quote on ${fmtDate(q.decision.decidedAt, p, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}.`}
                />
              ) : null}
              <List density="compact" hasDividers aria-label="Quote items">
                {q.lines.map((l, i) => (
                  <ListItem
                    key={i}
                    label={<Text>{l.quantity > 1 ? `${l.description} × ${l.quantity}` : l.description}</Text>}
                    description={
                      l.warrantyDays || l.discountMinor || l.chargeMode === 'INCLUDED' ? (
                        <Text type="supporting" color="secondary">
                          {[
                            l.chargeMode === 'INCLUDED' ? 'Included' : null,
                            l.discountMinor ? `Includes ${money(l.discountMinor)} off` : null,
                            l.warrantyDays ? `${l.warrantyDays}-day warranty` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      ) : undefined
                    }
                    endContent={
                      <Text hasTabularNumbers>{l.chargeMode === 'INCLUDED' && l.totalMinor === 0 ? '—' : l.totalMinor === 0 ? 'Free' : money(l.totalMinor)}</Text>
                    }
                  />
                ))}
              </List>
              <TotalsBlock totals={q.totals} money={money} locale={p.shop.locale} variant="customer" width="100%" />
              {q.terms ? (
                <Collapsible defaultIsOpen={false} trigger={<Text weight="medium">{`Repair terms (version ${q.terms.number})`}</Text>}>
                  <VStack gap={2}>
                    {q.terms.body.split('\n').map((line, i) => (
                      <Text key={i} type="supporting" color="secondary">
                        {line}
                      </Text>
                    ))}
                  </VStack>
                </Collapsible>
              ) : null}
              {error ? <Banner status="error" title={error} /> : null}
              {state === 'PENDING' && !thanks ? (
                mode === 'approve' ? (
                  <form
                    noValidate
                    aria-label="Approve quote"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submit('APPROVED');
                    }}
                  >
                    <VStack gap={4}>
                      <CheckboxInput
                        label={`I approve this repair for ${money(q.totals.totalMinor)} and accept the repair terms`}
                        value={accepted}
                        onChange={(val) => {
                          setAccepted(val);
                          setShowError(false);
                        }}
                        status={showError ? { type: 'error', message: 'Tick the box to approve' } : undefined}
                      />
                      <TextInput label="Your name" isOptional value={name} onChange={setName} />
                      <Button label="Confirm approval" variant="primary" type="submit" isLoading={busy} width="100%" size="lg" />
                      <Button label="Back" variant="ghost" onClick={() => setMode('idle')} width="100%" size="lg" />
                    </VStack>
                  </form>
                ) : mode === 'decline' ? (
                  <form
                    noValidate
                    aria-label="Decline quote"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submit('DECLINED');
                    }}
                  >
                    <VStack gap={4}>
                      <TextArea
                        label="Why are you declining?"
                        isOptional
                        description={`Optional. ${p.shop.name} will see this.`}
                        value={reason}
                        onChange={setReason}
                        maxLength={500}
                      />
                      <Button label="Decline quote" variant="destructive" type="submit" isLoading={busy} width="100%" size="lg" />
                      <Button label="Back" variant="ghost" onClick={() => setMode('idle')} width="100%" size="lg" />
                    </VStack>
                  </form>
                ) : (
                  <VStack gap={2}>
                    <NoScriptDecision token={token} revisionId={q.revisionId} total={money(q.totals.totalMinor)} via={via} />
                    <VStack gap={2} className={JS_ONLY}>
                      <Button label="Approve quote" variant="primary" size="lg" width="100%" onClick={() => setMode('approve')} />
                      <Button label="Decline" variant="secondary" size="lg" width="100%" onClick={() => setMode('decline')} />
                    </VStack>
                    <Text type="supporting" color="secondary">
                      Not sure? Call us before you decide. Nothing is charged until you collect your device.
                    </Text>
                  </VStack>
                )
              ) : null}
            </VStack>
          </Card>
        ) : p.estimate ? (
          <Card padding={4}>
            <VStack gap={2} as="section" aria-labelledby="estimate-heading">
              <Heading level={2} id="estimate-heading">
                Estimate
              </Heading>
              <Text>{`Estimate (approximate): ${money(p.estimate.amountMinor)}`}</Text>
              <Text type="supporting" color="secondary">
                We&apos;ll send an itemised quote to approve.
              </Text>
            </VStack>
          </Card>
        ) : null}

        {p.notes.length ? (
          <VStack gap={3} as="section" aria-labelledby="updates-heading">
            <Heading level={2} id="updates-heading">
              {`Updates from ${p.shop.name}`}
            </Heading>
            <List density="compact" hasDividers aria-label="Updates">
              {p.notes.map((n, i) => (
                <ListItem
                  key={i}
                  label={<Text wordBreak="break-word">{n.body}</Text>}
                  description={
                    <Text type="supporting" color="secondary">
                      {fmtDate(n.createdAt, p, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
                    </Text>
                  }
                />
              ))}
            </List>
          </VStack>
        ) : null}

        {p.photos.length ? (
          <VStack gap={3} as="section" aria-labelledby="photos-heading">
            <Heading level={2} id="photos-heading">
              Photos
            </Heading>
            <PhotoGrid
              isPublic
              canEdit={false}
              photos={p.photos.map((ph, i) => ({
                id: ph.id,
                thumbUrl: ph.thumb.url,
                fullUrl: ph.full.url,
                alt: `Photo ${i + 1} of your device`,
                caption: ph.caption,
                uploadedBy: '',
                uploadedAtText: '',
                visibility: 'CUSTOMER',
                containsPersonalData: false,
                deletion: 'none',
              }))}
            />
          </VStack>
        ) : null}

        <ContactCard p={p} />
        <Text type="supporting" color="secondary">
          This page is private to you. Don’t share the link.
        </Text>
      </VStack>
    </Layout>
  );
}
