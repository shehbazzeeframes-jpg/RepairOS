# Sprint 4: inventory, purchasing, labels and import screens

Builds on `sprint0-shell.md`, `sprint1.md`, `sprint2.md` and `sprint3.md`. Their shared rules still apply: Astryx only, tokens only, `can(me.permissions, …)` only, contract copy via `lib/errors.ts`, `STALE_RECORD` keeps the user's input and offers Reload, `selectOption()` for every Astryx `Selector` in e2e. The source of truth for behaviour is `docs/stories/sprint4-inventory.md`. Its **Tech-lead rulings R1–R3** win over the rest of the story. **R1** (front desk receives deliveries with the new key `purchasing.receive`, without seeing costs) shapes §13.

**Contracts:** the Sprint 4 contracts aren't written yet. This spec uses the shapes and paths the story **suggests** (`GET /api/products`, `StockMovementKind`, `TicketItem.stock`, `suggestReorderQty`, …). When the contracts merge, the build parses every response with the real schema and takes every label from its `*_LABELS` constant. Where a name differs, the contract wins and this file gets a build note. Shapes the UI **needs** that the story doesn't spell out are marked **(contract ask)** and collected in §22.

Astryx v0.7.17. Templates and components were checked with `npx @astryxdesign/cli template --list | template <id> | component <Name> | search <thing>`. Each section names what it uses. Two components are new to RepairOS in this sprint: **`Drawer`** (now in Astryx, used for the product form, see D1) and the **`useTableSelection` + `TableSelectionToolbar`** pair (bulk actions on the product list).

- **Screenshots: none for Sprint 4.** Sprints 1–3 made their PNGs with Playwright against built screens and a fake API (`e2e/tests/screenshots-sprint3.ts`). None of the Sprint 4 screens exist yet, and this branch may only change `docs/screens`, so there's nothing to capture. **Ask:** the frontend build adds `e2e/tests/screenshots-sprint4.ts` on the same pattern, writing `docs/screens/sprint4/*-{1440x900,1024x768}.png` for the screens marked 📷 in §1.
- **Findings → decisions and recommendations:** §20 (D1–D14). **Story gaps and conflicts:** §21.

---

## 0. Shared for Sprint 4

### 0.1 Composites to build (apps/web, from Astryx parts, unit-tested)

| Component / hook | File (suggested) | Built from | Used by |
|---|---|---|---|
| `StockBadge` | `components/ui/StockBadge.tsx` | `Badge` + `Icon` (icon **and** text, never colour only) | product list, product page, picker, part lines, low-stock dialog, global search |
| `OnHandText` | same file | `Text hasTabularNumbers` | "3", "0", "−1" (true minus sign U+2212); "—" when untracked |
| `PoStatusBadge` | `components/inventory/PoStatusBadge.tsx` | `Badge` + `Icon` | PO list, PO page, supplier page, product page |
| `MovementTable` | `components/inventory/MovementTable.tsx` | `Table density compact` + `Pagination` | product Movements tab, Inventory → Movements |
| `ProductPicker` | `components/inventory/ProductPicker.tsx` | `Typeahead` (same props as Sprint 3 `ServicePicker`) | PO lines, labels dialog "Add product", count sheet search, adjust/receive dialogs from the Movements page |
| `ScanBox` + `useScanCapture` | `components/inventory/ScanBox.tsx`, `lib/use-scan-capture.ts` | `TextInput type search` + the Sprint 3 `BarcodeBurstDetector` | count sheet, receive page, PO lines, labels dialog (D6) |
| `ReturnToStockChoice` | `components/quote/ReturnToStockChoice.tsx` | `RadioList` / `CheckboxInput` | quantity decrease, remove line, remove service, cancel dialog |
| `LabelPrintDialog` | `components/inventory/LabelPrintDialog.tsx` | `Dialog` + `Table` + `NumberInput` + `SegmentedControl` + `Switch` | product page, list bulk action, manual receive, PO receipt |
| `ImportWizard` (generalised) | `components/settings/ImportWizard.tsx` → `components/import/ImportWizard.tsx` with `kind: 'services' \| 'products'` | the existing wizard + a `MatchColumnsStep` | price list (unchanged flow), Inventory → Products |
| `CostText` | `components/ui/CostText.tsx` | `MoneyText` | renders only when the cost field is **present** in the DTO (cost stripping is server-side, C18). A missing field renders nothing, not "—" |
| `TaxModeNotice` | `components/settings/TaxModeNotice.tsx` | `Banner` + `AlertDialog` | price list, Inventory → Products (§19.2); replaces `lib/price-mode-flip.ts` |

### 0.2 Data rules (additions to Sprint 3 §0.2)
- **Query keys** (`lib/queries.ts`, shop-scoped): `products(query)`, `product(id)`, `productMovements(id, query)`, `productLookup(code)`, `inventorySummary`, `categories`, `stockMovements(query)`, `stockCounts`, `stockCount(id)`, `suppliers(query)`, `supplierNames`, `supplier(id)`, `purchaseOrders(query)`, `purchaseOrder(id)`, `inventorySettings`, `skuSuggestion(kind)`.
- **Every stock write invalidates** `product(id)`, `products(*)`, `inventorySummary` and, on a ticket, `ticketItems(ticketId)`. Stock writes are **never optimistic**: the on-hand shown is always the server's (`onHandAfter`). The Sprint 3 optimistic quantity change on ticket lines stays only for **untracked** lines.
- **Idempotency:** each stock-writing dialog or page (adjust, set count, manual receive, PO receipt) makes **one `Idempotency-Key` when it opens** and sends it on every submit attempt from that dialog. A double click or a retry after a network error sends the same key. A new key is made only after a success or when the dialog is reopened (C26).
- **Cost:** never decide visibility from the role alone. Show cost UI when `can('inventory.view_cost')` **and** the field is present. Columns and rows that exist only for cost (Average cost, Value, Unit cost, Total, inventory value footer, margin) are **not rendered**: no empty column, no "hidden" placeholder.
- **Previews the web may compute** (like Sprint 3 R1, display only): `on hand after = onHand ± quantity` in the adjust dialog, `line total = qty × unit cost` on PO lines, `weightedAverageCost()` from contracts for the receive page's cost-0 note. Saved values and every list number come from the API.
- **Money:** `parseMajorAmount` (Sprint 1). PKR prices and entered costs round to whole rupees as you leave the field. Average costs show rounded to whole rupees (C15). Cost fields are always labelled **"excl. tax"** (C16). Price fields keep the shop's mode label (Sprint 3 §0.2).
- **Quantities:** `NumberInput isIntegerOnly min/max`, tabular figures, negative shown with U+2212.
- **Dates/times:** shop timezone and locale (Sprint 3).

### 0.3 Badges

| Status (`stockStatus`) | `StockBadge` | Notes |
|---|---|---|
| In stock | none (just the number) | keeps the list calm. "In stock" appears only in the filter and in the picker ("3 in stock") |
| Low | warning, `ArrowTrendingDownIcon`, "Low" | |
| Out | error, `XCircleIcon`, "Out" | |
| Negative | error, `ExclamationTriangleIcon`, "Owed to tickets" | the number shows "−1". Also counts as Low (C22) |
| Not tracked | neutral, "Not tracked" | the number shows "—" |
| Covered by PO (LS1.3) | info, `TruckIcon`, "Covered by PO-0007" | next to Low/Out/Negative |
| Archived | neutral, `ArchiveBoxIcon`, "Archived" | |

| PO status | `PoStatusBadge` |
|---|---|
| DRAFT | neutral, `PencilSquareIcon`, "Draft" |
| ORDERED | info, `PaperAirplaneIcon`, "Ordered" |
| PARTIALLY_RECEIVED | warning, `InboxArrowDownIcon`, "Partly received" |
| RECEIVED | success, `CheckCircleIcon`, "Received". With `closedShort`, supporting text "Closed short" |
| CANCELLED | neutral, `XMarkIcon`, "Cancelled" |
| Overdue (expected date passed and not fully received) | warning `ClockIcon` + "Overdue" text next to the date, not a status |

### 0.4 Keyboard map (additions to Sprint 3 §0.3)

| Key | Where | Does |
|---|---|---|
| `/` | Inventory lists | Focus the search box (Sprint 3 pattern) |
| `N` | anywhere (unchanged) | Stays **New ticket** (Sprint 2 global). Inventory "New …" buttons get **no** single-letter key so the front desk's muscle memory keeps working |
| `A` | product page, not typing | Adjust stock (`inventory.adjust`). Sprint 2's `A` (assign) is ticket-only, so there's no clash |
| `R` | product page / PO page, not typing | Receive stock / Receive delivery |
| `L` | product page, not typing | Print labels |
| `E` | product / supplier / PO page, not typing | Edit |
| scanner burst + `Enter`/`Tab` | anywhere outside fields and dialogs | Scan anywhere: ticket → product (§10) |
| scanner burst | `ScanBox` pages (count sheet, receive), even when a quantity input has focus | +1 for the scanned product (§10.3) |
| `mod+↵` | dialogs, PO edit page | primary action |
| `Esc` | dialogs | close (asks first if something was typed) |

Single-letter keys go through the scan detector at most 60 ms late (Sprint 3 §8). Each key is registered with `useHotkeys` and shown with `ShortcutHint` next to its button.

---

## 1. Screen inventory

| Screen | Route | Template (`astryx template …`) | Permission | 📷 |
|---|---|---|---|---|
| Inventory frame (tabs) | `/inventory` → `/inventory/products` | `table-page` frame + `TabList` of links | `inventory.view` (Products, Movements); `purchasing.manage` or `purchasing.receive` (Purchase orders); `purchasing.manage` (Suppliers); `inventory.adjust` (Stock take) | |
| Products list | `/inventory/products?stock=&category=&kind=&supplier=&archived=&q=&sort=` | `table-filter` (Selector filter row + selection bar) | `inventory.view` | 📷 list, low filter, empty, bulk bar |
| Product page | `/inventory/products/[id]?tab=movements\|purchase-orders\|tickets` | `detail-page` | `inventory.view` | 📷 tracked, untracked |
| Product form | `Drawer` on the list and the product page; deep link `?new=1&barcode=…` | `DrawerForm` block | `inventory.manage` | 📷 |
| Adjust / Set count / Receive stock | dialogs | `DialogFormDialog` | `inventory.adjust` | 📷 adjust |
| Categories | dialog from the Products ⋯ menu | `DialogScrollingContent` | `inventory.manage` | |
| Movements (shop ledger) | `/inventory/movements?product=&kind=&user=&from=&to=` | `table-filter` | `inventory.view` | |
| Stock take list | `/inventory/stock-take` | `table-page` | `inventory.adjust` | |
| Count sheet / Review | `/inventory/stock-take/[id]?step=count\|review` | `table-page` + `Toolbar` | `inventory.adjust` | 📷 count, review |
| Ticket parts (picker, lines, dialogs) | `/tickets/[id]` Quote panel; check-in Quote section | Sprint 3 `QuotePanel` | `tickets.edit` + `inventory.use_parts`; cost with `inventory.view_cost` | 📷 negative line, return prompt, cancel |
| Label print dialog + print route | dialog; `/print/products/labels?job=…` | `Dialog`; `AppShellContentOnly` + `iframe` (Sprint 3 §7.2) | `inventory.view` | 📷 dialog |
| Suppliers list / page / form | `/inventory/suppliers`, `/inventory/suppliers/[id]`; form = `Dialog` | `table-page`; `detail-page` | `purchasing.manage` | |
| Purchase orders list | `/inventory/purchase-orders?status=open&supplier=&q=` | `table-filter` | `purchasing.manage` or `purchasing.receive` | 📷 manager, front desk |
| New / edit purchase order | `/inventory/purchase-orders/new?supplier=`, `/inventory/purchase-orders/[id]/edit` | `form-two-column` without the summary rail (lines need the width) | `purchasing.manage` | 📷 |
| Purchase order page | `/inventory/purchase-orders/[id]` | `detail-page` | `purchasing.manage` or `purchasing.receive` (non-DRAFT) | 📷 |
| Receive delivery | `/inventory/purchase-orders/[id]/receive` | `table-page` + `Toolbar` | `purchasing.manage` or `purchasing.receive` | 📷 manager, front desk |
| PO print | `/print/purchase-orders/[id]` | Sprint 3 print preview | `purchasing.manage` | |
| Create POs from low stock | dialog (product list Low filter, dashboard tile, `?createPos=1` from the email link) | `form-wizard-dialog` without steps (one screen + a done state) | `purchasing.manage` | 📷 |
| Dashboard low-stock tile | `/` | Sprint 2 `dashboard` `Tile` (`ClickableCard`) | `inventory.view` | 📷 |
| Low-stock digest email | email (`@repairos/email`) | the existing email `layout()` (not Astryx: HTML email) | O/M recipients | |
| My profile → Email | `/profile` (**new page**, see §21 G6) | `settings` (640 single column) | signed in | |
| Product CSV import / export | dialog from Inventory → Products | `form-wizard-dialog` | `inventory.manage` | 📷 match columns, check |
| Settings → Inventory | `/settings/inventory` | `settings-sidebar` frame + `settings` form | `settings.view` (read) / `settings.manage` | 📷 |
| Pickup signature on ticket (BK5) | `/tickets/[id]` | Sprint 3 Collect dialog | `tickets.view` | |
| Tax-mode-changed banner (BK6) | price list + Inventory → Products | `BannerWithActionButton` | `pricelist.manage` / `inventory.manage` | 📷 |

