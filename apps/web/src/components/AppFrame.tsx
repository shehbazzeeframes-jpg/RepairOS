'use client';

/*
 * Responsive contract for the signed-in shell (from Astryx docs layout/responsive):
 *   > 1180px   SideNav expanded | content
 *   <= 1180px  SideNav starts collapsed to icons (useMediaQuery); the toggle still expands it
 *   < md       SideNav moves into AppShell's mobile drawer (mobileNav default breakpoint "md")
 * The TopNav keeps shop name, search, clock, "New ticket" and the user menu at every width;
 * below 1180px the search field narrows; below 900px "New ticket" and the clock drop to icon-only.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Badge } from '@astryxdesign/core/Badge';
import { Avatar } from '@astryxdesign/core/Avatar';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import {
  DropdownMenu,
  DropdownMenuDivider,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@astryxdesign/core/DropdownMenu';
import { useHotkeys, useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { NavIcon } from '@astryxdesign/core/NavIcon';
import { SideNav, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { TopNav, TopNavHeading } from '@astryxdesign/core/TopNav';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ArrowRightStartOnRectangleIcon,
  BuildingStorefrontIcon,
  ShieldCheckIcon,
  Cog6ToothIcon,
  CreditCardIcon,
  UserCircleIcon,
  PlusIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/24/outline';
import { GLOBAL_SEARCH_PATH, GlobalSearchResponse } from '@repairos/contracts';
import { apiFetch } from '@/lib/api';
import { useKeyClaimed } from '@/lib/hotkey-claims';
import { resolveScanAnywhere, ticketIdFromPath } from '@/lib/scan';
import { lookupDocument } from '@/lib/sales-api';
import { isScanCaptureActive } from '@/lib/use-scan-capture';
import { lookupProduct } from '@/components/inventory/scan-lookup';
import { defaultIsModalOpen, useBarcodeScanner } from '@/lib/use-barcode-scanner';
import { usePathname, useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { BillingBanner, WriteButton } from './billing/BillingBanner';
import { OfflineBanner } from './OfflineBanner';
import { AnnouncementBanner, EmailVerifyBanner, useActiveAnnouncements, useBillingBannerShown } from './FrameBanners';
import { FrameWatchers } from './FrameWatchers';
import { HelpMenu, HelpUiProvider, isNonHelpModalOpen, useHelpUi } from './help/HelpUi';
import { emailVerified } from '@/lib/account-security';
import { ClockControl } from './ClockControl';
import { READ_ONLY_TOAST, billingBadge, useCanWrite } from '@/lib/billing';
import { shopCreationCopy } from '@/lib/shop-creation';
import { CommandSearch } from './CommandSearch';
import { dismissAccessRemoved, useAccessRemoved } from '@/lib/access-removed';
import { errorMessage } from '@/lib/errors';
import { roleLabel } from '@/lib/me';
import { NAV_GROUPS, activeNavHref } from '@/lib/nav';
import { can, hiddenMainNav, visibleSettingsNav } from '@/lib/permissions';
import { dismissShopChanged, useShopChanged } from '@/lib/shop-changed';
import { useSession } from '@/lib/shop-context';
import { useSignOut, useSwitchShop } from '@/lib/shops';

const NARROW_QUERY = '(max-width: 1180px)';
const COMPACT_QUERY = '(max-width: 900px)';

function UserMenu() {
  const { me, shop } = useSession();
  const router = useRouter();
  const showToast = useToast();
  const signOut = useSignOut();
  const switchShop = useSwitchShop();
  const showSettings = visibleSettingsNav(me.permissions).length > 0;
  const [blocked, setBlocked] = useState(false);
  const creation = me.shopCreation;
  const blockCopy = creation && !creation.allowed ? shopCreationCopy(creation) : null;
  const badge = me.billing ? billingBadge(me.billing, shop.locale) : null;

  return (
    <>
    {blockCopy ? (
      <AlertDialog
        isOpen={blocked}
        onOpenChange={setBlocked}
        title={blockCopy.title}
        description={blockCopy.description}
        actionLabel={blockCopy.actionLabel}
        cancelLabel={blockCopy.blockingShopId ? 'Cancel' : undefined}
        onAction={() => {
          setBlocked(false);
          const target = blockCopy.blockingShopId;
          if (!target) return;
          if (target === shop.id) router.push('/settings/billing');
          else
            switchShop.mutate(target, {
              onSuccess: () => router.push('/settings/billing'),
              onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
            });
        }}
      />
    ) : null}
    <DropdownMenu
      alignment="end"
      menuWidth={280}
      menuMaxHeight={560}
      hasChevron={false}
      button={{
        label: `Account: ${me.user.name}`,
        variant: 'ghost',
        isIconOnly: true,
        icon: <Avatar name={me.user.name} size="sm" tooltip={false} />,
      }}
      header={
        <VStack gap={0.5} padding={3}>
          <Text weight="semibold" maxLines={1}>
            {me.user.name}
          </Text>
          <Text type="supporting" color="secondary" maxLines={1}>
            {roleLabel(me.role)} · {me.user.email}
          </Text>
          {badge ? (
            <HStack gap={2} vAlign="center">
              <Text type="supporting" color="secondary" maxLines={1}>
                {shop.name}
              </Text>
              <Badge variant={badge.variant} label={badge.label} />
            </HStack>
          ) : null}
        </VStack>
      }
    >
      <DropdownMenuItem label="My profile" icon={UserCircleIcon} href="/profile" />
      <DropdownMenuItem
        label="Security"
        icon={ShieldCheckIcon}
        href="/profile/security"
        description={me.user.twoFactorEnabled === false ? '2-step: off' : undefined}
      />
      {showSettings ? (
        <DropdownMenuItem label="Settings" icon={Cog6ToothIcon} href="/settings" />
      ) : null}
      {me.billing?.isOwnerBilling ? (
        <DropdownMenuItem label="Billing" icon={CreditCardIcon} href="/settings/billing" description={badge?.label} />
      ) : null}
      {me.memberships.length > 1 ? (
        <>
          <DropdownMenuDivider />
          <DropdownMenuGroup title="Switch shop">
            <DropdownMenuRadioGroup
              label="Switch shop"
              value={shop.id}
              onChange={(shopId) => {
                if (shopId === shop.id) return;
                switchShop.mutate(shopId, {
                  onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
                });
              }}
            >
              {me.memberships.map((m) => (
                <DropdownMenuRadioItem
                  key={m.shopId}
                  value={m.shopId}
                  label={m.shopName}
                  description={roleLabel(m.role)}
                />
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </>
      ) : null}
      <DropdownMenuDivider />
      <DropdownMenuItem
        label="Create a new shop"
        icon={BuildingStorefrontIcon}
        onClick={() => (blockCopy ? setBlocked(true) : router.push('/onboarding?new=1'))}
      />
      <DropdownMenuItem
        label="Sign out"
        icon={ArrowRightStartOnRectangleIcon}
        onClick={() => void signOut()}
      />
    </DropdownMenu>
    </>
  );
}

/** S5.5: shown when the API moved the user off a shop they lost; stays until dismissed (BUG-03). */
function AccessRemovedBanner() {
  const { me } = useSession();
  const removed = useAccessRemoved(me.activeShop?.id ?? null);
  if (!removed) return null;
  return (
    <Banner
      status="warning"
      title={`You no longer have access to ${removed.shopName}.`}
      description={`You're now working in ${me.activeShop?.name ?? 'another shop'}.`}
      isDismissable
      onDismiss={dismissAccessRemoved}
    />
  );
}

