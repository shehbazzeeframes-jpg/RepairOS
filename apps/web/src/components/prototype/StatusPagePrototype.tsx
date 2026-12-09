'use client';

/*
 * Sprint 3 design prototype: the public repair status page /s/[token] (spec sprint3 §12).
 * No app shell, mobile-first, plain language. Mock data; Approve/Decline only change local state.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Layout } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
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
import { useRef, useState, type CSSProperties } from 'react';
import { PhotoGrid } from '@/components/ui/PhotoGrid';
import { formatMoney } from '@/lib/format';
import { PROGRESS_STEPS, type PublicPageData } from './status-page-model';

/** Ticket numbers never break at their hyphen ("FIX-\n2207"): use a non-breaking hyphen. */
const nb = (n: string) => n.replace(/-/g, '\u2011');

const logoStyle: CSSProperties = {
  width: 'var(--spacing-10)',
  height: 'var(--spacing-10)',
  borderRadius: 'var(--radius-container)',
  objectFit: 'contain',
};

function ShopHeader({ d }: { d: PublicPageData }) {
  return (
    <HStack gap={3} vAlign="center">
      {d.shop.hasLogo ? (
        // Shop logo from storage (signed URL in production, re-encoded PNG ≤ 1024 px).
        // eslint-disable-next-line @next/next/no-img-element
        <img src={`/prototype/logo-${d.market.toLowerCase()}.png`} alt="" style={logoStyle} />
      ) : null}
      <VStack gap={0}>
        <Text weight="semibold" type="large">
          {d.shop.name}
        </Text>
        <Text type="supporting" color="secondary">
          Repair status
        </Text>
      </VStack>
    </HStack>
  );
}

function ContactCard({ d }: { d: PublicPageData }) {
  return (
    <Card padding={4} variant="muted">
      <VStack gap={3} as="section" aria-labelledby="contact-heading">
        <Heading level={2} id="contact-heading">
          Questions?
        </Heading>
        <Text>{`Call ${d.shop.name}${d.shop.whatsappE164 ? ' or message us on WhatsApp' : ''}. Have your ticket number ready: ${nb(d.ticketNumber)}.`}</Text>
        <VStack gap={2}>
          <Button
            label={`Call ${d.shop.phoneDisplay}`}
            href={`tel:${d.shop.phoneE164}`}
            icon={<Icon icon={PhoneIcon} />}
            width="100%"
          />
          {d.shop.whatsappE164 ? (
            <Button
              label="WhatsApp us"
              href={`https://wa.me/${d.shop.whatsappE164.slice(1)}?text=${encodeURIComponent(`About my repair ${d.ticketNumber}`)}`}
              target="_blank"
              rel="noopener noreferrer"
              icon={<Icon icon={ChatBubbleLeftRightIcon} />}
              width="100%"
            />
          ) : null}
        </VStack>
        <HStack gap={2} vAlign="start">
          <Icon icon={MapPinIcon} color="secondary" size="sm" />
          <VStack gap={0.5}>
            <Text type="supporting">{d.shop.address}</Text>
            <Text type="supporting" color="secondary">
              {d.shop.hoursToday}
            </Text>
          </VStack>
        </HStack>
      </VStack>
    </Card>
  );
}

/** Invalid, revoked, expired (same page and timing for all, SEC1.2) and rate-limited states. */
function DeadEnd({ d }: { d: PublicPageData }) {
  const copy =
    d.state === 'rate-limited'
      ? { title: 'Too many requests', description: 'Please wait a minute, then refresh this page.' }
      : d.state === 'link-expired'
        ? {
            title: 'This link has expired',
            description: `Contact ${d.shop.name} for an update on your repair.`,
          }
        : { title: 'This link is no longer valid', description: 'Ask the shop for a new link.' };
  return (
    <VStack gap={6}>
      {d.state === 'invalid' ? null : <ShopHeader d={d} />}
      <EmptyState
        headingLevel={1}
        icon={
          <Icon
            icon={d.state === 'rate-limited' ? ClockIcon : LinkSlashIcon}
            size="lg"
            color="secondary"
          />
        }
        {...copy}
      />
      {d.state === 'link-expired' ? <ContactCard d={d} /> : null}
    </VStack>
  );
}