**Navigation:** the side-nav "Inventory" item loses `ComingSoon` and shows with `inventory.view` (every role). Add "Inventory" to `SETTINGS_NAV` after "Price list" (`settings.view`). Settings → Price list keeps only the **Services** tab. Where the Parts tab was, a `Banner info` reads "Parts and accessories moved to Inventory" with `Link` "Open Inventory" (`inventory.manage` only). `/settings/price-list?tab=parts` redirects to `/inventory/products?kind=PART` (PD1.5). The user menu gains **"My profile"** above Settings.

---

## 2. Inventory frame (`/inventory/*`)

**Purpose:** one home for stock. **Users:** everyone sees Products and Movements. O/M see everything. FD also sees Purchase orders (receive only).

| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between wrap` | `Heading` h1 "Inventory" + supporting `Text` from `GET /api/inventory/summary`: "412 products · 7 low · 2 out". With `view_cost`, also "Stock value $18,240.00" |
| Tabs | `TabList hasDivider`, each `Tab` is a link (`href`; the route is the source of truth, so Back works) | **Products** · **Purchase orders** (badge = open POs count, `TabListTabsWithBadge`) · **Suppliers** · **Stock take** (`StatusDot accent` "Count in progress" while a count is OPEN) · **Movements**. Tabs the user lacks are **not rendered** |
| Content | the tab's page | |

- A direct URL to a hidden tab shows `NoAccess` (Sprint 1).
- **1024:** tabs fit (≈ 560 px). Below 720 they become `TabMenu` (Astryx overflow).

---

## 3. Inventory → Products (`/inventory/products`)

**Purpose:** find, check and manage everything the shop stocks. **Primary user:** O/M (manage), FD/T (look up stock, print labels). **Entry points:** side nav, dashboard tile (`?stock=low`), global search "See all products", digest email "Open low stock", the redirect from the old price-list Parts tab.

### 3.1 Layout (`table-filter`, Sprint 3 price-list look)
| Region | Astryx | Content |
|---|---|---|
| Notices | `Banner` stack (max 2) | BK6 tax-mode notice (§19.2, `inventory.manage`); **untracked notice**: info `Banner` "23 parts don't track stock yet" / "Do a stock take or receive stock to start." + actions "Start a stock take" (`inventory.adjust`) and `Link` "Show them" (`?stock=untracked`). Dismissible per browser session only, because the count drops by itself |
| Page actions | `HStack gap 2 wrap` at the end of the tab row | secondary **Import** (`DocumentArrowUpIcon`) and **Export** (`ArrowDownTrayIcon`, `inventory.manage`) · `MoreMenu` "More inventory actions": **Categories…** (`inventory.manage`), **Print labels for all low stock** (`inventory.view`) · primary **New product** (`PlusIcon`, `inventory.manage`) |
| Status chips | `SegmentedControl size sm` label "Stock status" (visible label hidden with `isLabelHidden`; the group is still named) | **All 412** · **In stock 360** · **Low 7** · **Out 2** · **Owed to tickets 1** · **Not tracked 23**. Counts come from the summary. Low includes negative (C22). Choosing one sets `?stock=` |
| Filter row | `HStack wrap gap 3` (`ToolbarTableFilter` block) | `TextInput type search` "Search name, SKU, barcode or supplier code" (autofocus on desktop, `/`, debounce `LIST_SEARCH_DEBOUNCE_MS`; a scan into it is an exact lookup, see §10) · `Selector` **Category** (Any, No category, then the list) · `Selector` **Kind** (Any / Parts / Accessories) · `Selector hasSearch` **Supplier** (from `GET /api/suppliers?names=1`) · `Selector` **Sort** (Name A–Z / On hand, lowest first / Last movement) · `Switch` "Show archived" · result count `Text` "128 products" |
| Selection bar | `TableSelectionToolbar` (replaces the filter row while rows are selected) | "{n} selected" · **Print labels** (`inventory.view`) · **Count selected** (`inventory.adjust`: opens New count with scope Selected, §8.2) · **Create purchase orders** (`purchasing.manage`; the §14 dialog limited to the selection) · **Archive** (`inventory.manage`, `AlertDialog`) · Clear |
| Table | `Table idKey "id" density balanced hasHover`, `useTableSelection` (`getRowLabel` = name), `useTableSortable` on Name / On hand / Last movement | §3.2 |
| Footer | `HStack between` | **Inventory value** (`view_cost` only): `Text` "Stock value $18,240.00 · 12 products have no cost" (`Link` → `?cost=unknown`, contract ask) · `Pagination variant count` 25/50/100 (cursor) |

### 3.2 Columns
| Column | Width | Cell | Who |
|---|---|---|---|
| Select | 40 | checkbox (plugin) | everyone (bulk Print labels is open to all) |
| Name | `proportional(240)` | `Link` → product page, `Text medium maxLines 2`; supporting "{Category} · Part"; `Archived` badge | all |
| SKU | `pixel(112)` | `Text` mono-free, tabular | all |
| Barcode | `pixel(140)` | text or "—" | all |
| On hand | `pixel(132)`, end | `OnHandText` + `StockBadge` (+ "Covered by PO-0007") | all |
| On order | `pixel(88)`, end | "4" as a `Link` to the PO when there's one open PO, else the number; "—" for 0 | all |
| Price | `pixel(104)`, end | `MoneyText` in the display mode; "Free" for 0 | all |
| Avg cost | `pixel(104)`, end | `CostText`; "Unknown" (secondary) when null | `view_cost` |
| Value | `pixel(112)`, end | max(onHand, 0) × avg | `view_cost` |
| Supplier | `proportional(140)` | preferred supplier name (plain text; a link to the supplier with `purchasing.manage`) | all (see §21 G3) |
| Actions | `pixel(48)` | `MoreMenu` "Actions for {name}": Adjust stock… / Receive stock… (`inventory.adjust`), Print labels…, Edit… / Archive / Restore (`inventory.manage`), Create purchase order (`purchasing.manage`) | |

**Low filter (`?stock=low`, LS1.2):** Barcode and Value give way to **Reorder at** (`pixel(88)`) and **Suggested** (`pixel(96)`, from the API's `suggestReorderQty`, contract ask). A primary **Create purchase orders** button (`purchasing.manage`) appears in the filter row.

### 3.3 States and copy
| State | Shows |
|---|---|
| Loading | chip counts as `Skeleton`; 8 `RowsSkeleton` rows |
| Empty catalogue | `EmptyState` icon cube, title "Add your first part or import a spreadsheet", description "Track parts and accessories you keep on the shelf. The import template has examples and takes stock and cost.", actions primary "New product" + secondary "Import from CSV" (`inventory.manage`). Without manage: "No products yet" / "Ask an owner or manager to add the parts you stock." |
| No results | `EmptyState isCompact` "No products match “{q}”" + ghost "Clear filters"; for a scan-shaped query (no spaces, ≥ 6 chars): "No product with barcode or SKU {q}" + "Create product" (`inventory.manage`, prefilled barcode) |
| Low filter, none low | `EmptyState isCompact` success check "Nothing is low" / "Products show here when stock reaches their reorder point. Set reorder points on each product." |
| Error | `LoadError` "Couldn't load products." + Try again |
| No permission | `NoAccess` (only if a role without `inventory.view` ever exists; today all four have it) |
| Long data | Name `maxLines 2`; 10,000 products paged by cursor; the search stays fast (PD1.6) |
| Archive blocked | toast with contract copy for `PRODUCT_ON_OPEN_PO` "iPhone 13 screen is on PO-0007, which hasn't been fully received. Receive or close it first." + action "Open PO-0007" |
| Archive with stock | `AlertDialog` "Archive iPhone 13 screen?" / "4 in stock will stay on your books. It's hidden from pickers, search and low stock. You can restore it." Bulk: "Archive 6 products? 3 of them still have stock." |
| **1024** | side nav collapsed (Sprint 0 rule). Barcode, Value and Supplier columns hide (shown on the product page). SKU moves under Name as supporting text. The chips scroll horizontally inside the `SegmentedControl` container if they don't fit. Visible columns: select, Name, On hand, On order, Price, (Avg cost), menu ≈ 820 px |

### 3.4 Keyboard and accessibility
- Order: chips → search → filters → table. Rows: the checkbox, the name link, then the row menu. `/` focuses search.
- The table is labelled "Products". Stock badges carry an icon and text. On-hand numbers are announced with their status ("minus 1, owed to tickets") through the badge text.
- The selection bar is a `toolbar` landmark labelled "Bulk actions for selected products". Selecting rows announces "{n} selected" (Astryx live region).

---

## 4. Product page (`/inventory/products/[id]`)

**Purpose:** everything about one product: stock, history, where it's used and what's on order. **Users:** all roles (read). O/M act on it. **Entry points:** list row, global search, a scan (§10), the toast link "Order more?", PO lines, ticket line menu "Open product".

### 4.1 Layout (`detail-page`)
≥ 1280: main column (tabs) + end rail 360 (Stock card, Details card). Below 1280: one column in the order Stock → Details (collapsed `Collapsible`, open by default at ≥ 1024) → tabs.
| Region | Astryx | Content |
|---|---|---|
| Breadcrumb | `Breadcrumbs` | Inventory / Products / {name} |
| Header | `HStack between wrap` | `Heading` h1 name (`maxLines 2`) + `StockBadge` + `Archived` badge; supporting "SKU P-00042 · Barcode 0194252707234 · Part" · actions: primary **Adjust stock** (`A`, `inventory.adjust`), secondary **Receive stock** (`R`, `inventory.adjust`), secondary **Print labels** (`L`), secondary **Edit** (`E`, `inventory.manage`), `MoreMenu` "More actions for {name}": Create purchase order (`purchasing.manage`), Edit average cost… (`inventory.manage` + `view_cost`), Stop tracking stock / Start tracking stock (`inventory.manage`), divider, Archive / Restore (`inventory.manage`) |
| Stock card | `Card padding 5`, `section` "Stock" | `MetadataList`: **On hand** (`Text type large` + badge), **On order** ("4 on PO-0007" link; "2 on 2 orders" links to the tab), **Reorder at** ("3" / "Not set": `Link` "Set a reorder point" opens Edit at that field, manage), **Reorder quantity**, **Average cost** + **Stock value** (`view_cost`; "Unknown" when null) |
| Details card | `Card padding 5`, `section` "Details" | `MetadataList`: Price (+ mode label), Tax class, Category, Kind, Preferred supplier (name; link with `purchasing.manage`), Supplier SKU, **Fits** (`List density compact` of compatible models, "Apple iPhone 13 · Apple iPhone 13 Pro"; "Any device" when empty), Notes |
| Tabs | `TabList` (`?tab=`) | **Movements** (default) · **Purchase orders** (`purchasing.manage` or `purchasing.receive`) · **Used on tickets** |
| Movements tab | `MovementTable` (§7.2) filtered to this product | newest first, 25 per page |
| Purchase orders tab | `Table compact` | PO number link, supplier, status badge, ordered, received/ordered, unit cost (`view_cost`), expected. Empty: "Not on any purchase order" (+ "Create purchase order", `purchasing.manage`) |
| Used on tickets tab | `Table compact` (contract ask: from `TICKET_USE`/`TICKET_RETURN` movements grouped by ticket) | ticket link (T-1042), status badge, date, quantity used (net), line state ("Returned to stock" when RETURNED). Empty: "Not used on any ticket yet" |

### 4.2 Untracked product
The Stock card shows `EmptyState isCompact` "Stock isn't tracked for this {part}" / "Turn tracking on to count it, get low-stock alerts and take it out of stock when it's used on a ticket." + primary **Start tracking** (`inventory.manage`). That opens a `Dialog width 440` "Start tracking stock": `NumberInput` "How many do you have now?" (0–99,999, required) + description "This is saved as a count. You can also receive stock or do a stock take." → "Start tracking". This writes a `COUNT` movement (PD4.2). If the product was tracked before (frozen on-hand), the dialog says "Last known stock: 4 (frozen on 02/12/2026)" and prefills 4. The Movements tab still lists earlier movements.

**Stop tracking** → `AlertDialog` "Stop tracking stock for {name}?" / "On hand (4) is kept but hidden. The product leaves low stock, the daily email and the stock value. Parts already used on open tickets still go back to stock if removed." → "Stop tracking".

### 4.3 Edit average cost (`Dialog width 440`, `inventory.manage` + `view_cost`)
Current "Average cost $40.00 excl. tax" · `InputGroup` "New average cost" (excl. tax) · `TextArea` **Note** (required, 3–200) "Why are you changing it?" with description "Saved in the audit log. Stock and movements don't change." → "Save cost". Toast "Average cost updated".

### 4.4 States
| State | Shows |
|---|---|
| Loading | header `Skeleton`, card skeletons, 5 table rows |
| Not found / other shop | `NotFoundView` "This product doesn't exist" (cross-shop 404 looks the same) |
| Archived | neutral `Banner` "This product is archived" / "It's hidden from pickers and search. Its history is kept." + **Restore** (manage). Adjust/Receive stay available (returns and corrections are allowed) |
| Read-only (FD/T) | no Adjust/Receive/Edit/menu items except Print labels; no cost rows |
| Negative | header badge "Owed to tickets"; Stock card warning `Banner isCompact` "1 more was used on tickets than you have. Receive stock or correct the count." + "Receive stock" |
| Covered | info line in the Stock card "Covered by PO-0007 (expected 16/12)" |
| Error | `LoadError` per card |
| **1024** | one column; the header actions wrap under the title (primary first); Details is a `Collapsible` |

### 4.5 Keyboard and accessibility
Header actions in reading order. `A`/`R`/`L`/`E` shortcuts are shown with `ShortcutHint`. Each card is a `section` with an h2. The on-hand value has `aria-describedby` pointing at its status badge. The tabs follow the Astryx `TabList` roving focus.

---

## 5. Product form (`ProductForm`)

**Purpose:** create or edit a product with everything pickers, labels, reorders and reports need. **User:** O/M (`inventory.manage`). **Entry points:** New product, Edit, row menu, "Create product" from an unknown scan or a no-results search (barcode prefilled), the picker's "Add “{q}” as a product" (O/M), the import wizard's error rows ("Edit"; later sprint).

### 5.1 Container
`Drawer side end width 560 purpose form label "New product" | "Edit {name}"` (D1). Full width under 640 (Astryx keeps a 56 px reveal). Content: `DrawerHeader` (title + close), scrolling `FormLayout`, and a footer pinned with `Layout` footer: primary **"Save product"** (`mod+↵`), secondary Cancel. When creating, a ghost **"Save and add another"** keeps the drawer open with a fresh form and the next SKU.

### 5.2 Fields (in tab order)
| Field | Astryx | Rules and copy |
|---|---|---|
| Name | `TextInput` (1–120, required) | placeholder "e.g. iPhone 13 screen (OLED)". On blur, a same-name warning: `status warning` "Another product is called iPhone 13 screen (P-00012)" (does not block) |
| Kind | `SegmentedControl` **Part** (default) / **Accessory** | changing it on a new product swaps the SKU suggestion's prefix if the SKU wasn't edited |
| SKU | `TextInput` (prefilled from `GET /api/products/sku-suggestion?kind=`) | description "Suggested. Change it if you have your own codes." On edit, changing the SKU of a product **without a barcode** shows warning `status` "Labels printed with the old SKU won't scan." (D9). `PRODUCT_SKU_TAKEN` → error status "P-00042 is already used by iPhone 13 screen" |
| Barcode | `TextInput` (optional, 1–48 printable ASCII) with `startIcon ViewfinderCircleIcon` | description "Scan the code on the packaging, or leave empty to print our own label with the SKU." A scan fills the field. **Enter or Tab at the end of a scan never submits** (§10.4). `PRODUCT_BARCODE_TAKEN` → "Already used by iPhone 13 screen (P-00012)" + `Link` "Open it" |
| Category | `Typeahead` with `hasEntriesOnFocus` and a last item "Create “{q}”" | creates the category inline on save (PD5); `CATEGORY_DUPLICATE` copy |
| Price | `InputGroup` (currency prefix) + description = mode label ("incl. VAT") | "Enter 0 for a free accessory (shown as Free)" |
| Tax class | `SegmentedControl` **Goods** (default) / Services / Exempt | |
| Cost (create) / Average cost (edit) | create: `InputGroup` "Cost" excl. tax, optional, description "What you pay per item, excl. tax. Leave empty if you don't know." Edit: read-only `MetadataListItem` "Average cost $40.00 · Change…" (opens §4.3) | `view_cost` only (others never see the field) |
| Track stock | `Switch` (default on for new products) | description "Take it out of stock when it's used on a ticket, and warn when it runs low." |
| Opening stock | `NumberInput` (0–99,999) | create + tracked only; description "How many you have now. Saved as opening stock at the cost above." |
| Reorder at | `NumberInput` (0–99,999, optional, `hasClear`) | label "Reorder point"; description "Low stock when on hand is at or below this. Leave empty to never mark it low." |
| Reorder quantity | `NumberInput` (1–99,999, optional) | description "How many to order when it's low." |
| Preferred supplier | `Selector hasSearch` (active suppliers) + last option "New supplier…" (opens §12.3 on top) | `purchasing.manage`; others see the name read-only |
| Supplier SKU | `TextInput` (≤ 40) | |
| Fits these models | repeater (0–20): `Selector` Type · `Selector hasSearch` Brand · `Typeahead` Model (Sprint 3 suggestions) · remove `IconButton` "Remove {model}" | "Add model" ghost button, disabled at 20 ("Up to 20 models"). Empty description "Leave empty if it fits any device." Duplicates (same `modelKey`) are merged on save with an info status |
| Notes | `TextArea` (≤ 500, counter) | "Only staff see this." |

### 5.3 States
- **Saving:** primary `isLoading`; the fields stay editable but the drawer can't be dismissed.
- **Stale (`STALE_RECORD`):** error `Banner` at the top "Someone else changed this product. Reload to see their changes; your edits are kept below." + "Reload" (Sprint 2 rule).
- **Validation:** inline per field from the contracts' product input schema. The first error gets focus.
- **Success:** toast "Product added · P-00042" (create; action "Print labels") / "Product saved". When tracking turned on: "Stock tracking turned on for iPhone 13 screen".
- **Discard guard:** `Esc` or Cancel with changes → `AlertDialog` "Discard changes?".
- **1024:** the drawer is 560 over the list (464 of the page still shows); the fields are one column.

### 5.4 Categories dialog (`Dialog width 520`, "Categories")
`List hasDividers` of categories: name + "14 products", row `MoreMenu`: Rename (inline `TextInput`, Enter saves, Esc cancels), Delete → `AlertDialog` "Delete “Screens”?" / "14 products move to No category." (no count = plain "Delete"). An add row at the bottom with `TextInput` "New category" + "Add" (max 200: "Up to 200 categories"). Empty: "No categories yet. Add one here or while editing a product."

---

## 6. Adjust stock, Set count and Receive stock

All three are `Dialog purpose form width 480` with one Idempotency-Key per open (§0.2). Each header has a product line: name + "On hand 3" + badge. Opened from the product page, a list row menu, or (product not fixed) Inventory → Movements → "Adjust stock…", which shows a `ProductPicker` first; a scan there selects the product (BC2.4).

### 6.1 Adjust stock (AD1)
| Region | Astryx | Content |
|---|---|---|
| Mode | `SegmentedControl` label "What do you want to do?" | **Add** · **Remove** · **Set count** (default Remove: breakage is the common case) |
| Quantity | `NumberInput isIntegerOnly hasAutoFocus` | label by mode: "Quantity to add" (1–99,999) / "Quantity to remove" (1–onHand) / "Counted quantity" (0–99,999) |
| Reason | `Selector` (required for Add/Remove; hidden for Set count) | Remove: Damaged, Lost or stolen, Returned to supplier, Used in shop, Correction, Other. Add: Found, Correction, Other (from `ADJUSTMENT_REASON_LABELS`) |
| Note | `TextArea` (3–200) | required for Other and Correction ("Add a short note"), otherwise `isOptional` |
| Preview | `Text` | "On hand after: 1" (preview arithmetic, §0.2). Set count: "Change: −2 (from 3 to 1)". Zero change: info `Banner isCompact` "Stock already matches. Nothing will be saved." and the primary is disabled |
| Actions | | Cancel · primary "Remove 2" / "Add 2" / "Set to 1" |

- Remove more than on hand: inline error before submit "Only 2 in stock" (also the copy for `409 ADJUSTMENT_BELOW_ZERO`, which shows if stock moved meanwhile; the header refreshes). Remove on a negative or zero product: Remove is disabled with `disabledMessage` "Nothing in stock to remove".
- Success toast "Stock adjusted: iPhone 13 screen −2 (Damaged). On hand 1." The product queries refetch.

### 6.2 Receive stock (AD2)
Title "Receive stock". Fields: **Quantity** (1–99,999, autofocus) · **Unit cost** `InputGroup` excl. tax, optional, description "Leave empty to keep the average cost ($40.00)." / "Unknown average: leave empty to keep it unknown." · **Supplier** `Selector hasSearch` optional (lite list; preselects the preferred supplier) · **Note** `TextInput` optional (≤ 200).
- Untracked product: info `Banner isCompact` "Stock tracking turns on for this part."
- Primary "Receive 5". On success the dialog swaps to a done state (focus moves to its heading): success `Icon` + "Received 5 · On hand now 8" + "Average cost $41.20" (`view_cost`) · primary **"Print 5 labels"** (opens §11 with quantity 5) · secondary "Done".

### 6.3 Accessibility
The mode change moves no focus. The quantity label changes with the mode and is announced. Errors are tied to their fields. The done state is announced (`aria-live polite`). `mod+↵` submits, `Esc` closes and asks first if anything was typed.

---

## 7. Movements

### 7.1 Inventory → Movements (`/inventory/movements`, SL1.5)
`table-filter`: filter row with `Typeahead` **Product** (`ProductPicker`), `MultiSelector` **Kind** (`STOCK_MOVEMENT_KIND_LABELS`: Received on PO, Received (no PO), Used on ticket, Returned from ticket, Adjustment, Count, Opening stock), `Selector` **By** (staff), the Sprint 2 `DateRangeFilter`, then secondary **Export CSV** (`DownloadAnchor`, `GET /api/stock-movements/export.csv` with the same filters; file `stock-movements-{shop}-{yyyy-mm-dd}.csv`; cost columns only for `view_cost`, done by the server). `inventory.adjust` also gets a secondary "Adjust stock…" (§6, product picked in the dialog).

### 7.2 `MovementTable` columns
| Column | Width | Cell |
|---|---|---|
| When | `pixel(140)` | `Timestamp` "23/12 10:42" (tooltip: full date) |
| Product | `proportional(200)` | link (shop ledger only) |
| What | `proportional(180)` | kind label; supporting = reason label + note ("Damaged · dropped during fitting"); "Opening stock"; "Ticket reopened" |
| Qty | `pixel(72)`, end | "+5" / "−1" (sign + `Text` weight; never colour alone) |
| On hand after | `pixel(96)`, end | number |
| Reference | `pixel(140)` | `Link` "T-1042" / "PO-0007 · receipt 2" / "Count #3" / "Import 23/12" |
| By | `pixel(96)` | first name, or "System" |
| Unit cost / Value | `pixel(96)` each, end | `view_cost` only |

States: loading skeleton; empty (product tab) "No stock changes yet" / "Receiving, counting and using this part on tickets show here."; empty (ledger, filters) "No movements match these filters" + Clear; error `LoadError`. **1024:** By moves into What's supporting text; Unit cost hides (Value stays).

---

## 8. Stock take (AD3)

### 8.1 Stock take list (`/inventory/stock-take`)
- **Open count card** (when one is OPEN): `Card padding 5` with `Heading` h2 "December shelf count" + info badge "In progress", "Started by Sara on 21/12 · 120 of 340 counted" + `ProgressBar` (label "Counted", `value 120 max 340`) · primary **Continue counting**.
- Header primary **New count**. While a count is open it's disabled with `disabledMessage` "Finish or cancel the open count first".
- `Table` of past counts: Name (or "Count #3"), Scope ("All tracked" / "Screens" / "Low and negative" / "6 selected"), Status (Posted success / Cancelled neutral), Lines, Variance ("−14 units"), Value (`view_cost`), Posted ("Sara, 22/12").
- Empty: `EmptyState` "No stock takes yet" / "Count your shelves to make RepairOS match them. Uncounted products are left as they are." + "New count".

### 8.2 New count (`Dialog width 520`, "New stock take")
`TextInput` **Name** optional (≤ 60, placeholder "e.g. December shelf count") · `RadioList` **What to count**: "All tracked products (340)", "One category" (reveals `Selector` Category with counts), "Low and negative only (8)", "Selected products ({n})". The last option is enabled only when opened from the list's **Count selected**; otherwise it's disabled with description "Select products in the product list, then choose Count selected." · primary **Start counting** → navigates to the count sheet. `409 STOCK_COUNT_OPEN` → error `Banner` "A count is already open" + `Link` "Continue it". Over 5,000 lines: "Too many products for one count (5,000 max). Count one category at a time."

### 8.3 Count sheet (`/inventory/stock-take/[id]?step=count`)
| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between wrap` | `Heading` h1 name + "In progress" badge; supporting "120 of 340 counted · saved as you go"; `ProgressBar` (compact) · actions: primary **Review and post** (→ `?step=review`), `MoreMenu`: Cancel count… |
| Steps | `TabList` (links) | **Count** · **Review** |
| Toolbar | `Toolbar label "Count tools"` | start: **`ScanBox`** label "Scan or search" (autofocus, `startIcon ViewfinderCircleIcon`, width 360; see §10.3) · end: `SegmentedControl size sm` **All / Not counted / Counted** · `Selector` Sort: Category, then name / Name · `Switch` **"Show expected"** (off by default; description in tooltip "Hidden so the count isn't influenced") |
| Table | `Table density compact idKey productId` grouped by category when sorted by category (`TableGroupedRowsTable` block) | Product (name `Text medium` + supporting "SKU P-00042 · 0194252707234"), Category (hidden when grouped), **Expected** (only with Show expected), **Counted** `NumberInput size sm width 104 min 0 max 99999 isIntegerOnly` labelled "Counted for {name}" (hidden label) with a save-state slot: `Spinner size sm` "Saving", check `Icon` + `Tooltip` "Saved 10:42 by Sara", error `Icon` + "Not saved · Retry" |
| Footer | `Pagination` (100 per page) | |

