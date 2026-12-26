# Sprint 7: Beta and launch screens

Builds on `sprint0-shell.md` and `sprint1.md`–`sprint6.md`. Their shared rules still apply: Astryx only, tokens only, `can(me.permissions, …)` only (never the role), contract copy via `lib/errors.ts`, `STALE_RECORD` keeps the user's input and offers Reload, `selectOption()` for every Astryx `Selector` in e2e, money through `MoneyText`, every write control through `WriteButton` / `useCanWrite()` (Sprint 6 §8). The source of truth for behaviour is `docs/stories/sprint7-beta-and-launch.md` and its decisions **G1–G35** (called "story G…" below to avoid clashing with the Sprint 6 screen gaps). The ones that shape screens most:
- **G2 / G3:** 2FA is optional (TOTP + backup codes, no SMS). Owners get a prompt, not a gate. "Trust this device" is **off** by default.
- **G5:** an unverified owner can use the whole trial; only **Subscribe** and **Invite staff** wait for a verified email.
- **G13–G18:** customers + devices in one file, existing customers never overwritten, open tickets only (no money, no stock), background commit, undo for 7 days, passcodes never imported, consent stored as "Imported".
- **G19 / G20:** the help center is a static `/help` section of this app built from markdown; contextual help is a "?" in the page header opening a side panel.
- **G23 / G24 / G26:** marketing pages live in a `(site)` route group, ship **unlisted** with preview banners, and read prices from `PLAN_DISPLAY_PRICES`.
- **G27:** no cookie banner, because nothing non-essential is stored and videos load only on click.
- **G28 / G29:** beta sign-up needs a pilot code. Without one, visitors get an early-access form (honeypot, no captcha).
- **G30 / G33:** changelog, announcements, pilot codes and feature flags have **no admin UI**. They are markdown files and CLI scripts (§12).

**Contracts:** the Sprint 7 contracts aren't written yet. This spec uses the paths and names the story suggests (`/api/imports/*`, `ImportBatch`, `FEATURE_FLAGS`, `PLAN_DISPLAY_PRICES`, Better Auth `twoFactor`, …). When the contracts merge, the build parses every response with the real schema and takes every label from its `*_LABELS` constant. Where a name differs, the contract wins and this file gets a build note. Shapes the UI **needs** that the story doesn't spell out are marked **(contract ask)** and collected in §17.

