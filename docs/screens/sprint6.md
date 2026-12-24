# Sprint 6: Reports, billing and polish screens

Builds on `sprint0-shell.md` and `sprint1.md`–`sprint5.md`. Their shared rules still apply: Astryx only, tokens only, `can(me.permissions, …)` only (never the role), contract copy via `lib/errors.ts`, `STALE_RECORD` keeps the user's input and offers Reload, `selectOption()` for every Astryx `Selector` in e2e, money through `MoneyText` with tabular figures and U+2212 for negatives. The source of truth for behaviour is `docs/stories/sprint6-reports-billing-polish.md`. Its **Tech-lead rulings R1–R5** win over the rest of the story. Three of them change what screens show:
- **R1:** prices come from `PLAN_DISPLAY_PRICES` in contracts and are **working figures**. The screens never hard-code an amount; every price on screen is read from that table by `priceRegion` (or the shop country before the first subscribe). Nothing below depends on the exact figures.
- **R2:** staging and dev run `BILLING_PROVIDER=fake`. The fake checkout, the fake portal and a staging-only **Test controls** card make every billing state reachable without Stripe (§11). They are part of the spec, not a dev afterthought, because QA demos every state from them.
- **R5:** demo-seed shops are COMPLIMENTARY, so their owners see the "Complimentary" Billing page (§9.2). Shops a tester creates on staging start a trial and are unlocked through the fake checkout.

**Contracts:** the Sprint 6 contracts aren't written yet. This spec uses the shapes and paths the story names (`GET /api/reports/:key`, `ReportMeta`, `GET /api/billing/status`, `billingAccess`, `MeResponse.billing`, the dashboard `business` block …). When the contracts merge, the build parses every response with the real schema and takes every label from its `*_LABELS` constant. Where a name differs, the contract wins and this file gets a build note. Shapes the UI **needs** that the story doesn't spell out are marked **(contract ask)** and collected in §21.

Astryx v0.7.17. Checked with `npx @astryxdesign/cli search | component | template | hook` from `apps/web`. New to RepairOS this sprint: the **`dashboard`** / **`dashboard-scorecard`** template shapes (headline tiles, then a chart, then tables, re-reading one filter bar) for every report page; **`table-grouped`** (`useTableGroupedRows`) for Low stock, Payments by day and the PK tax groups; **`useTableColumnSettings`** + **`useTableStickyColumns`** for the wide reports; **`TableFooter`** for totals rows; **`ProgressBar`** (trial days, seats, SMS, Getting started); the **AppShell `banner`** slot is *not* used (§0.5). **Astryx ships no chart component.** Its `dashboard` template draws charts with `recharts` coloured through **`useTheme().token('--color-data-categorical-blue')`**. RepairOS has no chart library today; §0.1 proposes one small SVG composite on the same token rule instead of adding `recharts` for one chart (D2, G1).

- **Screenshots: none in this commit.** The screens don't exist yet. **Ask:** the frontend build adds `e2e/tests/screenshots-sprint6.ts` on the Sprint 5 pattern, writing `docs/screens/sprint6/*-{1440x900,1024x768}.png` for every screen marked 📷 in §1 (US shop unless the row names GB or PK), plus print previews of three reports (Letter US, A4 GB, A4 PK).
- **Decisions:** §19 (D1–D24). **Story gaps and conflicts:** §20. **Contract asks:** §21.

---

## 0. Shared for Sprint 6

### 0.1 Composites to build (apps/web, from Astryx parts, unit-tested)