- **Saving:** a commit (blur, Enter, or a scan +1) sends `PUT …/lines/:productId`. Enter moves focus to the next row's Counted input (spreadsheet feel). Last write per line wins; when someone else saved a line, the row refreshes on window focus and every 30 s (`countedByUserId` shows in the tooltip).
- **Scan:** +1 to that product's Counted (empty counts as 0). The row scrolls into view and stays `isSelected` until the next scan. Announced "iPhone 13 screen: 4 counted". A product outside the scope is added: toast "Added iPhone 14 screen to this count". Unknown code: toast "No product with barcode {code}" (+ "Create product" for manage, which opens the Drawer on top and adds the product to the count after saving).
- **Posted or cancelled by someone else** (`STOCK_COUNT_NOT_OPEN`): warning `Banner` "This count was posted by Sara at 11:05. Your last entry wasn't saved." The page turns read-only (contract ask: the name in the error details).
- **Cancel count** → `AlertDialog` "Cancel this count?" / "Nothing changes in stock. 120 counted lines are discarded." → destructive "Cancel count".
- **1024:** Category column hidden (always grouped); the toolbar wraps to two lines (scan box first). Row height suits touch: `NumberInput size md` when `(pointer: coarse)`.

### 8.4 Review (`?step=review`)
| Region | Content |
|---|---|
| Summary | `MetadataList horizontal`: Counted 320 · Not counted 20 · Variance −14 units · Value of variance −$420.00 (`view_cost`) |
| Filter | `SegmentedControl` **Differences** (default) / Not counted / All |
| Table | Product · Expected (`expectedAtCount`) · Counted · **Difference** ("+2", "−1"; 0 shows neutral badge "Matched") · Value (`view_cost`) · flag: warning `Badge` "Stock changed by −1 since this was counted" (on-hand moved after the line was saved; the post applies the difference, so ticket use during the count is kept, C24). Row link "Recount" goes back to the Count step focused on that row |
| Footer | `CheckboxInput` **"Set products that weren't counted to 0"** (unticked) with description "20 products weren't counted. Leave this unticked to keep their stock as it is." · primary **Post count** |

