'use client';

/*
 * In-app help (spec sprint7 §5, §6, §10): the "?" button, Help panel (Drawer), Help menu, What's new, Keyboard
 * shortcuts and Contact support. One provider in the app frame owns every overlay so only one is open at a time and
 * a scan can close the help panel (§0.6, U35).
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Kbd } from '@astryxdesign/core/Kbd';
import { Layout, LayoutContent, LayoutFooter } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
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
  QuestionMarkCircleIcon,
} from '@heroicons/react/24/outline';
import { ANNOUNCEMENT_PATHS, type MeResponse } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { apiFetch } from '@/lib/api';
import { meQueryKey } from '@/lib/me';
import { flagOn } from '@/lib/flags';
import { entriesForRole, helpHref, isUnseen, useChangelog, useHelpArticle, useRouteHelp, type HelpIndexEntry } from '@/lib/help';
import { useSession } from '@/lib/shop-context';
import { shortcutAreasFor } from '@/lib/shortcuts';
import { registerSupportOpener, type SupportOpenOptions } from '@/lib/support';
import { ContactSupportDialog } from './ContactSupport';
import { HelpArticleBody } from './HelpArticleBody';
import { HelpfulPrompt } from './HelpParts';
import { MarketFilter, type MarketChoice } from './MarketFilter';
import { VideoSlot } from './VideoSlot';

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
      {overlay?.kind === 'help' ? (
        <HelpPanel key={overlay.articles.map((a) => a.slug).join(',')} articles={overlay.articles} onClose={close} onContactSupport={() => openSupport({ topic: 'QUESTION' })} />
      ) : null}
      {overlay?.kind === 'whatsnew' ? <WhatsNewPanel entryId={overlay.entryId} onClose={close} /> : null}
      {overlay?.kind === 'shortcuts' ? <ShortcutsDialog onClose={close} /> : null}
      <ContactSupportDialog isOpen={overlay?.kind === 'support'} onClose={close} defaultTopic={overlay?.kind === 'support' ? overlay.options.topic : undefined} />
    </HelpUiContext.Provider>
  );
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
  // The panel shows the shop's market (§5.2); "Show all countries" switches to every block.
  const [market, setMarket] = useState<MarketChoice>(shop.country);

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
                  <MarketFilter value={market} fromLink onChange={setMarket} />
                  {article.data.video ? <VideoSlot
                      video={article.data.video}
                      isEnabled={videos}
                      watchHref={`${helpHref(article.data.slug, market, '&play=1')}#video`}
                    /> : null}
                  <HelpArticleBody source={article.data.body} market={market} density="compact" headingLevelStart={3} />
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
                            <HelpArticleBody source={e.body || e.summary} market={shop.country} density="compact" headingLevelStart={4} />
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
