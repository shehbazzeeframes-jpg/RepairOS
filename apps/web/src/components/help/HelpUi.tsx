'use client';

/*
 * In-app help (spec sprint7 §5, §6, §10): the "?" button, Help panel (Drawer), Help menu, What's new, Keyboard
 * shortcuts and Contact support. One provider in the app frame owns every overlay so only one is open at a time and
 * a scan can close the help panel (§0.6, U35).
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Kbd } from '@astryxdesign/core/Kbd';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Markdown } from '@astryxdesign/core/Markdown';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import {
  ArrowLeftIcon,
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  QuestionMarkCircleIcon,
} from '@heroicons/react/24/outline';
import {
  ANNOUNCEMENT_PATHS,
  SUPPORT_TOPICS,
  SUPPORT_TOPIC_LABELS,
  SupportRequestInput,
  type MeResponse,
  type SupportTopic,
} from '@repairos/contracts';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { FormSelector, FormTextArea } from '@/components/form';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { roleLabel } from '@/lib/me';
import { meQueryKey } from '@/lib/me';
import { useBilling, billingBadge } from '@/lib/billing';
import { flagOn } from '@/lib/flags';
import { entriesForRole, helpHref, isUnseen, useChangelog, useHelpArticle, useRouteHelp, type HelpIndexEntry } from '@/lib/help';
import { useOnline } from '@/lib/online';
import { useSession } from '@/lib/shop-context';
import { shortcutAreasFor } from '@/lib/shortcuts';
import { APP_VERSION, describeBrowser, registerSupportOpener, routeTemplate, sendSupportRequest, useLastErrorRequestId, type SupportOpenOptions } from '@/lib/support';
import { COUNTRY_OPTIONS } from '@/lib/markets';
import { HelpArticleBody, HelpfulPrompt, VideoSlot } from './HelpParts';

const SUPPORT_EMAIL = process.env.NEXT_PUBLIC_SUPPORT_EMAIL || '';
const STATUS_URL = process.env.NEXT_PUBLIC_STATUS_PAGE_URL || '';

type Overlay =
  | { kind: 'help'; articles: HelpIndexEntry[] }
  | { kind: 'whatsnew'; entryId?: string }
  | { kind: 'shortcuts' }
  | { kind: 'support'; options: SupportOpenOptions }
  | null;

interface HelpUi {
  openHelp: (articles: HelpIndexEntry[]) => void;
  openWhatsNew: (entryId?: string) => void;
  openShortcuts: () => void;
  openSupport: (o?: SupportOpenOptions) => void;
  /** A scan arrived: close the help panel / What's new (they're never a text target for scanner bursts). */
  closeForScan: () => void;
  /** Only a help drawer is open (scan-anywhere may run, U35). */
  isHelpDrawerOpen: boolean;
}

const HelpUiContext = createContext<HelpUi | null>(null);

export function useHelpUi(): HelpUi | null {
  return useContext(HelpUiContext);
}

/** Marker inside the help drawers so the scanner can tell them from other dialogs. */
export const HELP_OVERLAY_ATTR = 'data-help-overlay';