**Post** → `AlertDialog` "Post this count?" / "Stock changes for 18 products (−14 units). This can't be undone; fix mistakes later with an adjustment." (+ "20 uncounted products will be set to 0." when ticked) → "Post count". After posting, the page is read-only with success `Banner` "Count posted by you on 23/12 at 11:05 · 18 products changed" and the Review table showing what was written.

---

## 9. Parts on tickets (Quote panel and check-in, §3 of the story)

Builds on Sprint 3 §3. All stock effects come from the API's line responses (`stock`, `warnings[]`).

### 9.1 Picker (`ServicePicker` → parts in results)
- Part results gain stock in the description, before the price: "**3 in stock** · SKU P-00042 · £89.99 · Part" / "**Out of stock**" / "**−1 in stock**" / "Not tracked". Out and negative descriptions also carry the `StockBadge` icon as `TypeaheadItem` end content (icon + hidden text) so it's not just words in a long line.
- Ordering follows the API (in-stock first within equal ranks, parts before accessories, TP1.1).
- **A scan into the picker** (a burst ending in Enter/Tab while the picker has focus) runs `GET /api/products/lookup?code=` instead of a text search. It adds the product, or bumps the quantity of an existing non-included line by 1 (BC2.3). Toast "Added iPhone 13 screen (scanned)" / "iPhone 13 screen: quantity 2". Unknown code: "No product with barcode {code}" (+ "Create product" for manage).
- With `preventNegativeStock` on, out-of-stock items stay listed and selectable. The API refuses them (§9.3), because the UI can't know stock at commit time.

### 9.2 Part lines (lines table additions)
| Where | Change |
|---|---|
| Item cell | after the description, for tracked lines: supporting "From stock" (`CONSUMED`) / "Returned to stock" (`RETURNED`, on cancelled tickets). While the product is negative: warning `Badge` "Not in stock" (`productOnHand < 0`) with `Tooltip` "Used before it was received. Receive stock or adjust it." Untracked product lines show nothing new |
| Unit cell (`view_cost`) | supporting "Cost $42.00" or "Cost unknown" (no new column: the 1024 width budget is used up, Sprint 3 §3.4) |
| Row menu | adds "Open product" (all) |
| Totals block (`view_cost`) | under Total, `Text supporting`: "Parts cost $84.00 · Margin $45.00 (35%)". When some lines have no cost, add "· 1 part has no cost" (TP4.1). From the API (contract ask: `quote.margin`) |

### 9.3 Adding: warnings and refusals
- **Goes negative, `preventNegativeStock` off** (`warnings[]` STOCK_NEGATIVE): warning toast "iPhone 13 screen: stock is now −1. Order more?" with action **"Open product"** (all roles; the product page offers Create PO to O/M). The line is added normally.
- **`409 INSUFFICIENT_STOCK`** (setting on): error toast with contract copy "Only 0 in stock. Receive stock first or ask a manager to adjust it.". Nothing is added and the picker keeps the query. For a service with short included parts: error `Banner` above the add bar (stays until the next add) "Screen replacement wasn't added: not enough stock" + `List` "iPhone 13 screen: 0 in stock, needs 1". O/M also get the action "Receive stock".
- **Timeline:** `item_added` renders "Sam added iPhone 13 screen · −1 from stock" (and "· not returned" / "· returned to stock" for removals).

### 9.4 Quantity change (TP2)
- **Increase** on a tracked line commits as before (now **not optimistic**: the Qty input shows `isLoading` until the API answers, because the stock result decides). The same warnings and refusals as §9.3 apply. A refusal puts the old quantity back.
- **Decrease** on a `CONSUMED` line (new quantity < `stockedQuantity`): on commit, a `Dialog width 440` opens, titled "Return 1 to stock?". `ReturnToStockChoice` = `RadioList` with **"Yes, put 1 back in stock"** (default, focused) and **"No, it was used or damaged"** (description "It stays out of stock and the timeline notes it."). Buttons: Cancel (puts the old quantity back) and primary "Save". Enter confirms the default, so the common path is one extra key.