export function StatusPagePrototype({ data }: { data: PublicPageData }) {
  const d = data;
  const money = (minor: number) =>
    formatMoney(minor, { currency: d.shop.currency, locale: d.shop.locale });
  const [quoteState, setQuoteState] = useState(d.quote?.state ?? 'PENDING');
  const [mode, setMode] = useState<'idle' | 'approve' | 'decline'>('idle');
  const [accepted, setAccepted] = useState(false);
  const [name, setName] = useState(d.firstName);
  const [reason, setReason] = useState('');
  const [showError, setShowError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [thanks, setThanks] = useState<null | 'APPROVED' | 'DECLINED'>(null);
  const quoteRef = useRef<HTMLElement>(null);

  if (d.state === 'invalid' || d.state === 'link-expired' || d.state === 'rate-limited') {
    return (
      <Layout height="auto" contentWidth={592}>
        <VStack padding={4}>
          <DeadEnd d={d} />
        </VStack>
      </Layout>
    );
  }

  const q = d.quote;
  const statusTone =
    thanks === 'APPROVED' ? 'info' : thanks === 'DECLINED' ? 'neutral' : d.status.tone;
  const statusLabel =
    thanks === 'APPROVED'
      ? 'Approved – repair starting'
      : thanks === 'DECLINED'
        ? 'Quote declined'
        : d.status.label;
  const step = thanks === 'APPROVED' ? 1 : d.status.step;

  const submit = (decision: 'APPROVED' | 'DECLINED') => {
    if (decision === 'APPROVED' && !accepted) {
      setShowError(true);
      return;
    }
    setBusy(true);
    // Prototype: the real page POSTs /api/public/s/:token/quote/:revisionId/decision (idempotent).
    setTimeout(() => {
      setBusy(false);
      setQuoteState(decision);
      setThanks(decision);
      setMode('idle');
      quoteRef.current?.scrollIntoView({ block: 'start' });
    }, 400);
  };

  return (
    <Layout height="auto" contentWidth={592}>
      <VStack gap={5} padding={4}>
        <ShopHeader d={d} />

        <VStack gap={1}>
          <Text color="secondary">{`Hi ${d.firstName},`}</Text>
          <Heading level={1}>{`Your ${d.device} repair`}</Heading>
          <Text type="supporting" color="secondary">{`Ticket ${nb(d.ticketNumber)}`}</Text>
        </VStack>

        <Card padding={4}>
          <VStack gap={4} as="section" aria-labelledby="status-heading">
            <VStack gap={2}>
              <Heading level={2} id="status-heading">
                Status
              </Heading>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Badge
                  variant={statusTone}
                  icon={
                    <Icon
                      icon={
                        statusTone === 'success'
                          ? CheckCircleIcon
                          : statusTone === 'warning'
                            ? ClockIcon
                            : WrenchScrewdriverIcon
                      }
                    />
                  }
                  label={statusLabel}
                />
                <Text type="supporting" color="secondary">
                  {d.status.sinceText}
                </Text>
              </HStack>
              <Text aria-live="polite">
                {thanks === 'APPROVED'
                  ? 'Thanks for approving. We’ll start the repair shortly.'
                  : thanks === 'DECLINED'
                    ? 'You declined the quote. We’ll be in touch about collecting your device.'
                    : d.status.plain}
              </Text>
            </VStack>
            <Stepper
              activeStep={step}
              label="Repair progress"
              density="compact"
              horizontalOptions={{ minimumStepWidth: 112, collapsedVariant: 'withLabel' }}
            >
              {PROGRESS_STEPS.map((label, i) => (
                <Step key={label} step={i} label={label} />
              ))}
            </Stepper>
            {d.dueText ? (
              <HStack gap={2} vAlign="center">
                <Icon icon={ClockIcon} color="secondary" size="sm" />
                <Text>{d.dueText}</Text>
              </HStack>
            ) : null}
            {d.closedText ? <Text color="secondary">{d.closedText}</Text> : null}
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
                  {quoteState === 'PENDING'
                    ? `Valid until ${q.validUntilText}`
                    : `Quote ${q.number}`}
                </Text>
              </HStack>

              {thanks ? (
                <Banner
                  status="success"
                  title={`Thanks – ${d.shop.name} has been told.`}
                  description={
                    thanks === 'APPROVED'
                      ? 'We’ll start the repair and let you know when it’s ready.'
                      : 'They’ll contact you about what happens next.'
                  }
                />
              ) : q.wasSuperseded && quoteState === 'PENDING' ? (
                <Banner
                  status="info"
                  title={`${d.shop.name} updated your quote`}
                  description={`This is quote ${q.number}, the latest. The earlier one can no longer be approved.`}
                />
              ) : quoteState === 'EXPIRED' ? (
                <Banner
                  status="warning"
                  title={q.decidedText ?? 'This quote has expired'}
                  description={`Contact ${d.shop.name} for an updated price.`}
                />
              ) : quoteState !== 'PENDING' && q.decidedText ? (
                <Banner
                  status={quoteState === 'APPROVED' ? 'success' : 'info'}
                  title={q.decidedText}
                />
              ) : null}

              <List density="compact" hasDividers aria-label="Quote items">
                {q.lines.map((l, i) => (
                  <ListItem
                    key={i}
                    label={
                      <Text>
                        {l.quantity > 1 ? `${l.description} × ${l.quantity}` : l.description}
                      </Text>
                    }
                    description={
                      l.warrantyDays || l.discountMinor || l.isIncluded ? (
                        <Text type="supporting" color="secondary">
                          {[
                            l.isIncluded ? 'Included' : null,
                            l.discountMinor ? `Includes ${money(l.discountMinor)} off` : null,
                            l.warrantyDays ? `${l.warrantyDays}-day warranty` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      ) : undefined
                    }
                    endContent={
                      <Text hasTabularNumbers>
                        {l.isIncluded ? '—' : l.totalMinor === 0 ? 'Free' : money(l.totalMinor)}
                      </Text>
                    }
                  />
                ))}
              </List>

              <VStack gap={1.5} as="section" aria-label="Totals">
                {!q.pricesIncludeTax ? (
                  <HStack hAlign="between">
                    <Text>Subtotal</Text>
                    <Text hasTabularNumbers>{money(q.totals.subtotalMinor)}</Text>
                  </HStack>
                ) : null}
                {q.totals.taxLines.map((t) => (
                  <HStack key={t.name} hAlign="between" gap={4}>
                    <Text color={q.pricesIncludeTax ? 'secondary' : undefined}>
                      {q.pricesIncludeTax
                        ? `Includes ${t.name} (${t.rateMilliPct / 1000}%)`
                        : `${t.name} (${t.rateMilliPct / 1000}%)`}
                    </Text>
                    <Text hasTabularNumbers color={q.pricesIncludeTax ? 'secondary' : undefined}>
                      {money(t.amountMinor)}
                    </Text>
                  </HStack>
                ))}
                <Divider />
                <HStack hAlign="between">
                  <Text weight="semibold" type="large">
                    Total
                  </Text>
                  <Text weight="semibold" type="large" hasTabularNumbers>
                    {money(q.totals.totalMinor)}
                  </Text>
                </HStack>
              </VStack>

              <Collapsible
                defaultIsOpen={false}
                trigger={<Text weight="medium">{`Repair terms (version ${q.termsVersion})`}</Text>}
              >
                <VStack gap={2}>
                  {q.terms.split('\n').map((line, i) => (
                    <Text key={i} type="supporting" color="secondary">
                      {line}
                    </Text>
                  ))}
                </VStack>
              </Collapsible>

              {quoteState === 'PENDING' && !thanks ? (
                mode === 'approve' ? (
                  <form
                    noValidate
                    aria-label="Approve quote"
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit('APPROVED');
                    }}
                  >
                    <VStack gap={4}>
                      <CheckboxInput
                        label={`I approve this repair for ${money(q.totals.totalMinor)} and accept the repair terms`}
                        value={accepted}
                        onChange={(v) => {
                          setAccepted(v);
                          setShowError(false);
                        }}
                        status={
                          showError
                            ? { type: 'error', message: 'Tick the box to approve' }
                            : undefined
                        }
                      />
                      <TextInput label="Your name" isOptional value={name} onChange={setName} />
                      <Button
                        label="Confirm approval"
                        variant="primary"
                        type="submit"
                        isLoading={busy}
                        width="100%"
                        size="lg"
                      />
                      <Button
                        label="Back"
                        variant="ghost"
                        onClick={() => setMode('idle')}
                        width="100%"
                      />
                    </VStack>
                  </form>
                ) : mode === 'decline' ? (
                  <form
                    noValidate
                    aria-label="Decline quote"
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit('DECLINED');
                    }}
                  >
                    <VStack gap={4}>
                      <TextArea
                        label="Why are you declining?"
                        isOptional
                        description={`Optional. ${d.shop.name} will see this.`}
                        value={reason}
                        onChange={setReason}
                        maxLength={500}
                      />
                      <Button
                        label="Decline quote"
                        variant="destructive"
                        type="submit"
                        isLoading={busy}
                        width="100%"
                        size="lg"
                      />
                      <Button
                        label="Back"
                        variant="ghost"
                        onClick={() => setMode('idle')}
                        width="100%"
                      />
                    </VStack>
                  </form>
                ) : (
                  <VStack gap={2}>
                    <Button
                      label="Approve quote"
                      variant="primary"
                      size="lg"
                      width="100%"
                      onClick={() => setMode('approve')}
                    />
                    <Button
                      label="Decline"
                      variant="secondary"
                      size="lg"
                      width="100%"
                      onClick={() => setMode('decline')}
                    />
                    <Text type="supporting" color="secondary">
                      Not sure? Call us before you decide. Nothing is charged until you collect your
                      device.
                    </Text>
                  </VStack>
                )
              ) : null}
            </VStack>
          </Card>
        ) : null}

        {d.notes.length ? (
          <VStack gap={3} as="section" aria-labelledby="updates-heading">
            <Heading level={2} id="updates-heading">
              Updates from {d.shop.name}
            </Heading>
            <List density="compact" hasDividers aria-label="Updates">
              {d.notes.map((n, i) => (
                <ListItem
                  key={i}
                  label={<Text>{n.text}</Text>}
                  description={
                    <Text type="supporting" color="secondary">
                      {n.whenText}
                    </Text>
                  }
                />
              ))}
            </List>
          </VStack>
        ) : null}

        {d.photos.length ? (
          <VStack gap={3} as="section" aria-labelledby="photos-heading">
            <Heading level={2} id="photos-heading">
              Photos
            </Heading>
            <PhotoGrid
              isPublic
              canEdit={false}
              photos={d.photos.map((p) => ({
                ...p,
                uploadedBy: '',
                uploadedAtText: '',
                visibility: 'CUSTOMER',
                containsPersonalData: false,
                deletion: 'none',
              }))}
            />
          </VStack>
        ) : null}

        <ContactCard d={d} />
        <Text type="supporting" color="secondary">
          This page is private to you. Don’t share the link.
        </Text>
      </VStack>
    </Layout>
  );
}