export function HelpUiProvider({ children }: { children: ReactNode }) {
  const [overlay, setOverlay] = useState<Overlay>(null);
  const close = useCallback(() => setOverlay(null), []);
  const openSupport = useCallback((options: SupportOpenOptions = {}) => setOverlay({ kind: 'support', options }), []);

  useEffect(() => {
    registerSupportOpener(openSupport);
    return () => registerSupportOpener(null);
  }, [openSupport]);

  // `?` (shift+/) opens the shortcuts list; ignored while typing (the useHotkeys "not typing" rule).
  useHotkeys([{ keys: '?', onPress: () => setOverlay((o) => (o ? o : { kind: 'shortcuts' })) }]);

  const value = useMemo<HelpUi>(
    () => ({
      openHelp: (articles) => setOverlay({ kind: 'help', articles }),
      openWhatsNew: (entryId) => setOverlay({ kind: 'whatsnew', entryId }),
      openShortcuts: () => setOverlay({ kind: 'shortcuts' }),
      openSupport,
      closeForScan: () => setOverlay((o) => (o && (o.kind === 'help' || o.kind === 'whatsnew') ? null : o)),
      isHelpDrawerOpen: overlay?.kind === 'help' || overlay?.kind === 'whatsnew',
    }),
    [openSupport, overlay?.kind],
  );

  return (
    <HelpUiContext.Provider value={value}>
      {children}
      <Suspense fallback={null}>
        <SupportQueryOpener onOpen={openSupport} />
      </Suspense>
      {overlay?.kind === 'help' ? (
        <HelpPanel key={overlay.articles.map((a) => a.slug).join(',')} articles={overlay.articles} onClose={close} onContactSupport={() => openSupport({ topic: 'QUESTION' })} />
      ) : null}
      {overlay?.kind === 'whatsnew' ? <WhatsNewPanel entryId={overlay.entryId} onClose={close} /> : null}
      {overlay?.kind === 'shortcuts' ? <ShortcutsDialog onClose={close} /> : null}
      {overlay?.kind === 'support' ? <ContactSupportDialog options={overlay.options} onClose={close} /> : null}
    </HelpUiContext.Provider>
  );
}

/** U13: `/?support=1` (the static help pages' "Contact support") opens the dialog once, then cleans the URL. */
function SupportQueryOpener({ onOpen }: { onOpen: (o: SupportOpenOptions) => void }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    if (params.get('support') === '1') {
      onOpen({});
      router.replace(pathname, { scroll: false });
    }
  }, [params, onOpen, router, pathname]);
  return null;
}

/** A dialog, menu or the palette other than the help drawers is showing (scan-anywhere stays off then). */
export function isNonHelpModalOpen(): boolean {
  const nodes = document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]');
  for (const el of nodes) {
    if (el instanceof HTMLDialogElement && !el.open) continue;
    if (el.querySelector(`[${HELP_OVERLAY_ATTR}]`) || el.closest(`[${HELP_OVERLAY_ATTR}]`)) continue;
    const visible = typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0;
    if (visible) return true;
  }
  return false;
}

// ---------- "?" button (§5.1) ----------

export function PageHelpButton() {
  const pathname = usePathname();
  const articles = useRouteHelp(pathname);
  const ui = useHelpUi();
  if (!articles.length || !ui) return null;
  const tooltip = articles.length === 1 ? `Help: ${articles[0]!.title}` : 'Help for this page';
  return (
    <IconButton
      label="Help for this page"
      tooltip={tooltip}
      variant="ghost"
      icon={<Icon icon={QuestionMarkCircleIcon} />}
      onClick={() => ui.openHelp(articles)}
    />
  );
}

// ---------- Help panel (§5.2) ----------