| Component / hook | File (suggested) | Built from | Used by |
|---|---|---|---|
| `ReportPage` | `components/reports/ReportPage.tsx` | `VStack` + `PageIntro` + `ReportFilterBar` + `ReportTotals` + slots | all 12 reports (§3) |
| `ReportFilterBar` | same folder | `Toolbar label "Report filters"` (`startContent` filters, `endContent` actions), wraps | all reports |
| `PeriodFilter` | same folder | the existing `DateRangeFilter` (extended: `weekStartsOn` from the shop locale, not hard-coded Monday) + `Selector` **Period** of presets | dated reports, dashboard links |
| `useReportQuery(key)` | `lib/report-queries.ts` | URL ↔ `ReportQuery` (`useUrlSearch`), `resolveReportRange`, TanStack Query with `placeholderData: keepPreviousData` | all reports |
| `ReportTotals` | `components/reports/ReportTotals.tsx` | `Grid columns {minWidth 160, max 6}` of `Card variant muted padding 4` (`Text supporting` label + `Text type large semibold` value + optional `Text supporting` note) | "totals first" on every report |
| `ReportTable` | `components/reports/ReportTable.tsx` | `Table` children mode (`TableHeader` / `TableBody` / **`TableFooter`** for the totals row) + `useTableSortable` + `useTableStickyColumns` (first column) + `useTableColumnSettings` (wide reports) | every report table |
| `ReportDefinition` | same folder | `Text type supporting color secondary` + `InfoTip` "How this is counted" | under every report title |
| `ExportCsvButton` | `components/reports/ExportCsvButton.tsx` | `Button` / `DropdownMenu` (detail export) + `lib/download.ts` | every report with `reports.export` (§6) |
| `PrintReportButton` + `ReportPrintHeader` | `components/reports/ReportPrint.tsx` | `Button` + print-only `VStack` (hidden on screen) + StyleX `@media print` rules | every report (§5) |
| `SalesBarChart` | `components/reports/SalesBarChart.tsx` | plain `<svg>` bars, colours from `useTheme().token('--color-data-categorical-blue')` and `--color-border`; `figure` + `figcaption`; no axis library | Sales summary only (story cut order #1) |
| `ChangeText` | `components/reports/ChangeText.tsx` | `HStack` + `Icon ArrowUpIcon / ArrowDownIcon / MinusIcon` + `Text` | dashboard "vs last week", over/short |
| `BillingBanner` | `components/billing/BillingBanner.tsx` | `Banner` | top of every app page (§7) |
| `useBilling()` / `useCanWrite()` | `lib/billing.ts` | `MeResponse.billing` (story) | every write control (§8) |
| `WriteButton` | `components/billing/WriteButton.tsx` | `Button` with `isDisabled` + `tooltip` from `useCanWrite()` | every create/edit/delete button (§8.2) |
| `BillingStatusText` | `components/billing/BillingStatusText.tsx` | `HStack` + `StatusDot` + `Text` | Billing page, user menu, Getting started |
| `GettingStartedCard` | `components/dashboard/GettingStarted.tsx` | `Card` + `ProgressBar` + `List` / `ListItem` | dashboard (§13.3) |
| `PageEmpty` | `components/PageStates.tsx` (extend) | `EmptyState` | every list and report: `kind="first-use"` or `kind="no-results"` (§14) |
| `PageLoadError` | `components/PageStates.tsx` (extend `LoadError`) | `EmptyState` + `Button` + `Text type code` request id | every page (§15) |
| `OfflineBanner` | `components/OfflineBanner.tsx` | `Banner` + `navigator.onLine` events | app frame (§15.3) |
| `SkipLink` | `components/SkipLink.tsx` | `Link` + `VisuallyHidden` (shown on focus) | app frame (§16) |

### 0.2 Data rules (additions to Sprint 5 §0.2)
- **Query keys** (`lib/report-queries.ts`, `lib/billing.ts`, shop-scoped): `report(key, query)`, `billingStatus`, `billing`, `dashboard` (existing, gains `business`, `waitingForPickup`, `gettingStarted`).
- **Report filters live in the URL** (F4): `?preset=this_month&from=2026-12-01&to=2026-12-24&groupBy=day&staff=…&method=CASH|CARD|OTHER&otherMethodId=…&registerId=…&categoryId=…&lineKind=…&sort=…&view=…`. `preset` is kept for the label only; the API gets `from`/`to`. A URL with `from`/`to` but an unknown or missing `preset` reads as **Custom**. A URL with only `preset` resolves dates on load (so a bookmark of "This month" always means this month). Invalid params fall back to the defaults silently and rewrite the URL with `replace`.
- **Changing a filter** pushes history (`useUrlSearch` push mode) so Back undoes it. The table keeps the previous result on screen, dimmed by `aria-busy` with a `Spinner size sm` "Updating…" in the filter bar, until the new one arrives (D7). No skeleton flash on filter changes.
- **Cost columns:** shown only when the field is **present** in the response (the API leaves it out without `inventory.view_cost`). The web never decides from the role and never renders an empty "Cost" column (F1, DoD "Cost visibility").
- **Money display:** shop currency from `ReportMeta.currency`; PKR whole rupees. Percentages from the contract helpers (`marginPct`) with one decimal ("38.4 %"); "—" when the denominator is 0. Durations from `formatDuration` ("2.4 days", "5 h").
- **Dates:** report dates are shop-local `YYYY-MM-DD` and are formatted with `formatLocalDate` (no timezone conversion). Timestamps (closed at, created at) use the shop timezone (Sprint 3).
- **Billing state** comes from `GET /api/me` (`me.billing`, story) for banners and `useCanWrite()`, and from `GET /api/billing/status` / `GET /api/billing` on the Billing page. Every `402 SHOP_READ_ONLY` response invalidates `me` (so the banner and every disabled control update at once) and never shows an error toast (story P3.2).

### 0.3 Badges and status text

| Billing state (from `billingAccess` + row) | `BillingStatusText` (dot + text) | Short badge (user menu, Getting started) |
|---|---|---|
| TRIALING, no subscription | `accent` "Trial · 6 days left" ("Trial · ends today" on the last day) | info `Badge` "Trial · 6 days left" |
| TRIALING with subscription (F21) | `success` "Subscribed · first payment 27 Dec" | — |
| ACTIVE | `success` "Active · Monthly" / "Active · Annual" | — |
| ACTIVE + cancel at period end | `warning` "Cancels on 24 Jan 2027" | warning `Badge` "Cancels 24 Jan" (owners) |
| PAST_DUE (grace) | `warning` "Payment failed · update your card by 7 Jan" | warning `Badge` "Payment failed" (owners) |
| READ_ONLY · TRIAL_ENDED | `error` "Read-only · trial ended 27 Dec" | error `Badge` "Read-only" |
| READ_ONLY · PAYMENT_FAILED | `error` "Read-only · payment failed" | error `Badge` "Read-only" |
| READ_ONLY · CANCELED | `error` "Read-only · subscription ended 24 Jan" | error `Badge` "Read-only" |
| COMPLIMENTARY | `success` "Complimentary" / "Complimentary until 30 Jun 2027" | — |

Every dot has text beside it; colour is never the only signal (AX1.3). `StatusDot label` repeats the text.

### 0.4 Keyboard map (additions)

| Key | Where | Does |
|---|---|---|
| `/` | Reports hub | Focus "Find a report" |
| `F` | any report, not typing | Focus the first filter (Period) |
| `E` | any report, not typing, `reports.export` | **Export CSV** (opens the menu on Sales summary) |
| `P` | any report, not typing | **Print** (the browser dialog; `mod+P` also works and gets the same print stylesheet) |
| `G` `R` | anywhere, not typing | Go to Reports (joins the existing `G` chord set if present; otherwise skip, G20) |
| `Esc` | report column settings, export menu | close, focus returns to the opener |

Each key has a visible control with `ShortcutHint`. No report key clashes with the ticket keys (S, A, M, U, P on the ticket page only, K, D) because report keys are registered only on `/reports/*`. Write shortcuts in read-only (e.g. `N` New ticket) don't open the form: they show the read-only toast "This shop is read-only. Nothing new can be added." (the one toast exception, because there is no button to explain itself, D14).

### 0.5 App frame order (top of the content column, `AppFrame` `VStack gap 6`)
1. `OfflineBanner` (§15.3) · 2. `BillingBanner` (§7) · 3. `StagingBanner` (existing) · 4. `AccessRemovedBanner` · 5. `ShopChangedBanner` · 6. the page. The billing banner sits in the content column like the existing banners, not in the AppShell `banner` slot above the TopNav, so it lines up with the page at 1024 and doesn't push the TopNav down on every page (D11). `SkipLink` is the first focusable element of the frame (§16).

---

## 1. Screen inventory

| Screen | Route | Template (`template …`) | Permission | 📷 |
|---|---|---|---|---|
| Reports hub | `/reports` | `documentation` catalog shape (grouped card grid) | `reports.view` | 📷 |
| Report page (shared anatomy) | `/reports/{key}` | `dashboard` / `dashboard-scorecard` bands: tiles → chart → table, one filter bar | `reports.view` (+ `reports.export`, `inventory.view_cost`) | |
| Sales summary | `/reports/sales` | `dashboard` | `reports.view` | 📷 owner (with cost), 📷 GB inclusive |
| Payments by method | `/reports/payments` | `dashboard` + `table-grouped` (by day) | `reports.view` | 📷 |
| Tax summary | `/reports/tax` | `dashboard-scorecard` + `table-grouped` (PK) | `reports.view` | 📷 US, 📷 GB, 📷 PK |
| Sales by item | `/reports/items` | `table-page` | `reports.view` | 📷 |
| Staff sales | `/reports/staff` | `table-page` | `reports.view` | |
| Refunds and voids | `/reports/refunds` | `table-filter` (cursor paged) | `reports.view` | |
| Money owed | `/reports/owed` | `dashboard-scorecard` (age buckets) + `table-page` | `reports.view` | 📷 |
| Tickets and turnaround | `/reports/tickets` | `dashboard` (tiles, several tables) | `reports.view` | 📷 |
| Technician performance | `/reports/technicians` | `table-page` | `reports.view` | 📷 |
| Inventory value | `/reports/inventory-value` | `table-collapsible` (by category) | `reports.view` | |
| Low stock | `/reports/low-stock` | `table-collapsible` (by supplier) | `reports.view` (+ `purchasing.manage`) | 📷 |
| Register sessions and variance | `/reports/registers` | `dashboard-scorecard` + `table-page` | `reports.view` | |
| Report print view | `/reports/{key}` + browser print | print stylesheet over the same page | `reports.view` | 📷 print previews (3) |
| Export states | inline on every report | `Banner` / `Toast` | `reports.export` | 📷 too large |
| Billing banners | every page | `Banner` in the frame | any member | 📷 trial 4 days (owner, FD), read-only (owner, FD), past due (owner) |
| Read-only controls | every page with writes | `WriteButton` tooltip | any member | 📷 ticket page read-only |
| Settings → Billing (owner) | `/settings/billing` | `settings-sidebar` frame + `settings` column | `billing.manage` | 📷 trial, active monthly, past due, cancels, read-only, complimentary |
| Settings → Billing (manager) | `/settings/billing` | same, status only | `settings.view` | 📷 |
| Subscribe / checkout return | `/settings/billing?checkout=success|cancelled&session_id=` | states on the Billing page | `billing.manage` | 📷 processing, success |
| Switch to annual | `Dialog` | `DialogConfirmationDialog` shape | `billing.manage` | |
| Extra users | inline section + `AlertDialog` | `settings` section | `billing.manage` | 📷 |
| Buy SMS bundle / bundle return | `/settings/billing?bundle=success|cancelled` | section + states | `billing.manage` | |
| Fake checkout | `/settings/billing/test-checkout?session=` | `login-card` shape (centred card) | `billing.manage`, fake only | 📷 |
| Fake portal | `/settings/billing/test-portal` | `settings` column | `billing.manage`, fake only | 📷 |
| Test controls (staging) | card on `/settings/billing` | `Card` | `billing.manage`, fake + staging | |
| Seat-limit messages | `/settings/staff`, invite dialog | existing `Banner` / tooltip | `staff.view` | 📷 owner, manager |
| Extra-shop limit | user menu → Create a new shop, `/onboarding?new=1` | `AlertDialog` | any owner | 📷 |
| Dashboard (business row, waiting for pickup, Getting started) | `/` | Sprint 2 `Tile` grid + cards | `reports.view` / `tickets.view` / owner | 📷 owner new shop, 📷 owner busy shop, 📷 FD |
| Empty states (inventory, §14) | each list | `EmptyState` | as each page | 📷 tickets, customers, a report, global search |
| Loading / error / 404 / offline | every route | `Skeleton`, `EmptyState`, `Banner` | — | 📷 load error with request id, 📷 offline |
| Stale-tab banner (P6.1) | frame | existing `ShopChangedBanner` | any member | |
| Ticket custom line warranty (P6.3) | ticket line editor | Sprint 3 `CustomLineDialog` | `tickets.edit` | |

### 1.1 Navigation changes
- **Side nav:** **Reports** (`/reports`, `ChartBarIcon`) loses `sprint: 6` (it's live). `hiddenMainNav` hides it without `reports.view` (FD and T don't see it; D3 of Sprint 1 still holds). A direct URL without the key shows `NoAccess` and the API answers 403.
- **Settings:** `SETTINGS_NAV` gains `{ href: '/settings/billing', label: 'Billing', permission: 'billing.manage', orPermissions: ['settings.view'] }` after **Staff** and before **Timesheets**. Owners get the full page, managers the status-only page (BL3.6), FD and T don't see it (they have neither key) and learn about billing from the banner only.
- **User menu** (`AppFrame` `DropdownMenu`): under the shop name, a non-interactive row with the short billing badge (§0.3) when the state has one; for owners it is a link item "Billing" → `/settings/billing`. This is the trial **countdown** that is visible every day of the trial (the banner only starts at 4 days left, BL1.4). Not in the TopNav: it is full at 1024 (Sprint 5 D3).
- **Dashboard tiles** link into reports with the same period (§13).
- **Ticket list** gains `sort=ready_asc` ("Ready (oldest first)") for the "Waiting for pickup" link (§13.2).

---

## 2. Reports hub (`/reports`, RP1)

**Purpose:** one place for the twelve reports. **User:** owner, manager. **Entry:** side nav, dashboard tile links land on the report itself.

| Region | Astryx | Content |
|---|---|---|
| Header | `PageIntro` | h1 "Reports" · description "Every number adds up to your invoices. Export any report to CSV for your accountant." (without `reports.export`: drop the second sentence) |
| Find | `TextInput type search size md width 320` label "Find a report" (`isLabelHidden`, placeholder "Find a report", `/`) | filters the cards by title and description, client-side; no results: `PageEmpty no-results` "No report called “vat”" + **Clear** (the search also matches keywords: "vat", "gst", "z-report", "cogs", "margin", "dead stock", "debtors") |
| Groups | one `Section` per group, h2: **Money**, **Repairs**, **Stock**, **Cash** | `Grid columns {minWidth 260, max 3} gap 4` of `ClickableCard padding 5` (label = report title), each: `Icon` (secondary) + `Heading level 3` title + `Text supporting` one-line purpose |

Cards (title · purpose · icon):
- **Money:** Sales summary · "Sales, discounts, tax and refunds by day, week or month." · `PresentationChartBarIcon` — Payments by method · "Cash, card and other payments that moved, to match the bank." · `BanknotesIcon` — Tax summary · "Tax collected per rate, for your accountant." (GB "VAT on sales per rate…", PK "GST and provincial sales tax per rate…") · `ReceiptPercentIcon` — Sales by item · "What sells and what earns." · `TagIcon` — Staff sales · "Sales, discounts, refunds and voids per person." · `UserGroupIcon` — Refunds and voids · "Every refund and void, with the reason." · `ArrowUturnLeftIcon` — Money owed · "Who owes you money, and for how long." · `ExclamationCircleIcon`.
- **Repairs:** Tickets and turnaround · "Check-ins, completed repairs and how long they take." · `ClockIcon` — Technician performance · "Each technician's repairs, revenue and warranty returns." · `WrenchScrewdriverIcon`.
- **Stock:** Inventory value · "What your stock is worth, at cost and at price." · `CubeIcon` — Low stock · "What to reorder, grouped by supplier." · `ArrowTrendingDownIcon`.
- **Cash:** Register sessions · "Cash over and short across register closes." · `CalculatorIcon`.

States: no loading (static list). `NoAccess` without `reports.view`. **1024:** 3 columns become 3 at 910 px content (260 × 3 + gaps fits); below 860 two columns. Read-only shops: unchanged (reports are reads).

Accessibility: each card's accessible name = title; the purpose is its description (`aria-describedby` via the card content). Group sections have h2s so screen-reader users jump by heading.

---

## 3. Report page anatomy (shared by all 12)

### 3.1 Layout (`ReportPage`, top to bottom)
| Region | Astryx | Content |
|---|---|---|
| Breadcrumb | `Breadcrumbs` | Reports / Sales summary |
| Header | `HStack between wrap` | start: `Heading level 1` title + `Text secondary` period line "This month: 1–24 Dec 2026 · Europe/London" (snapshots: "As of now, 24 Dec 2026 14:05") · end: `Spinner size sm` "Updating…" (while refetching) · secondary **Print** (`PrinterIcon`, `P`) · secondary **Export CSV** (`ArrowDownTrayIcon`, `E`, `reports.export` only) |
| Definition | `ReportDefinition` | one line from the story per report (§4), plus `InfoTip` "How this is counted" with the counting rule that matters most for that report |
| Filters | `ReportFilterBar` (`Toolbar`, wraps) | `PeriodFilter` · report filters (`Selector size md`, each with a visible label) · **Group by** `SegmentedControl size sm label "Group by"` Day / Week / Month (where offered) · ghost **Reset filters** when anything differs from the defaults |
| Notices | `Banner` stack (`isCompact` where available) | export problems (§6), "Cost unknown" notes, market notes (UK tax), "Showing 500 of 1,240 rows" |
| Totals | `ReportTotals` | 3–6 headline numbers (§4 per report) |
| Chart | `SalesBarChart` (Sales summary only) | §4.1 |
| Table(s) | `ReportTable` | rows, then the totals row in `TableFooter` |
| Footer | `Text supporting` | "Generated 24 Dec 2026 14:05 · amounts in USD" + for paged lists `Pagination` |

At **1440** (content ≈ 1150 px) the filter bar fits on one line for most reports. At **1024** (side nav collapsed, content ≈ 910 px) it wraps to two lines: Period + Group by on the first, the rest on the second; **Print** and **Export CSV** stay in the header. Tables that are wider than the content scroll horizontally inside the table with the **first column sticky** (`useTableStickyColumns`); the page itself never scrolls sideways. Wide reports start with a **Summary** column set and offer **Columns** (`useTableColumnSettings` menu, `ViewColumnsIcon` secondary button "Columns") to show every column (D5). The choice is kept per report in local storage; the CSV always has every column.

### 3.2 `PeriodFilter`
- `Selector` **Period** (width 180): Today, Yesterday, This week, Last week, This month (default), Last month, Last 30 days, This year, Custom. Changing it computes `from`/`to` with `resolveReportRange(preset, todayInZone(shop.timezone), weekStartsOn(shop.locale))` and pushes the URL.
- Beside it, the existing `DateRangeFilter` showing the resolved dates (label "Dates", `isLabelHidden` false). Picking dates in it switches the preset to **Custom**. `weekStartsOn` = `'sun'` for US, `'mon'` for GB and PK (fixes the hard-coded Monday, G13). `maxRangeSpan 366`.
- **Validation (client, before any request):** more than 366 days → field status error "Pick up to one year." (`REPORT_RANGE_TOO_LONG` copy) and the table keeps the last good result; `to` before `from` can't be picked in the calendar, but a hand-edited URL gets `INVALID_DATE_RANGE` "The end date is before the start date." Future dates and dates before the shop existed are allowed (they just return nothing, RP2.4).
- The period line under the h1 uses the preset name only when it still matches the dates ("This month: 1–24 Dec 2026"); otherwise "1 Nov – 15 Dec 2026".

### 3.3 Shared filters (RP3)
| Filter | Astryx | Options and copy |
|---|---|---|
| Staff | `Selector hasSearch` label per report: **Salesperson** (Sales summary, items, staff), **Taken by** (Payments), **Technician** (Tickets, Technicians), **Closed by** (Registers), **Staff** (Refunds) | "Everyone" first, then active members, then inactive ones "Sara K. (inactive)" |
| Payment method | `Selector` **Method** | Any method · Cash · Card · each Other label (switched-off ones that have payments in the period: "Zelle (switched off)") |
| Register | `Selector` **Register** | All registers · active · archived "Back office (archived)" |
| Category | `Selector hasSearch` **Category** | All categories · each · "No category" |
| Line kind | `SegmentedControl size sm label "Line kind"` | All · Repairs · Retail (story SR4.4: repairs = service + parts on tickets; retail = lines without a ticket). The CSV and API keep the four `lineKind` values; the screen offers the two groupings shop owners ask about (G14) |

Filter ids that don't belong to the shop (a pasted URL) return an empty report (§8.3), which shows the **no-results** empty state with **Reset filters**.

### 3.4 States (every report)
| State | Shows |
|---|---|
| First load | `ReportTotals` as 4 `Skeleton height 88`, the table as `RowsSkeleton rows 8` (after 200 ms, P3.1) |
| Refetch after a filter change | previous result dimmed (`aria-busy="true"` on the results region) + "Updating…" spinner; no skeleton |
| Empty, no filters beyond the period | `PageEmpty kind first-use` with the report's copy (§14.2), e.g. "No sales in this period" / "Sales show here once you complete a sale." + ghost **Try a longer period** (sets the preset to Last 30 days, or This year if already 30 days) |
| Empty with filters | `PageEmpty kind no-results` "No sales match these filters" + **Reset filters** |
| `400 REPORT_RANGE_TOO_LONG` / `INVALID_DATE_RANGE` | field status on `PeriodFilter` (should be caught client-side) |
| `503 REPORT_TIMEOUT` | `PageLoadError` title "This report took too long" / "Pick a shorter period." + **Try again** + **Last 30 days** (secondary) + request id |
| Network / 5xx | `PageLoadError` (§15.2) |
| `403` | `NoAccess` |
| Unknown key `/reports/xyz` | `NotFoundView` variant "This report doesn't exist" + **All reports** |
| Read-only shop | no change (reads, print and CSV stay available, BL7.2) |
| Long data | Sales by item: top 500 rows + notice; Refunds and voids: cursor pages of 50; others are bounded by their grouping |

### 3.5 Tables (AX1.4, applies to every report table)
- `Table` gets a visible caption-equivalent: `aria-label` = report title + period ("Sales summary, 1–24 Dec 2026") and a `VisuallyHidden` `<caption>` with the same text (children mode lets us render `caption`).
- Money and count columns `align end`, tabular figures, header with the unit: "Net sales ($)", "Tax (£)", "Rs" for PKR, "Margin (%)", "Turnaround (days)". Amounts never wrap (`textOverflow truncate` is **not** used for numbers; the column width fits the longest total).
- The totals row lives in `TableFooter`, first cell "Total" as a `TableHeaderCell scope="row"`, `Text weight semibold`. Screen readers hear "Total" as the row header of each total cell.
- Negative amounts use U+2212 and stay in the normal text colour; over/short and other warnings add an icon and words (§4.12).
- Sortable columns (`useTableSortable`) announce the sort direction; the default sort is named in §4 for each report. Sorting is client-side for bounded tables, server-side (`sort=`) for Sales by item and Refunds and voids.
- Row links (invoice, ticket, session, product) are real `Link`s in the first cell (Table has no row click).

---

## 4. The twelve reports

Columns marked **$** are money, **#** counts, **¢** need `inventory.view_cost` (present only when the API sends them). "1024" says what changes at 1024 px beyond the shared sticky-first-column rule.

### 4.1 Sales summary (`/reports/sales`, SR1) 📷
- **Definition:** "Invoices issued in the period, excluding voids, minus credit notes issued in the period. Amounts as charged." GB/inclusive shops: "…Net sales excl. VAT." InfoTip: "A voided invoice never counts as a sale, even if it was voided later. A refund counts on the day it was made, not the day of the sale."
- **Filters:** Period · Group by (Day default for ≤ 31 days, Week for ≤ 120, Month beyond; the user's choice wins once made) · Register · Salesperson.
- **Totals:** Net sales (excl. tax) · Tax · Total incl. tax · Refunds (total, "3 credit notes") · Net after refunds · Gross profit ¢ with note "Margin 38.4 %" ¢. Under the totals, `Text supporting` "Average sale $86.40 · 214 invoices" (hidden at 0 invoices).
- **Chart** (story cut order #1): `SalesBarChart` in a `Card padding 4` with `Heading level 2` "Net sales by day" (week/month) and `SegmentedControl size sm label "Show"`: **Chart** / **Hide chart** (remembered). One bar per bucket, net after refunds; a refund-heavy bucket that is negative draws below a zero line. Bar hover/focus is **not** interactive (no tooltip): the table below is the data. `figure` with `figcaption` "Net sales by day, 1–24 Dec 2026. Highest 19 Dec: $1,240.00. Lowest 2 Dec: $85.00." The `<svg>` is `aria-hidden`. Height 200, bars use `--color-data-categorical-blue`, negative bars the same colour with a `--color-border` outline, zero line `--color-border`; at 1024 the chart keeps full width and bar width shrinks (≥ 4 px; beyond 60 buckets the chart shows weeks and says "Shown by week"). Print: the chart prints (it's SVG) above the table.
- **Table** (default sort: period ascending). Summary set: **Period** ("Mon 1 Dec", "Week of 1 Dec", "Dec 2026") · **Invoices #** · **Net sales $** · **Tax $** · **Total $** · **Refunds $** (total, negative) · **Net after refunds $** · **Gross profit $¢** · **Margin %¢**. All columns (Columns menu): + Gross sales, Discounts, Refund count, Refund net, Refund tax, Net after refunds (total incl. tax), COGS ¢. Footer: the totals row.
- **Export:** `ExportCsvButton` as a `DropdownMenu` "Export CSV": **This report** (rows as on screen with every column) · **Invoice lines (detail)** with description "One row per invoice line and credit-note line. What accountants usually ask for." (story cut order #4; if cut, a plain button).
- **1024:** Summary set fits (9 columns at ≈ 95 px). Gross profit and Margin merge into one column "Gross profit ($) · %" with the % as supporting text.

### 4.2 Payments by method (`/reports/payments`, SR2) 📷
- **Definition:** "Money that moved in the period. Sales are on the Sales summary." InfoTip: "Counted on the day the payment was taken. Deposits are money in when they're taken; a deposit used at checkout isn't counted again."
- **Filters:** Period · Group by (**None** default, Day, Week, Month) · Method · Register · Taken by.
- **Totals:** Net taken · Cash net · Card net · Other net (one total for all Other methods, "3 methods") · Refunded (negative).
- **Table** (no grouping): one row per method, fixed order Cash, Card, then Others A–Z. **Method** · **Sales payments $** · **Deposits taken $** · **Refunded $** · **Deposits returned $** · **Net $**. Cash row only, as supporting lines inside the Method cell: "Cash rounding +$0.40 · Change given $312.00" (memo, not added). With grouping: `useTableGroupedRows` sections per day/week/month ("Mon 1 Dec · net $640.00"), collapsible, the method rows inside; footer totals.
- **Memo** under the table (`List density compact`, `Text supporting`): "Deposits applied to invoices in this period: $350.00 (already counted when they were taken)" · "Owed at the end of the period: see `Money owed`" (link) · "Payments on voided invoices aren't counted: the void gave the money back."
- **1024:** Deposits taken and Deposits returned move into a supporting line under Sales payments / Refunded ("incl. deposits $150.00").

### 4.3 Tax summary (`/reports/tax`, SR3) 📷 US, GB, PK
- **Definition (US):** "Tax on invoices issued in the period, minus tax on credit notes issued in the period, per tax rate. Invoice basis: counted when the invoice is issued, not when it's paid." GB: "Output VAT on invoices issued in the period…". PK: "GST and provincial sales tax on invoices issued in the period…".
- **Filters:** Period · Group by (**None** default, Day, Month). No staff or register filter (SR3.6).
- **Market note** (GB only): info `Banner` "This is not a VAT return. Your accountant uses these totals for boxes 1 and 6." Not dismissable, prints.
- **Totals:** US: Taxable net · Tax · Not taxed (net) · Total net. GB: **Net sales excl. VAT** · **Output VAT** · Zero-rated net · Exempt net. PK: Goods net · GST · Services net · Services tax.
- **Table:** **Rate** (snapshot name + rate: "NY combined · 8.875 %"; supporting tax class "Goods" / "Services"; archived or renamed rates keep their old name and add supporting "(no longer used)" when the API marks it, contract ask) · **Taxable net $** · **Tax $**. Rows: taxed rates by rate descending, then "0 %" rows, then "Exempt" (net only, tax "—"). US: labour at 0 % is its own row ("Labour · 0 %"). **PK:** two `useTableGroupedRows` groups, **Goods (GST)** and **Services (provincial sales tax)**, each with its own subtotal row (`TableRow` styled as a group footer, `scope="rowgroup"` header), then the grand total in `TableFooter`. With Group by Day/Month: groups per period, rates inside.
- **Reconciliation hint** (`Text supporting` under the table): "Matches the tax on 214 invoices and 3 credit notes in this period." (counts from the response, contract ask) so the owner sees what it adds up to.
- **1024:** 3 columns, no change.

### 4.4 Sales by item (`/reports/items`, SR4) 📷
- **Definition:** "Items on invoices issued in the period minus items on credit notes issued in the period." InfoTip (with cost): "Cost of goods = cost of items sold minus cost of items returned to stock. Labour has no cost. Parts fitted in a device and refunded without restock stay a cost."
- **Filters:** Period · **View** `SegmentedControl size sm` **By item** / **By category** · Category · Line kind · Salesperson · **Sort** `Selector` Net sales (default) / Quantity / Gross profit ¢.
- **Totals:** Net sales · Items sold # · Gross profit ¢ · Margin % ¢ (label "Margin on lines with a known cost") · Warranty cost ¢ (only when > 0).
- **Cost unknown notice** ¢: warning `Banner isCompact` "Cost unknown for 3 lines ($45.00 net). They're left out of gross profit and margin." + `Link` "Products without a cost" → `/inventory/products?cost=missing` (contract ask: that filter; if absent, no link).
- **Table:** **Item** (name `Link` to the product or service; supporting kind + category "Part · Screens"; custom lines grouped as one row "Custom lines" with supporting "12 different descriptions") · **Sold #** · **Refunded #** · **Net sales $** · **COGS $¢** · **Gross profit $¢** · **Margin %¢** (cost-unknown rows show "—" and an `InfoTip` "No cost recorded"). By category: Item → **Category** ("No category" last).
- **Long data:** top 500 rows; above the table info `Banner isCompact` "Showing the top 500 of 1,240 items by net sales. Export CSV for all rows." + **Export CSV** (when allowed).
- **1024:** COGS hides into Columns; Refunded shows as supporting under Sold ("12 · 1 refunded").

### 4.5 Staff sales (`/reports/staff`, SR5)
- **Definition:** "Sales by the person who checked out, payments by the person who took them, refunds and voids by the person who made them." InfoTip: "Line discounts set on a ticket before checkout count for the person who checked out (that's what the invoice stores)."
- **Filters:** Period · Staff.
- **Totals:** Net sales · Discounts given (with "4.2 % of gross") · Refunds issued · Voids.
- **Table** (sort: Net sales descending): **Person** (name, "(inactive)") · **Invoices #** · **Net sales $** · **Discounts $** · **Discount %** · **Refunds** ("2 · $60.00") · **Voids** ("1 · $25.00") · **Payments taken** ("41 · $3,240.00"). Discount % is plain text, never flagged (D17).
- **1024:** Payments taken hides into Columns.

### 4.6 Refunds and voids (`/reports/refunds`, SR6)
- **Definition:** "Every credit note, deposit refund and void in the period. Refunds by the day they were made, voids by the invoice's date."
- **Filters:** Period · **Type** `SegmentedControl size sm` All / Refunds / Deposit refunds / Voids · Staff · **Reason** `Selector` (from `REFUND_REASON_LABELS` ∪ `VOID_REASON_LABELS`).
- **Totals:** Refunds ("7 · $340.00") · Deposit refunds ("2 · $70.00") · Voids ("3 · $125.00") · then a `Text supporting` line "By reason: Faulty 4 · Changed mind 3 · Wrong items 2 · Other 3".
- **Table** (sort: date descending, server cursor): **Date** · **Document** (`Link` "CN-00007" / "Deposit refund · T-1042" / "INV-00042" + error `Badge` "Void") · **Original** (`Link` "INV-00031") · **Customer** (bill-to snapshot or "Walk-in") · **Reason** (supporting: note, first 80 characters, full note in `Tooltip`) · **Amount $** (negative) · **Money out** ("Cash $20.00 · Card …4242 $14.00") · **Restocked #** · **By**. No totals row in the footer (the list is paged; the totals strip covers the whole period).
- **Paging:** `Pagination` cursor, 50 per page, "Page 2 · 50 of 123". Print prints the current page with "Showing 50 of 123 rows. Export CSV for all rows."
- **1024:** Original and Restocked hide into Columns; Money out wraps to two lines.

### 4.7 Money owed (`/reports/owed`, SR7) 📷
- **Snapshot:** no period. Header line "As of now, 24 Dec 2026 14:05". **Refresh** ghost button (`ArrowPathIcon`) next to Print.
- **Definition:** "Invoices with a balance due right now. Days outstanding count from the issue date."
- **Filters:** `TextInput type search` "Search customer or invoice" (server `q`, contract ask) · **Age** `SegmentedControl size sm` All / 0–30 / 31–60 / 61–90 / Over 90 days.
- **Totals:** Owed ("$1,412.00 · 9 invoices") · then the **age buckets** as four plain number cards (the Age control does the filtering, D9): 0–30 days · 31–60 · 61–90 · Over 90 (warning `Icon` + text "Over 90 days" when > 0) (story cut order #9: if cut, Owed only).
- **Table** (sort: days outstanding descending): **Invoice** (`Link`) · **Issued** · **Customer** (bill-to snapshot; `Link` to the customer while it exists) · **Total $** · **Paid $** · **Balance due $** · **Days** ("45 days") · **Reason** (unpaid reason label + note tooltip). Row action: secondary small **Take payment** (`pos.sell`, opens the invoice page with the Sprint 5 Take payment dialog: `/sales/invoices/[id]?pay=1`, contract ask is only the query param handling in web). In read-only the action is disabled (§8.2).
- **Empty:** success-tinted `EmptyState` icon `CheckCircleIcon` "Nobody owes you money" / "Invoices with a balance due show here." (first-use and "all paid" are the same state here).
- **1024:** Total and Paid merge into "Total $129.00 · paid $89.00" under Balance due.

### 4.8 Tickets and turnaround (`/reports/tickets`, TR1) 📷
- **Definition:** "Tickets checked in, completed and collected in the period. Turnaround is from check-in to the first time the ticket was ready, in calendar time." InfoTip: "Reopening a ticket doesn't reset when it was first ready."
- **Filters:** Period · Group by · Technician · **Device type** `Selector`.
- **Totals:** Checked in # · Completed # · Collected # · Cancelled # · **Median turnaround** ("2.4 days") with note "90 % within 6.1 days" · **Waiting for pickup** median ("1.2 days") with note "Time to pay: median 0.8 days".
- **Sections** (each `Section` with an h2, so the page reads as several short tables, `dashboard` band 3):
  1. **Counts by day** (`ReportTable`): Period · Checked in · Completed · Collected · Cancelled · Warranty. Cancelled cell supporting "by reason" opens nothing; the reason split is a second small table **Cancelled by reason** beside it at 1440 (`Grid columns 2`, stacked at 1024).
  2. **By device type** and **By brand** (`Grid columns 2` at 1440, stacked at 1024): Device type / Brand · Completed # · Median turnaround. Brands: top 10 + "Other".
  3. **Open now** (snapshot, h2 "Open now" + `Text supporting` "Not limited to the period"): Status (with `StatusBadge`) · Tickets # · **Oldest** (`Link` "T-0981" + "in this status for 9 days"). Rows link to the ticket list filtered by that status.
  4. **Time in status** (story cut order #3): Status · Median time spent ("3.1 days") · Changes counted #. The slowest row gets a warning `Badge` with icon "Slowest". Supporting text "From status changes that left a status in the period."
- **Empty:** first-use "No tickets in this period" / "Check in a device to start tracking repairs." + **Try a longer period**. Open now has its own compact empty "No open tickets."
- **1024:** all section grids stack to one column.

### 4.9 Technician performance (`/reports/technicians`, TR2) 📷
- **Definition:** "Completed = tickets first ready in the period while assigned to them. Repair revenue = ticket lines they're named on, on invoices in the period, minus refunds." InfoTip: "Warranty return rate is approximate: it compares returns and repairs in the same period."
- **Filters:** Period · Technician.
- **Totals:** Completed # · Median turnaround · Repair revenue · Gross profit ¢ · Warranty returns ("3 · 2.1 %").
- **Table** (sort: Completed descending; **Unassigned** row last): **Technician** (`Avatar size sm` + name, "(inactive)") · **Completed #** · **Median turnaround** · **Repair revenue $** · **Parts cost $¢** · **Gross profit $¢** · **Warranty returns** ("2 · 4.0 %") · **Warranty cost $¢** · **Open now** ("6 · 1 overdue", overdue part with `ExclamationTriangleIcon` + text). Row `Link` on the name → Tickets and turnaround filtered to that technician with the same period.
- **1024:** Parts cost and Warranty cost hide into Columns.

### 4.10 Inventory value (`/reports/inventory-value`, IR1)
- **Definition (current):** "Tracked products with stock now. Value at cost uses the average cost." As of a date: "From the stock ledger at the end of 30 Nov 2026. Price is today's price."
- **Filters:** **As of** `SegmentedControl size sm` **Now** / **A past date** (shows `DateInput` "Date", max yesterday; story cut order #6) · Category · `Switch` **Include archived** (on) · `Switch` **Not sold in 90 days** (current view only; story cut order #5).
- **Totals:** Units # · Value at cost ¢ · Value at price ("incl. VAT" for inclusive shops) · Products #.
- **Notices:** warning `Banner isCompact` "Stock below zero for 3 products. They add nothing to the value. Count them." + `Link` "Start a stock take" (`inventory.manage`) · info `Text supporting` ¢ "Cost unknown for 4 products. They add nothing to value at cost."
- **Table** (`table-collapsible`: one `Collapsible` card per category, open by default, header "Screens · 412 units · $8,240.00 at cost"): **Product** (`Link`, supporting SKU; neutral `Badge` "Archived") · **On hand #** · **Avg cost $¢** · **Value at cost $¢** · **Value at price $** · **Last sold** (date or "Never"). Negative-stock products in a separate first block "Stock below zero" (warning icon + text in the header), value cells "—". Footer totals after the last category.
- **1024:** Avg cost hides into Columns.

### 4.11 Low stock (`/reports/low-stock`, IR2) 📷
- **Snapshot:** "As of now". **Definition:** "Active tracked products at or below their reorder point. Suggested order = reorder quantity, or enough to get back to the reorder point after what's on order."
- **Filters:** Supplier · Category.
- **Totals:** Products low # · Suppliers # · Order value ¢.
- **Groups** (`table-collapsible`, one `Card` per preferred supplier, "No supplier" last): header `Heading level 2` "Mobile Parts Ltd" + `Text supporting` "6 products · order value $412.00" ¢ + primary small **Create purchase order** (`purchasing.manage`; story cut order #2) → `/inventory/purchase-orders/new?supplierId=…&from=low-stock` with the lines and suggested quantities pre-filled (contract ask: route params / `POST` draft). "No supplier" group: no button, supporting "Set a preferred supplier on these products to order them together." In read-only: the button is disabled (§8.2).
- **Table per group:** **Product** (`Link`, supporting SKU, supplier SKU) · **On hand #** (warning `Badge` with icon at ≤ 0: "0 in stock") · **Reorder point #** · **On order #** · **Suggested #** · **Last cost $¢** · **Order value $¢**.
- **Empty:** `EmptyState` `CheckCircleIcon` "Nothing is low right now" / "Products show here when stock reaches their reorder point." + ghost **Set reorder points** → products list (`inventory.manage`).
- **1024:** Supplier SKU stays as supporting; Last cost hides into Columns.

### 4.12 Register sessions and variance (`/reports/registers`, CR1)
- **Definition:** "Register sessions closed in the period. Over / short is counted cash minus expected cash, as stored at close."
- **Filters:** Period · Register · Closed by.
- **Open sessions** (above the totals, not in them): info `Banner isCompact` per open session "Main register open since yesterday 09:02 · Sara" (+ "Open for 29 h" warning wording when > 18 h, Sprint 5 rule) with `Link` "Register page".
- **Totals:** Sessions # · Total over · Total short · **Net** · Beyond threshold ("2 sessions over $5.00", warning icon + text when > 0).
- **Table** (sort: closed descending): **Session** (`Link` "#41" → Z-report page) · **Register** · **Opened** ("23/12 09:02 · Sara") · **Closed** ("23/12 18:04 · Tom") · **Expected $** · **Counted $** · **Over / short $** (beyond the threshold: warning `Badge` with `MinusCircleIcon` "−$12.00 short" / `PlusCircleIcon` "+$6.00 over"; within: plain "−$2.50 short"; zero: "Matches") · **Opening variance $** · **Card difference $** (when entered) · **Notes** (`ChatBubbleLeftIcon` + count, close note in `Tooltip`).
- **By closer** (second `Section`, h2 "By closer"): Closer · Sessions # · Net over/short · Beyond threshold #.
- **1024:** Opening variance and Card difference hide into Columns; Expected/Counted merge into "Counted $410.00 · expected $412.50" (Sprint 5 register page rule).

---

## 5. Print view (PV1) 📷

**Print** (`P`, or the browser's own print) prints the report page through a print stylesheet (StyleX `@media print` on `ReportPage`, plus one global rule in the frame that hides `AppShell` nav, banners and toasts). No separate route: what you see is what prints (D6).

| Element | On paper |
|---|---|
| Header (`ReportPrintHeader`, print-only) | shop name (`Heading level 1` size), report title, period and timezone "1–31 Dec 2026, Europe/London", filters in words ("Register: Main · Salesperson: Everyone"), "Generated 24 Dec 2026 14:05 by Sara K." |
| Hidden | side nav, TopNav, banners (except the GB tax note and "Showing 500 of …"), filter bar, buttons, Columns menu, pagination controls, the Hide chart control |
| Totals | `ReportTotals` as a 3-column grid of label/value pairs, no card backgrounds |
| Chart | printed (SVG), height 160 |
| Table | the on-screen column set; `thead { display: table-header-group }` so headers repeat on each page; `tr { break-inside: avoid }`; amounts `white-space: nowrap`; totals row stays with the last rows (`break-before: avoid` on `tfoot`) |
| Long reports | "Showing 500 of 1,240 rows. Export CSV for all rows." / "Page 2 of 3: 50 of 123 rows." |
| Paper | `@page { size: letter landscape }` US, `a4 landscape` GB/PK when the printed column set has more than 7 columns; portrait otherwise. Set per report from the visible column count at print time (the stylesheet toggles a `data-orientation` attribute before `window.print()`; `mod+P` falls back to the attribute set on render) |
| Colour | tokens resolve to their print values; warning badges print as text with the icon (no background reliance) |

Print previews to capture: Sales summary (US Letter landscape, with chart), Tax summary (GB A4 portrait with the VAT note), Register sessions (PK A4 landscape).

---

## 6. CSV export (EX1)

**`ExportCsvButton`** (secondary, `ArrowDownTrayIcon`, label "Export CSV", `E`). Rendered only with `reports.export`. Works in read-only.

| State | Shows |
|---|---|
| Idle | "Export CSV" |
| Requesting | `isLoading` "Preparing CSV…" (the button stays focusable, `aria-busy`); other filters stay usable; a second click does nothing (dedupe) |
| Success | the browser download starts (`lib/download.ts`: fetch, blob, anchor with the server's file name `repairos-sales-2026-12-01_2026-12-31.csv`); polite toast "Downloaded repairos-sales-2026-12-01_2026-12-31.csv" |
| `413 EXPORT_TOO_LARGE` | warning `Banner` in the Notices region, dismissable: title "This export is too large" / "It has more than 100,000 rows. Pick a shorter period." + secondary **Last 30 days**. Focus moves to the banner title |
| `429 RATE_LIMITED` | warning `Banner` "You've exported a lot this hour" / "You can export 30 reports an hour. Try again after 15:42." (time from `Retry-After`, contract ask; without it "in a few minutes") |
| `400 REPORT_RANGE_TOO_LONG` | field status on Period (shouldn't happen: the button is disabled with tooltip "Pick up to one year." while the range is invalid) |
| `503 REPORT_TIMEOUT` | error `Banner` "The export took too long" / "Pick a shorter period." |
| Download cut short (stream ended without the "Total" row, G4) | error `Banner` "The export stopped before the end" / "The file may be incomplete. Try again, or pick a shorter period." The partial file is **not** saved: the web checks the last line before handing the blob to the anchor |
| Network error | error toast "Export failed. Check your connection and try again." |
| Offline | button disabled with tooltip "You're offline" |

Sales summary uses the `DropdownMenu` variant (§4.1). Exports never include phone numbers, emails or addresses (F17). Each export writes `report.exported` (API).

---

## 7. Billing banners (BL1.4, B6) 📷

`BillingBanner` reads `me.billing` (mode, reason, banner kind, dates; contract ask: the banner as **data** `{ kind, daysLeft?, date? }`, not text, so the web owns the copy and the role variant, G3). "Owner" below means `billing.manage`; "Others" means everyone else, managers included (BL story special rules).

| Kind | Status | Owner | Others | Dismiss |
|---|---|---|---|---|
| `TRIAL_ENDING` (4 → 2 days left) | info | **"Your trial ends in 4 days"** · "Subscribe to keep using RepairOS after 27 Dec. Your data stays exactly as it is." · primary sm **Subscribe** → `/settings/billing` | **"Your trial ends in 4 days"** · "Ask the owner to subscribe so the shop keeps working after 27 Dec." | yes, for the rest of that shop-local day (local storage per user + shop + date) |
| `TRIAL_ENDING` (1 day) | info | "Your trial ends tomorrow" · same | same | yes, same day |
| `TRIAL_ENDS_TODAY` | warning | **"Your trial ends today"** · "At midnight RepairOS becomes read-only. Subscribe now to keep working tomorrow." · **Subscribe** | "Your trial ends today" · "At midnight RepairOS becomes read-only. Ask the owner to subscribe." | no |
| `TRIAL_ENDED` (READ_ONLY) | warning | **"Your trial has ended. Subscribe to keep working."** · "RepairOS is read-only: you can see, print and export everything, but nothing new can be added or changed." · **Subscribe** | same title · same first sentence + "Ask the owner to subscribe." | no |
| `CANCEL_SCHEDULED` (owners only) | info | **"Your subscription ends on 24 Jan 2027"** · "Everything works until then." · secondary sm **Resume subscription** → `/settings/billing#plan` | — | yes, 7 days |
| `PAYMENT_FAILED_GRACE` | warning | **"Payment failed. Update your card by 7 Jan to avoid read-only mode."** · "Stripe will try again. Your shop keeps working until then." · primary sm **Update card** (opens the portal, §9.5) | nothing until 7 days past due, then info **"Billing needs attention. Ask the owner."** | owner: no · others: yes, 1 day |
| `PAYMENT_FAILED` (READ_ONLY) | warning | **"Payment failed. Update the card to unlock."** · "RepairOS is read-only until the payment goes through. Nothing has been deleted." · **Update card** | same title, "Ask the owner to update the card." | no |
| `CANCELED` (READ_ONLY) | warning | **"Your subscription has ended. Subscribe to keep working."** · read-only sentence · **Subscribe** | same + "Ask the owner to subscribe." | no |
| `COMPLIMENTARY_ENDING` (G10) | info | "Your complimentary period ends on 30 Jun" · "Subscribe to keep working after that." · **Subscribe** | "…Ask the owner to subscribe." | yes, 1 day |

- One banner at a time (the API picks; the table is in priority order bottom-up: read-only kinds win).
- Read-only banners use **warning**, not error: nothing is broken and no data is at risk (D12). The dashboard repeats the same banner (it's in the frame) and the Getting started "Subscribe" item (§13.3).
- `aria-live="polite"` region wraps the banner slot, so a banner that **appears** after a `402` (the trial ended mid-session) is announced once.
- **1024:** `endContent` button wraps under the text (Banner does this).
- Public pages (`/s/[token]`, quote approval, unsubscribe) never show billing banners (F20).

---

## 8. Read-only mode in the app (BL7) 📷

### 8.1 `useCanWrite()`
Returns `{ canWrite: boolean, reason?: 'TRIAL_ENDED' | 'PAYMENT_FAILED' | 'CANCELED', tooltip: string }` from `me.billing.mode`. Tooltip copy: owner "Read-only: subscribe in Settings → Billing to make changes" (PAYMENT_FAILED: "Read-only: update the card in Settings → Billing to make changes"); others "Read-only: ask the owner to subscribe". Offline (§15.3) also makes `canWrite` false with "You're offline".

### 8.2 How disabled actions look and explain themselves
| Control | In read-only |
|---|---|
| Primary/secondary action buttons (New ticket, Save, Add customer, Check out, Take payment, Receive, Create purchase order, …) | **visible**, `isDisabled` (aria-disabled, stays focusable) + `tooltip` from `useCanWrite()` (`WriteButton`). Never hidden: the user sees what would be possible and why it isn't (D13) |
| Menu items (`DropdownMenuItem`, `MoreMenu`) | `isDisabled` + `description` "Read-only" |
| Forms and settings pages | fields `isReadOnly`; footer Save hidden; a compact info `Banner` at the top of the form "This shop is read-only. Changes can't be saved." (the frame banner explains why) |
| Inline editors (quote panel add bar, status menu, assignee picker, notes composer, photo upload) | rendered read-only: add bars hidden, pickers show the current value as text, the status badge isn't a menu; a single `Text supporting` line in the panel "Read-only" |
| Empty-state CTAs ("Check in a device") | not rendered (ES1.1: an action only when the user can do it) |
| Keyboard shortcuts for writes | the read-only toast (§0.4, D14) |
| Scan anywhere | still opens what was scanned (reads) |
| POS | the page opens and the cart can be built (it's in the browser, BL7.6); **Take payment** is a disabled `WriteButton` with the tooltip; the cart is kept for after subscribing |
| Register | **Close register** stays enabled (allow-list); Open register, Pay in/out disabled |
| Time clock | **Clock out** enabled; Clock in disabled |
| Staff | **Deactivate** enabled; Invite, Reactivate, Change role disabled |
| Customers | **Export data** and **Erase customer** enabled (GDPR, allow-list); edit disabled |
| Print / reprint / email a stored document? | Print and reprint **enabled**. **Email receipt** is a write that sends a message: disabled (BL7.5: no customer messages in read-only). Tooltip "Read-only: messages aren't sent" |
| Reports, CSV export, timesheet export | enabled |
| Settings → Billing | fully enabled for owners |
| Profile, password, sign out, shop switcher | enabled |

The allow-list in the UI comes from one map in `lib/billing.ts` (`READ_ONLY_ALLOWED_ACTIONS`), mirrored from the story's §B6.3, so a reviewer can compare it with the API decorator list (contract ask: export the allow-list as a constant from contracts, G9).

### 8.3 When a write gets `402 SHOP_READ_ONLY` anyway (the switch happened between requests)
- `me` is invalidated → the banner appears (announced) and every control above turns disabled.
- **In a dialog** (payment, deposit, ticket edit, invite…): the dialog stays open with the user's input, and a warning `Banner` at the top of the dialog: title "Not saved: this shop is now read-only" / description = API message ("This shop is read-only because the trial has ended. The owner can subscribe in Settings → Billing.") + for owners secondary **Open billing in a new tab** (`target _blank`, so the cart and the dialog survive). Primary actions in the dialog become disabled. Closing the dialog keeps the POS cart (BL7.6, edge "Trial ends while a cashier is mid-sale").
- **On a page button without a dialog:** no toast (P3.2); the banner appears and the button shows its tooltip; focus stays on the button.
- After the owner subscribes in another tab, the next `me` refetch (window focus) re-enables everything; the payment dialog's **Complete sale** sends a **new** Idempotency-Key (request changed, Sprint 5 §0.2).

---

## 9. Settings → Billing (`/settings/billing`, BL2–BL5, BL9) 📷

**Purpose:** the owner's one page for paying. **User:** owner (`billing.manage`); managers read the status. **Entry:** Settings nav, banners, user menu, Getting started, seat-limit and bundle messages.

`settings-sidebar` frame, `settings` single column (640), `VStack gap 6` of `Section`s (h2 each). Data: `GET /api/billing` (owner) / `GET /api/billing/status` (manager).

### 9.1 Header
`PageIntro` h1 "Billing" · description = `BillingStatusText` large (§0.3), e.g. "Active · Monthly · next payment $50.00 on 24 Jan 2027". Under it `Text supporting` "Standard plan for {shop name}. Each shop has its own subscription."

### 9.2 Plan section (`Section` "Plan", id `plan`)
`Card padding 5`: start `Heading level 3` "Standard" + price line from `PLAN_DISPLAY_PRICES` ("$50 a month, or $480 a year" · "+ tax where applicable", F34) · `List density compact` of what's included: "1 location", "5 users included", "300 SMS a month" (PK: "WhatsApp updates; SMS isn't available in Pakistan yet"), "Free updates and support". End of card: the state's action block:

| State | Content | Actions |
|---|---|---|
| **Trial, no subscription** | `ProgressBar label "Trial" value daysUsed max 14 hasValueLabel formatValueLabel "6 days left"` · `Text` "Your trial ends on 27 Dec 2026 at midnight." · `SegmentedControl label "Billing interval"` **Monthly · $50/month** / **Annual · $480/year** + success `Badge` "Save 20 %" on Annual · charge note: > 48 h left "You won't be charged until your trial ends on 27 Dec." / ≤ 48 h "You'll be charged $50.00 today." (F21) | primary **Subscribe** (§10.1) |
| **Trial with subscription** | "Subscribed · Monthly. Your first payment of $50.00 is on 27 Dec, when your trial ends." | secondary **Manage billing** · ghost **Switch to annual** (monthly only) |
| **Active monthly** | `MetadataList` (labels start, 160): **Status** Active · **Billing** Monthly · **Next payment** $60.00 on 24 Jan 2027 ("incl. 2 extra users") · **Billing email** owner@… | secondary **Manage billing** · ghost **Switch to annual** (§10.3) |
| **Active annual** | same, Billing Annual, Next payment $576.00 on 24 Dec 2027 · `Text supporting` "To switch back to monthly, contact support." (F27) | secondary **Manage billing** |
| **Cancels at period end** | warning `Banner isCompact` "Your subscription ends on 24 Jan 2027. Everything works until then." | primary **Resume subscription** (`POST /api/billing/resume`; toast "Subscription resumed. Next payment $50.00 on 24 Jan 2027.") · secondary **Manage billing** |
| **Past due (grace)** | warning `Banner isCompact` "Payment failed · update your card by 7 Jan to avoid read-only mode." + `Text supporting` "Stripe retries the payment automatically and emails you." | primary **Update card** (portal) |
| **Read-only: trial ended** | warning `Banner isCompact` "Read-only since 28 Dec 2026. Your trial has ended." + the interval choice as in Trial (no "won't be charged" note: "You'll be charged $50.00 today.") | primary **Subscribe** |
| **Read-only: payment failed** | warning `Banner isCompact` "Read-only since 3 Jan 2027. The last payment failed." | primary **Update card** |
| **Read-only: canceled** | warning `Banner isCompact` "Read-only since 24 Jan 2027. Your subscription ended." + interval choice; `Text supporting` "Resubscribing starts a new subscription today. The free trial isn't repeated." (BL2.7) | primary **Subscribe** |
| **Complimentary** | `Text` "Complimentary · until 30 Jun 2027" (or "no end date") + `Text supporting` "Set up by RepairOS support. Nothing to pay." | none (G10: Subscribe appears 14 days before `complimentaryUntil`) |
| **Billing off** (`BILLING_PROVIDER=none`, local) | info `Banner isCompact` "Billing is switched off on this server. Every shop has full access." | none |

All actions are `isLoading` while their request runs and use one Idempotency-Key per click (Sprint 5 rule). Errors inline under the action block: `502 BILLING_PROVIDER_ERROR` error `Banner isCompact` "Stripe is not responding. Try again in a minute." (nothing changed) · `503 BILLING_NOT_CONFIGURED` "Billing isn't set up on this server yet." · `409 SUBSCRIPTION_EXISTS` → refetch, the card switches to the live state with info toast "This shop already has a subscription." · `409 PLAN_CHANGE_NOT_ALLOWED` "To switch back to monthly, contact support."

### 9.3 Users section (`Section` "Users", id `users`, BL5)
- `ProgressBar label "Users" value used max limit hasValueLabel formatValueLabel "4 of 5 used"` (variant warning at the limit) · `Text supporting` "Active staff and pending invites count. 5 users are included." · `Link` "Manage staff" → `/settings/staff`.
- **Extra users** (story cut order #7): `NumberInput` **Extra users** (0–20, `isIntegerOnly`, width 120) with description "+ $5 a month each" (annual "+ $48 a year each") · live preview `Text` "Your plan: 7 users · $60.00 a month" · secondary **Update users** (enabled when changed).
  - More: `AlertDialog` "Add 2 users?" / "$10.00 a month more. You'll be charged now for the rest of this billing period." → **Add 2 users**. Toast "You now have 7 users".
  - Fewer: `AlertDialog` "Remove 1 extra user?" / "You'll get a credit on your next invoice." → **Remove user**. `409 SEATS_IN_USE` → field error "You have 7 users. Deactivate 1 before removing a seat." + `Link` "Manage staff".
  - `STALE_RECORD` → info `Banner` "Users were changed in another tab. Check the new number." with the field reset to the server value.
  - Trial: field hidden; `Text supporting` "Extra users are available after you subscribe." Read-only: hidden ("Users don't matter while the shop is read-only."). If cut: "Extra users are coming soon."

### 9.4 SMS section (`Section` "SMS", id `sms`, BL8–BL9)
- `ProgressBar label "SMS this month" value used max allowance hasValueLabel formatValueLabel "212 of 300"` (warning ≥ 80 %, error at 100 %; Sprint 3 thresholds) · `Text` "Bundle credits: 1,000 left" (hidden at 0 unless a bundle was ever bought) · `Text supporting` "The allowance resets on 1 Jan. Credits are used after the allowance and don't expire."
- primary-secondary **Buy 1,000 SMS · $15.00** (§10.4). Trial: disabled with tooltip "Subscribe to buy SMS bundles." Read-only: hidden, `Text supporting` "SMS sending is paused while the shop is read-only. Your credits are kept." PK: no button, `Text` "SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS." (F32).
- `Link` "Message log" → Settings → Notifications.

### 9.5 Billing details (`Section` "Card, invoices and billing details")
`Text` "Your card, invoices, billing address and tax ID are managed securely by Stripe." · secondary **Manage billing** (`ArrowTopRightOnSquareIcon`): `POST /api/billing/portal` → `window.location.assign(url)` (same tab; Stripe returns to `/settings/billing`). Loading "Opening Stripe…". Fake provider: goes to `/settings/billing/test-portal`. Hidden before the first subscription (no Stripe customer yet).

### 9.6 Test controls
Staging with the fake provider only: the card in §11.3 closes the page.

### 9.7 Manager view 📷
Same header and status line; info `Banner` "Only the shop owner can change billing." ; Users progress (no extra-users field); SMS progress (no buy button); no plan actions, no billing details section. Managers never see amounts of the next payment (they're in `GET /api/billing`, owner-only): the status line reads "Active · Monthly" without the amount.

### 9.8 States
Loading: header `Skeleton` + 3 section skeletons. Error: `PageLoadError`. `NoAccess` for FD/T (not in their nav). **1024:** unchanged (640 column); the interval `SegmentedControl` uses `layout fill`.

Accessibility: each section h2; progress bars have labels and value text; the interval control is a radio group "Billing interval"; the price on each option is part of its label ("Annual, 480 dollars a year, save 20 percent").

---

## 10. Subscribe, checkout return and plan changes

### 10.1 Subscribe
**Subscribe** → `POST /api/billing/checkout { interval }` (Idempotency-Key) → `window.location.assign(sessionUrl)`. Button `isLoading` "Opening checkout…". Stripe (or the fake checkout) takes over the tab. Nothing changes in RepairOS until the return.

### 10.2 Return to `/settings/billing?checkout=…` 📷
A state `Card padding 6` at the top of the Billing page (above the Plan section), focused on arrival (`tabIndex -1`, heading focus). After handling, the page `router.replace`s to `/settings/billing` so a refresh doesn't repeat it.

| State | Content |
|---|---|
| `checkout=success`, syncing | `Spinner` + `Heading level 2` "Confirming your subscription…" + `Text supporting` "This takes a few seconds." (`POST /api/billing/sync { sessionId }`) |
| subscribed | `EmptyState` success `CheckCircleIcon` "You're subscribed. Thank you!" / "Standard plan · Monthly. Your first payment of $50.00 is on 27 Dec, when your trial ends." (or "You've been charged $50.00. Next payment 24 Jan 2027.") + primary **Back to dashboard** + ghost **Done** (closes the card). If the shop was read-only: description adds "Everything is unlocked." |
| payment processing | `Spinner` + "Payment processing…" + `Text supporting aria-live polite` "We'll update this page as soon as Stripe confirms. You can keep working." Polls `GET /api/billing/status` every 3 s for up to 60 s |
| still processing after 60 s | info `Banner` "Your payment is still processing" / "Stripe will email you when it's done, and RepairOS unlocks automatically. You can close this page." + ghost **Check again** |
| payment failed (async) | warning `Banner` "The payment didn't go through" / "Nothing was charged. Try another card." + primary **Try again** (starts a new checkout) |
| sync error (`502` / network) | warning `Banner` "We couldn't confirm the payment yet" / "If you paid, it will show here within a few minutes." + **Try again** (repeats sync) |
| `checkout=cancelled` | info `Banner isDismissable` "No change. You can subscribe any time." |

### 10.3 Switch to annual (`Dialog purpose form width 480`, BL4) 
Title "Switch to annual billing?" · body `MetadataList`: **Now** $50.00 a month (+ $10.00 for 2 extra users) · **Annual** $480.00 a year (+ $96.00 for 2 extra users) · `Text` "You'll be charged $576.00 today, minus a credit for the unused part of this month." (exact credit only if the API returns a preview, contract ask; G11) · `Text supporting` "Switching back to monthly needs support." · Cancel · primary **Switch to annual**. Success toast "Switched to annual billing. Next payment 24 Dec 2027." Errors as §9.2.

### 10.4 Buy an SMS bundle
**Buy 1,000 SMS · $15.00** → `POST /api/billing/sms-bundles/checkout` → Checkout in payment mode. Return `?bundle=success|cancelled` (contract ask: the success/cancel URLs for bundles):
- success: info `Banner` with `Spinner` "Adding your SMS credits…" → polls status until credits rise (≤ 60 s) → success `Banner isDismissable` "1,000 SMS credits added" ; timeout: "Payment received. Your credits appear within a few minutes."
- cancelled: info `Banner isDismissable` "No change. Nothing was charged."
- `409 SMS_BUNDLE_UNAVAILABLE` / `SUBSCRIPTION_REQUIRED`: inline copy of §9.4.

---

## 11. Fake provider pages (R2, BL11) 📷

Shown only when `me.deployment.billingProvider === 'fake'` (contract ask); otherwise the routes render `NotFoundView` (the API's test routes 404 too). Both pages carry a warning `Badge` "Test mode" in the header and never look like Stripe (no Stripe name or logo, D16).

### 11.1 Fake checkout (`/settings/billing/test-checkout?session=…`)
Inside the app frame, the settings sidebar hidden (the page uses the `login-card` shape: centred `Card padding 6 maxWidth 480`):
- `Badge` warning "Test mode" · `Heading level 1` "Test payment: no money moves" · `MetadataList`: **For** Fix-It Camden · **Plan** Standard · Monthly · **Price** $50.00 a month · **First charge** "27 Dec 2026 (end of trial)" or "Today". Bundle sessions: **Item** 1,000 SMS segments · **Price** $15.00.
- Actions (stacked, full width): primary **Pay** · secondary **Payment fails** · ghost **Cancel and go back**.
- **Pay** → `POST /api/billing/test/checkout/pay` → redirect to the success URL (so §10.2 runs exactly as with Stripe). **Payment fails** → stays on the page with error `Banner` "Test card declined. Nothing changed." and the buttons again (or, for an async test, redirects with a processing state: G8 asks QA which they need). **Cancel** → cancel URL.
- Expired or unknown session (`?session` older than 30 min): `EmptyState` "This test checkout has expired" + **Back to billing**.

### 11.2 Fake portal (`/settings/billing/test-portal`)
`settings` column inside the settings frame:
- h1 "Test billing portal" + `Badge` "Test mode" · `Text secondary` "Change this shop's test subscription. No money moves." · **Current state** `MetadataList`: Status (`BillingStatusText`), Interval, Period ends, Cancel at period end (Yes/No), Past due since, Extra users, Credits.
- **Actions** `List hasDividers`, each row: label + description + secondary small button. Buttons that don't apply to the current state are disabled with a `tooltip` saying why ("Only when the subscription is active"):
  - **Cancel at period end** · "Like cancelling in Stripe's portal. The shop keeps working until the period ends."
  - **Resume** · "Undo the cancellation."
  - **Make the next payment fail** · "The subscription becomes past due. Owners see the payment-failed banner."
  - **Pay the failed payment** · "Back to active."
  - **End the period now** · "Jumps to the end of the billing period: a cancelled subscription ends and the shop becomes read-only."
- Each action: `isLoading`, then toast "Test: subscription is now past due" and the state block refreshes; `me` is invalidated so banners update at once.
- ghost **Back to billing**.

### 11.3 Test controls card (Billing page, fake **and** `REPAIROS_ENV=staging`)
At the bottom of `/settings/billing`: `Card variant muted padding 5` h2 "Test controls" + `Badge` "Staging only" + `Text supporting` "For testing billing states. Hidden in production." Buttons: secondary **End trial now** (`AlertDialog` "End the trial now?" / "The shop becomes read-only at once. Subscribe through the test checkout to unlock it." → **End trial**) · secondary **Skip 14 days of past due** (enabled only while past due; tooltip otherwise "Only while a payment has failed") · ghost **Open test portal**. This card plus the two pages are "the dev-only page" of R2 (G8).

---

## 12. User-limit and extra-shop messages 📷

### 12.1 Seat limit (BL5.2)
New `SEAT_LIMIT_REACHED` copy is per viewer, so the web picks it (contract ask: the error carries `details { limit, canAddSeats }`):
- **Owner, subscribed:** title "All {n} users are in use" · "Your plan includes {n} users. Add users in Settings → Billing." + secondary sm **Add users** → `/settings/billing#users`.
- **Owner, trial:** "Your trial includes 5 users. Extra users are available after you subscribe." + **Subscribe**.
- **Manager:** "Your plan includes {n} users. Ask the owner to add users."
- Where: the Staff page warning `Banner` "All seats are in use" (existing; text replaced), the **Invite** button tooltip at the limit (existing), the invite dialog error `Banner` (existing "No seats left"), and Reactivate.
- The Staff page seat `ProgressBar` label "Seats" becomes "Users" with "4 of 7 used" (5 + extras).

### 12.2 Extra shop (BL10)
- **User menu → Create a new shop** stays enabled (it's the only way to learn the rule). When `me.shopCreation` (contract ask: `{ allowed, reason: 'UNPAID_SHOP' | 'CAP' | 'RATE', blockingShop? { id, name } }`) says no:
  - `UNPAID_SHOP`: `AlertDialog` "Subscribe {Fix-It Camden} first" / "Each shop has its own subscription and free trial. Subscribe {Fix-It Camden} before you create another shop." → primary **Go to {Fix-It Camden} billing** (switches shop if it isn't the active one, then `/settings/billing`) · Cancel.
  - `CAP`: `AlertDialog` "You own 10 shops" / "That's the most for now. Contact support if you need more." → **OK**.
  - `RATE`: "You've created several shops in the last hour. Try again later."
- **`/onboarding?new=1`** handles the same `403 SHOP_LIMIT_REACHED` (race) with an error `Banner` above the form with the same copy and the same link; the form keeps its values.
- `errors.ts` `SHOP_LIMIT_REACHED` copy changes to the UNPAID_SHOP sentence with a `{shopName}` placeholder; the CAP sentence becomes a second template keyed by `details.reason`.

---

## 13. Dashboard (DB1) 📷

Order: header (Welcome + New ticket) → frame billing banner (§7, already above) → **Getting started** (owner, §13.3) → `DashboardUsageBanner` (existing SMS) → **Tickets** tiles (existing row, `Heading level 2` "Today" `VisuallyHidden`) → **Business** tiles (§13.1) → **Waiting for pickup over 3 days** (§13.2) → `ToSendCard` → My queue.

### 13.1 Business row (`reports.view`)
`Section aria-labelledby` with visible `Heading level 2` "Business" + `Link` "All reports" (end). `Grid columns {minWidth 200, max 4} gap 4` of the Sprint 2 `Tile`s (`ClickableCard`):

| Tile | Value / hint | Link (same period) |
|---|---|---|
| **Sales today** (moved here from the Sprint 5 row) | "$1,155.00" · "14 sales · refunds $60.00" | `/reports/sales?preset=today` |
| **This week** | net sales "$4,210.00" · `ChangeText` "▲ 12 % vs last week (Sun–Thu)" / "▼ 4 %…" / "Same as last week" (arrow icon **and** words "Up 12 %" for screen readers) | `/reports/sales?preset=this_week&groupBy=day` |
| **Completed this week** | "18" · "Tickets first ready since Sun" | `/reports/tickets?preset=this_week` |
| **Turnaround** | "2.4 days" · "Median, last 30 days" | `/reports/tickets?preset=last_30_days` |
| **Money owed** (replaces the Sprint 5 **Balance due** tile for `reports.view`; FD keeps Balance due → invoices list) | "$412.00" · "3 invoices" (0: "Nobody owes you") | `/reports/owed` |
| **Low stock** (existing tile; with `reports.view` it links to the report) | "6" · "At or below reorder point" | `/reports/low-stock` (without `reports.view`: unchanged Sprint 4 link) |
| **Cash variance** | "−$12.50" · "Last 7 days · 2 sessions over $5.00" (warning `Icon` + text when any session is beyond the threshold; tile `isAlert`) / "All within $5.00" | `/reports/registers?preset=last_7_days` (contract: preset `last_7_days` is not in RP2.2, G15) |

Tile accessible names: "This week: 4,210 dollars, up 12 percent on last week so far". Loading: each tile `Skeleton`; error: the Sprint 2 tile error with Retry; the business block missing (no key) renders nothing. **1024:** 4 per row (910 px), the Business row is two rows. Read-only: unchanged.

### 13.2 Waiting for pickup over 3 days (`tickets.view`)
`Card padding 5` `section` h2 "Waiting for pickup over 3 days" + `Link` "View all (12)" → `/tickets?view=ready&sort=ready_asc`. `List hasDividers density compact` (top 5, oldest first): start `Link` "T-1042" · label customer name + device ("Jane Smith · iPhone 13") · description "Ready 5 days ago" (`Timestamp` relative, title = full date) · end `PaymentStateBadge` (Sprint 5) + for `pos.sell` ghost small **Check out** (WriteButton). Empty: `Text secondary` "Nothing has waited more than 3 days." Technicians see it (amount-only badges). **1024:** the Check out button becomes icon-only (`ShoppingCartIcon`, label "Check out T-1042").

### 13.3 Getting started (owner only, F36; story cut order #8)
`Card padding 5` `section` h2 "Getting started" + `MoreMenu` "Getting started options": **Hide this list** (→ toast "Getting started hidden" with **Undo**; dismissal stored per shop, contract ask). `ProgressBar label "Setup progress" value done max 8 hasValueLabel formatValueLabel "3 of 8 done"`. `List hasDividers`: each `ListItem` with `startContent` `Icon CheckCircleIcon color success` (done, `VisuallyHidden` "Done") or `Icon` outline circle (to do), `label`, `description`, `href`, `endContent` `ChevronRightIcon` (to do) or `Text supporting` "Done". Done items stay listed, dimmed (`color secondary`), so the owner sees progress.

| Item | Description (to do) | Link | Done when (derived, contract ask for each flag) |
|---|---|---|---|
| Shop details and logo | "Add your address, phone and logo. They print on every receipt." | `/settings/general` | address, phone and logo set |
| Tax rates checked | "Check the tax rates we set up for {country}." | `/settings/tax` | tax settings saved at least once after creation (G16) |
| Price list | "Add at least 5 repairs you do often. 2 of 5 so far." | `/settings/price-list` | ≥ 5 active services |
| Invite your team | "Give each person their own login." | `/settings/staff` | ≥ 1 other member or pending invite |
| Add products | "Add parts and accessories, or import a spreadsheet." | `/inventory/products` | ≥ 1 product |
| Open the register | "Count the float and start taking payments." | `/sales/register` | any register session ever |
| Check in your first device | "It takes under a minute." | `/tickets/new` | ≥ 1 ticket |
| Subscribe | "6 days left in your trial." / "Your trial has ended." | `/settings/billing` | subscription with FULL access, or COMPLIMENTARY |

When all 8 are done the card is not rendered (no "all done" celebration that sticks around). Read-only shops still see it (the Subscribe item is the fix). **1024:** unchanged (full width).

### 13.4 Front desk / technician
No Business row, no Getting started. Tickets row, Register/Balance due (FD, Sprint 5), Waiting for pickup, To send, My queue. 📷 FD.

---

## 14. Empty states (ES1) 📷

### 14.1 Pattern (`PageEmpty`)
- **First use** (`kind="first-use"`): `EmptyState headingLevel 2` (1 when the page has no other h1) · `icon` = the page's nav icon, `size lg`, `color secondary` · `title` (what's missing) · `description` (one sentence, what to do) · **one primary action** when the user has the permission *and* `canWrite`; otherwise no button (and no "ask someone" text unless the page would be useless without it).
- **No results** (`kind="no-results"`): `EmptyState isCompact` inside the table's `emptyState` · title "No {things} match these filters" or "No {things} match “{q}”" · one secondary action **Clear filters** (or **Clear search**). Never the first-use message when a filter or search is set (ES1.2).
- **Distinguishing them** needs to know whether *anything* exists. Lists that already return a total count use it; the others need `hasAny` (contract ask, G17).

### 14.2 Inventory (copy for every page in ES1.3)

| Page | First use: title · description · action (permission) | No results |
|---|---|---|
| Tickets · Open | "No tickets yet" · "Check in a device to start tracking a repair." · **Check in a device** (`tickets.create`) | "No tickets match these filters" · Clear filters |
| Tickets · Mine | "Nothing assigned to you" · "Tickets you're assigned to show here." · — | same |
| Tickets · Unassigned | "Every ticket has someone on it" · — · — | same |
| Tickets · Ready | "Nothing waiting for pickup" · "Tickets show here when the repair is done." · — | same |
| Tickets · Overdue | "Nothing overdue" · "Tickets past their due date show here." · — | same |
| Tickets · Closed | "No closed tickets yet" · "Collected and cancelled tickets show here." · — | same |
| Technician queue (My queue on the dashboard) | "Nothing assigned to you" · (unassigned list follows) · — | — |
| Customers | "No customers yet" · "They're added when you check in a device, or you can add one now." · **Add customer** (`customers.manage`) | "No customers match “{q}”" · Clear search |
| Customer · Devices | "No devices yet" · "Devices are added at check-in." · — | — |
| Customer · Tickets | "No tickets yet" · "Check in a device for {first name}." · **Check in a device** (`tickets.create`) | — |
| Customer · Invoices | "No invoices yet" · "Sales to this customer show here." · — | — |
| Customer · Messages | "No messages yet" · "Updates and replies with this customer show here." · — | — |
| Price list (services) | "Add your first service or import a spreadsheet" · "Shops usually start with their top 10 repairs. The import template has examples." · **Add service** + secondary **Import** (`pricelist.manage`) (existing) | "No services match “{q}”" · Clear search |
| Products | "Add your first part or import a spreadsheet" · "Track stock, get low-stock alerts and use parts on tickets." · **Add product** (`inventory.manage`) (existing; FD/T: "No products yet") | "No products match these filters" · Clear filters; scan: "No product with barcode or SKU {q}" |
| Categories | "No categories yet" · "Group products so reports and stock lists are easier to read." · **Add category** (`inventory.manage`) | — |
| Suppliers | "Add the suppliers you buy from" · "Low-stock products are grouped by their preferred supplier, so reordering is one click." · **Add supplier** (`purchasing.manage`) (existing) | "No suppliers match “{q}”" |
| Purchase orders | "No purchase orders yet" · "Create one, or let RepairOS suggest orders from low stock." · **New purchase order** (`purchasing.manage`); FD: "Nothing to receive" · "Deliveries your manager has ordered show here." | "No purchase orders match these filters" · Clear filters |
| Stock movements | "No stock changes yet" · "Receiving, counting and using parts on tickets show here." · — | "No movements match these filters" · Clear filters |
| Stock counts | "No stock takes yet" · "Count your shelves to make RepairOS match them." · **Start a stock take** (`inventory.count`) | — |
| Invoices | "No sales yet" · "Invoices show here when you complete a sale." · **New sale** (`pos.sell`) | "No invoices match these filters" · Clear filters; scan: "No invoice or credit note {q}" |
| Credit notes (invoice list "Refunded" filter) | "No refunds yet" · "Credit notes show here when you refund a sale." · — | as invoices |
| Register history | "No register sessions yet" · "Open the register to start taking payments." · **Open register** (`register.operate`) | "No sessions match these filters" · Clear filters |
| Reports hub | — (always 12 cards) | "No report called “{q}”" · Clear |
| Sales summary, Sales by item, Staff sales | "No sales in this period" · "Sales show here once you complete a sale." · ghost **Try a longer period** | "No sales match these filters" · Reset filters |
| Payments by method | "No payments in this period" · "Payments, deposits and refunds show here." · Try a longer period | "No payments match these filters" · Reset filters |
| Tax summary | "No tax in this period" · "Tax shows here once you issue an invoice." · Try a longer period | — |
| Refunds and voids | "No refunds or voids in this period" · "That's good news." · Try a longer period | "No refunds or voids match these filters" · Reset filters |
| Money owed | "Nobody owes you money" · "Invoices with a balance due show here." · — | "No invoices match “{q}”" · Clear search |
| Tickets and turnaround | "No tickets in this period" · "Check in a device to start tracking repairs." · Try a longer period | "No tickets match these filters" · Reset filters |
| Technician performance | "No completed repairs in this period" · "Technicians show here when they finish a repair." · Try a longer period | same · Reset filters |
| Inventory value | "No stock to value" · "Track stock on your products to see what it's worth." · **Go to products** (`inventory.view`) | "No products match these filters" · Reset filters |
| Low stock | "Nothing is low right now" · "Products show here when stock reaches their reorder point." · ghost **Set reorder points** (`inventory.manage`) | "Nothing low for these filters" · Reset filters |
| Register sessions | "No register closes in this period" · "Closed sessions and their over/short show here." · Try a longer period | "No sessions match these filters" · Reset filters |
| Staff (owner, only themselves) | "It's just you so far" · "Invite your team so everyone has their own login." · **Invite someone** (`staff.invite`) | "No deactivated staff" (filter) |
| Invites | "No pending invites" · — · — | — |
| Audit log | "No activity in this period" · "Changes to tickets, money, stock and settings show here." · — | "No activity matches these filters" · Clear filters |
| Message log | "No messages yet" · "Messages to and from customers show here." · — | "No messages match these filters" · Clear filters |
| Notification templates | (never empty: defaults exist) | — |
| Timesheets | "No hours in this period" · "Clock-ins and clock-outs show here." · — | "No hours match these filters" · Clear filters |
| Global search | — | "No matches for “xyz”" · description "Try a ticket number, a name, a phone number or an IMEI." |
| Dev outbox (staging) | "No emails yet" (existing) | — |

Every row gets a Playwright check on a fresh shop (ES1.4), asserting the title text and that the action exists only with the permission.

---

## 15. Loading, errors and offline (LE1)

### 15.1 Loading
- **Lists and reports:** skeleton rows (`RowsSkeleton`) shown only after **200 ms** (a `useDelayedFlag(200)` so fast responses never flash). Detail pages: header + section `Skeleton`s with the same delay.
- **Buttons that submit:** `isLoading` (Astryx announces via its live region), disabled for re-activation; nothing else on the page is blocked.
- **No full-page spinners** except the first app load (`FullPageLoader`, existing).
- **Route segments:** every route segment under `app/(main)/(app)` gets `loading.tsx` (renders the page's skeleton shape: `RowsSkeleton` for lists, header skeleton for details) and `error.tsx` (renders `PageLoadError` with **Try again** = `reset()`). A lint rule or the review checklist enforces it (LE1.4; frontend picks).

### 15.2 Errors (one component per kind)
| Kind | Component | Copy |
|---|---|---|
| Page could not load (network, 5xx) | `PageLoadError` (`EmptyState` + **Try again** + request id) | "We couldn't load this page" / API message or "Check your connection and try again." · under the button `Text type supporting` "Request ID: 7f3a…c21" with an `IconButton` "Copy request ID" (`DocumentDuplicateIcon`, toast "Copied") — from the `x-request-id` response header (contract ask: `ApiError` keeps it, G18) |
| 403 | `NoAccess` (existing) | "You don't have access to this page" / "Ask an owner or manager if you need it." |
| 404 (route) | `NotFoundView` (existing) | "Page not found" / "This page doesn't exist or has moved." |
| 404 (record) | per page (existing pattern) | "This invoice doesn't exist" + **All invoices** (never "it belongs to another shop") |
| 402 | `BillingBanner` + §8.3 | — |
| 409 conflicts (`STALE_RECORD`, `TOTALS_CHANGED`, …) | existing inline banners | unchanged |
| Mutation failure | `Toast type error` with the API message; field errors inline (`aria-describedby`) | — |
| Rate limit (429) on a read | `PageLoadError` "Too many requests" / "Wait a minute, then try again." | — |

### 15.3 Offline (`OfflineBanner`) 📷
- While `navigator.onLine === false`: warning `Banner` (not dismissable) "You're offline. Changes won't be saved." / "RepairOS will reconnect automatically." First in the frame (§0.5), announced politely.
- `useCanWrite()` returns false with tooltip "You're offline", so write buttons disable; reads keep showing cached data. On `online`: the banner goes, queries refetch, toast "Back online".
- The POS cart, open dialogs and typed form values are kept. The Sprint 5 "Checking the sale…" retry flow is unchanged (a sale already in flight keeps retrying with the same key).

---

## 16. Accessibility sweep notes (AX1)

**Frame-level (fix once):**
- **Skip link:** `SkipLink` "Skip to content" is the first focusable element; visible on focus at the top start; targets `<main id="main" tabIndex -1>` (AppShell renders `main`; add the id). Print-hidden.
- **One `h1` per page.** Known offenders to fix: Dashboard (`Welcome` is h1, fine; the tile row headings must be h2/h3), report pages (the print header's shop name is a styled `Text`, not a second h1), settings pages (the sidebar "Settings" label is `Text`, fine), `EmptyState headingLevel 1` only on pages with no other h1 (NoAccess, NotFound).
- **Landmarks:** `nav` (SideNav, labelled "Main"), `main`, the settings `LayoutPanel role="navigation" label="Settings"` (existing), report filter `Toolbar label "Report filters"`, banners inside a `region` "Notices" only when one is shown.
- **Toasts** in a polite live region (Astryx `Toast` default; check the error type isn't assertive except money failures).
- **Reduced motion:** Playwright `reducedMotion: 'reduce'`; `StatusDot isPulsing` already respects it; the chart has no animation; Dialog transitions are waited for before axe runs (fixes Sprint 5 O6).
- **200 % zoom at 1024:** the report filter bar wraps (no horizontal page scroll); tables scroll inside their container with the sticky first column; the Billing page column is fluid below 640.

**Per area:**
- **Icon-only buttons** all have `label` (Astryx requires it): the dashboard Check out icon button, Copy request ID, Refresh (Money owed), Columns (has text), Hide chart (text).
- **Colour plus text:** over/short (icon + "short"/"over"), "vs last week" (arrow + "Up 12 %"), billing dots (text beside), ProgressBar warning/error (value text), negative amounts (U+2212, not red).
- **Forms:** every `Selector`/`TextInput` has a visible label (report filters too: no placeholder-only fields); errors linked with `aria-describedby` (Astryx `status`) and announced; the Extra users field error links "Manage staff".
- **Report tables:** caption, header units, `scope="row"` on the totals row header, right-aligned numbers, sort state announced.
- **Disabled controls with reasons:** `aria-disabled` + tooltip reachable by keyboard focus (Astryx Button `tooltip` shows on focus; verify with Tab in e2e for the read-only ticket page).
- **Billing banner appearing mid-session** is announced once (§7).
- **Getting started:** done state is in text ("Done"), not only the green icon.
- **Chart:** `aria-hidden` SVG + `figcaption` summary; the table is the accessible data.

**Tests:** the route-manifest axe spec (O and FD at 1024 and 1440), keyboard-only E2E for check-in, split-tender checkout and register close (story P5.2), plus this sprint's own: keyboard through a report (F → change period → E → P), and through Billing (Subscribe → fake Pay → success card focus). Findings not fixed go to `docs/qa/sprint6.md` with severity; none serious/critical at release.

---

## 17. Other touchpoints (P6)
- **Stale-tab banner (P6.1):** the existing `ShopChangedBanner` copy stays ("You're now working in {shop}. This page was reloaded."); the two-tab Playwright test is QA's. No visual change.
- **Custom ticket line warranty (P6.3):** the ticket `CustomLineDialog` (`context="ticket"`) gains the same optional `NumberInput` **Warranty days** the POS has (Sprint 5 §5.2): 0–730, empty = "No warranty", description "Printed on the invoice. Leave empty for no warranty."
- **Ticket item `warrantyClaim` (P6.4):** the quote panel's warranty line badge reads the flag instead of inferring from price and reason; no visual change.
- **Audit log:** groups "Billing" and "Reports" with the story's actions; `report.exported` rows read "Sara exported Sales summary (1–31 Dec, 214 rows)".
- **Notifications settings:** the SMS usage card adds "Bundle credits: 1,000 left" and a `Link` "Buy SMS" (owner) → `/settings/billing#sms`.

---

## 18. Copy reference (error codes → UI copy, for `lib/errors.ts`)
| Code | Copy |
|---|---|
| `REPORT_RANGE_TOO_LONG` | "Pick up to one year." |
| `INVALID_DATE_RANGE` | "The end date is before the start date." |
| `REPORT_NOT_FOUND` | "This report doesn't exist." |
| `REPORT_TIMEOUT` | "This report took too long. Pick a shorter period." |
| `EXPORT_TOO_LARGE` | "This export has more than 100,000 rows. Pick a shorter period." |
| `RATE_LIMITED` (export) | "You can export 30 reports an hour. Try again after {time}." |
| `SHOP_READ_ONLY` | API message (by reason); §8.3 dialog title "Not saved: this shop is now read-only" |
| `SUBSCRIPTION_EXISTS` | "This shop already has a subscription." |
| `SUBSCRIPTION_REQUIRED` | "Subscribe to buy SMS bundles." |
| `PLAN_CHANGE_NOT_ALLOWED` | "To switch back to monthly, contact support." |
| `SEATS_IN_USE` | "You have {used} users. Deactivate {n} before removing a seat." |
| `SEAT_LIMIT_REACHED` | §12.1 (by viewer) |
| `SHOP_LIMIT_REACHED` | §12.2 (by reason) |
| `SMS_BUNDLE_UNAVAILABLE` | "SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS." |
| `BILLING_NOT_CONFIGURED` | "Billing isn't set up on this server yet." |
| `BILLING_PROVIDER_ERROR` | "Stripe is not responding. Try again in a minute." |
| `STALE_RECORD` (billing seats) | "Users were changed in another tab. Check the new number." |

---

## 19. Decisions and recommendations (D1–D24)

| # | Finding | Decision / recommendation |
|---|---|---|
| **D1** | Twelve report pages share filters, totals, tables, export and print. | One `ReportPage` composite with slots (§3); each report only declares its filters, totals and columns. Consistency is the feature: owners learn one page. |
| **D2** | Astryx has no chart component; its `dashboard` template uses `recharts` with `useTheme` tokens. | One SVG `SalesBarChart` (≈ 100 lines) coloured with the same data-viz tokens through `useTheme`, `aria-hidden` with a `figcaption`, the table as the data. No new dependency for one chart (story: "one bar chart", cut item #1). If more charts come after launch, switch to `recharts` as the Astryx template does. Tech lead to confirm (G1). |
| **D3** | "Totals first, then rows". | A `ReportTotals` strip of 3–6 numbers above the table **and** a totals row in `TableFooter`, so the headline is visible without scrolling and the table adds up on paper. |
| **D4** | Period presets vs free dates. | A **Period** `Selector` beside the existing `DateRangeFilter`; the preset is in the URL for the label, the API gets dates. Bookmarks of a preset stay relative ("This month" next month means next month). |
| **D5** | Sales summary has 16 columns; several reports exceed 910 px at 1024. | A **Summary** column set by default, **Columns** menu (`useTableColumnSettings`) for the rest, sticky first column, horizontal scroll inside the table only. CSV always has every column; print follows the screen. |
| **D6** | Print view: separate route or stylesheet? | The same page with a print stylesheet (story PV1). What's on screen prints; no second renderer to keep in sync. |
| **D7** | Filter changes shouldn't flash skeletons. | Keep the previous result, dimmed with `aria-busy` and an "Updating…" spinner; skeletons only on first load after 200 ms. |
| **D8** | Line kind has four API values; owners think "repairs vs retail". | The screen offers All / Repairs / Retail; the CSV keeps the real kind per row. |
| **D9** | Money owed age buckets could be clickable cards. | Plain number cards plus a separate **Age** control: cards that are also toggles confuse screen-reader users and look like links. |
| **D10** | Low stock and Inventory value are naturally grouped. | `table-collapsible` cards per supplier / category, with the group action (Create purchase order) on the card header. |
| **D11** | Where the billing banner lives. | In the content column with the existing banners (§0.5), not the AppShell `banner` slot: same position as Staging/Access banners, aligned at 1024, doesn't move the TopNav. |
| **D12** | Read-only banner severity. | **Warning**, not error: nothing is broken, nothing is lost; the copy says "Nothing has been deleted" where payments failed. |
| **D13** | Hide or disable write actions in read-only? | Disable with a tooltip that names the fix (`WriteButton`); never hide. Users learn what's blocked and why; hiding would look like data loss. Empty-state CTAs are the exception (ES1 rule). |
| **D14** | Write shortcuts in read-only have no visible button to explain. | A single short toast "This shop is read-only. Nothing new can be added." (the only read-only toast). |
| **D15** | The trial countdown must be visible every day, but a banner from day 1 is noise. | Banner from 4 days left (story), the user-menu badge every day, the Billing page progress bar, the Getting started item. Info banners dismissable per day; the last day and read-only aren't. |
| **D16** | The fake checkout could imitate Stripe. | It must not: plain RepairOS card with a "Test mode" badge and "no money moves", so nobody mistakes it for a real payment page (and no third-party branding on staging). |
| **D17** | Staff sales discount % could be flagged above a threshold. | Plain numbers only: there's no shop setting for an acceptable discount, and flagging people without a rule is unfair. Revisit with a setting after launch. |
| **D18** | Dashboard "Money owed" (DB1) duplicates Sprint 5 "Balance due". | One tile: Money owed → report for `reports.view`; Balance due → invoice list for `pos.sell` without reports. Same number (same helper, DB1.5). |
| **D19** | Billing for FD/T. | No Billing page in their nav; banners only, with "Ask the owner". The user-menu badge shows them "Read-only" too. |
| **D20** | Manager Billing page shows amounts? | No: status words only (the full billing response is owner-only, B3). |
| **D21** | Subscribe and portal: new tab or same tab? | Same tab (`location.assign`), as Stripe expects; return URLs bring the owner back to Billing with a focused state card. The one exception: "Open billing in a new tab" from a 402 inside a dialog, to keep the cart. |
| **D22** | Checkout return handling on refresh. | Handle `?checkout=` once, then `router.replace` to the clean URL. |
| **D23** | Extra-shop rule: disabled menu item or explanation? | Keep the item enabled and explain in an `AlertDialog` with a link to the blocking shop's billing; a disabled menu item can't carry a link. |
| **D24** | Getting started when finished. | Disappears when all 8 are done; done items stay visible (dimmed) until then; hide with Undo. |

---

## 20. Gaps (stories leave unclear or conflicting)

| # | Where | Gap | Proposed resolution |
|---|---|---|---|
| G1 | "Charts beyond one", cut item #1 | "One bar chart if Astryx ships a chart component" — it doesn't; its template uses `recharts`. | D2: a token-coloured SVG composite. Tech lead confirms vs adding `recharts`. |
| G2 | SR1.1 | 16 columns don't fit any screen. | Summary column set + Columns menu (D5); CSV/print as specified. |
| G3 | B6 table, BL1.4 | Banner text is given as API strings, but copy differs by viewer (owner/others) and needs dates in shop format. | `me.billing.banner` as data `{ kind, daysLeft?, date?, pastDueDays? }`; copy in web (§7). |
| G4 | EX1, F14 | A streamed CSV that times out mid-stream can't change its status code; the user gets a silently truncated file. | The API always ends with the "Total" row; the web checks the last line before saving and shows "The export stopped before the end" (§6). Backend to confirm the stream is aborted (not closed cleanly) on timeout. |
| G5 | EX1.5 | 429 copy needs when to retry. | `Retry-After` header on the export 429 (contract ask). |
| G6 | DB1.1 vs Sprint 5 tiles | "Money owed" and "Balance due" tiles show the same number. | D18. |
| G7 | DB1.1 "Low stock" | The Sprint 4 Low stock tile exists for `inventory.view`. | Keep one tile; link target depends on `reports.view`. |
| G8 | B9 (test portal + Billing page buttons) vs R2 ("a dev-only page") | Two places named; also "Payment fails" at checkout: decline immediately or async-fail later? | Fake checkout + fake portal + the staging **Test controls** card together are the dev-only surface (§11). "Payment fails" = immediate decline; add an async-fail button only if QA needs the processing state. |
| G9 | B6.3 allow-list | The web must mirror the API allow-list to disable the right controls. | Export `READ_ONLY_ALLOWED_ACTIONS` (route keys or action names) from contracts; the web maps controls to them. |
| G10 | B6 table, F35 | What happens when `complimentaryUntil` passes is undefined (no row in the table); also whether a complimentary shop may subscribe early. | Treat as read-only with reason `COMPLIMENTARY_ENDED` (Subscribe fixes it), banner from 14 days before; Subscribe shown on the Billing page in those 14 days. Tech lead to rule. |
| G11 | BL4.1 | "Shows the price and that the unused part is credited": the exact amount charged today needs a Stripe upcoming-invoice preview. | Copy without the exact credit (§10.3) unless the API adds `GET /api/billing/plan/preview?interval=year`. |
| G12 | BL5.1 | Same for adding seats (prorated amount today). | Copy "charged now for the rest of this billing period" without an amount; optional preview endpoint. |
| G13 | RP2.2 / F5 vs `DateRangeFilter` | The existing filter hard-codes Monday weeks. | `weekStartsOn` prop from `weekStartsOn(shop.locale)`; also used by the Sales invoice list. |
| G14 | SR4.4 | "Line kind filter separates repairs from retail" vs four `lineKind` values. | Screen: All / Repairs / Retail (D8). API supports both. |
| G15 | DB1.1 "Cash variance, last 7 days" | "Last 7 days" isn't a report preset (RP2.2). | Add `last_7_days` to `resolveReportRange` (not shown in the Period list) or link with explicit `from`/`to` and preset Custom. |
| G16 | F36 "Tax rates checked" | "Derived from data, no stored ticks" — but the seeded tax rates exist from day 1, so "checked" can't be derived without a save event. | Done when the tax settings `version > 1` (saved at least once), or a `taxReviewedAt` set when the owner presses "These are right" on the Tax page. Analyst/tech lead pick. |
| G17 | ES1.2 | Telling "nothing yet" from "no results" needs to know whether anything exists. | `hasAny` (or `totalCount`) on list responses that lack it: customers, products, invoices, POs, movements, audit, messages, timesheets. |
| G18 | P3.2 | Request id "from the `x-request-id` header": `apiFetch` doesn't keep headers on errors today. | `ApiError.requestId` set from the header in `lib/api.ts` (web-only change) and CORS `Access-Control-Expose-Headers: x-request-id` (API). |
| G19 | PV1.2 | "Landscape for reports with more than 7 columns" depends on the visible column set, which the user can change. | Orientation decided at print time from the visible columns (§5). |
| G20 | — | No go-to chord convention exists app-wide. | Skip `G R` unless the frontend already has chords; Reports is one click in the nav. |
| G21 | IR2.3 | "Opens the Sprint 4 PO form pre-filled" — the PO form has no prefill route. | `/inventory/purchase-orders/new?supplierId=&lines=productId:qty,…` (or a draft created by the API). Frontend/backend pick; lines capped at 100. |
| G22 | SR7.4 | Money owed "customer search": server or client? | Server `q` (bill-to name, invoice number) so the snapshot is filtered consistently with the CSV. |
| G23 | SR3.1 | "A rate renamed or archived later keeps its old row": the UI can't tell a snapshot name from the current one. | Optional `isCurrentRate` on tax rows for the "(no longer used)" hint; skip if costly. |
| G24 | SR3 | "Reconciles exactly" is invisible to the owner. | Return `invoiceCount` / `creditNoteCount` in tax `totals` for the reconciliation line (§4.3). |
| G25 | BL1.4 / BL3 | No copy for the dismissal of trial banners. | §7 rules (per day; not on the last day or read-only). |
| G26 | P2.3 "Staff (only the owner)" | Meaning unclear: the staff list when the owner is the only member. | "It's just you so far" + Invite (§14.2). |
| G27 | R1 "Nothing customer-facing ships with them until then" | The Billing page, fake checkout and banners all show prices. | They read `PLAN_DISPLAY_PRICES`; the go-live checklist must include confirming that table. No screen change. |
| G28 | BL9 | The success/cancel URLs for bundle Checkout aren't given. | `/settings/billing?bundle=success&session_id=` / `?bundle=cancelled` (§10.4). |

## 21. Contract asks (summary)
1. `MeResponse.billing { mode, reason?, banner? { kind, daysLeft?, date?, pastDueDays? }, status, trialEndsAt?, isOwnerBilling }` (G3) and `MeResponse.deployment.billingProvider` (`stripe | fake | none`) for the test pages.
2. `MeResponse.shopCreation { allowed, reason?: 'UNPAID_SHOP' | 'CAP' | 'RATE', blockingShop? { id, name } }`; `SHOP_LIMIT_REACHED.details { reason, blockingShop? }` (§12.2).
3. `SEAT_LIMIT_REACHED.details { limit, canAddSeats, isTrial }` (§12.1).
4. `READ_ONLY_ALLOWED_ACTIONS` exported from contracts (G9).
5. `GET /api/billing` owner DTO: `status`, `interval`, `priceRegion`, `prices` (from `PLAN_DISPLAY_PRICES` for the region), `nextPayment { amountMinor, currency, date }`, `cancelAt?`, `pastDueSince?`, `readOnlySince?`, `trial { endsAt, daysLeft, daysUsed }`, `complimentaryUntil?`, `seats { used, included, extra, limit }`, `sms { used, allowance, credits, bundleAvailable, bundlePrice }`, `hasStripeCustomer`, `version`.
6. `GET /api/billing/status` member DTO: mode, reason, banner, trial days left, seats used/limit, SMS used/allowance/credits (no amounts).
7. Optional previews: `GET /api/billing/plan/preview?interval=year`, seats preview (G11, G12).
8. Bundle Checkout return URLs (G28); fake provider test endpoints listed with the state each needs (for disabling buttons in §11.2): `GET /api/billing/test/state` or reuse `GET /api/billing`.
9. Export 429 with `Retry-After` (G5); CSV always ends with the "Total" row (G4); `x-request-id` exposed to the browser (G18).
10. Report responses: `ReportMeta` + `totals` + `rows` as the story; plus `rowCount` / `truncatedAt` (items top 500), `costUnknown { lines, netMinor }` / `{ products }`, tax `totals.invoiceCount` / `creditNoteCount` (G24), tax rows `isCurrentRate?` (G23), payments `memo { depositsAppliedMinor }`, registers `openSessions[]`, tickets `openNow[] { statusId, count, oldest { ticketId, numberLabel, since } }`, technicians `unassigned` row flag.
11. `resolveReportRange` presets incl. an internal `last_7_days` (G15); `weekStartsOn(locale)`; `formatDuration`; `marginPct`; `REPORT_DEFINITIONS[key]` (definition line per market) so copy lives once.
12. Dashboard: `business { salesToday, thisWeek { netMinor, lastWeekNetMinor, changePct, daysCompared }, completedThisWeek, medianTurnaround30d, moneyOwed { count, totalMinor }, lowStock, cashVariance7d { netMinor, beyondThreshold, thresholdMinor } }`, `waitingForPickup { items[] (top 5), total }`, `gettingStarted { dismissed, items { key, done, progress? } } ` (owner only), plus `POST /api/dashboard/getting-started/dismiss` (and undo) (§13).
13. `hasAny` / `totalCount` on list endpoints (G17).
14. Ticket list `sort=ready_asc`; products `cost=missing` filter (§4.4); PO prefill (G21); invoice page `?pay=1` (web only).
15. `TAX_SETTINGS.version` or `taxReviewedAt` for Getting started (G16).

## 22. Build checklist (per screen → contracts)
| Screen | Read | Write | Helpers / constants |
|---|---|---|---|
| Reports hub | — | — | `REPORT_KEYS`, titles from `REPORT_LABELS` |
| Report pages | `GET /api/reports/:key` | — | `resolveReportRange`, `weekStartsOn`, `marginPct`, `formatDuration`, `REPORT_DEFINITIONS` |
| Export | `GET /api/reports/:key/export.csv` | — | `lib/download.ts` (+ last-line check) |
| Billing banner / read-only | `GET /api/me` | — | `billingAccess` (display only), `READ_ONLY_ALLOWED_ACTIONS` |
| Settings → Billing | `GET /api/billing`, `GET /api/billing/status` | checkout, sync, portal, plan, seats, resume, sms-bundles/checkout (Idempotency-Key) | `PLAN_DISPLAY_PRICES` |
| Fake pages | `GET /api/billing` | `POST /api/billing/test/*` | — |
| Staff / shop creation | `GET /api/me`, staff list | invites | `SEAT_LIMIT_REACHED` details |
| Dashboard | `GET /api/dashboard` | getting-started dismiss | same helpers as reports |
| Empty / loading / error / offline | every list | — | `PageEmpty`, `PageLoadError`, `useDelayedFlag`, `OfflineBanner` |

Definition of Done reminders for the web: axe on every route in the manifest (O and FD, 1024 and 1440) incl. every report, Billing (all states via the fake provider), the fake pages and the dashboard; Playwright at 1024×768 and 1440×900; `selectOption()` for every `Selector` (Period, filters); a run as Manager asserting no cost text appears when the role stub lacks `inventory.view_cost` and the Billing page shows no amounts; a FD run asserting no Reports nav and 403/NoAccess on `/reports/*`; the fake-provider E2E path trial → subscribe → active → payment fails → read-only (banner + disabled `WriteButton` tooltip reachable by Tab) → pay → full; CSV download with the file name and the 413 banner (stubbed); the fresh-shop empty-state pass (§14.2); keyboard-only report run (F, E, P).