/**
 * A13: another tab switched shop and this one was reloaded under the new shop (the shell remounts,
 * so the banner's state is a module latch, see lib/shop-changed).
 */
function ShopChangedBanner() {
  const { shop } = useSession();
  const changed = useShopChanged(shop.id);
  if (!changed) return null;
  return (
    <Banner
      status="warning"
      title={`You're now working in ${shop.name}. This page was reloaded.`}
      description="You switched shop in another tab. Nothing was saved to the other shop."
      isDismissable
      onDismiss={dismissShopChanged}
    />
  );
}

/** REPAIROS_ENV=staging (reported by GET /api/me): a tester deployment that sends no email or SMS. */
function StagingBanner() {
  const { me } = useSession();
  if (!me.deployment?.staging) return null;
  return (
    <Banner
      status="info"
      title="Staging: emails and SMS are not sent"
      description="This is a test copy of RepairOS. Emails you would receive (such as staff invites) are listed on the Outbox page."
      endContent={<Button label="Open outbox" variant="secondary" size="sm" href="/dev/outbox" />}
    />
  );
}

/** Pages with their own search box: "/" focuses that box instead of the palette (spec §0.3). */
const OWN_SEARCH = ['/tickets', '/tickets/new', '/customers'];

/** Spec sprint7 §0.5 slots 3–4: at most two of Billing / Announcement / Email verify at once (U31). */
function Sprint7Banners() {
  const { me } = useSession();
  const billingShown = useBillingBannerShown();
  const announcements = useActiveAnnouncements();
  const showEmail = !emailVerified(me) && !(billingShown && announcements.length > 0);
  return (
    <>
      {announcements.length ? <AnnouncementBanner entries={announcements} /> : null}
      {showEmail ? <EmailVerifyBanner /> : null}
    </>
  );
}