function HelpPanel({ articles, onClose, onContactSupport }: { articles: HelpIndexEntry[]; onClose: () => void; onContactSupport: () => void }) {
  const { me, shop } = useSession();
  const isOpen = true;
  const chooser = articles.length > 1;
  // History of up to 5 slugs (Related opens inside the panel, Back returns).
  const [stack, setStack] = useState<string[]>(() => (articles.length === 1 ? [articles[0]!.slug] : []));
  const slug = stack[stack.length - 1] ?? null;
  const article = useHelpArticle(slug);
  const showSkeleton = article.isPending && !!slug;
  const back = stack.length > 1 || (chooser && stack.length === 1);
  const title = slug ? (article.data?.title ?? articles?.find((a) => a.slug === slug)?.title ?? 'Help') : 'Help for this page';
  const videos = flagOn(me, 'help.videos');

  return (
    <Drawer isOpen={isOpen} onOpenChange={(o) => !o && onClose()} label={`Help: ${title}`} side="end" width={480} purpose="info" padding={0}>
      <Layout
        height="fill"
        padding={4}
        header={
          <DrawerHeader
            title={title}
            onOpenChange={(o) => !o && onClose()}
            startContent={back ? <Button label="Back" variant="ghost" size="sm" icon={<Icon icon={ArrowLeftIcon} size="sm" />} onClick={() => setStack((s) => s.slice(0, -1))} /> : undefined}
            endContent={
              slug ? (
                <IconButton
                  label="Open in new tab"
                  variant="ghost"
                  size="sm"
                  icon={<Icon icon={ArrowTopRightOnSquareIcon} size="sm" />}
                  href={helpHref(slug, shop.country)}
                  target="_blank"
                />
              ) : undefined
            }
          />
        }
        content={
          <LayoutContent>
            <VStack gap={4} {...{ [HELP_OVERLAY_ATTR]: '' }}>
              {!slug && articles ? (
                <List hasDividers aria-label="Articles for this page">
                  {articles.map((a) => (
                    <ListItem key={a.slug} label={a.title} description={a.summary} onClick={() => setStack([a.slug])} />
                  ))}
                </List>
              ) : showSkeleton ? (
                <VStack gap={2} aria-busy="true" aria-label="Loading the article">
                  <Skeleton height={28} index={0} />
                  {Array.from({ length: 6 }, (_, i) => (
                    <Skeleton key={i} height={16} index={i + 1} />
                  ))}
                </VStack>
              ) : article.isError ? (
                <EmptyState
                  isCompact
                  headingLevel={2}
                  title="Couldn't load this article"
                  actions={
                    <HStack gap={2} hAlign="center">
                      {slug ? <Button label="Open in new tab" variant="secondary" href={helpHref(slug, shop.country)} target="_blank" /> : null}
                      <Button label="Try again" variant="ghost" onClick={() => void article.refetch()} />
                    </HStack>
                  }
                />
              ) : article.data ? (
                <>
                  <Text color="secondary">{article.data.summary}</Text>
                  {article.data.video ? <VideoSlot video={article.data.video} isEnabled={videos} /> : null}
                  <HelpArticleBody body={article.data.body} market={shop.country} />
                  <HelpfulPrompt slug={article.data.slug} />
                  {article.data.related.length ? (
                    <VStack gap={2}>
                      <Heading level={3}>Related</Heading>
                      <List aria-label="Related articles">
                        {article.data.related.map((r) => (
                          <ListItem key={r.slug} label={r.title} onClick={() => setStack((s) => [...s, r.slug].slice(-5))} />
                        ))}
                      </List>
                    </VStack>
                  ) : null}
                </>
              ) : null}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={3} hAlign="between" vAlign="center">
              <Text type="supporting" color="secondary">
                Still stuck?
              </Text>
              <Button
                label="Contact support"
                variant="secondary"
                onClick={() => {
                  // The panel closes first, so only one overlay is open (§5.2).
                  onClose();
                  onContactSupport();
                }}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Drawer>
  );
}

// ---------- Help menu (§5.3) ----------

export function useUnseenCount(): number {
  const { me } = useSession();
  const changelog = useChangelog();
  if (!changelog.data) return 0;
  return entriesForRole(changelog.data.entries, me.role).filter((e) => isUnseen(e, me.user.lastSeenChangelogAt)).length;
}

export function HelpMenu() {
  const { me, shop } = useSession();
  const pathname = usePathname();
  const articles = useRouteHelp(pathname);
  const ui = useHelpUi();
  const unseen = useUnseenCount();
  if (!ui) return null;
  return (
    <DropdownMenu
      alignment="end"
      menuWidth={260}
      hasChevron={false}
      button={{
        label: unseen ? 'Help, new updates' : 'Help',
        variant: 'ghost',
        isIconOnly: true,
        icon: (
          <HStack gap={0.5} vAlign="start">
            <Icon icon={QuestionMarkCircleIcon} />
            {unseen ? <StatusDot variant="accent" label="New updates" /> : null}
          </HStack>
        ),
      }}
    >
      {articles.length ? <DropdownMenuItem label="Help for this page" icon={QuestionMarkCircleIcon} onClick={() => ui.openHelp(articles)} /> : null}
      <DropdownMenuItem label="Help center" icon={ArrowTopRightOnSquareIcon} href={`/help?market=${shop.country}`} target="_blank" />
      <DropdownMenuItem label="What's new" description={unseen ? `${unseen} new` : undefined} onClick={() => ui.openWhatsNew()} />
      <DropdownMenuItem label="Keyboard shortcuts" endContent={<Kbd keys="?" />} onClick={() => ui.openShortcuts()} />
      <DropdownMenuDivider />
      <DropdownMenuItem label="Contact support" onClick={() => ui.openSupport({})} />
      {STATUS_URL ? <DropdownMenuItem label="Status page" icon={ArrowTopRightOnSquareIcon} href={STATUS_URL} target="_blank" description={me ? undefined : undefined} /> : null}
    </DropdownMenu>
  );
}

// ---------- What's new (§5.4) ----------

const PAGE = 20;

function WhatsNewPanel({ entryId, onClose }: { entryId?: string; onClose: () => void }) {
  const isOpen = true;
  const { me, shop } = useSession();
  const qc = useQueryClient();
  const changelog = useChangelog();
  const [showAll, setShowAll] = useState(false);
  // The "New" badges stay until the panel closes (the user sees what was new), though the dot clears at once.
  const [lastSeen] = useState(() => me.user.lastSeenChangelogAt);
  const seen = useMutation({
    mutationFn: () => apiFetch(ANNOUNCEMENT_PATHS.changelogSeen, z.unknown(), { method: 'POST' }),
    onMutate: () => {
      const prev = qc.getQueryData<MeResponse | null>(meQueryKey);
      if (prev) qc.setQueryData<MeResponse>(meQueryKey, { ...prev, user: { ...prev.user, lastSeenChangelogAt: new Date().toISOString() } });
    },
  });
  const { mutate: markSeen } = seen;
  // Once per opening (the panel mounts on open).
  useEffect(() => markSeen(), [markSeen]);
  useEffect(() => {
    if (isOpen && entryId) window.setTimeout(() => document.getElementById(`whatsnew-${entryId}`)?.scrollIntoView({ block: 'start' }), 50);
  }, [isOpen, entryId]);

  const entries = changelog.data ? entriesForRole(changelog.data.entries, me.role) : [];
  const shown = showAll ? entries : entries.slice(0, PAGE);

  return (
    <Drawer isOpen={isOpen} onOpenChange={(o) => !o && onClose()} label="What's new" side="end" width={480} padding={0}>
      <Layout
        height="fill"
        padding={4}
        header={<DrawerHeader title="What's new" onOpenChange={(o) => !o && onClose()} />}
        content={
          <LayoutContent>
            <VStack gap={4} {...{ [HELP_OVERLAY_ATTR]: '' }}>
              {changelog.isPending ? (
                <VStack gap={2} aria-busy="true" aria-label="Loading updates">
                  {Array.from({ length: 4 }, (_, i) => (
                    <Skeleton key={i} height={48} index={i} />
                  ))}
                </VStack>
              ) : changelog.isError ? (
                <EmptyState isCompact headingLevel={2} title="Couldn't load updates" actions={<Button label="Try again" variant="secondary" onClick={() => void changelog.refetch()} />} />
              ) : entries.length === 0 ? (
                <EmptyState isCompact headingLevel={2} title="No updates yet" description="Changes to RepairOS show here." />
              ) : (
                <>
                  <List hasDividers aria-label="Updates">
                    {shown.map((e) => (
                      <ListItem
                        key={e.id}
                        label={
                          <VStack gap={1} id={`whatsnew-${e.id}`}>
                            <HStack gap={2} vAlign="center">
                              <Timestamp value={`${e.date}T12:00:00Z`} format="date" timezoneID={shop.timezone} type="supporting" />
                              {isUnseen(e, lastSeen) ? <Badge variant="info" label="New" /> : null}
                            </HStack>
                            <Heading level={3}>{e.title}</Heading>
                          </VStack>
                        }
                        description={
                          <VStack gap={2}>
                            <Markdown density="compact" headingLevelStart={4} contentWidth="100%">
                              {e.body || e.summary}
                            </Markdown>
                            {e.help ? (
                              <Link href={helpHref(e.help, shop.country)} target="_blank">
                                Read the help article
                              </Link>
                            ) : null}
                          </VStack>
                        }
                      />
                    ))}
                  </List>
                  {!showAll && entries.length > PAGE ? <Button label="Show older updates" variant="ghost" onClick={() => setShowAll(true)} /> : null}
                </>
              )}
            </VStack>
          </LayoutContent>
        }
      />
    </Drawer>
  );
}

// ---------- Keyboard shortcuts (§5.5) ----------

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const { me } = useSession();
  const areas = shortcutAreasFor(me.permissions);
  const columns: TableColumn<{ id: string; keys: string; action: string }>[] = [
    { key: 'keys', header: 'Key', width: pixel(140), renderCell: (r) => <Kbd keys={r.keys} /> },
    { key: 'action', header: 'Does', width: proportional(1), renderCell: (r) => <Text>{r.action}</Text> },
  ];
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="info" width={560}>
      <DialogHeader title="Keyboard shortcuts" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={5} padding={6}>
        {areas.map((a) => (
          <Section key={a.title}>
            <VStack gap={2}>
              <Heading level={2}>{a.title}</Heading>
              <Table aria-label={`${a.title} shortcuts`} data={a.rows.map((r, i) => ({ id: `${a.title}-${i}`, ...r }))} idKey="id" columns={columns} density="compact" />
            </VStack>
          </Section>
        ))}
      </VStack>
    </Dialog>
  );
}