### 9.5 Remove (TP2.2–2.3)
- **Remove a consumed part line:** `Dialog width 440` "Remove iPhone 13 screen?" with the same `ReturnToStockChoice` ("Yes, put 1 back in stock" default) → destructive "Remove". Untracked and custom lines keep the Sprint 3 immediate remove + toast.
- **Remove a service with included parts:** the Sprint 3 dialog gains, under "Also remove the 2 parts added with it", one `CheckboxInput` per **consumed** part: "Return to stock: iPhone 13 screen × 1" (checked). The checkboxes are disabled when "Also remove…" is unticked.

### 9.6 Cancel dialog (TP3.1)
The Sprint 2/3 `CancelDialog` gains a section after Reason/Note, **only when the ticket has consumed part lines**:
- `Heading` h3 "Parts from stock" + `CheckboxList` label "Return to stock" `isLabelHidden` `density compact hasDividers`: one item per consumed line, "iPhone 13 screen × 1" with description "Untick if it was fitted or damaged" (all checked by default).
- It sits **above** the existing "Device and accessories returned to the customer" checkbox. That checkbox is about the customer's device, so the parts list is headed "Parts from stock" to keep the two from being confused (§21 G12).
- Supporting under the list: "Ticked parts go back on the shelf when you cancel."

**Reopen** (TP3.3): the Reopen dialog adds, when lines were returned, `Text` "2 parts go back out of stock: iPhone 13 screen × 1, Battery × 1." It's never blocked. If that makes stock negative, the warning toast from §9.3 follows.

### 9.7 Check-in Quote section
Picker descriptions show stock as in §9.1. Check-in lines are created with the ticket, so stock moves then. Warnings from the create response show as the same toasts after "Ticket T-1042 created". A refusal (`INSUFFICIENT_STOCK`) fails the create: error `Banner` in the Quote section "iPhone 13 screen is out of stock. Remove it or ask a manager." with the line marked by an error `Icon`. The 60-second path doesn't change (no new fields, no new keys).

### 9.8 States and accessibility
- Locked/closed tickets: no change from Sprint 3. The read-only lines show "From stock" / "Returned to stock".
- Live regions: the stock warnings are toasts (Astryx live region). The "Not in stock" badge is text.
- `ReturnToStockChoice` dialogs put focus on the default radio. Esc = Cancel = no change.

---

## 10. Barcode scanning (BC2)

### 10.1 Resolution table
| Context | A scan does | Copy |
|---|---|---|
| Anywhere (no field focused, no dialog) | `GET /api/search?q=` → ticket exact match → **product lookup** (`/api/products/lookup?code=`) → command palette with the value (C25) | "Opened T-1042 (scanned)" / "Opened iPhone 13 screen (scanned)" → product page; archived match: "iPhone 13 screen is archived" + Restore (manage) + Open; nothing: "Nothing found for {code}" + "Create product" (manage) and the palette opens |
| Global search box / list search boxes | Sprint 2 exact-match jump; the Products group lists the exact barcode/SKU hit first (§18) | |
| Ticket part picker | add, or +1 on an existing line (§9.1) | |
| Product form → Barcode field | fills the field; Enter/Tab don't submit or move on (§10.4) | |
| Adjust / Receive dialogs (product not fixed) | selects the product in the dialog's picker | |
| Labels dialog | adds the product (or +1 copy) | "Added iPhone 13 screen" |
| PO edit page | adds a line (or +1 ordered) | |
| Receive page | +1 "Receive now" on that line; not on the PO → manage: `AlertDialog` "iPhone 14 screen isn't on PO-0007. Add it?" (Add line); FD: error toast "iPhone 14 screen isn't on PO-0007. Ask a manager to add it." | |
| Count sheet | +1 Counted; adds out-of-scope products | §8.3 |
| Inventory → Products search | exact lookup on a scan burst: one match → opens the product page (toast "Opened … (scanned)"); else the search shows results | |

### 10.2 Scan anywhere changes
`useBarcodeScanner` in `AppFrame` (Sprint 3 §8) is enabled with `tickets.view` **or** `inventory.view` (today every role has both). The `onScan` resolver becomes ticket → product → palette. The ticket step is skipped when the user lacks `tickets.view`, and the product step when they lack `inventory.view`. An all-digit EAN counts as a ticket only if such a ticket exists (the API does this, C25). Tab ends a scan as well as Enter (BC2 edge case: the detector gains `Tab` as a terminator).

### 10.3 `ScanBox` + `useScanCapture` (count sheet, receive page) (D6)
On these pages the scanner is the main input, so:
- The page mounts `useScanCapture` and **suspends** scan-anywhere routing (scanning never navigates away from a half-done count or receipt).
- A burst (≥ 4 chars, ≤ 60 ms per key, ending in Enter/Tab) is captured **even when focus is in a quantity `NumberInput`**. The detector holds the keys as in Sprint 3, and if they turn out to be a burst they never reach the input. A slow typist's digits reach the input as normal.
- The `ScanBox` (`TextInput type search`, label "Scan or search") is also a typed search: typing filters the table, and Enter on an exact barcode/SKU acts like a scan. Focus returns to the scan box after a scan only if it had focus before.
- Every scan is announced in a `VisuallyHidden` live region and shown in a small "Last scan" line next to the box ("iPhone 13 screen +1 · 10:42:07"), so a missed beep is visible.

### 10.4 Barcode field
`onKeyDown` on the Barcode `TextInput`: Enter and Tab that end a burst are `preventDefault`ed (the field keeps focus and selects its text, so a second scan replaces it). A plain typed Enter also doesn't submit this field (it's never the last field). `normaliseBarcode` (contracts) runs on blur and shows the cleaned value. When it stripped an AIM prefix, the field shows info status "Removed the scanner prefix ]C1".

---

## 11. Product labels (LB1)