export function AppFrame({ children }: { children: ReactNode }) {
  return (
    <HelpUiProvider>
      <AppFrameInner>{children}</AppFrameInner>
    </HelpUiProvider>
  );
}

function AppFrameInner({ children }: { children: ReactNode }) {
  const { me, shop } = useSession();
  const helpUi = useHelpUi();
  const pathname = usePathname();
  const selected = activeNavHref(pathname);
  const isNarrow = useMediaQuery(NARROW_QUERY);
  const isCompact = useMediaQuery(COMPACT_QUERY);
  // null = follow the viewport; a boolean = the user's explicit choice via the toggle.
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const isCollapsed = userCollapsed ?? isNarrow;
  const router = useRouter();
  const [searchOpen, setSearchOpen] = useState(false);
  const hidden = hiddenMainNav(me.permissions);
  const canCreate = can(me.permissions, 'tickets.create');
  const showToast = useToast();
  // Scan anywhere (spec sprint3 §8): never looks at keys aimed at a field, off while a dialog or
  // menu is open; single-key shortcuts still arrive (at most 60 ms late).
  const canTickets = can(me.permissions, 'tickets.view');
  const canProducts = can(me.permissions, 'inventory.view');
  const canInvoices = can(me.permissions, 'pos.sell');
  useBarcodeScanner({
    isEnabled: canTickets || canProducts || canInvoices,
    // Spec sprint7 §0.6 / U35: a scan while only the help panel or What's new is open closes it and runs as usual.
    isModalOpen: () => (helpUi?.isHelpDrawerOpen ? isNonHelpModalOpen() : defaultIsModalOpen()),
    onScan: (value) => {
      // Count sheet / receive page capture scans themselves and suspend scan-anywhere (spec sprint4 §10.3).
      if (isScanCaptureActive()) return;
      helpUi?.closeForScan();
      void resolveScanAnywhere(
        value,
        {
          search: (q) => apiFetch(`${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent(q)}&limit=5`, GlobalSearchResponse),
          lookup: lookupProduct,
          document: lookupDocument,
        },
        ticketIdFromPath(pathname),
        { tickets: canTickets, products: canProducts, invoices: canInvoices },
      )
        .then((r) => {
          if (r.kind === 'open') {
            router.push(`/tickets/${encodeURIComponent(r.ticketId)}`);
            showToast({ body: `Opened ${r.label} (scanned)` });
          } else if (r.kind === 'already-open') showToast({ body: `${r.label} is already open` });
          else if (r.kind === 'document') {
            router.push(r.document === 'invoice' ? `/sales/invoices/${encodeURIComponent(r.id)}` : `/sales/credit-notes/${encodeURIComponent(r.id)}`);
            showToast({ body: `Opened ${r.label} (scanned)` });
          }
          else if (r.kind === 'product') {
            router.push(`/inventory/products/${encodeURIComponent(r.productId)}`);
            showToast({ body: r.isArchived ? `${r.name} is archived` : `Opened ${r.name} (scanned)` });
          } else if (r.kind === 'not-found') {
            const canCreate = can(me.permissions, 'inventory.manage');
            showToast({
              body: canProducts ? `Nothing found for ${r.label}` : `No ticket ${r.label}. Search for it here.`,
              type: 'error',
              ...(canCreate
                ? {
                    endContent: (
                      <Button
                        label="Create product"
                        size="sm"
                        variant="secondary"
                        onClick={() => router.push(`/inventory/products?new=1&barcode=${encodeURIComponent(r.label)}`)}
                      />
                    ),
                  }
                : {}),
            });
            setSearchOpen(true);
          } else setSearchOpen(true);
        })
        .catch(() => showToast({ body: `Couldn't look up ${value}. Try again.`, type: 'error' }));
    },
  });
  const nClaimed = useKeyClaimed('n');
  const write = useCanWrite();
  useHotkeys([
    { keys: 'mod+k', allowInInputs: true, onPress: () => setSearchOpen(true) },
    {
      keys: '/',
      onPress: () => setSearchOpen(true),
      isDisabled: OWN_SEARCH.includes(pathname) || searchOpen,
    },
    {
      keys: 'n',
      onPress: () => (write.canWrite ? router.push('/tickets/new') : showToast({ body: write.reason === 'OFFLINE' ? "You're offline" : READ_ONLY_TOAST })),
      // A screen's own N wins (the sale complete screen's New sale, spec sprint5 §0.4).
      isDisabled: !canCreate || pathname === '/tickets/new' || searchOpen || nClaimed,
    },
  ]);

  return (
    <>
    <AppShell
      contentPadding={6}
      topNav={
        <TopNav
          label="Shop"
          heading={
            <TopNavHeading
              heading={shop.name}
              headingHref="/"
              logo={<NavIcon icon={<Icon icon={WrenchScrewdriverIcon} size="sm" />} />}
            />
          }
          centerContent={
            <TextInput
              type="search"
              label="Search"
              isLabelHidden
              placeholder="Search tickets, customers, IMEI…"
              startIcon="search"
              value=""
              onChange={(v) => v && setSearchOpen(true)}
              onClick={() => setSearchOpen(true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSearchOpen(true);
                }
              }}
              width={isNarrow ? 260 : 380}
              enterKeyHint="search"
              autoComplete="off"
            />
          }
          endContent={
            <>
              <ClockControl isCompact={isCompact} />
              {canCreate ? (
                <WriteButton
                  label="New ticket"
                  variant="primary"
                  icon={<Icon icon={PlusIcon} />}
                  isIconOnly={isCompact}
                  href="/tickets/new"
                />
              ) : null}
              <HelpMenu />
              <UserMenu />
            </>
          }
        />
      }
      sideNav={
        <SideNav
          aria-label="Main"
          collapsible={{
            isCollapsed,
            onCollapsedChange: setUserCollapsed,
            hasButton: true,
          }}
        >
          {NAV_GROUPS.map((group) => (
            <SideNavSection key={group.title} title={group.title}>
              {group.items
                .filter((item) => !hidden.has(item.href))
                .map((item) => (
                  <SideNavItem
                    key={item.href}
                    label={item.label}
                    href={item.href}
                    icon={item.icon}
                    selectedIcon={item.selectedIcon}
                    isSelected={selected === item.href}
                  />
                ))}
            </SideNavSection>
          ))}
        </SideNav>
      }
    >
      <VStack gap={6} id="main-content" tabIndex={-1}>
        <OfflineBanner />
        <VStack gap={6} aria-live="polite" data-print-hide="">
          <BillingBanner />
          <Sprint7Banners />
        </VStack>
        <StagingBanner />
        <AccessRemovedBanner />
        <ShopChangedBanner />
        {children}
        <CommandSearch isOpen={searchOpen} onOpenChange={setSearchOpen} />
        <FrameWatchers />
      </VStack>
    </AppShell>
    </>
  );
}