Astryx v0.7.17. Checked with `npx @astryxdesign/cli search | component | template | hook | docs layout | docs tokens | docs principles` from `apps/web`. New to RepairOS this sprint:
- **`Markdown`** (help articles, legal pages, changelog) with `headingLevelStart` and custom `plugins` for the `:::market` blocks.
- **`Outline`** ("On this page" on articles and legal pages, from the `documentation-technical` template).
- **`Drawer`** (help side panel, What's new).
- **`AspectRatio`** (video slot).
- **`CodeBlock`** (backup codes, with its copy button) and **`Code`** (the TOTP setup key).
- **`TopNav` + `MobileNav` / `MobileNavToggle`** for the public site header, the first screens that must work at **375 px**.
- **`Collapsible` / `CollapsibleGroup`** (FAQ).
- **`Stepper`** inside a `Dialog` (the `form-wizard-dialog` shape) for 2FA enrolment.
- **`FileInput mode="dropzone"`** and the `form-wizard` template (horizontal track pinned above, one panel at a time) for the page-sized import wizards.
- Page templates used for the first time: **`centered-hero`**, **`side-gallery`**, **`documentation`**, **`documentation-technical`**, **`contact-form`**, **`library`** (narrow-in-place search).

**Astryx ships no QR code, no site footer, no pricing card and no video player.** §0.1 proposes small composites built from Astryx parts for each. They follow the Sprint 6 precedent and live in `apps/web/src/components/*` (RepairOS has no `packages/ui` yet, U1).

- **Screenshots: none in this commit.** The screens don't exist yet. **Ask:** the frontend build adds `e2e/tests/screenshots-sprint7.ts` on the Sprint 6 pattern. It writes `docs/screens/sprint7/*-{1440x900,1024x768}.png` for every screen marked 📷 in §1, plus `*-375x812.png` for the site pages (home, pricing UK, a legal page, the help index and an article).
- **Decisions and gaps:** §18 (U1–U40). **Contract asks:** §17.

---

## 0. Shared for Sprint 7

### 0.1 Composites to build (apps/web, from Astryx parts, unit-tested)

| Component / hook | File (suggested) | Built from | Used by |
|---|---|---|---|
| `SiteFrame` | `components/site/SiteFrame.tsx` | `Layout` + `SiteHeader` + `LayoutContent role="main"` + `SiteFooter`; no AppShell | every `(site)` page, `/help/*`, `/legal/*`, `/early-access` |
| `SiteHeader` | `components/site/SiteHeader.tsx` | `TopNav` (`heading` = `TopNavHeading` with wordmark, `startContent` = `TopNavItem`s Features · Pricing · Help, `endContent` = **Sign in** ghost + primary CTA) + below 768 px `MobileNavToggle` + `MobileNav` with the same items as `SideNavItem`s | site, help, legal |
| `SiteFooter` | `components/site/SiteFooter.tsx` | `Section variant muted dividers top` + `Grid columns {minWidth 160, max 4}` of `VStack` (`Heading level 2` size sm + `List density compact` of `Link`s) + `Text supporting` "© 2026 RepairOS (name not final)" | site, help, legal |
| `PreviewRibbon` | `components/site/PreviewRibbon.tsx` | `Banner container section status warning` (not dismissable) | pricing (prices unconfirmed), home price line note |
| `DraftLegalBanner` | `components/site/DraftLegalBanner.tsx` | `Banner container section status error` "Draft – under legal review – not in force" | every legal page while `status: draft` |
| `PriceCard` | `components/site/PriceCard.tsx` | `Card padding 6` + `Heading level 2` (plan name) + `Heading level 3 type display-3` (price) + `List` of `ListItem` with `CheckIcon` + `Button` | pricing, home price band |
| `RegionSwitch` | `components/site/RegionSwitch.tsx` | `SegmentedControl label "Region"` US / UK / Pakistan, synced to `?region=` with `router.replace` | pricing, home price band |
| `useSiteSession()` | `lib/site-session.ts` | reads the **signed-in variant** the proxy rewrote to (U4), never an API call | site header CTA |
| `HelpArticleBody` | `components/help/HelpArticleBody.tsx` | `Markdown headingLevelStart 2` + a `:::market` block plugin rendering each block as `Section` with `Heading level 3` "In the UK" (or hidden when a market is chosen) + `Outline` from `useOutlineFromMarkdown` | `/help/[slug]`, side panel, legal pages |
| `MarketFilter` | `components/help/MarketFilter.tsx` | `SegmentedControl size sm label "Show steps for"` All · US · UK · Pakistan | articles with market blocks |
| `VideoSlot` | `components/help/VideoSlot.tsx` | `AspectRatio ratio 16/9` inside `Card variant muted padding 0`; placeholder `Center` + `Icon PlayCircleIcon` + `Text`; poster `<img>` from `/public/help/video/`; primary `Button` **Play video**; the iframe only after the click | articles, welcome dialog, side panel (§4.4) |
| `HelpfulPrompt` | `components/help/HelpfulPrompt.tsx` | `HStack` + `Text` "Was this helpful?" + `ToggleButtonGroup label "Was this helpful?"` Yes / No → `Text` "Thanks for telling us." | side panel only (U14) |
| `PageHelpButton` | `components/help/PageHelpButton.tsx` | `IconButton` `QuestionMarkCircleIcon` `label "Help for this page"` `variant ghost` + `useRouteHelp(pathname)` (build-time route map) | `PageIntro` (automatic), ticket page, POS, import pages |
| `HelpPanel` | `components/help/HelpPanel.tsx` | `Drawer side end width 480` + `Layout` (`DrawerHeader` + `LayoutContent` + `LayoutFooter`) | "?" button, Help menu |
| `HelpMenu` | `components/help/HelpMenu.tsx` | `DropdownMenu` on an `IconButton` `QuestionMarkCircleIcon` `label "Help"` + `StatusDot variant accent` when there are unseen changelog entries | TopNav |
| `WhatsNewPanel` | `components/help/WhatsNewPanel.tsx` | `Drawer side end width 480` + `List hasDividers` of entries (`Timestamp format date` + `Heading level 3` + `Markdown density compact`) | Help menu |
| `ShortcutsDialog` | `components/help/ShortcutsDialog.tsx` | `Dialog purpose info width 560` + one `Table density compact` per area (`Kbd` + action) from `lib/shortcuts.ts` | Help menu, `?` key |
| `ContactSupportDialog` | `components/help/ContactSupport.tsx` | `Dialog purpose form width 560` + `FormLayout` (`Selector`, `TextArea`) + `Banner status info` with collapsible children (what we include) | Help menu, help panel, import pages, error page, read-only banner |
| `AnnouncementBanner` | `components/AnnouncementBanner.tsx` | `Banner` (info / warning) `isDismissable` | app frame (§0.5) |
| `EmailVerifyBanner` | `components/EmailVerifyBanner.tsx` | `Banner status info` + `endContent` `Button size sm` **Resend email** | app frame |
| `useEmailVerified()` | `lib/email-verified.ts` | `me.user.emailVerified` → `{ verified, gateTooltip }` | Subscribe, Invite (§9.10) |
| `TotpQrCode` | `components/security/TotpQrCode.tsx` | `Card padding 4` wrapped in Astryx `Theme mode="light"` (dark modules on a light ground in every theme, so phone cameras read it) + an inline `<svg>` from the `qrcode` package's path output, `fill` = `--color-text-primary`, `role="img"` `aria-label "QR code for your authenticator app"` | 2FA enrolment |
| `OneTimeCodeField` | `components/security/OneTimeCodeField.tsx` | `TextInput` `inputMode numeric` `autoComplete one-time-code` `maxLength 6` (or `text` for backup codes), digits-only filter, auto-submit on the 6th digit | 2FA sign-in, enrolment, turning 2FA off |
| `BackupCodesBlock` | `components/security/BackupCodesBlock.tsx` | `CodeBlock hasLanguageLabel false title "Backup codes" size md` (built-in Copy) + `HStack` of secondary **Download** (`.txt`) and **Print** | enrolment, regenerate |
| `ImportWizardPage` | `components/imports/ImportWizardPage.tsx` | `form-wizard` shape: `PageIntro` + `Stepper` pinned above + one panel per step + `LayoutFooter` actions; reuses the Sprint 4 `MatchColumnsTable` and check table, now page-sized | `/customers/import`, `/tickets/import` |
| `ImportProgressCard` | `components/imports/ImportProgress.tsx` | `Card padding 5` + `ProgressBar hasValueLabel` + `Text aria-live polite` | wizard Run step, import detail |
| `ImportBatchStatusBadge` | same folder | `Badge` + icon (§0.3) | history, detail, progress |
| `UndoImportDialog` | `components/imports/UndoImportDialog.tsx` | `AlertDialog` (allowed) / `Dialog purpose info` (blocked, with the reasons `List`) | import detail, history |

### 0.2 Data rules (additions to Sprint 6 §0.2)
- **Static site, no API.** `(site)` pages, `/help/*` and `/legal/*` are statically generated. They never call `/api/*` at render time (MK4.4). Three request-time facts reach them through **`proxy.ts` rewrites** only (U4): signed-in or not (session cookie present), pricing region (`x-vercel-ip-country` → `us|uk|pk`) and the `noindex` header. The web never reads the session cookie in the browser (it's HttpOnly).
- **Help content** is compiled at build time to JSON: `help-index.json` (title, summary, area, roles, markets, routes, slug, updated) for search and the route map, plus one `help/<slug>.json` per article (body markdown, video, related). The side panel fetches the per-article JSON from the same origin (cached forever, hashed file name). Drafts are excluded from production builds.
- **Changelog / announcements** are compiled the same way to `changelog.json`. Seen and dismissed state comes from `me` (contract ask: `me.user.lastSeenChangelogAt`, `me.dismissedAnnouncementIds`).
- **Feature flags** come from `me.flags` (story PB6.4). `useFlag('import.openTickets')` returns false while `me` is loading, so a flagged entry never flashes in.
- **Query keys** (shop-scoped unless noted): `imports(list)`, `import(batchId)` (polls 2 s while `QUEUED | RUNNING | UNDOING`, stops otherwise), `importPreview(previewId, filter, cursor)`, `sessions` (user-scoped), `twoFactor` (user-scoped, from `me.user.twoFactorEnabled`).
- **Import files stay in the browser** after upload, so **Check again** after `IMPORT_PREVIEW_EXPIRED` can re-send the same `File` with the same mapping without asking the user to pick it again (lost on reload: the user picks it again).
- **Dates** in imports use the shop's locale order (`MM/DD/YYYY` US, `DD/MM/YYYY` GB/PK). The screens say which order they read (§8.4). Announcement times are shown in the **shop timezone** with the zone abbreviation.

### 0.3 Badges and status text

| Thing | Value → `Badge` / text |
|---|---|
| Import batch status | `QUEUED` neutral "Waiting to start" · `RUNNING` info + `Spinner size xs` "Importing · 4,000 of 12,400" · `COMPLETED` success + `CheckCircleIcon` "Imported" · `COMPLETED_WITH_ERRORS` warning + `ExclamationTriangleIcon` "Imported with 30 errors" · `FAILED` error + `XCircleIcon` "Stopped" · undone (`undoneAt`) neutral + `ArrowUturnLeftIcon` "Undone" · undo running (contract ask: `UNDOING`) info "Undoing…" |
| Dry-run outcome (customers) | **Create customer** success · **Add device** success · **Fill empty fields** info · **Skip (exists)** neutral · **Merge with row 12** neutral · **Error** error · Warnings: a separate warning `Badge` "2 warnings" beside the outcome (warnings never block) |
| Dry-run outcome (tickets) | **Create ticket** success · **Create ticket + customer** success · **Skip (closed status)** neutral · **Skip (already imported as T-1042)** neutral · **Error** error |
| Column match | info "Auto-matched" · success "Matched" · neutral "Ignored" · neutral + `LockClosedIcon` "Never imported" (passcode columns) |
| 2-step (Staff list, owners only) | success `Badge` "On" · neutral `Badge` "Off" (text always present) |
| Session | info `Badge` "This device" |
| Help article | neutral `Badge` "Draft" (staging only) · area name as neutral `Badge` in search results |
| Changelog entry | info `Badge` "New" when newer than `lastSeenChangelogAt` |
| Imported ticket | neutral `Badge` "Imported" + "Previous system: #4512" |

Every coloured badge has text and, for warnings and errors, an icon. Colour is never the only signal.

### 0.4 Keyboard map (additions)

| Key | Where | Does |
|---|---|---|
| `?` (`shift+/`) | app, not typing | Open **Keyboard shortcuts** (`ShortcutsDialog`) |
| `/` | help center pages | Focus "Search help" (same key as the app search, so it's familiar) |
| `Esc` | help panel, What's new, dialogs | Close, focus returns to the opener |
| `Enter` | 2FA code field | Submit (also auto-submits on the 6th digit) |
| `mod+Enter` | Contact support message | Send |

No new single-letter shortcut on pages: the Help panel opens from its button or the Help menu, never from a letter key, so nothing new can fire while a scanner types into a field. `?` is ignored while focus is in a text field (the `useHotkeys` "not typing" rule, as `N`).

### 0.5 App frame order (top of the content column, extends Sprint 6 §0.5)
1. `OfflineBanner` · 2. `BillingBanner` · 3. **`AnnouncementBanner`** (§10.2) · 4. **`EmailVerifyBanner`** (§9.10) · 5. `StagingBanner` · 6. `AccessRemovedBanner` · 7. `ShopChangedBanner` · 8. the page.
- The **owner 2FA prompt** isn't a frame banner. It sits on the dashboard only (§9.7), under the Getting started card, so the counter pages stay quiet.
- At most **two** of slots 2–4 show at once. If billing, an announcement and email verification all apply, the email banner waits (the Subscribe/Invite gates still explain themselves). This keeps the check-in form above the fold at 1024 × 768 (U31).
- None of the banners take focus when they appear. New banners are announced through the existing polite live region, so a scan in progress isn't interrupted.

### 0.6 Front-desk speed guard (check-in under 60 seconds)
Nothing in this sprint adds a step to check-in:
- The "?" on `/tickets/new` sits **after** the h1 in tab order and is a ghost icon button, so `Tab` from the search field into the customer step is unchanged. The Sprint 2 field order is untouched.
- A **scan while the help panel or What's new is open** closes the panel and goes through scan-anywhere as usual (a scan means "back to work"). The panel isn't a text target for scanner bursts. Its only text field is in the Contact support form, which is a separate dialog.
- **Imported tickets are scannable:** scan-anywhere and global search also match `externalRef` exactly, with or without `#`. So a label printed by the old system opens the RepairOS ticket (contract ask 14).
- Imported customers are found by phone on day one. That is the point of IM3, and the reason the import keeps E.164.
- 2FA doesn't affect a signed-in counter. The 2FA step happens only at sign-in. Shared tablets don't trust the device by default (G3), and the step costs about 5 seconds per sign-in, not per ticket.

---

## 1. Screen inventory

| Screen | Route | Template (`template …`) | Who | 📷 |
|---|---|---|---|---|
| Site header and footer | all site/help/legal pages | `shell-top-nav` reduced: `TopNav` + `MobileNav` (no mega menu) + `SiteFooter` | public | 📷 1440, 1024, 375 (menu open) |
| Home (signed out) | `/` | `centered-hero` → `side-gallery` bands → price band → FAQ | public | 📷 |
| Features | `/features` | `side-gallery` bands, alternating | public | 📷 |
| Pricing | `/pricing` | `course-detail`-like: one `PriceCard` beside "what's included", FAQ below | public | 📷 US, 📷 UK, 📷 PK, 📷 375 |
| Legal pages (5) | `/legal/{terms,privacy,dpa,subprocessors,cookies}` | `documentation-technical` (Markdown + Outline) | public | 📷 terms (draft) |
| Early access | `/early-access` | `contact-form` inside `AuthLayout width 560` | public | 📷 form, 📷 sent |
| Sign-up with pilot code | `/sign-up?code=` | existing `login-card` (`AuthLayout`) | public | 📷 code step, 📷 code accepted, 📷 invalid |
| Sign-in (help links, 2FA step, signed-out notice) | `/sign-in` | `login-card` | public | 📷 2FA step, 📷 backup code, 📷 locked |
| Email verified landing | `/verify-email?token=` (Better Auth callback) → `/` | `login-card` states | public / signed in | |
| Help center index + search | `/help`, `/help?q=` | `documentation` catalog + `library` narrow-in-place results | public | 📷 index, 📷 results, 📷 no results |
| Help category | `/help/c/[area]` | `documentation` list | public | |
| Help article | `/help/[slug]` | `documentation-technical` | public | 📷 with video placeholder, 📷 GB market |
| Help side panel | Drawer on any app page | `Drawer` | any member | 📷 on `/tickets/new` 1024 |
| Help menu | TopNav | `DropdownMenu` | any member | 📷 with "new" dot |
| What's new | Drawer | `Drawer` + `List` | any member | 📷 |
| Keyboard shortcuts | Dialog | `Dialog` + `Table` | any member | |
| Contact support | Dialog | `contact-form` fields in `Dialog` | any member (also read-only) | 📷 form, 📷 sent, 📷 import help |
| Announcement banner | app frame | `Banner` | any member | 📷 warning |
| Welcome dialog | Dialog on `/` (owner, once) | `Dialog` | owner | 📷 |
| Getting started (more items, Skip) | dashboard card | Sprint 6 `GettingStartedCard` | owner | 📷 |
| Customer import wizard | `/customers/import` | `form-wizard` | `data.import` | 📷 each step (US), 📷 dry run GB with consent note, 📷 running |
| Open-ticket import wizard | `/tickets/import` (flag `import.openTickets`) | `form-wizard` | `data.import` | 📷 status mapping, 📷 dry run |
| Imports history | `/settings/imports` | `settings-sidebar` frame + `table` | `data.import` | 📷 |
| Import detail (progress, summary, resume, undo) | `/settings/imports/[batchId]` | `detail-page` reduced (summary header + facts + actions) | `data.import` | 📷 completed, 📷 failed, 📷 undo blocked |
| Undo import | `AlertDialog` / `Dialog` | `AlertDialogAsyncAction` | `data.import` | 📷 allowed, 📷 blocked |
| Imported ticket touches | `/tickets/[id]`, payment dialog, global search | existing pages | as each page | 📷 ticket with deposit badge |
| Profile → Security | `/profile/security` | `settings` column (640) | every user | 📷 2FA off, 📷 2FA on, 📷 sessions |
| 2FA enrolment | Dialog | `form-wizard-dialog` | every user | 📷 each step |
| Turn off 2FA / new backup codes | Dialog | `Dialog purpose form` | every user | |
| Change password | Dialog | `Dialog purpose form` | every user | |
| Sessions list | section on Security | `table` (flat, row actions) | every user | 📷 |
| Owner 2FA prompt | dashboard `Banner` | `Banner` | owner | 📷 |
| Email verification banner + gates | frame, Billing, Staff | `Banner`, `WriteButton` tooltip | owner (unverified) | 📷 banner, 📷 Subscribe gated |
| Staff "2-step" column | `/settings/staff` | existing table | owner | 📷 |
| Usage data switch | `/settings/general` | existing `settings` form | owner (`settings.manage`) | |
| Low stock report (BF4) | `/reports/low-stock` | Sprint 6 §4.11 | `reports.view` | 📷 below-zero group |
| Admin / support tools | — | **CLI only** (§12) | support | — |

### 1.1 Navigation changes
- **TopNav `endContent`:** `ClockControl` · **New ticket** · **`HelpMenu`** (new, icon-only at every width, `label "Help"`) · `UserMenu`. At 1024 the TopNav already uses compact controls (Sprint 5 D3). One more icon button (40 px) still fits beside the 260 px search.
- **Help menu items** (`DropdownMenu`, story HC2.2): **Help for this page** (only when the route has an article, opens the panel) · **Help center** (`ArrowTopRightOnSquareIcon`, opens `/help?market={country}` in a **new tab**, U12) · **What's new** (description "2 new" when unseen) · **Keyboard shortcuts** (`ShortcutHint` `?`) · divider · **Contact support** · **Status page** (external, new tab, hidden when `NEXT_PUBLIC_STATUS_PAGE_URL` is unset).
- **User menu:** "My profile" stays. A new item **Security** (`ShieldCheckIcon`) → `/profile/security`, with description "2-step: off" when off (owners see it as a nudge, everyone else too, plain text).
- **Profile** becomes two tabs (`TabList hasDivider`, links): **Profile** (`/profile`, the Sprint 4 email switches) and **Security** (`/profile/security`) (U19).
- **Settings nav:** `{ href: '/settings/imports', label: 'Imports', permission: 'data.import' }` after **Staff**, before **Billing**. FD and T don't see it.
- **Customers list header:** secondary **Import** (`ArrowUpTrayIcon`, `data.import`, `WriteButton`) beside **Add customer**.
- **Tickets list header:** `MoreMenu` "More ticket actions" → **Import open repairs** (`data.import` and flag `import.openTickets`). It's a menu item, not a button: it's a one-time switch-over action, and the button row is full at 1024 (U23).
- **Side nav:** unchanged.

---

## 2. Marketing site (`(site)` route group, MK1–MK5, G23–G27)

### 2.1 Site frame (`SiteFrame`)
**Layout:** no AppShell, no SideNav. `Layout` with the `SiteHeader` pinned (`LayoutHeader`, sticky), `LayoutContent role="main"` full width, `SiteFooter` at the end. Body text bands use `contentWidth 960`. Hero and gallery bands use 1200 max.

**Header (`SiteHeader`):**

| Region | Astryx | Content |
|---|---|---|
| heading | `TopNavHeading heading "RepairOS" headingHref "/"` + `NavIcon` (the `WrenchScrewdriverIcon` used by `AuthLayout`, until the P2 logo) | the placeholder name is one constant `PRODUCT_NAME` (U5) |
| startContent (≥ 768) | `TopNavItem` × 3: **Features** `/features` · **Pricing** `/pricing` · **Help** `/help` | `isSelected` on the current section |
| endContent, signed out | ghost **Sign in** `/sign-in` · primary **Start free trial** `/sign-up` (`SIGNUP_MODE=open`) or primary **Request early access** `/early-access` (`code` mode with `site.earlyAccess`), and secondary **I have a pilot code** `/sign-up` in code mode | at < 1024 the secondary is dropped from the bar and kept in the mobile menu |
| endContent, signed in (U4 variant) | primary **Go to app** `/` | no Sign in |
| < 768 | `MobileNavToggle label "Open menu"` in `endContent` (the primary CTA stays visible beside it); `MobileNav header "RepairOS" label "Site menu"` with `SideNavItem`s Features, Pricing, Help, Sign in, and the CTA as a full-width `Button` at the bottom | |

**Footer (`SiteFooter`)**, four columns (story MK1.1):
- **Product:** Features · Pricing · What's new (`/help/whats-new`, the changelog rendered statically, U13).
- **Help:** Help center · Status (external, hidden when unset) · Contact (`mailto:` support address from `NEXT_PUBLIC_SUPPORT_EMAIL`; hidden when unset; P16).
- **Legal:** Terms · Privacy · DPA · Subprocessors · Cookies.
- **Account:** Sign in · Start free trial / Request early access.
- Under the grid: `Text supporting` "© 2026 RepairOS. Prices exclude tax." plus, while `SITE_PUBLIC` is off, `Text supporting` "Preview site: not yet public."
- At 375: one column per row (`Grid minWidth 160` gives two per row at 375). Each column title is an h2 (`Heading level 2` with `type` set to a small size) so the footer is navigable by heading.

**Preview state (G24):** while `PRICES_CONFIRMED` is unset, pricing shows the `PreviewRibbon` (§2.4). While a legal page is a draft, it shows `DraftLegalBanner` (§2.5). Home and features show no ribbon. Their only price is the "from" line, which carries "Preview price" (§2.2). One banner per page at most (U6).

**SEO (screen-facing parts only):** every page sets `<title>` "{Page} · RepairOS" and a meta description (copy below). `lang="en"`. Staging, and production while `SITE_PUBLIC` is off, send `noindex`. The pages look identical either way: the ribbon and banners carry the "not final" message, not the robots header.

### 2.2 Home `/` (signed out) 📷

**Purpose:** a shop owner understands RepairOS in one page and starts (or asks for) a trial. **Entry:** direct link, search (once public), pilot outreach.

Bands (top to bottom, each a `Section` with `padding 10` at 1440, `6` at 375):

| Band | Template / Astryx | Copy |
|---|---|---|
| Hero | `centered-hero`: `Heading level 1 type display-2 textWrap balance` + `Text` + `HStack` of 2 `Button size lg` + `AspectRatio ratio 16/9` screenshot (dashboard of the demo shop) | h1 **"Run your repair shop from one screen"** · "Check in a device in under a minute, keep customers updated automatically, and get paid at the counter." · primary **Start free trial** / **Request early access** · secondary **See pricing** · under the buttons `Text supporting` "14-day free trial. No card needed." (open mode) / "We're onboarding a small group of shops first." (code mode) |
| Three benefits | `Grid columns {minWidth 280, max 3} gap 6` of `VStack` (`Icon size lg color accent` + `Heading level 2` + `Text`) | **Check in fast** · "Find a returning customer by phone, scan the IMEI, print the label. Under a minute." (`BoltIcon`) — **Customers stay updated** · "Status messages go out by email, SMS or WhatsApp when the repair moves on. Fewer 'is it ready?' calls." (`ChatBubbleLeftRightIcon`) — **Get paid at the counter** · "Turn a ticket into an invoice, take cash and card, close the register." (`BanknotesIcon`) |
| Screenshots | `side-gallery` × 2: copy column (`Heading level 2`, `Text`, `Link` "See all features") opposite one screenshot each (`AspectRatio 4/3`), alternating sides | "Every repair, one list" (ticket list) · "Your customers see progress too" (public status page on a phone frame) |
| Price band | `Card variant muted padding 6` + `RegionSwitch` + one line + `Button` | `Heading level 2` "Simple pricing" · "From **$50** a store a month" (by region: "£40 … + VAT", PK "$20 … billed in US dollars") · `Text supporting` "Preview price" while `PRICES_CONFIRMED` is unset · secondary **See what's included** → `/pricing?region=…` |
| FAQ | `CollapsibleGroup` of 5 `Collapsible` (closed by default), each `trigger` an `h3` | Q1 "Do I need to install anything?" "No. RepairOS runs in the browser on a computer or tablet. Receipt printers and barcode scanners plug in as usual." · Q2 "Can I bring my customers from my old system?" "Yes. Import a spreadsheet of customers and devices, and the repairs that are in your shop now. You check every row before anything is saved." · Q3 "What happens after the free trial?" "Subscribe to keep working. If you don't, your data stays and RepairOS becomes read-only: you can still see, print and export everything." · Q4 "Does it work in the UK and Pakistan?" "Yes. Prices, tax (sales tax, VAT, GST) and phone numbers follow your country." · Q5 "Can I cancel any time?" "Yes. You can export your data first." |
| Footer | `SiteFooter` | |

Meta description: "Repair shop software for phone and computer repair: fast check-in, automatic customer updates, POS and inventory. From $50 a store a month." (region-neutral: always the US figure, U7.)

**Screenshots** come from the staging demo shop (no real data) and are exported as static images under `apps/web/public/site/`. Alt text describes what the screen shows ("Ticket list with five repairs, statuses Ready and In progress"), not "screenshot".

**Widths:** 1440: hero image 1200 wide, benefits 3 across, galleries side by side. 1024: benefits 3 across (280 × 3 fits 960), galleries side by side at 50/50. 375: everything stacks, buttons full width (`width 100%`), hero image after the buttons.

### 2.3 Features `/features` 📷 (story cut order #3)
`PageIntro`-style hero (`Heading level 1` "Everything a repair counter needs" + `Text` "Built for phone and computer repair shops in the US, UK and Pakistan.") then one `side-gallery` band per PRODUCT.md §5 area, alternating sides, each with an `id` for deep links and `Heading level 2`, 3 bullets (`List` with `CheckIcon` start content) and one screenshot:
1. **Tickets and check-in** · "Check in with the customer's phone number or a new customer in seconds" · "IMEI and serial by scanner, device passcodes stored encrypted" · "Statuses, due dates and a queue for each technician".
2. **Customer updates** · "Email, SMS and WhatsApp messages from templates when the status changes" · "A status page and quote approval link for each repair" · "Opt-outs handled for you". Market note `Text supporting`: "In Pakistan, updates go by WhatsApp."
3. **Point of sale** · "Invoices from tickets or retail sales, split payments, refunds" · "Deposits and balances due" · "Register open, close and Z-report". Market note: "UK prices can include VAT; invoices show the VAT breakdown."
4. **Inventory** · "Parts and accessories with stock, reorder points and barcodes" · "Purchase orders and receiving" · "Stock takes".
5. **Reports** · "Sales, tax, payments and money owed" · "Turnaround and technician performance" · "CSV export for your accountant".
6. **Staff** · "Each person has their own login and role" · "Clock in and out, timesheets" · "An audit log of every change".

Ends with the price band (§2.2) and the footer. **1024:** bands stay two-column. **375:** stacked, image after the text. No FAQ.

### 2.4 Pricing `/pricing` 📷 (MK2, G24, G26)

**Purpose:** see the price in my currency and what's included. **Entry:** header, home price band, footer, "See pricing" links.

| Region | Astryx | Content |
|---|---|---|
| Preview ribbon | `PreviewRibbon` (first thing in `main`) | while `PRICES_CONFIRMED` is unset: warning, title **"Pricing preview: prices may change before launch."** (MK2.4), no description, not dismissable |
| Header | `VStack hAlign center` | `Heading level 1` "One plan. Everything included." · `Text secondary` "Each shop has its own subscription. No setup fee." |
| Region | `RegionSwitch` (centred, `size md`) + `Text supporting` "Showing prices for the United States. You're billed by your shop's country." (UK: "the United Kingdom", PK "Pakistan") | default from the proxy rewrite (`x-vercel-ip-country` US → US, GB → UK, PK → Pakistan, else US). `?region=us|uk|pk` overrides it. Switching calls `router.replace('?region=uk', { scroll: false })` (no history entry, U8). Canonical stays `/pricing` |
| Billing interval | `SegmentedControl label "Billing interval"` **Monthly** / **Annual** + success `Badge` "Save 20 %" on Annual | default Monthly |
| Plan | `PriceCard` (`Card padding 6`, max 480) | `Heading level 2` "Standard" · price `Heading level 3 type display-3` "$50" + `Text` "a store a month" (Annual: "$480" "a store a year" + `Text supporting` "Same as $40 a month") · tax line `Text supporting`: US "+ sales tax where applicable" · UK "+ VAT" · PK "+ tax where applicable. Billed in US dollars." · primary `Button size lg width 100%` CTA (as the header) · `Text supporting` "14-day free trial, no card required" |
| Included | `VStack` beside the card at ≥ 1024 (`Grid columns {minWidth 320, max 2}`), below it at 375: `Heading level 2` "What's included" + `List` of `ListItem` with `CheckIcon color success` | "1 location" · "5 users" · "Unlimited tickets, customers and inventory" · "Point of sale and register" · "300 SMS a month" (PK: "WhatsApp customer updates") · "Email notifications" · "Reports and CSV export" · "Free updates and support" |
| Extras | `Heading level 2` "Extras" + `Table density compact` (2 columns: Extra · Price) | "Extra user · $5 a month ($48 a year)" · "1,000 SMS · $15, one-off, credits don't expire". PK: the SMS row is replaced by `Text` "SMS bundles aren't available in Pakistan yet. WhatsApp updates are included." (F32). PK extra user shows the working figure from `PLAN_DISPLAY_PRICES.PK.extraUser` |
| FAQ | `CollapsibleGroup` | "How does the free trial work?" "You get 14 days with everything included. No card needed. Subscribe any time during the trial; you're charged when it ends." · "What happens if I don't subscribe?" "RepairOS becomes read-only. Nothing is deleted. You can still see, print and export everything, and subscribe to unlock it." · "Can I cancel any time?" "Yes. You keep access until the end of the period you paid for." · "Can I get my data out?" "Yes. Export reports and customer data as CSV whenever you want." · "Is tax included?" (region-specific) US "Prices exclude sales tax. Tax is added where it applies." UK "Prices exclude VAT. VAT is added at checkout." PK "Prices exclude tax and are billed in US dollars." |

**Prices** are read from `PLAN_DISPLAY_PRICES` and formatted with the app's money helper (`formatMoney(amountMinor, currency)`, whole units when the amount has no fractional part: "$50", "£40", "$20"). No figure is typed into the page. If P1 adds a PKR display price, the PK card shows it and drops "Billed in US dollars" (contract ask 2: `displayCurrency`). Annual-per-month ("Same as $40 a month") is `year / 12` rounded down to whole units, with `Text supporting`, and appears only when it is a whole number (U9).

**Signed-in variant:** CTA becomes **Go to app** (MK5.2 edge). The region default for signed-in users is still the IP country (the static page doesn't know the shop). `Text supporting` under the region line: "Your subscription uses your shop's country. See Settings → Billing." (U4).

**States:** static. No loading or error state (prices are compiled in). `?region=` with an unknown value falls back to the default and is removed with `replace`. JavaScript off: the region from the rewrite renders server-side and the switch is links (`?region=uk`). The `SegmentedControl` is enhanced from three `Link`s (U8).

**Widths:** 1440: card and included side by side, extras and FAQ in the 960 column. 1024: same, card 440. 375: card full width, included below, interval control `layout fill`.

**Accessibility:** the price is one sentence for screen readers (`VisuallyHidden` "50 US dollars a store a month, plus sales tax where applicable"). The region and interval controls are radio groups with visible labels. The Save 20 % badge is part of the Annual option's accessible name.

### 2.5 Legal pages `/legal/*` 📷 (MK3, G25)
`documentation-technical` shape inside `SiteFrame`: `DraftLegalBanner` (while `status: draft`): error, `container section`, title **"Draft – under legal review – not in force"**, description "This page shows the structure of our terms. The final text will replace it before RepairOS is publicly available." Then `Breadcrumbs` Legal / Terms of service · `Heading level 1` · `Text supporting` "Last updated {updated}" · `HelpArticleBody` (the same Markdown composite, U15) · `Outline label "On this page"` in a `LayoutPanel end width 240` sticky at ≥ 1200 px. Below 1200 the outline becomes a `Collapsible` "On this page" (closed) above the body.
- `[LEGAL: …]` markers render as an inline warning `Badge` "Legal text needed" followed by the marker text in `Text color secondary`. That way a placeholder can never be mistaken for real terms (U16). A build test fails if a marker appears on a page with `status: published`.
- **Subprocessors** renders its markdown table with `Markdown`'s table styling (Name · Purpose · Data · Location).
- **Cookies** lists every cookie and storage key (`Table`): the session cookie, the CSRF/state cookies of Better Auth, `localStorage` keys the app uses (column settings, dismissed banners per day). It states "We don't use advertising or analytics cookies" (G27, wording for P8).
- Sign-up keeps "By creating an account you agree to the **Terms** and **Privacy policy**" (links open in a new tab).

### 2.6 Signed-out `/` vs signed-in dashboard (G23)
- `proxy.ts`: no session cookie → rewrite `/` to `/(site)/home` (URL stays `/`). Session cookie present → the app's `/` (dashboard) as today, and the app's own auth check still decides. An expired cookie lands on the app's sign-in redirect. That's acceptable: the user was signed in before.
- **Sign out** from the app goes to `/sign-in` (unchanged), not the marketing home. A signed-out visit to `/` later shows the home page.
- Old bookmarks to `/` keep working for signed-in users (MK5.2 edge).
- `/sign-in` and `/sign-up` keep `AuthLayout`, but the wordmark above the card becomes a `Link` to `/` (signed-out home) (U17).

### 2.7 Site states summary
| State | Shows |
|---|---|
| Loading | none (static). Images use `AspectRatio` boxes so nothing jumps (CLS) |
| Error | `global-not-found` (existing `NotFoundView`) in `SiteFrame` for unknown `/legal/x`, `/help/x` |
| Long data | the FAQ and legal pages are long text: `Outline` on legal, collapsibles on FAQ |
| Tablet 1024 | covered per page; header keeps all items, only the "pilot code" secondary moves to the menu |
| Phone 375 | `MobileNav`, stacked bands, full-width buttons; no horizontal scroll (the `Table`s on pricing/subprocessors scroll inside their container) |
| No permission | n/a (public) |
| Signed in | header **Go to app**; everything else identical |

---

## 3. Sign-up, pilot code, early access, sign-in (PB1, S1, AS1.2, AS2.4)

### 3.1 Sign-up in code mode (`/sign-up`, `SIGNUP_MODE=code`) 📷
The page reads `GET /api/public/signup-config` → `{ mode: 'code' | 'open', earlyAccess: boolean }` (contract ask 3), so the API's mode wins over any build-time value. Invited users (`/sign-up?invite=…`) skip everything below and see the Sprint 1 form (PB1.4).

**Step 1: code** (`AuthLayout width 400`, title "Create your account", subtitle "RepairOS is in a private pilot. Enter the code we sent you."):
- `TextInput` **Pilot code** · `autoComplete off` · `autoCapitalize characters` · `spellCheck false` · placeholder "ABCD-1234" · description "It's in the email or message we sent you." The value is normalised as typed: uppercase, spaces removed, a hyphen inserted after the 4th character. Pasting "abcd1234" shows "ABCD-1234".
- primary **Continue** (`width 100%`, `isLoading` "Checking…") → `POST /api/pilot-codes/check { code }` (contract ask 4).
- `?code=ABCD-1234` pre-fills the field and **checks it automatically** on load (one request). The user lands directly on step 2 when it's valid.
- Under the card: `Text` "No code? **Request early access**" (`/early-access`, only when `earlyAccess`) · "Already have an account? **Sign in**".

| Result | Shows |
|---|---|
| valid | step 2 |
| `400 PILOT_CODE_INVALID` | field status error **"This code isn't valid. Check the link or contact us."** with "contact us" a `Link` to `mailto:{support}` (same message for every reason, PB1.2). Focus stays in the field, text selected |
| `429 RATE_LIMITED` | field status error "Too many tries. Try again in an hour." (button disabled until reload) |
| network | `Banner status error` "Could not check the code" / "Check your connection and try again." |

**Step 2: account** (same card, no navigation):
- success `Banner` at the top: title **"Welcome to the RepairOS pilot"**, description by code terms: "Your shop is complimentary for 60 days." (`complimentaryDays`) or "You get the 14-day free trial." Then `Text supporting` "Code ABCD-1234 · **Change**" (ghost link button → back to step 1, keeps the typed code).
- the Sprint 1 fields: **Your name**, **Work email**, **Password** (with the new rules, §3.5), primary **Create account**. The code travels with the sign-up request (contract ask 4: `signUp` body `pilotCode`). A code that expired between check and submit → `400 PILOT_CODE_INVALID` → back to step 1 with the field error.
- After sign-up, the onboarding wizard (Sprint 1) runs. When the code presets a market, **Country** is pre-selected and **locked**, with a lock icon and description "Set by your pilot code. Contact us if your shop is in another country." (U18). Everything else in onboarding is unchanged.

**Open mode:** step 1 disappears. A `?code=` link still works as a promo code: the code is checked silently, the welcome banner shows above the form, and an invalid code shows a dismissable warning `Banner` "This code isn't valid, but you can still start a free trial." (PB1.7).

**Accessibility:** step change moves focus to the banner title (step 2) or the field (back to step 1). The step isn't a `Stepper`: two steps on one card read better as "the card changed", announced by the banner.

### 3.2 Early access `/early-access` 📷 (PB1.6, G29)
`AuthLayout width 560` (the `contact-form` field mix in the login-card frame), title "Request early access", subtitle "We're onboarding a small group of repair shops first. Tell us about yours and we'll be in touch."

Fields (`FormLayout defaultOptionality required`):
| Field | Astryx | Notes |
|---|---|---|
| Your name | `TextInput autoComplete name` | 1–100 |
| Shop name | `TextInput autoComplete organization` | 1–120 |
| Email | `TextInput type email autoComplete email` | |
| Country | `Selector` United States · United Kingdom · Pakistan · Somewhere else | default from the same IP-country rewrite as pricing |
| What do you use today? | `TextInput` optional, placeholder "RepairDesk, a spreadsheet, paper…" | 0–120 |
| How many staff? | `SegmentedControl label "How many staff?" layout fill` Just me · 2–5 · 6–10 · More than 10 | required |
| (honeypot) | a `TextInput` labelled "Leave this empty", inside a container with `aria-hidden="true"`, `tabIndex -1` on the input, positioned off-screen by a StyleX rule. **Not** `VisuallyHidden` (that stays readable to screen readers) | a filled value gets the same success screen, and the API drops the row |

primary **Request access** (`width 100%`). `Text supporting` under it: "We'll only use your email to contact you about RepairOS." plus links to Privacy.

| State | Shows |
|---|---|
| sending | button `isLoading` "Sending…" |
| sent | the card body is replaced by `EmptyState` `CheckCircleIcon color success` **"Thanks, we'll be in touch."** · "We read every request. If you have a pilot code already, you can sign up now." + ghost **Back to home**. Focus moves to the heading |
| `429` | `Banner status warning` "You've sent a few requests already. Try again in an hour." |
| validation | inline field errors (Zod schema shared with the API) |
| network / 5xx | `Banner status error` "Could not send your request" / "Try again, or email {support}." |

Flag `site.earlyAccess` off: `/early-access` renders `NotFoundView`, and the CTAs fall back to **I have a pilot code**.

### 3.3 Sign-in additions 📷
- Footer under the card: `Text secondary` "Can't sign in? **Help center** · **Status**" (status link hidden when unset) and, when set, "Or email **{support}**" (story 4.6 edge).
- **Signed out notice:** when a request gets `401` mid-session (session revoked elsewhere, expired, `BETTER_AUTH_SECRET` rotated), the web goes to `/sign-in?signedOut=1&next=/tickets/42`. The page shows an info `Banner` **"You were signed out."** · "Sign in again to continue." (AS2.4). The `next` path is kept (same-origin paths only, no query strings carried, Sprint 1 redirect rules).
- After a password reset: info `Banner` "Password changed. You were signed out of other devices." (S1).

### 3.4 2FA sign-in step 📷 (AS1.2, AS1.3)
After a correct password for a user with 2FA on, the card changes in place (no new route, so the password isn't re-entered on a back press). Title "Enter your code", subtitle "Open your authenticator app and enter the 6-digit code for RepairOS."
- `OneTimeCodeField` **6-digit code** (`hasAutoFocus`, `inputMode numeric`, `autoComplete one-time-code`). Spaces and dashes are stripped, and it auto-submits at 6 digits.
- `CheckboxInput` **Trust this device for 30 days**, unticked (G3), description **"Don't tick this on a shared counter computer or tablet."**
- primary **Verify** (`isLoading` "Checking…").
- ghost link button **Use a backup code instead** → the field becomes **Backup code** (`inputMode text`, placeholder "xxxxx-xxxxx", `autoComplete off`), the link becomes **Use your authenticator app**.
- ghost **Back to sign in** (clears the half-signed-in state).
- `Text supporting` "Lost your phone and backup codes? **Contact support**" (`mailto`, help article "Two-step verification and sessions").

| Result | Shows |
|---|---|
| wrong code | field error **"That code didn't work. Check the time on your phone and try again."**, field cleared and focused. The attempt count isn't shown |
| used / wrong backup code | "That backup code didn't work. Each code works once." |
| locked (`429`, 5 wrong in 15 min) | `Banner status warning` **"Too many wrong codes"** · "Two-step sign-in is locked for 15 minutes. Try again after 14:32." (time from `Retry-After`, contract ask 9). The field and both buttons are disabled; Back to sign in stays enabled |
| success with a backup code | sign in, then a warning `Toast` "You used a backup code. 7 left." with **Get new codes** → `/profile/security`. At ≤ 2 left: the Security page shows a warning `Banner` (§9.3) |
| expired half-session (> 10 min on this step) | back to the password step with info `Banner` "Sign in again to continue." |

**Keyboard flow:** password `Enter` → code field focused → type 6 digits (auto-submits) → app. About 5 seconds on top of the normal sign-in.

### 3.5 Password rules (S1, G4) — every password field
- Description everywhere a new password is chosen (sign-up, reset, change, invite accept): **"At least 10 characters. Avoid common passwords and your shop name."**
- Client check (Zod `PasswordSchema`, min 10): "Use at least 10 characters." The common-password list is server-only (it's large): `400 PASSWORD_TOO_WEAK` → field error **"Choose a less common password."**
- No strength meter, no composition rules, no `maxLength` below 128. `autoComplete new-password` so password managers suggest one.
- **Existing 8–9 character passwords still sign in** (grandfathered). The sign-in field has no length description.

---

## 4. Help center `/help` (HC1, HC2, VD1, G19)

All help pages use `SiteFrame` (header with Features · Pricing · **Help** selected). They're static and readable signed out. Signed-in users reach them from the Help menu (new tab) and from "How?" links.

### 4.1 Market selection (story HC1.4)
In-app links always carry `?market={shop.country}` (`US|GB|PK`). With it, an article shows only that market's blocks, plus a `Text supporting` line "Showing steps for the UK. **Show all countries**". Without it (signed out, shared link), all market blocks show, each under a `Heading level 3` "In the US" / "In the UK" / "In Pakistan", and `MarketFilter` (All · US · UK · Pakistan) sits above the body. The choice updates `?market=` with `replace` (U11). The page never calls `/api/me` (§0.2).

### 4.2 Index `/help` 📷
`documentation` catalog shape:

| Region | Astryx | Content |
|---|---|---|
| Banner | `Section variant muted padding 10` + `VStack hAlign center` | `Heading level 1` "Help center" · `Text secondary` "Guides for setting up and running RepairOS." · `TextInput type search size lg width 560` label "Search help" (`isLabelHidden`, placeholder "Search help, for example: printer, VAT, import", `/` focuses it) |
| Start here | `Card padding 5` (one, full width) | `Heading level 2` "New to RepairOS?" · `Link` "Getting started in 15 minutes" · `Link` "Import customers and devices" · `Link` "Check in a device" |
| Areas | `Grid columns {minWidth 260, max 3} gap 4` of `ClickableCard padding 5` (label = area name) | `Icon` + `Heading level 2` area + `Text supporting` "6 articles" + one-line purpose. Areas in story order: Getting started · Tickets · Customers · Notifications · Printing & hardware · Inventory · Sales & register · Reports · Billing · Account & security · Importing data |
| Still stuck | `Section` | `Heading level 2` "Still stuck?" · signed out: "Email us at {support}" (`mailto`) · signed in (variant): primary **Contact support** → opens the app at `/?support=1` in this tab. That route opens the `ContactSupportDialog` on load (U13) |

**Search (narrow in place, `library` template):** typing (debounced 150 ms, min 2 characters) replaces the Start here / Areas bands with a results `List hasDividers` (`aria-live polite` count line "4 articles for “printer”"). Each `ListItem`: `label` title (`href` the article, keeping `?market`), `description` summary, `endContent` neutral `Badge` area. The index is client-side (`help-index.json`, about 30 KB, prebuilt) matching title, summary, headings and keywords. `?q=` keeps the query in the URL (`replace`), so results are linkable. **Esc** in the field clears it.
- No results: `EmptyState isCompact` **"No articles match “xyz”"** · "Try another word, or contact support." + ghost **Clear search** (+ **Contact support** / email for signed out).
- Before the index loads (first keystroke on a slow phone): `Spinner size sm` inside the field's end slot, "Loading search…".

**Widths:** 1440: 3 area cards per row. 1024: 3 per row. 375: 1 per row, search field full width.

### 4.3 Category `/help/c/[area]`
`Breadcrumbs` Help center / Printing & hardware · `Heading level 1` · `Text secondary` area purpose · `List hasDividers` of articles (`label` title, `description` summary, `endContent` `Text supporting` "For owners and managers" from `roles`, or nothing for all roles). Sorted by the order in frontmatter (`order`, contract ask 18), then title. Empty area: never shipped (build test: every area has at least one published article).

### 4.4 Article `/help/[slug]` 📷
`documentation-technical` shape:

| Region | Astryx | Content |
|---|---|---|
| Breadcrumbs | `Breadcrumbs` | Help center / Area / (current) |
| Header | `VStack gap 2` | `Heading level 1` title · `Text secondary` summary · `HStack` of `Text supporting` "For front desk, technicians" (from `roles`) · "Updated 20 Dec 2026" |
| Market | `MarketFilter` or the "Showing steps for…" line (§4.1) | only when the article has `:::market` blocks |
| Video | `VideoSlot` | when frontmatter has `video` (§4.6) |
| Body | `HelpArticleBody` (`Markdown headingLevelStart 2`, `contentWidth 680`) | images: `<img>` from `/public/help/` with required alt (build test fails on empty alt); callouts as `Banner isCompact` via a `:::note` / `:::warning` plugin |
| On this page | `Outline` in `LayoutPanel end width 240` sticky, ≥ 1200 px; below that a closed `Collapsible` "On this page" above the body | from the body's h2s |
| Related | `Section` `Heading level 2` "Related articles" + `List` of links (frontmatter `related`, or the 3 newest in the same area) | |
| Still stuck | `Card variant muted padding 5` | "Still stuck?" + signed out: "Email support: {support}" · signed in: **Contact support** (as §4.2) |

- **Draft articles** (staging only): neutral `Badge` "Draft" beside the h1 and a warning `Banner isCompact` "Draft: not visible in production."
- **Unknown slug:** `NotFoundView` variant "This article doesn't exist" + **Help center**.
- **Long articles** (printing troubleshooting): the Outline and `CollapsibleGroup` sections inside the markdown (`:::details Printer offline`) keep them scannable.
- **Print:** articles print without header, footer and outline (print stylesheet, as reports).
- **1024:** no outline rail (below 1200). Body 680 centred. **375:** body full width, video full width.

### 4.5 Launch articles
The 21 articles listed in story HC1.6 ship with frontmatter `routes` so that check-in (`/tickets/new`), ticket (`/tickets/[id]`), POS (`/pos`), register (`/sales/register`) and import (`/customers/import`, `/tickets/import`) have a "?" (go/no-go). Two extra articles come from the story but aren't in that list: **"RepairOS is down — what to do"** (PB5.4) and **"What's new"** (the changelog page, U13). Copy is the analyst's draft, edited here for tone. The PO approves it (P15).

### 4.6 Video slot (VD1, G27) 📷
`VideoSlot` (`AspectRatio ratio 16/9`, `Card variant muted`):

| State | Shows |
|---|---|
| `provider: none` (default until P14) | `Center`: `Icon PlayCircleIcon size lg color secondary` + `Text weight semibold` **"Video coming soon"** + `Text supporting` "The steps below cover the same thing." Not focusable, not a button: it never looks broken (VD1.2) |
| `provider: youtube`, before click | poster image (self-hosted `/public/help/video/<id>.jpg`, contract ask 18: frontmatter `poster`; without one, the neutral placeholder with the title) + centred primary `Button size lg icon PlayIcon` **"Play video"** (accessible name "Play video: Check in a device, 2 minutes") + under the slot `Text supporting` "Plays from YouTube in privacy-enhanced mode. YouTube may set cookies after you press play." |
| after click (`/help/*` pages only) | `<iframe src="https://www.youtube-nocookie.com/embed/{id}?cc_load_policy=1&autoplay=1&rel=0" title="{title}" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen>` filling the ratio box. Focus moves into the iframe |
| after click, **inside the app** (side panel, welcome dialog) | the CSP allows `frame-src youtube-nocookie.com` only on `/help/*` (S8.2). So the in-app slot's button is **"Watch video"** (`ArrowTopRightOnSquareIcon`) and opens `/help/{slug}?play=1#video` in a new tab, which starts the player on that page (U10) |
| flag `help.videos` off | every slot renders the `none` placeholder |

No request to YouTube happens before the click (no poster from `i.ytimg.com`, no preconnect).

---

## 5. In-app help (HC2, G20)

### 5.1 "?" button (`PageHelpButton`)
- **Where:** in `PageIntro`'s end actions automatically when `useRouteHelp(pathname)` finds a published article whose `routes` match the route template (`/tickets/[id]`). Pages with their own headers (ticket detail, POS, register, import wizard) place it explicitly as the **last** item of their header actions.
- **Look:** `IconButton variant ghost size md icon QuestionMarkCircleIcon label "Help for this page"` with `tooltip` "Help for this page". The tooltip names the article when there's exactly one: "Help: Check in a device".
- **Hidden** when no published article maps to the route (story 4.6 edge: a draft in production hides it).
- **1024:** unchanged (icon only already).

### 5.2 Help side panel (`HelpPanel`) 📷
`Drawer side end width 480 label "Help: Check in a device" purpose info` (scrim, Esc and scrim click close, focus returns to the "?"). Composed as:
- `DrawerHeader` title = article title, `onOpenChange` (close button), `endContent` `IconButton` `ArrowTopRightOnSquareIcon label "Open in new tab"` → `/help/{slug}?market={country}`.
- `LayoutContent`: summary (`Text secondary`), `VideoSlot` (in-app variant, §4.6), `HelpArticleBody` with the shop's market only (no market filter), `HelpfulPrompt`, **Related** links that open **inside the panel** (a ghost `Button icon ArrowLeftIcon` **Back** appears in the header, history of up to 5).
- `LayoutFooter`: `Text supporting` "Still stuck?" + secondary **Contact support**. It opens `ContactSupportDialog` over the page with topic **Question**, and the page path is the page under the panel. The panel closes first, so only one overlay is open.

**Several articles for one route** (e.g. `/tickets/[id]`: statuses, printing, quote approval): the panel opens on a chooser, title "Help for this page", `List` of the articles (label + summary), and choosing one shows it with **Back**.

| State | Shows |
|---|---|
| loading the article JSON | `Skeleton` title + 6 lines (after 200 ms) |
| failed (offline, 404 after a deploy) | `EmptyState isCompact` "Couldn't load this article" + secondary **Open in new tab** + ghost **Try again** |
| offline | as failed. The panel still opens (the button doesn't hide offline) |
| read-only shop | unchanged |
| 1024 | 480 wide over the page (544 px of page visible behind the scrim). The page keeps its state (open forms are untouched) |

**Scanner:** a scan while the panel is open closes it and runs scan-anywhere (§0.6).

**Story cut order #5:** if the panel is cut, the "?" opens `/help/{slug}?market=` in a new tab with the same label and tooltip "Opens in a new tab".

### 5.3 Help menu (`HelpMenu`) 📷
Trigger: `IconButton variant ghost icon QuestionMarkCircleIcon label "Help"`. When `changelog` has entries newer than `me.user.lastSeenChangelogAt` for my roles, an accent `StatusDot` (size sm) is overlaid at the top end and the label becomes "Help, new updates". Items as §1.1. **What's new** has `description` "2 new". Opening the menu doesn't clear the dot; opening What's new does.

### 5.4 What's new panel (`WhatsNewPanel`) 📷 (PB2.1)
`Drawer side end width 480 label "What's new"`. `DrawerHeader` "What's new". Body: `List hasDividers` newest first, filtered by `roles` (entries without roles go to everyone). Each item: `Timestamp format date` (`Text supporting`) + info `Badge` "New" (newer than last seen) + `Heading level 3` title + `Markdown density compact headingLevelStart 4` body + optional `Link` "Read the help article" (new tab, `/help/{slug}?market=`). Opening the panel calls `POST /api/me/changelog-seen` (contract ask 11) once and the dot clears. The "New" badges stay until the panel closes, so the user sees what was new.
- Empty: `EmptyState isCompact` "No updates yet" · "Changes to RepairOS show here."
- Long: the newest 20 + ghost **Show older updates** (renders the rest, all in the prebuilt JSON).
- Load failure (the JSON is part of the build, so only offline): "Couldn't load updates" + **Try again**.
- Read-only: unchanged.

### 5.5 Keyboard shortcuts dialog (`ShortcutsDialog`)
`Dialog purpose info width 560 title "Keyboard shortcuts"`. One `Section` per area with `Heading level 2` and a 2-column `Table density compact` (`Kbd` · action), built from `lib/shortcuts.ts` (the same registry `useHotkeys` calls use, so it can't drift; contract: web-only). Areas: **Anywhere** (`/` search, `N` new ticket, `?` this list, `Esc` close) · **Ticket** (S, A, M, U, P) · **Check-in** (Sprint 2 keys) · **Point of sale** (Sprint 5) · **Reports** (F, E, P). Rows for keys the user can't use (no permission) are left out. Opened from the Help menu or `?`.

### 5.6 Status page link
Help menu, help footer and sign-in footer, from `NEXT_PUBLIC_STATUS_PAGE_URL`. Label "Status page", `target _blank`, `ArrowTopRightOnSquareIcon`, accessible name "Status page (opens in a new tab)". Hidden when unset.

---

## 6. Contact support (CS1, G22) 📷

**Purpose:** ask for help from inside the app with context attached. **Who:** every member, also in read-only shops. **Entry:** Help menu, help panel footer, import pages ("Need help? Send us your export"), `PageLoadError` ("Contact support" beside Try again, U27), the read-only banner (owner variant gets a ghost "Contact support"), `/?support=1`.

`ContactSupportDialog` (`Dialog purpose form width 560`, title "Contact support"):

| Field / region | Astryx | Content |
|---|---|---|
| Topic | `Selector label "Topic"` | Question · Something's broken · Import help · Billing · Feature idea. Default Question (or as opened: import pages → Import help, error page → Something's broken) |
| Import help checklist (topic = Import help) | `Banner status info isCompact` with children (not collapsible) | title "Send us your export by email" · `List density compact`: "Your customer list (CSV or Excel)" · "The repairs in your shop now, if you want to bring them across" · "Which system it came from (RepairDesk, RepairShopr, a spreadsheet…)" · then `Text` "Reply to our email with the files. Don't paste customer details into this form. We convert the files to the RepairOS template, and you check and import them yourself." (IM5.2, IM5.3) |
| Message | `TextArea label "Message" rows 6` + character count `Text supporting` "12 / 5,000" | 10–5,000 characters. Placeholder by topic: broken "What did you do, and what happened?" · idea "What would help your shop?" |
| Reply-to | `Text` | "We'll reply to **sara@fixit.co.uk**." |
| What we include | `Banner status info` with **collapsible** children (default closed), title "We'll include some details to help us" | `MetadataList density compact`: Shop · Fix-It Camden (id `shp_…`) · Your role · Owner · Country · United Kingdom · App version · `a8ef4aa` · Page · `/tickets/[id]` (path only, never the query string, CS1.2) · Browser · Chrome 131 on Windows · Billing · Trial, 6 days left · Last error · Request ID `7f3a…c21` (only if the app showed one this session, else "None") |
| No attachments | `Text supporting` | "To send screenshots, reply to our email." |
| Footer | `LayoutFooter`: ghost **Cancel** · primary **Send** (`mod+Enter`) | |

| State | Shows |
|---|---|
| sending | **Send** `isLoading` "Sending…"; fields read-only |
| sent | dialog body replaced by `EmptyState` `CheckCircleIcon color success` **"Thanks. We'll reply by email."** (P16 placeholder; becomes "We usually reply within one working day." once confirmed) · "We've emailed you a copy." + primary **Close**. Focus on the heading |
| validation | "Write at least 10 characters." / "Keep it under 5,000 characters." inline |
| `429` (5 per hour) | `Banner status warning` "You've sent 5 messages this hour" · "Try again after 15:10, or email {support}." (time from `Retry-After`) |
| network / 5xx | `Banner status error` "Your message wasn't sent" · "Try again, or email {support}." The message text is kept |
| offline | **Send** disabled, tooltip "You're offline". The draft is kept until the dialog closes |
| read-only shop | works as normal (allow-listed). No `WriteButton` here, so `useCanWrite()` isn't used, only the offline rule |

Closing with typed text asks `AlertDialog` "Discard your message?" (**Discard** / **Keep writing**).

**Signed out** (sign-in footer, help pages): no form. A `mailto:` link to the support address (story 4.6).

**Accessibility:** `Selector` and `TextArea` have visible labels. The count is `aria-live polite` only within the last 100 characters (avoids chatter). The collapsible "We'll include" is a real disclosure button. The success heading receives focus.

---

## 7. Onboarding (OB1, G21)

### 7.1 Welcome dialog 📷 (story cut order #4)
**When:** the first time an owner lands on the dashboard of a shop (`me.membership.isOwner` and `membership.welcomeSeenAt` null, contract asks 1 and 12). After the onboarding wizard it opens on the first dashboard load. For owners of pre-existing shops it opens once on their next visit. Not for managers, FD, T.

`Dialog purpose info width 640`, title **"Welcome to RepairOS, Sara"**:
- `Text` "Here's a 3-minute tour of the counter, the ticket list and checkout. You can find it any time under Help."
- `VideoSlot` (in-app variant: placeholder "Video coming soon" until P14, then "Watch video" in a new tab; §4.6).
- `Text supporting` "Next: a short checklist to get ready for your first customer. Each step can be skipped."
- Footer: secondary **Show me around later** · primary **Start setup**.

**Start setup** closes the dialog and moves focus to the Getting started card heading (scrolled into view). **Show me around later**, Esc and the close button just close it. Every close sets `welcomeSeenAt` (`POST /api/me/welcome-seen`, contract ask 12). It never reopens. "Watch video" also marks the Getting started item **Watch the 3-minute tour** done (contract ask 13). In read-only shops it still shows (reading). With the 2FA prompt and billing banners present, the dialog opens over them. It never opens on `/tickets/new` or `/pos` (dashboard only).

### 7.2 Getting started additions 📷
The Sprint 6 `GettingStartedCard` (§13.3 there) gains items, a **Skip** per item and a "How?" link. Order (OB1.5, with the two items the story doesn't place: tour first, open repairs after customers, U24):

| # | Item | Description (to do) | Done when (derived) | How? |
|---|---|---|---|---|
| 1 | **Watch the 3-minute tour** | "See the counter, tickets and checkout." | tour opened (contract ask 13) | the welcome video |
| 2 | Shop details and logo | (Sprint 6) | (Sprint 6) | "Getting started in 15 minutes" |
| 3 | Tax rates checked | (Sprint 6) | (Sprint 6) | "Set up tax (US / UK / PK)" |
| 4 | Price list | (Sprint 6) | (Sprint 6) | "Build your price list" |
| 5 | **Import your customers** | "Bring your customer list from your old system or a spreadsheet." | a customers batch completed (not undone) | "Import customers and devices" |
| 6 | **Import open repairs** (flag `import.openTickets`) | "Add the repairs that are in your shop right now." | a tickets batch completed (not undone) | "Import open repairs" |
| 7 | Add products | (Sprint 6) | (Sprint 6) | "Products, stock and stock takes" |
| 8 | Invite your team | (Sprint 6) | (Sprint 6) | "Invite your team and roles" |
| 9 | **Print a test receipt and label** | "Check your printer before the first customer arrives." → `/settings/printing` | a print log exists | "Printing receipts and labels" |
| 10 | Open the register | (Sprint 6) | (Sprint 6) | "Opening and closing the register" |
| 11 | Check in your first device | (Sprint 6) | (Sprint 6) | "Check in a device" |
| 12 | **Turn on two-step verification** (owner, flag `security.2faPrompt`) | "Protect your shop with a code from your phone." → `/profile/security?enable=1` | my `twoFactorEnabled` | "Two-step verification and sessions" |
| 13 | Subscribe | (Sprint 6) | (Sprint 6) | "Trial, subscription and read-only mode" |

**Row anatomy** (`ListItem`): start icon (to do / done / skipped) · `label` · `description` · `href` (the item's page) · `endContent` `HStack`: `Link` **How?** (`/help/{slug}?market=`, new tab, accessible name "How to: Import your customers") + ghost `Button size sm` **Skip** (accessible name "Skip Import your customers", tooltip "Not needed").
- **Skipped:** start `Icon MinusCircleIcon color secondary` + `VisuallyHidden` "Skipped", description "Skipped", end ghost **Undo skip**. Skipped counts as done for progress (OB1.2). `POST /api/onboarding/skips { itemKey }` / `DELETE …/skips/:itemKey` (contract ask 13). Optimistic, with toast "Skipped Import your customers" + **Undo**.
- **Done and skipped items** move into a `Collapsible` "Done and skipped (5)" (closed) at the bottom of the card, so the to-do list stays short with 13 items (U25; changes Sprint 6 D24's "done items stay listed").
- **Subscribe** can't be skipped (it's the only item with consequences). The **Shop details** item can't be skipped either (its address prints on every receipt) (U26).
- Progress: `ProgressBar label "Setup progress" formatValueLabel "5 of 13 done"` (12 without the flag).
- Read-only: Skip and Undo skip are disabled `WriteButton`s (they're writes); the Subscribe item stays the fix.
- **1024:** "How?" and Skip stay on the row. The description wraps to two lines.

---

## 8. Imports: customers + devices and open tickets (IM3–IM5, G13–G18)

### 8.1 Entry points, permission and flags
- **Customers → Import** (`/customers/import`), **Tickets → More → Import open repairs** (`/tickets/import`, flag `import.openTickets`), **Settings → Imports** (history), Getting started items, help articles.
- Without `data.import`: the buttons and menu items aren't rendered. A direct URL shows `NoAccess` ("You don't have access to this page" / "Ask an owner or manager to import data."). The API answers 403.
- Flag off: `/tickets/import` renders `NotFoundView` (the API answers 404, PB6.4).
- **Read-only shop:** entries are visible as disabled `WriteButton`s with the read-only tooltip. A direct URL shows the wizard with a warning `Banner` "This shop is read-only. Imports start again after you subscribe." and **Upload** disabled. History stays readable. Undo is disabled with the same tooltip (story §3.3.6).

### 8.2 Wizard frame (`ImportWizardPage`, `form-wizard` template)
A **page**, not a dialog as in Sprints 3–4: the mapping tables are wide, the dry run can have 20,000 rows, and the run continues after the user leaves (U20).

| Region | Astryx | Content |
|---|---|---|
| Header | `Breadcrumbs` Customers / Import · `PageIntro` h1 "Import customers and devices" (tickets: "Import open repairs") + description "Bring your customers across from your old system or a spreadsheet. Nothing is saved until you check the file and press Import." + end: `PageHelpButton` · ghost `Button` **Need help? Send us your export** (opens Contact support with Import help) |
| Track | `Stepper label "Import steps" density compact` pinned under the header | **Upload → Match columns → Dry run → Import → Done** (story IM3.1). `onStepClick` only goes back (Match ← Dry run, Upload ← Match), never forward |
| Panel | one per step (below) | |
| Footer | `LayoutFooter hasDivider` sticky: start ghost **Back** · end primary step action | the primary is always bottom-right, so a keyboard user knows where it is |

**One import at a time (§3.3.4):** if a batch is `QUEUED | RUNNING` in this shop, the wizard opens on its progress (§8.7) instead of Upload, with info `Banner` "An import is running" / "Sara started importing customers at 10:42. You can start another one when it finishes." (`409 IMPORT_IN_PROGRESS` → the same banner).

**Leaving mid-wizard** (Upload to Dry run): the browser's before-unload prompt, plus an in-app `AlertDialog` "Leave the import? Your file and column matches are lost." for app navigation. During and after **Import** there's no prompt (the job runs on the server).

### 8.3 Step 1 · Upload
- `FileInput mode dropzone label "CSV file" accept ".csv,text/csv" maxSize 4 MB` with description "UTF-8 or Excel CSV, up to 4 MB and 20,000 rows. One row per customer; add a row for each extra device." (tickets: "…up to 2,000 rows. One row per repair.").
- secondary `Button icon ArrowDownTrayIcon` **Download the template** → `GET /api/imports/customers/template.csv` (`repairos-customers-template.csv`, example rows for the shop's country) + `Text supporting` "The template has example rows for {country}. Keep the header row."
- `Text supporting` + `Link` "What can I import from RepairDesk, RepairShopr or Square?" → help article.
- Choosing a file uploads at once: `POST /api/imports/customers/preview` (multipart, no mapping yet) → `ProgressBar isIndeterminate label "Reading customers.csv…"`. Success goes to Match columns with the auto-mapping.

| Error | Shows (`FileInput status` + `Banner` where noted) |
|---|---|
| > 4 MB (client) | "This file is larger than 4 MB. Split it into smaller files." |
| > 20,000 rows (`IMPORT_TOO_LARGE`) | `Banner warning` "This file has 34,000 rows" / "Split it into files of up to 20,000 rows and import them one after another." (tickets: 2,000) |
| not CSV / unreadable (`CSV_INVALID`) | "We couldn't read this file as CSV. In Excel, use File → Save as → CSV UTF-8." |
| Windows-1252 detected | not an error: info `Banner isCompact` on the Match step "This file wasn't UTF-8. We converted it; check that names with accents look right below." |
| empty / header only | "This file has no rows under the header." |
| network | `Banner error` "The upload failed" / "Check your connection and choose the file again." |

### 8.4 Step 2 · Match columns (customers) 📷
`VStack gap 6`:
1. **Columns table** (the Sprint 4 `MatchColumnsTable`, `Table density compact`, sticky header). One row per file column: **File column** (header in `Text weight semibold` + up to 3 sample values `Text supporting`, truncated with `Tooltip`) · **Import as** (`Selector hasSearch size sm label "Import as {header}"` `isLabelHidden`, options grouped `SelectorOption` groups **Customer** (First name, Last name, Full name (split), Company, Phone, Second phone, Email, Address line 1, Address line 2, City, Region / state / county, Postcode / ZIP, Country, Notes, Marketing consent, Consent date, Customer ID from old system) · **Device** (Device type, Brand, Model, IMEI, Serial number, Colour, Device notes) · **Ignore**) · **Status** (badge, §0.3).
   - **Passcode-like headers** (passcode, PIN, pattern, password): Selector disabled on **Ignore**, badge "Never imported", supporting text **"Passcodes aren't imported. Ask the customer at the counter."** (§3.1).
   - Two columns mapped to the same field: the second Selector shows error status "Already used by “Mobile”" and the step can't continue.
   - **Full name (split)** selected: warning `Text supporting` under the row "We split on the last space: “Mary Ann Smith” → Mary Ann · Smith."
2. **Rules banner:** error `Banner isCompact` while neither a name field nor a phone is matched: **"Match a name or a phone column to continue."** (IM3.5).
3. **When a customer already exists** (`RadioList label "When a customer already exists"`): **Skip the row** (default, description "The customer in RepairOS stays exactly as it is. New devices on the row are still added.") · **Fill in empty fields only** (description "Adds missing details, like an email, to the existing customer. Updates are not undone."). No overwrite option (G14). `Text supporting` "Customers are matched by phone, then email. Names alone never match."
4. **Market notes** (info `Banner isCompact`, only when relevant): GB with **Marketing consent** matched: warning **"Only import consent you can prove you collected."** + `Text supporting` "Imported consent is labelled “Imported from previous system” on each customer." (G18). All markets: info "Phone numbers without a country code are read as {UK} numbers." (PK: "Numbers like 0300 1234567 become +92 300 1234567.").
5. Footer: **Back** (to Upload) · primary **Check rows** → `POST …/preview` with `mapping` + `existingMode` → Dry run.

**1024:** the table keeps 3 columns (File column 40 % · Import as 300 px · Status 140 px). Samples wrap to one line each.

### 8.5 Step 2 · Match columns (tickets) 📷
Same columns table with the ticket fields (Old ticket number*, Checked in, Due, Status, Customer ID from old system, Customer name, Customer phone, Customer email, Device type, Brand, Model, IMEI, Serial, Problem*, Accessories, Condition notes, Internal note, Assigned to (email), Estimate, Deposit paid, Priority). **Old ticket number** and **Problem** are required (error banner "Match the old ticket number and problem columns to continue.").

Then **Status mapping** (`Section` `Heading level 2` "Match your statuses" + `Text supporting` "Only repairs still in the shop are imported. Map finished statuses to Skip row."):
`Table density compact`: **Status in your file** ("Awaiting parts") · **Rows** ("14") · **RepairOS status** (`Selector size sm label "RepairOS status for Awaiting parts"`, options: the shop's statuses grouped **Open** / **Waiting** / **Ready**, then **Skip row**). Auto-suggestions by name similarity are marked info "Suggested". Values that read as finished ("Completed", "Picked up", "Collected", "Cancelled", "Closed", "Refunded"; list in contracts, contract ask 16) are locked to **Skip row**, with `Tooltip` "Only repairs still in the shop are imported." A row with no choice blocks **Check rows** ("Choose a status for 2 values"). Empty status cells are one row "(empty)", default the shop's first Open status.

**Dates:** info `Banner isCompact` **"Dates are read as DD/MM/YYYY, your shop's format. 2025-03-04 also works."** (US: MM/DD/YYYY).
**Estimates:** info `Text supporting` "Estimates become one line “Estimate from previous system” using your services tax. Check tax on imported estimates." **Deposits:** "Deposits paid before aren't recorded as payments. They show on the ticket, and you record them at checkout as “Paid before RepairOS”." (G15).

### 8.6 Step 3 · Dry run 📷 (§3.3.1, IM3.7)
**Purpose:** see exactly what will happen to every row before anything is written.

| Region | Astryx | Content |
|---|---|---|
| Totals | `Grid columns {minWidth 150, max 6}` of `Card variant muted padding 4` (Sprint 6 `ReportTotals` look) | customers: **Create customer** 12,104 · **Add device** 3,050 · **Fill empty fields** 0 (shown only in Fill mode) · **Skip (exists)** 211 · **Merged rows** 85 · **Errors** 30 (error icon + text when > 0) · **Warnings** 412. Tickets: **Create ticket** 168 · **New customers** 22 · **Skipped** 9 · **Errors** 2 · **Warnings** 5 |
| Summary line | `Text` | "12,400 rows: 12,370 will be imported, 30 have errors and will be left out." Tickets: "168 repairs will get ticket numbers **T-1043 to T-1210**." (contract ask 15: `ticketNumberPreview`) |
| Filter | `Toolbar label "Dry-run filters"`: `SegmentedControl size sm label "Show"` **Problems** (errors + warnings, default when any) / **Errors** / **Warnings** / **All** · `TextInput type search` "Find row, name or phone" · end: secondary **Download dry-run result (CSV)** (`ArrowDownTrayIcon`) | |
| Rows | `Table density compact` paged on the server (100 per page, `Pagination`, contract ask 15) | **Row** (# in the file) · **Outcome** (badge, plus warning badge "2 warnings") · **Customer** (name + phone as E.164 formatted, supporting email) · **Device** ("iPhone 13 · IMEI …4521") · **Messages** (`List density compact`: "Phone: isn't a valid number for the UK" · "IMEI: Excel shortened this number. Format the column as text." · "Possible duplicate of Jane Smith (+44 7700 900123)" with `Link` to that customer, new tab). Tickets: **Row** · **Outcome** · **Old #** · **Customer** · **Device** · **Status** (mapped name) · **Messages** |
| Notes | `Banner isCompact` stack | expired preview (below); "No messages are sent to customers by an import." (info, always) |
| Footer | **Back to matching** · primary **Import 12,370 rows** (disabled with tooltip "Nothing to import" at 0) | |

- **Row cap on screen:** filters run on the server preview, so 20,000 rows never sit in the browser.
- **Preview older than 30 minutes** (`IMPORT_PREVIEW_EXPIRED`, from the page timer or the commit answer): warning `Banner` **"This check is more than 30 minutes old"** · "Check the file again before importing." + primary **Check again** (re-sends the kept `File` and mapping, §0.2). **Import** is disabled until then.
- **Download dry-run result:** the Sprint 6 export pattern (`isLoading` "Preparing CSV…", toast "Downloaded repairos-customers-dry-run-2026-12-26.csv"). The file lists every row with outcome and messages, formula-escaped.

**Confirm** (`AlertDialog`, from **Import 12,370 rows**): title **"Import 12,370 customers?"** · description "No messages are sent to customers. You can undo this import for 7 days, as long as nothing it created has been used." Tickets: "Import 168 open repairs? They get ticket numbers T-1043 to T-1210. No messages are sent to customers. You can undo for 7 days if nothing has changed on them and no new ticket was created after them." → primary **Import** (`isLoading`) → `POST /api/imports/previews/:id/commit` (Idempotency-Key per click) → `202 { batchId }` → Import step.

**1024:** Messages wraps. Device hides into supporting text under Customer ("iPhone 13 · …4521"). Totals wrap to two rows of 3.

### 8.7 Step 4 · Import (running) 📷
`ImportProgressCard`, also the body of the import detail page while running:
- `Heading level 2` **"Importing customers"** + `ImportBatchStatusBadge`.
- `ProgressBar label "Import progress" value progressRows max rowCount hasValueLabel formatValueLabel "4,000 of 12,400 rows"`.
- `Text aria-live polite` (updates at most every 10 s for screen readers): "4,000 of 12,400 rows imported."
- `Text supporting` **"You can leave this page. The import keeps running, and we'll email you when it's done."** + `Link` "Imports history".
- Polls `GET /api/imports/:batchId` every 2 s (backs off to 10 s after 5 minutes). `QUEUED` shows `ProgressBar isIndeterminate` "Waiting to start…".
- When it finishes, the step moves to **Done** on its own, with focus on the Done heading.
- If the user is elsewhere in the app when their batch finishes, the frame shows an info `Toast` "Your customer import is done: 12,370 imported" + **View** (→ detail). It uses `me.runningImport` (contract ask 17) and polls only while it's set (U21).

### 8.8 Step 5 · Done 📷 (IM3.8)

| Outcome | Shows |
|---|---|
| `COMPLETED` | `EmptyState` `CheckCircleIcon color success` **"12,370 customers imported"** · `MetadataList`: Customers created 12,104 · Devices added 3,050 · Filled in 0 · Skipped (already in RepairOS) 211 · Errors 0 · buttons: primary **View customers** (`/customers?importBatchId=`, contract ask 14) · secondary **Import another file** · ghost **Imports history** |
| `COMPLETED_WITH_ERRORS` | `EmptyState` with `ExclamationTriangleIcon color warning` **"12,370 customers imported, 30 rows left out"** · same list · secondary **Download 30 rows with errors** (`errors.csv`) · `Text supporting` "Fix them in the file and import it again. Rows already imported are skipped." |
| `FAILED` | error `Banner` **"The import stopped at row 4,000"** · "The first 4,000 rows are imported. Resume to continue from there." + primary **Resume** (`POST …/resume`) · ghost **Contact support** (Something's broken, with the batch id in the message) |
| Tickets | title "168 open repairs imported" · list: Tickets T-1043 to T-1210 · New customers 22 · Skipped 9 · primary **View imported repairs** (`/tickets?importBatchId=`) · `Text supporting` "Deposits paid before RepairOS show on each ticket. Record them at checkout as “Paid before RepairOS”." |

Every Done state ends with `Text supporting` "You can undo this import until 2 Jan 2027 in Settings → Imports." (if eligible).

### 8.9 Settings → Imports (`/settings/imports`) 📷
`settings-sidebar` frame, full-width content (a data view, not the 640 column). `PageIntro` h1 "Imports" · description "Customer and open-repair imports from the last 12 months. Product and price-list imports are in their own pages." End: secondary **Import customers** · secondary **Import open repairs** (flag).

`Table` (sort: started, newest first; cursor `Pagination` 25): **Started** (`Timestamp format date_time` shop zone) · **What** ("Customers" / "Open repairs", supporting `fileName`) · **By** (name) · **Status** (`ImportBatchStatusBadge`) · **Result** ("12,370 imported · 30 errors" / tickets "168 tickets · T-1043–T-1210") · **Undo** (`Text supporting` "Until 2 Jan" / "Not available" / "Undone 27 Dec") · row `MoreMenu` "Actions for import of 26 Dec": **View** · **Download errors** (when errors) · **Undo import…** (when allowed). The first cell is a `Link` to the detail page.
- Empty: `PageEmpty first-use` `ArrowUpTrayIcon` **"No imports yet"** · "Bring your customers and open repairs across from your old system." + primary **Import customers**.
- Loading: `RowsSkeleton rows 5`. Error: `PageLoadError`.
- **1024:** By hides into supporting text under What. Undo merges into Result's supporting text.

### 8.10 Import detail (`/settings/imports/[batchId]`) 📷
`Breadcrumbs` Imports / 26 Dec 2026 10:42 · h1 "Customer import, 26 Dec 2026" + `ImportBatchStatusBadge` · `MetadataList`: File `customers.csv` · Started by Sara K. · Started / Finished · Rows 12,400 · Created 12,104 · Devices 3,050 · Filled 0 · Skipped 211 · Errors 30 · When a customer existed "Skip the row" · Tickets (ticket batches) T-1043–T-1210. Actions: running → `ImportProgressCard` · failed → **Resume** · errors → **Download errors** · **Undo import** (secondary, destructive styling only in the dialog) with `Text supporting` "Available until 2 Jan 2027".
- Mapping is shown in a closed `Collapsible` "Columns used" (`Table`: File column → Imported as) for support conversations.
- Unknown or another shop's id: `NotFoundView` "This import doesn't exist" + **All imports** (404, never 403).

#### 8.10a Stuck imports (review S5)
When `stuck` is true (queued or running with no progress for 10 minutes, or an undo that stopped), the detail shows a warning `Banner` (`StuckImportBanner`) **"This import has stopped"** with `lastError` when present, and the actions **Try again** (`canRetry`, `POST …/retry`) and **Cancel…** (`canCancel`, `POST …/cancel`). Both are write actions, so they are disabled in read-only shops; the page is Owner and Manager only.
- **Cancel…** opens an `AlertDialog` that explains the outcome before confirming: a queued or running import becomes Failed, keeps what was imported and can be resumed; an undo that had not started goes back to Completed with nothing deleted; an undo that had started stops as Undone and keeps the rest (listed in `lastError`).
- `IMPORT_NOT_STUCK` (409): toast with its message ("…after N minutes"), then the batch reloads.
- The automatic sweeper (worker, hourly and daily) does the same recovery without anyone pressing anything; each action is in the audit log as `import.recovered`.
- After the 7-day purge (`errorsPurged`), **Download errors** is hidden on the detail, the history row menu and the done view, and `errorsNote` is shown as `Text supporting`. A 410 `IMPORT_ERRORS_PURGED` from a stale page reloads the batch.
- Paid before RepairOS: the API allows that method only up to the imported deposit still unused (`PAID_BEFORE_NOT_ALLOWED`, `{ maxMinor }`); the payment dialog shows "You can record at most $20.00 as paid before RepairOS for this ticket." (or the contract message when nothing is left).

### 8.11 Undo (`UndoImportDialog`) 📷 (§3.3.5, G17)
Opening **Undo import…** calls `GET /api/imports/:batchId` (fresh `undo` block, contract ask 15).

**Allowed** (`AlertDialog`, `AlertDialogAsyncAction` shape):
- title **"Undo this import?"**
- description customers: "This permanently deletes the 12,104 customers and 3,050 devices this import created. Details it filled in on existing customers stay as they are." Tickets: "This permanently deletes the 168 tickets (T-1043 to T-1210) and the 22 customers this import created. The next new ticket will be T-1043 again."
- `Text supporting` "Nothing else in your shop changes. This can't be reversed."
- **Cancel** · destructive primary **Undo import** (`isLoading` "Starting…") → `POST …/undo` → dialog closes, the detail shows status "Undoing…" with a `ProgressBar`, then neutral `Badge` "Undone" and toast "Import undone: 12,104 customers removed".

**Blocked** (`Dialog purpose info width 520`, title **"This import can't be undone"**):
- `Text` "Some of what it created has been used since, so undoing it would delete real work."
- `List` of reasons from `undo.blockers` (contract ask 15), each with a count and up to 3 example links: "12 customers have new tickets, invoices or messages" (Jane Smith, Ali Khan, …) · "3 tickets were updated (status, notes or photos)" · "A newer ticket, T-1211, was created after this import" (tickets only) · "The shop is read-only" (subscribe first).
- `Text supporting` "You can still archive or erase customers one by one on their pages."
- **Close**.

**Expired** (> 7 days): the menu item is disabled with `description` "Available for 7 days, until 2 Jan". `IMPORT_UNDO_EXPIRED` from a stale page → the blocked dialog with the reason "Undo was available until 2 Jan 2027".
**Race:** `IMPORT_UNDO_BLOCKED` on submit → the dialog switches to the blocked view with the returned reasons. `STALE_RECORD` → "This import changed. Check it again." + **Reload**.

### 8.12 Imported records in the rest of the app
- **Ticket page** (`/tickets/[id]`): neutral `Badge` "Imported" beside the status. Header metadata gains **Previous system** "#4512" (copyable `Code`). An info `Banner isCompact` (pinned, not dismissable) **"Deposit paid in previous system: $20.00"** · "Record it at checkout as “Paid before RepairOS”." when the row had `deposit_paid` (contract ask 14: `importedDeposit { amountMinor, currency }`). The intake section shows `Text secondary` "Intake checklist and signature: not recorded (imported)". The timeline shows "Imported from previous system (#4512)". "In shop for 12 days" uses `originalCheckedInAt`.
- **Payment dialog** (Sprint 5) for an imported ticket with a deposit: info `Banner isCompact` "Deposit paid in previous system: $20.00" + secondary small **Add as Paid before RepairOS** (adds a tender line with that method and amount, editable). The method appears in the Other list as **"Paid before RepairOS"** (created by the first ticket import; Settings → Sales can switch it off).
- **Customer page:** consent line "Consent imported from previous system on 3 Mar 2024" (`CONSENT_SOURCE_LABELS.IMPORTED`, contract ask 14). The **Customer ID from old system** shows in the details `MetadataList` as "Previous system ID".
- **Global search / scan:** results for an `externalRef` match read "T-1050 · Previous system #4512 · Jane Smith". An exact scan of "4512" or "#4512" opens the ticket directly when it is the only match (§0.6).
- **Ticket and customer lists** accept `?importBatchId=` and show a removable `Token` "From import of 26 Dec" in the filter bar.
- **Reports:** Tickets and turnaround and Technician performance definitions gain "Imported repairs aren't counted in check-ins or turnaround." (story IM4.6).

### 8.13 States summary (imports)
| State | Where | Shows |
|---|---|---|
| Loading | history, detail | `RowsSkeleton`, `Skeleton` metadata |
| Empty | history | §8.9 |
| Error | any request | field / `Banner` per step; page loads use `PageLoadError` |
| No permission | all routes | `NoAccess`; entries hidden |
| Flag off | tickets import | `NotFoundView`, menu item hidden, Getting started item hidden |
| Read-only | wizard, undo | disabled with the read-only tooltip; history readable |
| Long data | 20,000 rows | server-paged dry run, progress bar, background job |
| Another import running | wizard | progress of that batch (§8.2) |
| 1024 | all | as noted per step; the footer stays sticky so the primary action never scrolls away |
| Offline | wizard | Upload and Import disabled ("You're offline"); a running batch keeps going on the server, and progress resumes polling when online |

---

## 9. Account security (AS1–AS4, S1)

### 9.1 Profile → Security (`/profile/security`) 📷
`settings` single column (640) under the Profile tabs (§1.1). `PageIntro` h1 "Security" · description "{name} · {email}". `Section`s with h2:

1. **Two-step verification** (§9.2–9.6)
2. **Password** (§9.9)
3. **Sessions** (§9.8)

Data: `me.user.twoFactorEnabled`, `me.user.backupCodesLeft` (contract ask 6), `GET /api/auth/list-sessions` (Better Auth). Every user has this page. It works in read-only shops (personal, not a shop write, so no `WriteButton`) and offline-disabled actions use the offline tooltip.

### 9.2 Two-step verification section
**Off:** `Text` "Protect your account with a 6-digit code from an app on your phone, like Google Authenticator, Microsoft Authenticator or 1Password." · `Text supporting` "You'll enter a code when you sign in on a new browser." · primary **Turn on two-step verification**. Owners also see warning `Text supporting` with icon: "Owners can see billing, exports and every customer. We strongly recommend it."
**On:** success `BillingStatusText`-style `HStack` (`StatusDot variant success` + `Text weight semibold` "On") · `Text supporting` "Turned on 20 Dec 2026." · `MetadataList`: **Backup codes** "8 of 10 left" · actions: secondary **Get new backup codes** · ghost **Turn off**.
**Backup codes ≤ 2:** warning `Banner isCompact` "Only 2 backup codes left" · "Get new ones so you can still sign in if you lose your phone." + **Get new backup codes**.
`?enable=1` (from the checklist, banner or user menu) opens the enrolment dialog on load if 2FA is off.

### 9.3 Enrolment dialog 📷 (AS1.1, `form-wizard-dialog`)
`Dialog width 520 title "Turn on two-step verification"` with `Stepper label "Setup steps" density compact horizontalOptions {collapsedVariant withLabel}`: **Password → Scan → Verify → Backup codes**.

| Step | Content | Primary |
|---|---|---|
| 1 Password | `TextInput type password label "Your password" autoComplete current-password hasAutoFocus` · `Text supporting` "To keep your account safe, confirm it's you." | **Continue** → `twoFactor.enable({ password })` (returns the TOTP URI and backup codes, held in memory only) · wrong password: field error "That password isn't right." |
| 2 Scan | `Text` "Scan this QR code with your authenticator app." · `TotpQrCode` (200 × 200, centred) · `Text supporting` "Can't scan it? Enter this key instead:" + `Code` setup key in groups of 4 ("JBSW Y3DP EHPK 3PXP") + `IconButton` `DocumentDuplicateIcon label "Copy setup key"` (`useClipboard`, toast "Copied") · `Text supporting` "Account: RepairOS (sara@fixit.co.uk) · Time-based, 6 digits" | **Next** |
| 3 Verify | `OneTimeCodeField` **6-digit code from the app** · `Text supporting` "The code changes every 30 seconds." | **Verify** → `twoFactor.verifyTotp` · wrong: "That code didn't work. Check the time on your phone is set automatically." · locked: as §3.4 |
| 4 Backup codes | success `Banner isCompact` "Two-step verification is on" · `Text` "Save these 10 backup codes. Each works once if you can't use your phone. **We won't show them again.**" · `BackupCodesBlock` (2 columns of 5 in the code block, Copy built in) + **Download** (`repairos-backup-codes.txt`) + **Print** · `CheckboxInput` **"I've saved my backup codes"** (required) | **Done** (disabled until ticked; tooltip "Tick the box once you've saved the codes") |

- Steps 1–3: **Cancel** (ghost) and Esc close the dialog and nothing is turned on (the half-enabled secret is discarded server-side when not verified; Better Auth behaviour, contract ask 7 to confirm).
- Step 4: `purpose required` (no Esc, no close button), so the codes can't be lost by a stray key. **Done** closes; the section shows On; email "Two-step verification turned on" goes out (AS3).
- **Back** (ghost) on steps 2–3 goes back one step (not to Password).
- **1024:** unchanged (520 dialog). At narrow heights the dialog body scrolls; the QR is never scaled below 160 px.
- **Accessibility:** QR has `role img` and a label that points to the key: "QR code for your authenticator app. If you can't scan it, use the setup key below." The key is selectable text. The `Stepper` is an ordered list "Setup steps, step 2 of 4". Focus goes to the step's first field or heading on each step change.

### 9.4 Get new backup codes
`Dialog purpose form width 520 title "Get new backup codes"`: `Text` "Your old backup codes stop working as soon as you get new ones." · `TextInput type password label "Your password"` · **Cancel** · primary **Get new codes** → step 4 content (codes + checkbox + **Done**, `purpose required`). Email "Backup codes regenerated" (AS3).

### 9.5 Turn off
`Dialog purpose form width 480 title "Turn off two-step verification?"`: `Text` "Your account will be protected by your password only." · owners: warning `Banner isCompact` "Owners can see billing, exports and every customer. We recommend keeping it on." · `TextInput type password label "Your password"` · `OneTimeCodeField` **6-digit code** (with **Use a backup code instead**) · **Keep it on** (secondary, default focus) · destructive primary **Turn off**. Errors as §3.4. Success: toast "Two-step verification is off", email (AS3).

### 9.6 Lost phone (AS1.7)
No self-service reset. The section's `Text supporting` (when on): "Lost your phone? Use a backup code to sign in, then turn this off and on again with your new phone. No backup codes either? **Contact support**." (opens Contact support, topic Question). Support resets 2FA by CLI (§12).

### 9.7 Owner 2FA prompt (dashboard) 📷 (AS1.5, flag `security.2faPrompt`)
On the dashboard only, for users with `billing.manage`-level ownership (`me.membership.isOwner`) and 2FA off, unless dismissed less than 14 days ago (`me.user.twoFactorPromptDismissedAt`, contract ask 6). Placed under the Getting started card, above the ticket tiles:
- `Banner status info icon ShieldExclamationIcon isDismissable` title **"Protect your shop: turn on two-step verification"** · description "A code from your phone stops anyone who learns your password from getting in." · `endContent` primary sm **Turn on** → `/profile/security?enable=1`. `dismissLabel` "Remind me in 14 days". Dismiss → `POST /api/me/2fa-prompt-dismiss` (contract ask 6), optimistic.
- Not shown to other roles (G2) or on other pages. It is shown in read-only shops too (personal security, not a shop write).

### 9.8 Sessions 📷 (AS2, story cut order #8)
`Section` "Sessions" · `Text supporting` "Where you're signed in. Sign out of any device you don't recognise or don't use any more." · end: secondary **Sign out of all other sessions** (hidden when there's only this session).

`Table density compact aria-label "Your sessions"` (sorted: this device first, then last active newest):
| Column | Content |
|---|---|
| Device | `Icon` (`ComputerDesktopIcon` / `DeviceTabletIcon` / `DevicePhoneMobileIcon` from the parsed user agent) + `Text` "Chrome on Windows" + info `Badge` "This device" · supporting "Unknown browser" when unparsable |
| Location | `Text` IP "81.2.69.160" (no geolocation lookup: no third-party call) |
| Signed in | `Timestamp format date_time` (shop zone of the active shop) |
| Last active | `Timestamp format relative isLive` ("5 minutes ago") |
| (action) | ghost `Button size sm` **Sign out** (accessible name "Sign out Chrome on Windows, last active 5 minutes ago"); not on this device's row |

- **Fresh-session rule** (> 1 hour old, AS2.2): when the API answers that a fresh session is needed (contract ask 8: code `SESSION_NOT_FRESH`), `Dialog purpose form width 420` **"Confirm your password"** · "For your security, enter your password to sign out other sessions." · password · **Confirm** → retries the action.
- **Sign out one:** no confirm (it's undoable by signing in again). Toast "Signed out Chrome on Windows". The row disappears.
- **Sign out all others:** `AlertDialog` "Sign out of 3 other sessions?" · "Anyone using RepairOS on those devices will need to sign in again." → **Sign out others**. Toast "Signed out of 3 other sessions".
- Only this session: `Text secondary` "This is your only active session."
- Loading: `RowsSkeleton rows 3`. Error: inline `LoadError` in the section (the rest of the page works).
- **Long data:** up to 50 sessions are shown (30-day sliding sessions on shared devices can pile up). The rest come behind ghost **Show all (64)**.
- **1024:** Location moves into Device's supporting text ("Chrome on Windows · 81.2.69.160"). Signed in hides (Last active stays).
- **Story cut order #8:** if the list is cut, the section keeps only `Text` + **Sign out of all other sessions**.

### 9.9 Password section
`Text` "Changing your password signs you out everywhere else." · secondary **Change password** → `Dialog purpose form width 480 title "Change password"`: **Current password** (`autoComplete current-password`) · **New password** (`autoComplete new-password`, description §3.5) · **Cancel** · primary **Change password**. Errors: wrong current "That password isn't right." · `PASSWORD_TOO_WEAK` "Choose a less common password." · too short "Use at least 10 characters." Success: toast "Password changed. Other sessions were signed out." The sessions table refetches. Email "Password changed" (AS3). (U19: the app had no change-password screen; S1 needs one.)

### 9.10 Email verification banner and gates 📷 (AS4, G5)
- **Banner** (`EmailVerifyBanner`, frame slot 4) for a signed-in user with `me.user.emailVerified === false`: info, title **"Verify your email"**, description "We sent a link to sara@fixit.co.uk. Verify it to subscribe and invite staff." · `endContent` secondary sm **Resend email** (`isLoading`, then the label becomes "Sent" for 60 s; `429` → toast "Wait a minute before sending another email.") · dismissable for the rest of the day (local storage per user + date). The gates still explain themselves after dismissal.
- **Gates** (the API answers `403 EMAIL_NOT_VERIFIED`; the UI pre-empts it):
  - Settings → Billing **Subscribe** (and Switch to annual, Buy SMS): disabled `WriteButton` with `tooltip` **"Verify your email first"**, plus a warning `Banner isCompact` inside the Plan card "Verify your email to subscribe" · "Check your inbox for the link from RepairOS." + **Resend email**.
  - Settings → Staff **Invite**: disabled with the same tooltip. The seat banner isn't affected.
  - A `403 EMAIL_NOT_VERIFIED` that slips through (another tab) shows the same inline banner in the dialog or card. No toast.
- **Verification link** → Better Auth verifies → redirect to `/?verified=1` → success toast **"Email verified. You can now subscribe and invite your team."** and `me` refetch (banner and gates go). An expired or used link → `/sign-in?verifyError=1` (or the dashboard if signed in) with warning `Banner` "This verification link has expired" + **Send a new link**.
- Invited users and migrated staging accounts are verified, so they never see any of this (AS4.2–4.3).
- Changing the sign-in email is not in scope (no screen).

### 9.11 Staff list "2-step" column 📷 (§0 special rules)
Settings → Staff table gains **2-step** after Role: success `Badge` "On" / neutral `Badge` "Off". The column renders only when the API includes `twoFactorEnabled` on members, which it does for owners only (contract ask 6). No actions: an owner can't change it for someone else. Header `InfoTip` "Each person turns this on in their own Profile → Security. You can't change it for them." **1024:** the column stays (narrow, 80 px).

### 9.12 Security emails (AS3, copy for `packages/email`)
Subjects: "Two-step verification turned on" · "Two-step verification turned off" · "New backup codes created" · "Your password was changed" · "Two-step verification was reset by RepairOS support". Body first line states what happened, when (shop-less, so in UTC with the user's browser zone if known: "26 Dec 2026, 10:42 UTC"), and from which browser. Every one ends with **"If this wasn't you, reset your password and contact support."** with both links. No codes or IP addresses in the email.

---

## 10. Announcements and What's new (PB2, G30)

### 10.1 What's new
§5.4 (panel) and §5.3 (dot). Public mirror at `/help/whats-new` (static, all roles' entries without role filtering, U13).

### 10.2 Announcement banner 📷 (story cut order #7)
`AnnouncementBanner` in frame slot 3 for entries with `banner: true` whose window `[startsAt, endsAt)` contains now and whose `roles` include mine, not dismissed by me (`me.dismissedAnnouncementIds`, contract ask 11).
- `Banner status info|warning` (from `severity`) · title = entry `title` ("Planned maintenance on Sunday") · description = a generated time line in the **shop timezone** ("Sunday 29 Dec, 03:00–03:30 GMT. RepairOS may be unavailable for up to 30 minutes.") followed by the entry's `summary` (one sentence, plain markdown inline) · `endContent` ghost sm **Details** (opens What's new scrolled to the entry) when the entry has a body · `isDismissable` → `POST /api/me/announcements/:id/dismiss`, optimistic.
- Several at once: the newest warning, else the newest info, with `Text supporting` "+1 more announcement" linking to What's new.
- Shown in read-only shops (story 6.8). Not on public pages (`/s`, `/u`), print pages or the site.
- The window is checked on the client every minute, so a banner appears and leaves on time without a reload (entries ship in the build).
- **Accessibility:** announced once by the frame's polite live region. Doesn't take focus. Warning has the warning icon and text.

---

## 11. Settings and other touchpoints

### 11.1 Settings → General: usage data (PB4.4)
New `Section` "Product improvement" at the end of the General form (owners with `settings.manage`; others see the value read-only):
- `Switch` **"Share anonymous usage data with RepairOS to improve the product"** · description "Counts and timings, like how long a check-in takes. Never names, phone numbers, ticket text or sale amounts. Applies to everyone in this shop." · `Link` "What we collect" → `/legal/privacy#analytics`. Default on during the pilot (wording and default go to P8). Saves with the form (contract ask 19: `shop.usageAnalytics`).
- When PostHog isn't configured on the server, the switch still shows its stored value (nothing is sent anyway). No "not configured" message: it would leak deployment detail to shops.

### 11.2 Billing page: pilot code (§6.1)
A COMPLIMENTARY shop created from a pilot code shows the Sprint 6 complimentary state plus neutral `Badge` "Pilot" and `Text supporting` "From pilot code ABCD-1234." (contract ask 4: `billing.pilotCode`). Subscribe appears 14 days before the end (Sprint 6 G10). `409 SUBSCRIPTION_NOT_NEEDED` (S4.3) → info `Banner isCompact` "Your shop is complimentary until 30 Jun 2027. You can subscribe from 16 Jun." No toast.

### 11.3 Low stock report (BF4, G35) 📷
Sprint 6 §4.11 changes:
- A first group **"Below zero"** (warning icon + text in the header, `Text supporting` "Products with negative stock, even without a reorder point. Count them or receive stock.") listing negative products. Its rows suggest by `suggestReorderQty`.
- Rows covered by open POs stay in their supplier group with neutral `Badge` "Covered by open POs", **Suggested** "0", unticked when sent to a purchase order. CSV says the same.
- Definition line becomes: "Active tracked products at or below their reorder point, and any product below zero. Suggested order brings stock back above the reorder point after what's on order." The count equals the dashboard tile and the list filter (shared test).

### 11.4 Not changed this sprint
- Pickup-signature mode and tax-mode banner UIs (BF8): already specified in `sprint4.md`. Verify, no new design.
- Stale-tab banner: `sprint6.md` §17.
- Brand theme (P2): neutral theme until the product owner delivers name, logo and colour. Every new composite uses semantic tokens only, so a brand theme needs no screen change.

---

## 12. Admin and support-only actions: CLI only (G33)

There are **no admin or support screens** in Sprint 7. The story defines these as CLI scripts run by the tech lead or support. They need no web UI and must not get one:

| Action | CLI (story) | What the user sees |
|---|---|---|
| Create / revoke pilot codes | `pnpm pilot:code --market … --uses … --expires … [--complimentary-days …] [--revoke]` | the sign-up flow (§3.1); Billing "Pilot" (§11.2) |
| Feature flags per shop / everywhere | `pnpm flags:set --shop|--all-pilots --flag … --on|--off --note …` + `FLAGS_FORCE_*` env | entries appear or disappear on the next `me` (flagged routes 404) |
| Announcements and changelog | markdown files in `apps/web/content/changelog/` shipped by deploy | §5.4, §10.2 |
| Reset a user's 2FA | `pnpm auth:reset-2fa --email … --note …` | signed out everywhere, email "reset by support"; next sign-in has no 2FA step |
| Complimentary seats | `billing:comp --seats n` | Billing users bar |
| Convert an export (optional) | `pnpm import:convert …` | the owner imports the converted file through §8 |
| Restore drill, backups | ops scripts | nothing |

Staging QA uses the existing `/dev/outbox` to read the new emails (verification, security, support copy, import done, early access). No new dev page.

---

## 13. Accessibility notes (sprint-wide)

**Site and help (new: they're public and must work at 375 px):**
- One `h1` per page. Footer column titles are h2 (`Heading level 2` with a small type), the FAQ triggers are h3 inside an h2 section.
- Landmarks: `header` (TopNav `label "Site"`), `nav` for the footer (`aria-label "Footer"`), `main`, `MobileNav` `label "Site menu"`. Skip link "Skip to content" first in `SiteFrame` (the Sprint 6 `SkipLink`).
- `MobileNav` traps focus while open, Esc closes, focus returns to the toggle (Astryx behaviour; verify in e2e at 375).
- Images: meaningful alt on screenshots; decorative icons `aria-hidden` (Astryx `Icon` default). Help images fail the build without alt.
- Lighthouse Accessibility 100 and axe AA on every site and help page at 375, 1024 and 1440 (MK4.4–4.5).
- Region and interval switches are radio groups with visible labels; the price is one spoken sentence (§2.4).
- Draft and preview banners are text, not only colour (error/warning banners carry their icon and title).

**In-app:**
- **Focus order on pages with "?":** h1 → page actions → "?" (last). Drawer and dialogs return focus to their opener.
- **2FA fields:** `inputMode numeric` + `autoComplete one-time-code` (iOS/Android autofill), visible label, errors linked with `aria-describedby` (Astryx `status`), the lockout time in text. The QR always has the text key beside it.
- **Backup codes:** `CodeBlock` text is selectable and read as text. Copy announces "Copied" (toast). Print and Download are real buttons.
- **Import tables:** every `Selector` in the mapping table has a hidden label naming its file column ("Import as Mobile"). Error and warning outcomes have icon + text. The progress bar has a label and value text. The live progress text throttles to 10 s.
- **Disabled with reason:** read-only, unverified-email and offline gates use `aria-disabled` + tooltips reachable by keyboard (Sprint 6 rule).
- **Session table:** the action button's accessible name includes the device and last activity.
- **Colour tokens only:** status colours come from `Badge`/`Banner`/`StatusDot` variants; the QR uses `--color-text-primary` on the card background inside a light `Theme` (contrast ≥ 7:1 in both modes). No raw hex anywhere, including the site.
- **Reduced motion:** `Drawer` and `MobileNav` slides respect it (Astryx). The video never autoplays before a click.
- **Tests:** add to the route-manifest axe spec: `/help`, `/help/[slug]` (one per area), `/legal/*`, `/pricing` (three regions), `/early-access`, `/sign-up` (both steps), `/sign-in` (2FA step), `/profile/security` (off and on), `/customers/import` (each step via fixtures), `/tickets/import`, `/settings/imports`, `/settings/imports/[id]`, plus the open help panel, What's new, Contact support, the welcome dialog and the enrolment dialog (each step). Keyboard-only E2E: enrol 2FA (password → copy key → code → tick → Done), sign in with code, import 20 customers (upload → match → check → import → done) without a mouse.

---

## 14. Copy reference (error codes → UI copy, for `lib/errors.ts`)

| Code | Copy |
|---|---|
| `PASSWORD_TOO_WEAK` | "Choose a less common password." |
| (Zod min 10) | "Use at least 10 characters." |
| `EMAIL_NOT_VERIFIED` | "Verify your email first." (inline banner: "Verify your email to subscribe" / "…to invite staff") |
| `PILOT_CODE_INVALID` | "This code isn't valid. Check the link or contact us." |
| `RATE_LIMITED` (pilot code) | "Too many tries. Try again in an hour." |
| `RATE_LIMITED` (early access) | "You've sent a few requests already. Try again in an hour." |
| `RATE_LIMITED` (support) | "You've sent 5 messages this hour. Try again after {time}, or email {support}." |
| `RATE_LIMITED` / lockout (2FA) | "Too many wrong codes. Two-step sign-in is locked for 15 minutes. Try again after {time}." |
| `INVALID_TWO_FACTOR_CODE` (Better Auth) | "That code didn't work. Check the time on your phone and try again." |
| `INVALID_BACKUP_CODE` (Better Auth) | "That backup code didn't work. Each code works once." |
| `INVALID_PASSWORD` (Better Auth, re-auth) | "That password isn't right." |
| `SESSION_NOT_FRESH` (contract ask 8) | opens "Confirm your password" (§9.8) |
| `CSV_INVALID` | "We couldn't read this file as CSV. In Excel, use File → Save as → CSV UTF-8." |
| `IMPORT_TOO_LARGE` | "This file has {n} rows. Split it into files of up to {max} rows." / "This file is larger than 4 MB." |
| `IMPORT_MAPPING_INVALID` | "Match a name or a phone column to continue." (tickets: "Match the old ticket number and problem columns to continue.") |
| `IMPORT_PREVIEW_EXPIRED` | "This check is more than 30 minutes old. Check the file again before importing." |
| `IMPORT_IN_PROGRESS` | "An import is running. You can start another one when it finishes." |
| `IMPORT_UNDO_BLOCKED` | "This import can't be undone." + reasons |
| `IMPORT_UNDO_EXPIRED` | "Undo was available until {date}." |
| `SHOP_READ_ONLY` (import) | "This shop is read-only. Imports start again after you subscribe." |
| `SUBSCRIPTION_NOT_NEEDED` | "Your shop is complimentary until {date}. You can subscribe from {date − 14 days}." |
| `STALE_RECORD` (import) | "This import changed. Check it again." |
| 401 mid-session | "You were signed out. Sign in again to continue." |

---

## 15. Breakpoint summary (1024 and 1440)

| Screen | 1440 | 1024 |
|---|---|---|
| Site header | items + Sign in + 2 CTAs | items + Sign in + primary CTA (pilot-code CTA moves to the menu) |
| Home / features bands | side by side | side by side (50/50) |
| Pricing | card + included side by side | same, card 440 |
| Help article | body 680 + outline rail 240 | body only, "On this page" collapsible |
| Help index | 3 cards per row | 3 per row |
| Help panel | 480 drawer | 480 drawer, page visible behind scrim |
| Import wizard | full width tables | tables reflow per §8.4/§8.6; sticky footer |
| Imports history | 6 columns | 4 columns + supporting text |
| Profile → Security | 640 column | 640 column; sessions table drops a column |
| Enrolment dialog | 520 | 520 |
| TopNav | + Help icon | + Help icon (compact controls already) |

---

## 16. Build checklist (per screen → contracts)

| Screen | Read | Write | Helpers / constants |
|---|---|---|---|
| Site pages | none (static) | — | `PLAN_DISPLAY_PRICES`, `PRICES_CONFIRMED`, `formatMoney`, `PRODUCT_NAME` |
| Sign-up code / early access | `GET /api/public/signup-config` | `POST /api/pilot-codes/check`, sign-up with `pilotCode`, `POST /api/early-access` | `PilotCodeSchema`, `EarlyAccessRequestInput` |
| Help / What's new | build-time JSON | `POST /api/me/changelog-seen`, announcement dismiss | `help-index.json`, `changelog.json` |
| Contact support | `me` (context) | `POST /api/support/requests` | `SUPPORT_TOPICS`, `SupportRequestInput` |
| Onboarding | `GET /api/dashboard` (`gettingStarted`) | welcome-seen, skips | `GETTING_STARTED_ITEMS` (extended) |
| Imports | `GET /api/imports`, `GET /api/imports/:id`, preview rows | preview, commit, resume, undo | `IMPORT_KINDS`, field labels, header synonyms, `CLOSED_STATUS_SYNONYMS` |
| Security | `me.user`, list-sessions | Better Auth twoFactor / sessions / changePassword, prompt dismiss | `PasswordSchema` (min 10) |
| Email verification | `me.user.emailVerified` | Better Auth `sendVerificationEmail` | — |
| Flags | `me.flags` | — | `FEATURE_FLAGS` |

---

## 17. Contract asks

1. **`MeResponse` additions:** `user.emailVerified`, `user.twoFactorEnabled`, `user.backupCodesLeft`, `user.twoFactorPromptDismissedAt?`, `user.lastSeenChangelogAt?`, `dismissedAnnouncementIds: string[]` (active window only), `flags: Record<FeatureFlagKey, boolean>`, `membership.isOwner` and `membership.welcomeSeenAt?`, `deployment.signupMode` (for in-app copy). The UI never derives ownership from the role name: `isOwner` (or a permission) decides the welcome dialog and the 2FA prompt.
2. **Pricing display:** `PLAN_DISPLAY_PRICES[region]` gains optional `displayCurrency` / `displayAmounts` for a PKR display price (P1), and a `formatPlanPrice(region, interval)` helper so the site, home band and Billing page format identically. Keep `PRICES_CONFIRMED` exported (the ribbon reads it).
3. **`GET /api/public/signup-config`** → `{ mode: 'code' | 'open', earlyAccess: boolean, supportEmail?: string }` (public, cacheable 60 s).
4. **Pilot codes:** `PilotCodeSchema` (normalise case, spaces, hyphen) · `POST /api/pilot-codes/check { code }` → `200 { market?: 'US'|'GB'|'PK', complimentaryDays?: number }` or `400 PILOT_CODE_INVALID` (rate limited) · sign-up body `pilotCode?` · onboarding reads the reserved code's market (`GET /api/onboarding/defaults` → `{ lockedCountry? }`) · `GET /api/billing` adds `pilotCode?: string` for the "Pilot" badge.
5. **Early access:** `EarlyAccessRequestInput { name, shopName, email, country: 'US'|'GB'|'PK'|'OTHER', currentTool?, staffCount: '1'|'2-5'|'6-10'|'10+', website (honeypot) }` · `POST /api/early-access` → `204` (also for honeypot hits) · `429`.
6. **2FA extras:** `POST /api/me/2fa-prompt-dismiss` · `user.backupCodesLeft` (count only) · staff list members carry `twoFactorEnabled?` **only for owners** (the UI renders the column when present).
7. Confirm Better Auth `twoFactor.enable` discards an unverified secret when the dialog is cancelled, and that backup codes returned by `enable` stay valid after `verifyTotp` (the UI shows them at step 4).
8. **Fresh-session error:** a stable code (`SESSION_NOT_FRESH`) for revoke/revoke-all when the session is older than 1 hour, so the UI can open "Confirm your password" and retry.
9. **`Retry-After`** on the 2FA lockout `429`, the support `429` and the early-access `429` (the UI shows the time).
10. **Session list DTO:** `{ id, isCurrent, userAgent, browser, os, deviceKind: 'desktop'|'tablet'|'phone'|'unknown', ipAddress, createdAt, lastActiveAt }` (parsed server-side so every client shows the same names).
11. **Changelog and announcements:** `POST /api/me/changelog-seen` (sets `lastSeenChangelogAt = now`) · `POST /api/me/announcements/:id/dismiss` · frontmatter schema in contracts (`ChangelogEntryFrontmatter { date, title, summary, roles?, help?, banner?, startsAt?, endsAt?, severity? }`) validated at build.
12. **Welcome:** `POST /api/me/welcome-seen` (membership-scoped, idempotent).
13. **Onboarding:** `GETTING_STARTED_ITEMS` gains `watch_tour`, `import_customers`, `import_tickets`, `print_test`, `two_factor` · `gettingStarted.items[].skipped` · `POST /api/onboarding/skips { itemKey }` / `DELETE /api/onboarding/skips/:itemKey` · `POST /api/onboarding/tour-opened` (the "done when opened" signal) · `SKIPPABLE_ITEMS` constant (not `shop_details`, not `subscribe`, U26).
14. **Imported records:** ticket DTO `externalRef?`, `importBatchId?`, `originalCheckedInAt?`, `importedDeposit? { amountMinor, currency }`, `intakeRecorded: boolean` · customer DTO `externalId?`, `consentSource: 'IMPORTED'` with `CONSENT_SOURCE_LABELS.IMPORTED` "Imported from previous system" · list filters `?importBatchId=` on tickets and customers · global search and scan lookup match `externalRef` exactly (with or without `#`) and return it in the result · the "Paid before RepairOS" Other method flagged (`systemKey: 'PAID_BEFORE_REPAIROS'`) so the payment dialog can find it.
15. **Import preview and batch DTOs:** preview response `{ previewId, expiresAt, columns[] { index, header, samples[3], suggestedField?, autoMatched, neverImported }, statusValues?[] { value, rowCount, suggestedStatusId?, closedOnly }, counts { create, addDevice, fill, skip, merge, error, warning } (tickets: create, createWithCustomer, skip, error, warning), ticketNumberPreview? { from, to }, encodingConverted: boolean }` · paged rows `GET /api/imports/previews/:id/rows?show=problems|errors|warnings|all&q=&cursor=` → `{ rows[] { rowNumber, outcome, mergeWithRow?, existingCustomer? { id, name, phone }, display { name, phone, email, device }, messages[] { field?, level: 'error'|'warning', code, text } }, nextCursor? }` · `ImportBatch` DTO as story §3.6 plus `undo { allowed, until?, blockers[] { code: 'CUSTOMERS_USED'|'TICKETS_CHANGED'|'LATER_TICKET'|'READ_ONLY'|'EXPIRED', count, examples[] { id, label, href } } }` and status `UNDOING` while undo runs · `createdByName`.
16. **Import vocab in contracts:** field labels for both kinds (`CUSTOMER_IMPORT_FIELD_LABELS`, `TICKET_IMPORT_FIELD_LABELS`), field groups, passcode header detection list, `CLOSED_STATUS_SYNONYMS` (values that can only map to Skip), the date-order helper per market for the "Dates are read as…" line.
17. **`me.runningImport? { batchId, kind, startedByMe }`** for the frame "import done" toast and the wizard's "an import is running" state (optional: without it the toast is dropped).
18. **Help frontmatter schema** (validated at build): `title, summary, area, roles[], markets[], routes[], video? { provider, id?, title, durationSec?, poster? }, status, updated, order?, related?[], keywords?[]` · the route-template map export for `useRouteHelp` · a build test that every `routes` entry exists in the route manifest (HC2.3) and every image has alt text.
19. **Shop settings:** `shop.usageAnalytics: boolean` on the General settings DTO (PB4.4).
20. **Support request:** `SUPPORT_TOPICS` (`QUESTION | BROKEN | IMPORT_HELP | BILLING | IDEA`) with labels · `SupportRequestInput { topic, message (10–5000), context { path, appVersion, browser, lastErrorRequestId? } }` (shop, role, market and billing state are added server-side so they can't be forged) · `POST /api/support/requests` → `201` · `429` with `Retry-After` · allow-listed in read-only (`READ_ONLY_ALLOWED_ACTIONS`).
21. **Email verification:** Better Auth `sendVerificationEmail` callback URL `/?verified=1`, error redirect `/sign-in?verifyError=1`; `403 EMAIL_NOT_VERIFIED` on checkout, plan change, SMS bundle checkout and invite create.
22. **Sign-in redirect reason:** the web adds `?signedOut=1` itself on a mid-session 401 (no API change). Confirm Better Auth's 401 on a revoked session is distinguishable from "wrong password" (it is a different route).

---

## 18. Decisions and gaps (U1–U40)

| # | Finding | Decision / recommendation |
|---|---|---|
| **U1** | The brief says composites go to `packages/ui`; RepairOS has no `packages/ui`, and Sprints 2–6 put composites in `apps/web/src/components`. | Keep `apps/web/src/components/{site,help,security,imports}` for now. Move them to `packages/ui` when a second app needs them. Frontend engineer owns both, so either is in scope. |
| **U2** | Astryx has no QR code. | `TotpQrCode` composite: SVG path from the small `qrcode` package (no network, no canvas), filled with a semantic token inside an Astryx `Theme mode="light"` so the code stays dark-on-light in dark mode. The text setup key is always beside it. A `gap-report` to Astryx is optional. |
| **U3** | Astryx has no site footer, pricing card or video player. | Composites from `Section`, `Grid`, `List`, `Card`, `AspectRatio`, `Button` (§0.1). No custom-styled replacements. |
| **U4** | Marketing pages are static (no API) but must show "Go to app" for signed-in users (MK5.2) and a region default from the IP country. The session cookie is HttpOnly. | `proxy.ts` rewrites to prebuilt variants: signed-in vs signed-out × region (`us|uk|pk`). No client cookie read, no API call, no new cookie. The pricing page ships all three regions' prices so the switch is instant. |
| **U5** | "RepairOS" is a placeholder name (P2). | One `PRODUCT_NAME` constant and one logo slot in `SiteHeader`, `AuthLayout`, emails and page titles. P2 is a one-line change plus assets. |
| **U6** | G24 says a "Preview" ribbon on pricing **and** legal pages; MK2.4 adds a pricing banner; MK3 adds a red legal banner. Stacking them on one page is noise. | Pricing: one warning banner (MK2.4 text). Legal: the red draft banner only (it already says "not in force"). Home/features: "Preview price" text beside the "from" price. |
| **U7** | The meta description can't depend on the visitor's region (one canonical URL). | Use the US figure in metadata; the page body shows the visitor's region. |
| **U8** | Region switch: URL vs cookie, history. | `?region=` with `router.replace` (no history spam, no cookie per MK2.2). The `SegmentedControl` is progressively enhanced from three links so it works without JavaScript. |
| **U9** | Annual "per month" equivalents can produce odd decimals ($19.20 → $1.60 PK extra user). | Show "Same as $40 a month" only for whole numbers; otherwise omit. |
| **U10** | The CSP allows `frame-src youtube-nocookie` only on `/help/*` (S8.2), but the story puts video slots in the welcome dialog and the in-app side panel. | In-app slots open the article in a new tab with `?play=1`. **Tech lead may instead extend `frame-src` to app routes** (frames only load on click); if so, the in-app slot plays inline like `/help`. |
| **U11** | HC1.4: "signed-in users see their shop's market first", but `/help` is static with no API call. | In-app links carry `?market=`; signed-out readers see all markets with a "Show steps for" switch. The page never reads `me`. |
| **U12** | Help center from the Help menu: same tab would abandon a half-filled check-in. | Help menu → Help center opens a **new tab**. "How?" links do too. The "?" panel is the in-place option. |
| **U13** | "Still stuck? Contact support" (signed in) on static `/help` pages; and a public What's new isn't in the story. | `/?support=1` opens the in-app Contact support dialog. `/help/whats-new` renders the changelog statically (footer link). Both are cheap. Drop the public changelog if PO prefers. |
| **U14** | "Was this helpful?" is a PostHog event, but PostHog doesn't run on public pages (PB4.1, G32), and `/help` is public. | Show `HelpfulPrompt` only in the in-app side panel, where analytics may run. `/help` pages don't show it, because a button that records nothing would mislead. PO can revisit. |
| **U15** | Legal pages and help articles both render markdown with an outline. | One `HelpArticleBody` composite for both (market plugin unused on legal). |
| **U16** | `[LEGAL: …]` markers could be mistaken for terms. | Render as a warning badge "Legal text needed" + secondary text. Build test refuses markers in `published` pages (pairs with the `SITE_PUBLIC` guard). |
| **U17** | Auth pages had no way back to the site. | The wordmark above the auth card links to `/`. |
| **U18** | A code "can preset the market" (PB1.3): editable or locked? | Locked in onboarding with a reason. A pilot's price region and complimentary terms follow the code. A wrong market is a support fix, which is better than a mismatched shop. |
| **U19** | Profile had no Security page and no change-password screen; S1 and AS1/AS2 need both. | `/profile` gets two tabs: Profile · Security. Security holds 2FA, Password (new Change password dialog) and Sessions. |
| **U20** | Sprints 3–4 import wizards are dialogs; the customer import has 20,000 rows, a background run and resume. | Customer and ticket imports are **pages** (`form-wizard`), with history and detail pages in Settings → Imports. Product/service import dialogs stay as they are. |
| **U21** | Background imports finish while the user is elsewhere. | Email (story) + a frame toast via `me.runningImport` (contract ask 17, optional). |
| **U22** | Dry-run results for 20,000 rows can't be one response. | Server-paged preview rows with a Problems/Errors/Warnings/All filter (contract ask 15). Default view = Problems when any exist. |
| **U23** | Where "Import open repairs" lives on the ticket list. | `MoreMenu` item (one-time action, button row full at 1024), plus Settings → Imports and Getting started. |
| **U24** | OB1.5 order omits "Import open repairs" and "Watch the tour". | Tour first (it's what the welcome dialog offers), open repairs right after customers. |
| **U25** | 13 checklist items crowd the dashboard. | Done and skipped items fold into a "Done and skipped (n)" collapsible. This changes Sprint 6 D24 ("done items stay listed, dimmed"). |
| **U26** | "Every item can be skipped" includes Subscribe and Shop details. | Not skippable: **Subscribe** (has consequences and its own banners) and **Shop details** (prints on every receipt). Analyst to confirm. |
| **U27** | Contact support entry points. | Also from `PageLoadError` (topic "Something's broken", request id pre-filled) and the owner read-only banner: the moments users most need help. |
| **U28** | The story gives "Thanks. We usually reply within one working day." but marks the promise as P16. | Ship "Thanks. We'll reply by email." (the P16 placeholder) and switch when PO confirms. |
| **U29** | The honeypot must not trap screen-reader or keyboard users. | Hidden with `aria-hidden` + `tabIndex -1` + off-screen styling, labelled "Leave this empty". Not `VisuallyHidden`. A filled honeypot gets the normal success screen. |
| **U30** | 2FA sign-in step: separate route or in-card? | In the same card (no back-button password resend). Auto-submit at 6 digits. "Trust this device" is unticked with an explicit shared-tablet warning. |
| **U31** | Billing + announcement + email-verification banners could push the check-in form below the fold at 1024 × 768. | At most two of these banners at once. Email verification yields, and its gates still explain themselves. The 2FA prompt lives on the dashboard only. |
| **U32** | Backup codes could be lost by Esc. | Step 4 of enrolment and the regenerate result are `purpose required` with a "I've saved my backup codes" checkbox. |
| **U33** | Session "Location" invites a geo-IP lookup. | Show the IP only, with no third-party lookup (privacy, G32 spirit). |
| **U34** | Sign out one session: confirm or not? | No confirm (signing in again undoes it). "Sign out all other sessions" confirms (it affects several devices). |
| **U35** | Scanner input while help overlays are open. | A scan closes the help panel / What's new and runs scan-anywhere. No new letter shortcuts. `?` is ignored while typing. |
| **U36** | Old system ticket labels in the shop on day one. | Scan lookup and global search match `externalRef` (contract ask 14), so existing labels keep working. |
| **U37** | Deposit "Paid before RepairOS" at checkout depends on staff remembering it. | The payment dialog shows the imported deposit with a one-click **Add as Paid before RepairOS** tender (editable). The tender itself stays a normal Other method, as the story says. |
| **U38** | The "Status page" link depends on an env var. | Every placement hides when `NEXT_PUBLIC_STATUS_PAGE_URL` is unset. Same for the support email (`NEXT_PUBLIC_SUPPORT_EMAIL`): without it, signed-out copy says "Contact us from inside the app" (never an empty mailto). |
| **U39** | Admin screens for pilot codes, flags, announcements, 2FA reset. | None. CLI only per G33 (§12). No staging dev page either: QA uses the CLI and `/dev/outbox`. |
| **U40** | The usage-analytics switch could reveal whether PostHog is configured. | The switch always shows the stored value. No "not configured" note. |

### 18.1 Story points that need an owner's ruling (raised, not blocking)
- **U10** (CSP `frame-src` for in-app videos): tech lead.
- **U14** (helpful votes only in-app): product owner.
- **U26** (two non-skippable checklist items): analyst.
- **U28** (support reply promise): product owner (P16).
- **U18** (locked market from pilot code): analyst/PO.

---

## 19. Definition of Done reminders (web)
- axe on every new route and overlay (§13) at 1024 × 768 and 1440 × 900, as O and FD where both can reach it, and site/help/legal pages at 375 × 812 too.
- Lighthouse on staging for home, pricing, a help article: Performance ≥ 90, Accessibility 100, Best practices ≥ 95, SEO ≥ 95 (SEO measured with a `SITE_PUBLIC=1` preview build).
- Playwright: pilot code link → welcome → sign-up → onboarding with locked country; invalid code; early access sent; 2FA enrol → sign out → sign in with code → sign in with backup code → lockout (stubbed time); sessions revoke (two browser contexts; the revoked one lands on "You were signed out."); email verification gates on Subscribe and Invite; customer import US/GB/PK fixtures (Upload → Match → Dry run → Import → Done → Undo); ticket import with status mapping, deposit badge and "Paid before RepairOS" at checkout; undo blocked after a status change; help "?" on `/tickets/new` opens and a simulated scan closes it; Contact support sent in a read-only shop; announcement banner shown in its window and dismissed; What's new dot cleared.
- `selectOption()` for every `Selector` (mapping, status mapping, topic, country).
- Screenshots per §1 📷, including 375 px site pages.

## 19. Tech lead rulings on §18.1

| Item | Ruling |
|---|---|
| U10 | **Revised after QA (OBS-2):** `frame-src` allows `https://www.youtube-nocookie.com` and `https://player.vimeo.com` only on `/help/*`; app pages send `frame-src 'none'`. In-app slots (side panel, welcome dialog) show **Watch video** and open `/help/{slug}?play=1#video` in a new tab. Smaller CSP surface on signed-in pages; the first ruling (play in-app) is withdrawn. |
| U14 | Accepted: "Was this helpful?" only in the in-app panel. |
| U26 | Accepted: Subscribe and Shop details can't be skipped. |
| U28 | Accepted: "We'll reply by email." until the product owner sets P16. |
| U18 | Accepted: a country preset by a pilot code is locked in onboarding (support can change it). |