### 11.1 Print labels dialog (`LabelPrintDialog`, `Dialog purpose form width 600`, "Print labels")
| Region | Astryx | Content |
|---|---|---|
| Add | `ProductPicker` "Add a product" (scan works) | only when opened from the list or "Print labels for all low stock" |
| Rows | `Table density compact` | Product (name `maxLines 2` + supporting "Prints barcode 0194252707234" / "Prints SKU P-00042 (no barcode)") · **Copies** `NumberInput size sm min 1 max 100` labelled "Copies of {name}" (default 1; from a receipt, the quantity received, capped at 100) · remove `IconButton` |
| Size | `SegmentedControl` label "Label size" | 57 × 32 mm / 2 × 1 in (default from Settings → Receipts & printing; changing it here is for this print only, description "Changes this print only") |
| Show price | `Switch` "Show price" | default **on when every product in the list is an accessory**, otherwise off (§21 G5). Description: the mode suffix the label will print ("Prices print as £12.99 incl. VAT"). **UK shop in exclusive mode:** warning `Banner isCompact` "Labels will say 'excl. VAT'. Shelf prices for consumers in the UK must include VAT." (§12 of the story) |
| Warnings | `Banner warning` | **Barcode too long** (from `@repairos/print`'s measure helper, contract ask): "2 barcodes are too long for 2 × 1 in labels: iPhone 13 screen (OLED) … Try 57 × 32 mm, or remove the barcode so the SKU prints." — they print with "Barcode too long for this label size" if you continue |
| Footer | `HStack between` | `Text` "12 labels" (Σ copies; error status over 500: "Up to 500 labels per print. Remove some.") · Cancel · primary **"Print 12 labels"** |

**Print** saves the job (ids + copies + size + showPrice) to `sessionStorage` under a random key and opens `/print/products/labels?job={key}` in a new tab (prices and names never go in the URL, LB1.4). The route works like Sprint 3 §7.2: toolbar (hidden in print) "Labels · 12" + size `SegmentedControl` + "Print again" + "Close", an `iframe` with `renderProductLabels()` HTML, and `print()` once on load. A missing or expired job key: `EmptyState` "This print job isn't available" / "Open Print labels again from the product." No print log (C27).

States: loading (`Spinner` "Preparing labels…"); product archived meanwhile (still prints); 0 rows (primary disabled, "Add a product to print"). **1024:** the dialog is 600; the table has 3 columns. Keyboard: focus starts on the first Copies input; `mod+↵` prints.

---

## 12. Suppliers (SU1, `purchasing.manage`)

### 12.1 List (`/inventory/suppliers`, `table-page`)
Toolbar: search "Search suppliers", `Switch` "Show archived", primary **New supplier**. Table: **Name** (link; "Archived" badge), **Contact**, **Phone** (`PhoneText`, `tel:` link), **Email** (`mailto:` link), **Open POs** (count link → PO list filtered), **Products** ("12 prefer this supplier", link → product list `?supplier=`), menu: Edit…, New purchase order, Archive / Restore.
- Empty: `EmptyState` "Add the suppliers you buy from" / "Suppliers make reordering one click: low-stock products are grouped by their preferred supplier." + "New supplier".
- **1024:** Email hides (shown on the supplier page).

### 12.2 Supplier page (`/inventory/suppliers/[id]`, `detail-page`)
Header: name + Archived badge; actions primary **New purchase order**, secondary **Edit** (`E`), `MoreMenu`: Archive / Restore. `Card` "Details": `MetadataList` contact, phone, email, website (external `Link`), address, our account number, lead time ("Usually 3 days"), notes. Tabs: **Open orders** · **Past orders** (PO table as §13.1 without the supplier column) · **Products** (name, on hand + badge, reorder at, supplier SKU).

### 12.3 Supplier form (`Dialog purpose form width 560`, "New supplier" / "Edit {name}")
`FormLayout`: Name (1–80, required; `SUPPLIER_DUPLICATE` "You already have a supplier called Mobile Sentrix"), Contact name, Email (`type email`), Phone (`TextInput type tel`, parsed with the shop's country as the default region, international allowed; error "Enter a phone number like +44 20 7946 0958"), Website, Address `TextArea` (≤ 300), Our account number (≤ 40, description "Printed on purchase orders"), Lead time `NumberInput` days (0–180, description "For your reference"), Notes (≤ 500). Primary "Save supplier". Toast "Supplier added" / "Supplier saved".

**Archive** → `AlertDialog` "Archive Mobile Sentrix?" / "It's hidden from pickers. Its 2 open purchase orders continue." (the second sentence only when it has open POs).

---

## 13. Purchase orders (PO1–PO5, R1)

Two audiences: **managers** (`purchasing.manage`, which in the fixed matrix always comes with `view_cost`) and **receivers** (`purchasing.receive` only = front desk). Every rule below says which one. Cost columns follow §0.2 (field present + `view_cost`).

### 13.1 List (`/inventory/purchase-orders`, `table-filter`)
| Region | Manager | Receiver (FD) |
|---|---|---|
| Actions | secondary **From low stock** (§14), primary **New purchase order** | none |
| Filters | `Selector` Status: **Open** (default = Draft, Ordered, Partly received) / Draft / Ordered / Partly received / Received / Cancelled / All · `Selector hasSearch` Supplier · `DateRangeFilter` (ordered date) · search "PO number or product" | Status: **To receive** (default = Ordered, Partly received) / Received / All (never Draft or Cancelled: the API returns non-DRAFT only) · Supplier · search |
| Columns | **PO** (link "PO-0007"), Supplier, Status (`PoStatusBadge`), Ordered (date or "—"), Expected (date; past and not fully received → warning `ClockIcon` + "Overdue"), Lines, Received ("8 of 14"), **Total** (end, cost) | same without Total; the row action is **Receive** (secondary button in the row) |
| Empty | "No open purchase orders" / "Create one, or let RepairOS suggest orders from low stock." + both buttons | "Nothing to receive" / "Deliveries your manager has ordered show here." |

States: loading, error, no results ("No purchase orders match these filters" + Clear). **1024:** Lines hides; Received shows as "8/14".

### 13.2 New and edit (`/inventory/purchase-orders/new`, `…/[id]/edit`, manager)
`form-two-column` structure without the rail, in a `VStack gap 5`:
| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between` | `Heading` h1 "New purchase order" / "Edit PO-0007" + status badge |
| Supplier | `Selector hasSearch` (active suppliers) + "New supplier…" | required. Read-only text once ORDERED ("Supplier is fixed once ordered"). Changing it on a draft re-defaults the unit costs of lines whose cost wasn't edited (toast "Unit costs updated for Mobile Sentrix") |
| Dates | `DateInput` "Expected delivery" optional (description "Usually 3 days" from the supplier's lead time) | |
| Add bar | `ProductPicker` "Add a product" (scan works, description shows on hand + reorder at + preferred supplier), `ShortcutHint` `I` | a product already on the PO bumps its quantity (`PO_LINE_DUPLICATE` never reaches the user) |
| Lines | `Table density compact aria-label "Order lines"` | **Product** (name + "Our SKU P-00042"; supporting stock "3 in stock · reorder at 5") · **Supplier SKU** `TextInput size sm` (default from the product) · **Qty** `NumberInput size sm min max(1, received) max 99999` · **Unit cost** `InputGroup size sm` excl. tax (default per PO1.2; supporting "Last paid $41.00") · **Line total** (preview, §0.2) · remove `IconButton` (disabled for lines with received units: `disabledMessage` "Already partly received") |
| Totals | `HStack hAlign end` | "Total $1,240.00" + `Text supporting` "Prices exclude tax. No shipping or discounts." |
| Notes | `TextArea` "Note to supplier" (≤ 1,000, description "Printed on the order") · `TextArea` "Internal note" (≤ 1,000, "Only staff see this") | |
| Sticky footer | `Layout` footer `HStack end` | DRAFT/new: secondary **Save draft** · primary **Save and mark as ordered**. ORDERED/PARTLY: primary **Save changes**. Cancel (back; asks before discarding) |

- **New:** the PO (and its number) is created on the first **Save draft** with ≥ 1 line, not when the supplier is picked, so leaving the page never uses up a PO number (D7). Toast "PO-0013 saved as a draft".
- Received lines on ORDERED/PARTLY: Qty min = received ("4 received; can't go lower"), cost supporting "4 received at $40.00 · the new cost applies to the rest".
- Errors: `PO_LINE_LIMIT` "Up to 200 lines per order", `SUPPLIER_ARCHIVED`, `PRODUCT_ARCHIVED` (line marked), `PO_STATE_INVALID` (reload), `STALE_RECORD` (Sprint 2 rule).
- **1024:** the Supplier SKU column hides; its value shows as supporting text under Product and is edited from a row `MoreMenu` "Edit supplier SKU…" (small `Dialog`). Columns: Product, Qty, Unit cost, Line total, menu ≈ 760 px.

### 13.3 Purchase order page (`/inventory/purchase-orders/[id]`, `detail-page`)
| Region | Manager | Receiver |
|---|---|---|
| Header | h1 "PO-0007" + `PoStatusBadge`; supporting supplier (link) · actions by status: DRAFT → primary **Mark as ordered**, secondary **Edit**, **Receive now** (description: "Marks it ordered and receives"); ORDERED/PARTLY → primary **Receive delivery** (`R`), secondary **Edit**; any → secondary **Print** (`PrinterIcon`); `MoreMenu`: Close without the rest… (PARTLY), Cancel order… (DRAFT/ORDERED with nothing received) | h1 + badge; supplier **name** only (no link) · primary **Receive delivery** (ORDERED/PARTLY) |
| Summary | `MetadataList horizontal`: Ordered 12/12/2026 · Expected 16/12 (Overdue) · Our account no. · Created by Sara · **Total $1,240.00** | same without Total and account number |
| Lines | `Table compact`: Product (link + supplier SKU) · Ordered · Received · **Still to come** · Unit cost · Line total; over-received rows get warning badge "+2 over" | Product · Ordered · Received · Still to come |
| Receipts | `section` h2 "Deliveries": `List hasDividers` "Delivery 2 · 14/12 10:42 · Sara · 6 items" + ghost **Print labels** (opens §11 with that receipt's quantities) + `Collapsible` with its lines (unit cost for manager) | same; Print labels allowed (`inventory.view`) |
| Notes | note to supplier, internal note | note to supplier only (contract ask: internal note visible to receivers? see §21 G8) |

- **Mark as ordered** → `AlertDialog` "Mark PO-0007 as ordered?" / "You can still add lines and change quantities. The supplier can't be changed." (`PO_EMPTY` → "Add at least one line first").
- **Close without the rest** → `AlertDialog` "Close PO-0007 without the rest?" + `List` "iPhone 13 screen: 2 not delivered · Battery: 1 not delivered" + "They stop counting as on order. You can't receive more on this order." → "Close order".
- **Cancel order** → `Dialog width 440` "Cancel PO-0007?" + optional `TextInput` "Reason" → destructive "Cancel order". POs are never deleted (C28), so there's no Delete.
- **1024:** one column; the action row wraps.

### 13.4 Receive delivery (`/inventory/purchase-orders/[id]/receive`)
| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between` | h1 "Receive PO-0007" + supporting "Mobile Sentrix · ordered 12/12" · ghost "Back to PO-0007" |
| Toolbar | `Toolbar` | start: `ScanBox` "Scan or search" (§10.3) · end: secondary **Receive all** (sets every line to its remaining) · ghost **Clear** (all to 0) |
| Lines | `Table density compact aria-label "Lines to receive"` | **Product** (name + supplier SKU + barcode) · **Ordered** · **Received so far** · **Receive now** `NumberInput size sm min 0 max 99999` labelled "Receive now for {name}" (default = remaining) · **Unit cost** `InputGroup size sm` (manager with `view_cost` only; default = line cost; edited cells show supporting "PO cost $40.00") · status: warning badge "+2 over" when over |
| Note | `TextInput` "Delivery note" optional (≤ 200, placeholder "e.g. invoice number") | |
| Footer (sticky) | `HStack between` | `Text` "Receiving 14 items on 3 lines" · primary **Confirm receipt** (disabled at 0: "Enter at least one quantity") |

- **Over-receipt:** Confirm → `AlertDialog` "Receive more than ordered?" + `List` "iPhone 13 screen: 2 more than ordered" → "Receive anyway". Allowed for receivers too (§21 G4).
- **Cost 0** (manager): info status under the cell "Free parts lower the average cost of iPhone 13 screen from $40.00 to $32.00" (preview via `weightedAverageCost`, §0.2).
- **DRAFT** (manager only, via "Receive now"): info `Banner` "This order is a draft. Receiving marks it as ordered." Receivers can't open the page for a draft (`NoAccess` copy "This order hasn't been placed yet.").
- **Stale** (`STALE_RECORD`, someone else received meanwhile): warning `Banner` "Someone else just received part of this order. Quantities still to come are updated; check your numbers." The page refetches and keeps the user's entries where they still fit; any entry over the new remaining is marked "+n over".
- **Idempotency:** one key per page visit; a repeat Confirm returns the same receipt (§0.2).
- **Done:** the page swaps to a success state: `EmptyState` success "Received 14 items" / "PO-0007 is now partly received (2 still to come)." or "PO-0007 is fully received." · primary **"Print labels for 14 received items"** (§11 with the receipt quantities) · secondary **"Back to PO-0007"**.
- Leaving with entered quantities → Sprint 1 unsaved-changes guard.
- **Receiver view:** no Unit cost column, no cost copy anywhere, and scanning a product not on the PO gives the "Ask a manager" toast (§10.1).
- **1024:** Received-so-far shows under Ordered ("Ordered 10 · received 4"). Columns: Product, Ordered, Receive now, (Unit cost), status ≈ 760 px.
- **Keyboard:** focus starts in the scan box. Tab goes to Receive all → the first Receive now input; Enter in an input moves to the next line's input; `mod+↵` confirms.

### 13.5 PO print (`/print/purchase-orders/[id]`)
Sprint 3 §7.2 preview route with `renderPurchaseOrder()` (A4/Letter from settings). Toolbar: "Purchase order PO-0007" + "Print again" + "Close". DRAFT prints a "DRAFT" watermark (the print package does it). The hint under the toolbar reads "To email it, choose “Save as PDF” in the print dialog." (C5).

---

## 14. Create purchase orders from low stock (LS4, `purchasing.manage`)

`Dialog purpose form width 840`, "Create purchase orders". Opened from the Low filter, the selection bar, the dashboard tile, or `/inventory/products?stock=low&createPos=1` (the email link).

| Region | Astryx | Content |
|---|---|---|
| Intro | `Text secondary` | "Low products, grouped by preferred supplier. Quantities are suggestions; change them before creating. Orders are created as drafts." |
| Group (one per supplier, A–Z, then "No supplier") | `Card padding 4` with `section` h3 "Mobile Sentrix · 5 products" | **Order into** `Selector size sm`: "New draft order" (default) / "Add to PO-0012 (draft, 3 lines)" when a draft exists for that supplier · `Table density compact` with `useTableSelection` (ticked by default): Product (+ `StockBadge`), On hand, On order, Reorder at, **Quantity** `NumberInput size sm min 1` (prefilled `suggestReorderQty`), Unit cost (supporting "$40.00 each") · rows with `needed ≤ 0` start unticked with info badge "Covered by open orders" · group footer "Total $640.00" |
| No supplier group | same card | header `Selector hasSearch` "Choose a supplier" (empty = the group is skipped, its rows disabled with "Choose a supplier to order these") + `CheckboxInput` "Make this the preferred supplier for these products" (`inventory.manage`; unticked) |
| Footer | `HStack between` | `Text` "2 orders · 11 products" · Cancel · primary **"Create 2 orders"** (label counts groups with ticked rows; disabled at 0) |
| Done | the body swaps to success `EmptyState` | "Created PO-0013 and PO-0014" with each as a `Link`, plus "Added 2 lines to PO-0012" · "They're drafts: check them and mark them as ordered." · primary "Close" |

States: loading (skeleton cards); nothing low ("Nothing is low right now"); error; `STALE_RECORD`/`PO_STATE_INVALID` (the draft was ordered meanwhile) → warning `Banner` "PO-0012 is no longer a draft. Choose New draft order." **1024:** the dialog is 840; Reorder at hides; the tables scroll vertically inside the dialog body. Keyboard: Tab moves through the groups in order; Space toggles a row; `mod+↵` creates.

---

## 15. Low stock: dashboard tile, digest email, My profile

### 15.1 Dashboard tile (LS2)
The Sprint 2 `Tile` (`ClickableCard`, `Dashboard.tsx`) next to Overdue / Due today: label **"Low stock"**, value **7**, hint "2 out of stock · 1 owed to tickets", `Icon` `ArrowTrendingDownIcon`, href `/inventory/products?stock=low`. With `purchasing.manage`, the `ClickableCardWithNestedButton` pattern adds a ghost small button **"Create orders"** (opens §14). Zero low: value 0, hint "Nothing is low". **Hidden** when the summary says the shop tracks no products. Loading `Skeleton`; error: the Sprint 2 tile error state with Retry. Accessible name "Low stock: 7, 2 out of stock".

### 15.2 Low-stock digest email (LS3, `lowStockDigestEmail` in `@repairos/email`)
This is HTML email, not Astryx. It uses the existing `layout()` in `packages/email/src/templates.ts`, extended with **two buttons and table rows** (contract ask for the integrations engineer). Everything is escaped (`escapeHtml`), with no costs and no customer data.
- **Subject:** "{Shop}: 7 products low on stock" (`subjectSafe`). **Preheader:** "2 used on tickets but not in stock · 5 low".
- **Body:**
  1. "Good morning," / "Here's what needs ordering at **{Shop}** today ({date in shop locale})."
  2. **Used on tickets but not in stock** (only if any): `<table role="presentation">` rows: **Name** (bold) + SKU in grey · On hand ("−1") · Reorder at · On order · Supplier. Up to 50, then "and 12 more".
  3. **Low stock**: same columns.
  4. Buttons: primary **"Open low stock"** → `{APP_URL}/inventory/products?stock=low`; second (outlined, same brand colour) **"Create purchase orders"** → `…?stock=low&createPos=1`. Plain links, no tokens.
- **Footer:** "You get this because you're an owner or manager at {Shop}. Turn it off in My profile → Email: {APP_URL}/profile#email" · "Sent by RepairOS".
- **Text part:** the same content as aligned plain text ("- iPhone 13 screen (P-00042): on hand -1, reorder at 3, on order 0, Mobile Sentrix").
- Width 560 like the other emails; the table columns collapse to "On hand −1 · reorder at 3 · on order 0" on one second line under the name (no media queries needed).

### 15.3 My profile → Email (`/profile`, new)
`settings` single-column 640: `Heading` h1 "My profile" + `Card` `section id="email"` h2 "Email": per membership where the user is O/M, a `Switch` "Daily low-stock email · {Shop}" with description "A morning list of products at or below their reorder point. Sent only when something changed, or once a week." The switch saves immediately (optimistic, toast "Saved"). No O/M membership: "You don't get any optional emails." Shop-wide off (Settings → Inventory): the switch is disabled with `disabledMessage` "Turned off for the whole shop in Settings → Inventory". (The page has nothing else this sprint; name and password stay where Sprint 1 put them.)

---

## 16. Product CSV import and export (IM1, IM2, `inventory.manage`)

### 16.1 Wizard (generalised `ImportWizard kind="products"`, template `form-wizard-dialog`)
`Dialog purpose form width 840` (`purpose required` while committing), `Stepper density compact`: **Upload → Match columns → Check → Done**. The price list keeps **Upload → Check → Done** (`kind="services"` skips Match). This is one step over the template's 3-step budget. Done is a terminal state and Match scrolls inside the dialog body, so the dialog still fits 1024×768 (§20 D10).

1. **Upload:** as Sprint 3 §2.4 with product copy. `FileInput mode dropzone accept ".csv,text/csv"` "CSV file", description "UTF-8, comma or semicolon separated, up to 5,000 rows. The first row must contain column names." · `Link` "Download the template (with examples)" (`/api/products/import-template.csv`) · supporting "Exported from RepairDesk, RepairShopr or Square? Upload it as it is; we'll match the columns." On choose → `POST /api/products/import/preview` (no mapping) → the auto-mapping comes back → Match.
2. **Match columns:**
   - Intro `Text` "We matched 9 of 11 columns. Check them, then continue."
   - `Table density compact aria-label "Column matching"` with columns:
     - **Column in your file**: header in `Text medium`, plus the 3 sample values as supporting text joined by " · ", truncated.
     - **RepairOS field**: `Selector size sm` with options Ignore + `PRODUCT_CSV_COLUMNS` labels (Name, SKU, Kind, Category, Barcode, Price, Cost, Tax class, Track stock, Reorder point, Reorder quantity, Supplier, Supplier SKU, Compatible models, Opening stock, Active). An option already used by another column shows description "Now matched to “Item code”", and choosing it moves the match: the other column becomes Ignore and a toast says so.
     - **Status**: `Badge` "Auto-matched" (info), "Matched" (success), "Ignored" (neutral), or "Export only – ignored" (neutral, for `on_hand` / `on_order`).
   - Required: when Name or Price isn't matched, an error `Banner` "Match a column to Name to continue" / "…to Price…" and Continue is disabled.
   - Then `RadioList` label "When the SKU already exists": **Update the product** (default, description "Changed fields are overwritten. Opening stock is ignored for products with stock history.") / **Skip the row**.
   - Footer: ghost "Choose another file" · primary **"Check {n} rows"** → preview again with `mapping` + `existing`.
3. **Check:** Sprint 3 Check step with product outcomes. Badges: Create (success) · Update (info) · Unchanged (neutral) · **Skip** (neutral, Skip mode) · Errors (error). `SegmentedControl` Show: All / Errors only / **Warnings** (rows with warnings). Table columns: Row, Outcome, Name, SKU, Price, **Changes / Problems**: changes "price 12.99 → 13.99"; errors as a `List` ("barcode looks like a number Excel shortened – format the column as text"); **warnings** as a `List` with a warning `Icon` ("opening_stock ignored: product already has stock history – use a stock take", "cost changes average cost from 12.00 to 14.00", "New supplier: Mobile Sentrix", "New category: Screens", "price rounded to whole rupees", "barcode may have lost a leading zero"). Summary above the table: "Creates 2 suppliers and 3 categories · Adds opening stock to 112 products (1,840 items)". Footer: "Back to matching" · primary **"Import {n} valid rows"**.
4. **Committing:** primary `isLoading` "Importing…". The body shows `ProgressBar isIndeterminate` "Importing 5,000 rows. This can take up to 20 seconds." (determinate if the API reports progress, contract ask). It can't be dismissed.
5. **Done:** success `EmptyState` "Products imported" / "{c} created · {u} updated · {s} skipped · {e} with errors" + "Opening stock added to 112 products." · secondary "Download {e} rows with errors" · primary "Close" (the list refetches).

Errors as Sprint 3: `IMPORT_PREVIEW_EXPIRED` and `STALE_RECORD` ("Someone changed the catalogue while you were checking. Upload the file again.") go back to Upload with a warning `Banner`. `IMPORT_MAPPING_INVALID` stays on Match with the message. `CSV_INVALID` file errors (no header row: "The first row must contain column names"). Re-importing an export: Check shows "Nothing to change: 0 created, 0 updated" and the import button is disabled (IM2.4).

**If the Match UI is cut** (story cut order #1): `kind="products"` runs Upload → Check with the auto-mapping, and Check shows an info `Banner` "Columns we didn't recognise were ignored: colour, location. Rename them to match the template to import them."

Keyboard: as Sprint 3 (dropzone Enter/Space; `mod+↵` = primary per step; Esc asks on Match/Check "Discard this import?"). On Match, Tab goes through the Selectors in row order. Accessibility: each Selector's label is "RepairOS field for column {header}"; status badges are text.

### 16.2 Export
**Export** (`DownloadAnchor`) → `GET /api/products/export.csv`. File `products-{shop}-{yyyy-mm-dd}.csv`. Toast "Products exported (412)". Archived products are included. Cost is included only for `view_cost` (server). Errors: toast with contract copy.

---

## 17. Settings → Inventory (`/settings/inventory`)

`settings-sidebar` frame, `settings` single-column form (640), `FormLayout` sections. Read-only (`isReadOnly`) without `settings.manage`, with the Sprint 1 info `Banner` "Only owners and managers can change these settings."
| Section | Fields |
|---|---|
| **Selling** | `Switch` **"Prevent selling below zero"** (default off) with description "When on, a part can't be added to a ticket (or sold) if there isn't enough in stock. When off, it's added and you're warned." |
| **Low stock** | `Switch` **"Send a daily low-stock email"** (default on), description "Owners and managers get it at about 8:00 when something is low. Each person can turn it off in My profile." On staging (`staging` mode flag): supporting "On this test site it's sent once a day at about {03:17 UTC in shop time}." (R2) |
| **SKU numbers** | `TextInput` **"Part SKU prefix"** (0–6 chars `[A-Z0-9-]`, uppercased as you type, default `P-`) with live description "Next part: P-00042" · `TextInput` **"Accessory SKU prefix"** (default `A-`) "Next accessory: A-00007". Error "Use up to 6 letters, numbers or dashes" |

Footer "Save changes" (only enabled when changed), toast "Inventory settings saved", `STALE_RECORD` rule. States: loading skeleton, `LoadError`, `NoAccess` (no `settings.view`). **1024:** unchanged (640 column).

---

## 18. Global search: Products group (BC2.1)

`CommandSearch` (Sprint 2 §10) gains a **Products** group (`inventory.view`) after Tickets and Customers. An **exact barcode/SKU hit** is the first item of the whole palette, labelled "Exact match": name + "SKU P-00042 · 3 in stock" + `StockBadge`. Enter opens the product page. Fuzzy product results (max 5) follow Customers. Each item: name, description "SKU · on hand · price". Group footer "See all products matching “{q}”" → `/inventory/products?q=`. No product results: the group is hidden.

---

## 19. Backlog items

### 19.1 BK5: pickup-signature mode on the ticket
- `TicketDetail.signatureModes` drives the Collect dialog for **everyone with `tickets.view`**. The Sprint 3 fix-round fallback ("learnt from 400 SIGNATURE_REQUIRED") is removed.
- **Ticket detail:** when `pickup = REQUIRED` and the ticket is in a ready status, the header shows supporting text under the status, "Signature needed at pickup" with `PencilIcon`, so front desk knows before the customer arrives. OPTIONAL shows nothing.
- **Collect dialog:** REQUIRED opens with the signature section **expanded first** and an info `Banner isCompact` "Customer signature required" / "Hand the screen to the customer before marking it collected." "Mark collected" is disabled with `disabledMessage` "Get the customer's signature first" until signed (the existing `collectSignatureState`). OPTIONAL: the section is collapsed with "Add signature (optional)".
- e2e: a FD user without `settings.view` sees "Customer signature required" before pressing anything.

### 19.2 BK6: tax-mode-changed banner (`TaxModeNotice`)
Shown on **Settings → Price list** (`pricelist.manage`) and **Inventory → Products** (`inventory.manage`) while `shop.taxModeChangedAt` is set (from `/api/me`).
- Warning `Banner` (`BannerWithActionButton`):
  - Title "Prices are not recalculated".
  - Description "12 services and 40 products were entered excluding tax. Your shop now shows prices including VAT. Check the prices that need changing." (counts from the API, contract ask; a zero part is left out: "40 products were…").
  - Actions: secondary **"Prices are fine"** and `Link` "Tax settings".
- **Prices are fine** → `AlertDialog` "Hide this notice for everyone?" / "Do this once you've checked your prices. It's recorded in the audit log." → "Hide notice" → `POST /api/shop/tax-mode-notice/dismiss`, toast "Notice hidden for everyone in the shop". The `/api/me` refetch removes the banner in other tabs on focus.
- Flipping the tax mode back clears it (server). `lib/price-mode-flip.ts` and its storage keys are deleted (old keys are ignored).
- Not dismissible with an ×: dismissing is the shop-wide action.

---

## 20. Decisions and recommendations (D1–D14)

| # | Finding | Decision / recommendation |
|---|---|---|
| **D1** | The story asks for a "side sheet" product form. Sprint 3 used `Dialog` everywhere because Astryx had no side sheet. Astryx 0.7.17 has **`Drawer`** (`purpose form`, focus return, full width on phones). | Product form = `Drawer end width 560`. The list or product page stays visible for context. Supplier, PO and other short forms stay `Dialog` (Sprint 3 rule). The price-list Part editor is retired (parts moved). |
| **D2** | Receive and stock take need the full width, scanning and survival of a refresh. | They are **routes** (`…/receive`, `/stock-take/[id]`), not sheets, so they hold up to 200 / 5,000 lines and Back works. |
| **D3** | "In stock" badges on every row made the list noisy. | No badge for In stock; badges only for states that need action (§0.3). |
| **D4** | A cost column at 1024 breaks the Sprint 3 quote table budget. | Cost goes as supporting text in the Unit cell; margin goes under the totals. |
| **D5** | The return-to-stock prompt adds friction to every decrease/remove. | Default Yes with focus on it: Enter confirms (+1 key). Untracked lines skip the prompt. |
| **D6** | The Sprint 3 detector ignores keys aimed at fields, so a scan while a quantity input has focus would type a barcode into it. | `useScanCapture` on count/receive pages captures bursts in quantity inputs too, and suspends scan-anywhere navigation there. Unit-test it with the existing `BarcodeBurstDetector`. |
| **D7** | PO numbers are gapless and taken at creation; creating a draft as soon as a supplier is picked burns numbers when the user walks away. | Create on the first save with ≥ 1 line (`POST /api/purchase-orders` takes header + lines). LS4 always creates POs with lines, so no empty drafts are needed anywhere. |
| **D8** | The FD receive view must not reveal costs through totals or "last paid" hints. | The receiver variants in §13 list every removed element. The e2e test asserts no "$"/"£"/"Rs" amounts on the receive page and PO page as FD. |
| **D9** | PD3.3 warns "if labels were printed", but C27 says label prints aren't logged, so the app can't know. | Warn whenever the SKU of an existing product **without a barcode** changes (labels encode the SKU only then). |
| **D10** | `form-wizard-dialog` advises ≤ 3 steps; the product import has 4. | Accept it: Done is terminal and Match scrolls in the body. If hallway tests show Match is cramped at 1024×768, move the product import to a route `/inventory/import`. |
| **D11** | "Low stock: 7 · Out of stock: 2 (including negative)" in LS2 is ambiguous next to C22 (negative counts as low). | Tile value = Low (incl. negative). The hint shows "2 out of stock · 1 owed to tickets", where "out" = onHand = 0 only, so the hint never double-counts. Same numbers as the chips. |
| **D12** | Stock writes on ticket lines can be refused (`INSUFFICIENT_STOCK`). | Quantity changes on tracked lines are no longer optimistic (§0.2, §9.4). |
| **D13** | Scanning returned products to the shelf is a common follow-up. | Every receive flow ends with a one-click "Print n labels" (manual receive, PO receipt). |
| **D14** | The digest's two links need the right dialog to open after sign-in. | `?createPos=1` opens §14 on the Low filter. The sign-in redirect keeps the query (Sprint 1 `returnTo`). |

---

## 21. Story gaps and conflicts (backend / frontend must know)

| # | Where | Gap or conflict | Proposed resolution |
|---|---|---|---|
| G1 | §0 "Consequences" (2nd bullet) and C17 | Still say "Only O/M … receive deliveries" and "the tech lead must rule". **R1** has ruled: FD receives with `purchasing.receive`. | Analyst updates the story text; build follows R1. |
| G2 | PD3.3 vs C27 | The "labels already printed" warning needs print history, which isn't kept. | D9. |
| G3 | PD1.2 vs SU1.5 / LS1.2 | PD1.2 shows the preferred supplier column only with `purchasing.manage`; SU1.5 says `inventory.view` users see the supplier **name**, and LS1.2 low rows show it. | Show the name to everyone (via `GET /api/suppliers?names=1` and the product DTO), link only for `purchasing.manage`. Backend: the product DTO includes `preferredSupplierName` for `inventory.view`. |
| G4 | PO3.1 / R1 | "Scanning a product not on the PO offers Add line" needs `purchasing.manage`; R1 doesn't say whether a receiver may **over-receive**. | Receivers: no Add line (toast "Ask a manager"); over-receive allowed after the same confirmation. Tech lead to confirm over-receive for FD. |
| G5 | LB1.1 | "Show price default on for accessories, off for parts" is per product, but the dialog has one switch. | One switch, default on only when every product is an accessory. (Alternative: per-row switch; not recommended.) |
| G6 | LS3.6 | "My profile → Email" doesn't exist in the app (the user menu has Settings / Switch shop / Sign out). | New `/profile` page with only the Email card (§15.3) + user-menu item. API: `PATCH /api/me/memberships/:id { lowStockDigest }` (contract ask). |
| G7 | §1 Screens / API | The product page tabs **Used on tickets** and **Purchase orders** have no endpoints in the API table. | `GET /api/products/:id/tickets` (net used per ticket, from movements) and `GET /api/purchase-orders?productId=` (contract asks). PO tab hidden for T. |
| G8 | §8 / R1 | Should receivers see the PO **internal note**? Not specified. | Hide it from receivers (it may talk about prices); show the note to supplier. |
| G9 | §8 API | Receivers have no supplier read access, so the PO DTOs must embed `supplierName` (and the receipt DTO its lines + product ids + quantities for "Print labels"). | Contract ask. |
| G10 | LS2 | Ambiguous "including negative". | D11. |
| G11 | PD1.4, LS2 | The summary endpoint must return `trackedCount` (tile hidden at 0), `untrackedCount` (banner), `unknownCostCount` (footer), counts per status, value (`view_cost`). | Contract ask. |
| G12 | TP3.1 vs Sprint 2 cancel | The existing cancel dialog already has "Device and accessories returned to the customer" (`CANCEL_REASONS_REQUIRING_RETURN`). A second "Return to stock" list is easy to confuse with it. | Separate heading "Parts from stock" placed above the device checkbox (§9.6). |
| G13 | TP2.2 vs Sprint 3 build | Sprint 3 removes lines immediately (toast, no dialog) and changes quantities optimistically. | Consumed lines now get the return prompt and wait for the server (D5, D12). |
| G14 | BC2.2 vs Sprint 3 build | `useBarcodeScanner` is enabled with `tickets.view` only and Tab doesn't end a scan. | Enable with `tickets.view` or `inventory.view`; add Tab as a terminator (§10.2). |
| G15 | AD3.3 | "Several people can count at once": the UI needs `countedByName` and the poster's name in `STOCK_COUNT_NOT_OPEN` details. | Contract ask. |
| G16 | SL1.4 | The movements list shows "user first name": the DTO needs `createdByName` (or first name). | Contract ask. |
| G17 | AD3.1 "Selected products" | The scope comes from list selection, which can span pages. | `POST /api/stock-counts { scope: 'SELECTED', productIds[] }` (≤ 5,000). Selection is limited to loaded pages in the MVP ("{n} selected on this page"). |
| G18 | LB1.5 | The dialog must warn **before** printing that a barcode won't fit, so the web needs a measure function. | `@repairos/print` exports `barcodeFits(code, size)` (pure). |
| G19 | LS3 / email `layout()` | The layout supports one button and no tables. | Extend `layout()` (integrations engineer). |
| G20 | IM1.9 | "the wizard shows progress": the commit is a single request. | Indeterminate progress unless the API adds a job + progress endpoint (not recommended for the MVP). |
| G21 | BK6.3 | The banner needs both counts (services and products). | `/api/me` shop info or a small `GET /api/shop/tax-mode-notice` → `{ changedAt, enteredIncludingTax, services, products }`. |
| G22 | LS1.2 / LS1.3 | Low rows need `suggestedReorderQty` and `coveredByPoNumber` (first covering open PO). | Contract ask on the product list DTO. |
| G23 | TP4.1 | Margin must come from the API (the web doesn't compute totals, Sprint 3 LI3.1). | `quote.margin { partsCostMinor, marginMinor, marginBp, unknownCostLines }`, `view_cost` only. |

## 22. Contract asks (summary)
1. Product list/detail DTO: `stock { onHand?, status, onOrder }`, `preferredSupplierName`, `suggestedReorderQty`, `coveredByPoNumber`, `lastMovementAt`, cost fields stripped without `view_cost` (G3, G22).
2. `GET /api/inventory/summary` → `{ trackedCount, untrackedCount, byStatus{in,low,out,negative,untracked}, unknownCostCount, valueMinor? }` (G11).
3. Movement DTO with `createdByName`, `reference { type, label, href params }` (G16).
4. `GET /api/products/:id/tickets`; `GET /api/purchase-orders?productId=` (G7).
5. PO DTOs embed `supplierName`; receipt DTO with lines (product id, name, quantity, unit cost when allowed) (G9).
6. Stock count line DTO with `countedByName`; error details with `postedByName` (G15); `productIds[]` scope (G17).
7. `quote.margin` (G23); `TicketItem.stock { state, stockedQuantity, productOnHand }`; `warnings[] { code: 'STOCK_NEGATIVE', productId, name, onHandAfter }`; `INSUFFICIENT_STOCK` details `{ productId, available, shortParts[] }`.
8. `PATCH /api/me/memberships/:id { lowStockDigest }` (G6).
9. Tax-mode notice counts (G21).
10. Print: `renderProductLabels`, `barcodeFits` (G18), `renderPurchaseOrder`; print-data for a PO.
11. Email: two-button `layout()` with table sections (G19).
12. Product lookup `{ product | null, matchedBy, isArchived }`; global search `products[]` with `isExactMatch`.

## 23. Build checklist (per screen → contracts)
| Screen | Read | Write | Helpers / constants |
|---|---|---|---|
| Products list | products, summary, categories, supplier names | archive/restore, bulk | `stockStatus`, `STOCK_STATUS_LABELS`, `PRODUCT_KIND_LABELS` |
| Product page + form | product, movements, product tickets/POs | product create/patch, cost change, tracking | `suggestSku`, `normaliseBarcode`, `DEVICE_TYPE_LABELS`, `parseMajorAmount` |
| Adjust / receive | product | adjust, receive (Idempotency-Key) | `ADJUSTMENT_REASON_LABELS`, `ADJUSTMENT_REASONS_NEEDING_NOTE` |
| Movements | stock-movements | export | `STOCK_MOVEMENT_KIND_LABELS` |
| Stock take | stock-counts | create, line put, post, cancel | — |
| Ticket parts | ticket items (stock, margin) | item add/patch/delete with `returnToStock`, cancel `returnLineIds[]` | `computeLine` (Sprint 3) |
| Scanning | lookup, global search | — | `normaliseBarcode`, `barcodeVariants`, `parseTicketNumberQuery`, `BarcodeBurstDetector` |
| Labels | products (ids) | — | `renderProductLabels`, `barcodeFits` |
| Suppliers | suppliers | create/patch/archive/restore | phone parsing (Sprint 2) |
| Purchase orders | POs, PO, print-data | create/patch/order/cancel/close, receipts (Idempotency-Key), from-low-stock | `PO_STATUS_LABELS`, `suggestReorderQty`, `weightedAverageCost` (preview) |
| Import / export | preview (mapping) | commit | `PRODUCT_CSV_COLUMNS`, header synonyms |
| Settings → Inventory | inventory settings | patch | SKU prefix regex |
| Dashboard / profile / email | summary, me | membership patch | — |
| BK5 / BK6 | ticket `signatureModes`, me shop info | notice dismiss | `collectSignatureState` |

Definition of Done reminders for the web: axe on every new route, 1024 px checks (Playwright at 1024×768 and 1440×900), every Astryx `Selector` driven with `selectOption()` in e2e, an FD/T run that asserts **no cost text** anywhere on Inventory, PO, receive and ticket screens (D8), and the simulated wedge-scanner tests for search, scan-anywhere, the part picker, the receive page and the count sheet.