// ---------- Contact support (§6) ----------

const SupportForm = SupportRequestInput.pick({ topic: true, message: true });
type SupportForm = z.infer<typeof SupportForm>;

const PLACEHOLDERS: Partial<Record<SupportTopic, string>> = {
  BROKEN: 'What did you do, and what happened?',
  IDEA: 'What would help your shop?',
};

function ContactSupportDialog({ options, onClose }: { options: SupportOpenOptions; onClose: () => void }) {
  const { me, shop } = useSession();
  const billing = useBilling();
  const online = useOnline();
  const pathname = usePathname();
  const lastError = useLastErrorRequestId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [rateLimit, setRateLimit] = useState<string | null>(null);
  const { control, handleSubmit } = useForm<SupportForm>({
    resolver: zodResolver(SupportForm),
    defaultValues: { topic: options.topic ?? 'QUESTION', message: options.message ?? '' },
  });
  const topic = useWatch({ control, name: 'topic' });
  const message = useWatch({ control, name: 'message' }) ?? '';
  const send = useMutation({
    mutationFn: (v: SupportForm) =>
      sendSupportRequest({
        ...v,
        context: { path: routeTemplate(pathname), appVersion: APP_VERSION, browser: describeBrowser(navigator.userAgent), lastErrorRequestId: lastError },
      }),
    onError: (e) => {
      if (isApiRequestError(e) && e.status === 429) {
        const at = new Date(Date.now() + (e.retryAfterSeconds ?? 3600) * 1000);
        setRateLimit(at.toLocaleTimeString(shop.locale, { hour: '2-digit', minute: '2-digit', timeZone: shop.timezone }));
      }
    },
  });
  useEffect(() => {
    if (send.isSuccess) headingRef.current?.focus();
  }, [send.isSuccess]);

  const requestClose = () => {
    if (!send.isSuccess && message.trim().length > 0) setConfirmDiscard(true);
    else onClose();
  };
  const badge = billing ? billingBadge(billing, shop.locale) : null;
  const near = message.length > 4900;

  return (
    <>
      <Dialog isOpen onOpenChange={(o) => !o && requestClose()} purpose="form" width={560}>
        <DialogHeader title="Contact support" onOpenChange={(o) => !o && requestClose()} />
        {send.isSuccess ? (
          <VStack gap={4} padding={6}>
            <VStack gap={3} hAlign="center" aria-live="polite">
              <Icon icon={CheckCircleIcon} size="lg" color="success" />
              <Heading level={2} ref={headingRef} tabIndex={-1} justify="center">
                Thanks. We&apos;ll reply by email.
              </Heading>
              <Text color="secondary">We&apos;ve emailed you a copy.</Text>
              <Button label="Close" variant="primary" onClick={onClose} />
            </VStack>
          </VStack>
        ) : (
          <form
            noValidate
            aria-label="Contact support"
            onSubmit={handleSubmit((v) => send.mutate(v))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSubmit((v) => send.mutate(v))();
              }
            }}
          >
            <VStack gap={4} padding={6}>
              {rateLimit ? (
                <Banner status="warning" title="You've sent 5 messages this hour" description={`Try again after ${rateLimit}${SUPPORT_EMAIL ? `, or email ${SUPPORT_EMAIL}` : ''}.`} />
              ) : send.isError ? (
                <Banner status="error" title="Your message wasn't sent" description={SUPPORT_EMAIL ? `Try again, or email ${SUPPORT_EMAIL}.` : 'Try again.'} />
              ) : null}
              <FormLayout defaultOptionality="required">
                <FormSelector control={control} name="topic" label="Topic" options={SUPPORT_TOPICS.map((t) => ({ value: t, label: SUPPORT_TOPIC_LABELS[t] }))} isDisabled={send.isPending} />
                {topic === 'IMPORT_HELP' ? (
                  <Banner
                    status="info"
                    title="Send us your export by email"
                    collapsible={false}
                    description={
                      <VStack gap={2}>
                        <List density="compact" aria-label="What to send">
                          <ListItem label="Your customer list (CSV or Excel)" />
                          <ListItem label="The repairs in your shop now, if you want to bring them across" />
                          <ListItem label="Which system it came from (RepairDesk, RepairShopr, a spreadsheet…)" />
                        </List>
                        <Text>
                          Reply to our email with the files. Don&apos;t paste customer details into this form. We convert the files to the RepairOS template, and you check and import them yourself.
                        </Text>
                      </VStack>
                    }
                  />
                ) : null}
                <FormTextArea control={control} name="message" label="Message" rows={6} placeholder={PLACEHOLDERS[topic]} isReadOnly={send.isPending} />
                <Text type="supporting" color="secondary" aria-live={near ? 'polite' : 'off'}>
                  {`${message.length.toLocaleString(shop.locale)} / 5,000`}
                </Text>
              </FormLayout>
              <Text>
                We&apos;ll reply to <Text weight="semibold">{me.user.email}</Text>.
              </Text>
              <Banner
                status="info"
                title="We'll include some details to help us"
                collapsible={{ defaultIsOpen: false }}
                description={
                  <MetadataList>
                    <MetadataListItem label="Shop">{`${shop.name} (id ${shop.id})`}</MetadataListItem>
                    <MetadataListItem label="Your role">{roleLabel(me.role)}</MetadataListItem>
                    <MetadataListItem label="Country">{COUNTRY_OPTIONS.find((c) => c.value === shop.country)?.label ?? shop.country}</MetadataListItem>
                    <MetadataListItem label="App version">{APP_VERSION}</MetadataListItem>
                    <MetadataListItem label="Page">{routeTemplate(pathname)}</MetadataListItem>
                    <MetadataListItem label="Browser">{typeof navigator === 'undefined' ? '' : describeBrowser(navigator.userAgent)}</MetadataListItem>
                    {badge ? <MetadataListItem label="Billing">{badge.label}</MetadataListItem> : null}
                    <MetadataListItem label="Last error">{lastError ? `Request ID ${lastError}` : 'None'}</MetadataListItem>
                  </MetadataList>
                }
              />
              <Text type="supporting" color="secondary">
                To send screenshots, reply to our email.
              </Text>
              <HStack gap={2} hAlign="end">
                <Button label="Cancel" variant="ghost" onClick={requestClose} />
                <Button
                  label={send.isPending ? 'Sending…' : 'Send'}
                  variant="primary"
                  type="submit"
                  isLoading={send.isPending}
                  isDisabled={!online || !!rateLimit}
                  tooltip={online ? undefined : "You're offline"}
                />
              </HStack>
            </VStack>
          </form>
        )}
      </Dialog>
      <AlertDialog
        isOpen={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard your message?"
        description="What you wrote won't be sent."
        actionLabel="Discard"
        cancelLabel="Keep writing"
        onAction={() => {
          setConfirmDiscard(false);
          onClose();
        }}
      />
    </>
  );
}
