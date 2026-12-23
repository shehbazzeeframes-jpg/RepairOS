# Sprint 4: Inventory

**Goal:** the shop **knows what's in stock**. Parts and accessories have stock levels that change only through an append-only **stock movement** ledger. Parts used on tickets **deduct stock as soon as they are added**. Staff can **scan barcodes** and **print product labels**. The shop gets a **low-stock** list, a dashboard tile and a daily email. Stock comes in through **suppliers and simple purchase orders**, and a shop can **load its catalogue from a spreadsheet**.

**Already done (not repeated here):**
- **Sprint 1:** tax rates and `pricesIncludeTax`, the fixed permission matrix (all Sprint 4 keys already exist: `inventory.view`, `inventory.view_cost`, `inventory.manage`, `inventory.adjust`, `inventory.use_parts`, `purchasing.manage`), the audit log, and one **`Location` "Main" (`isPrimary`) per shop**.
- **Sprint 2:** gapless ticket numbers, the idempotency-key pattern, the lock order and transaction retry, global search, ticket cancel/reopen (≤ 7 days).
- **Sprint 3:**
  - The final **`Product`** table (kind `PART`, SKU unique per shop case-insensitive, `costMinor?`, `priceMinor`, `taxClass`, one compatible device), Settings → Price list → **Parts**, and the ticket **part picker**.
  - **`TicketItem.productId`** and `stockState = NOT_TRACKED`, plus service-linked parts added as separate lines (B5).
  - The CSV import wizard for the **price list** (`ImportWizard.tsx`: Upload → Check → Done, 30-minute Redis previews, version counter, error CSV, CSV-injection escaping, idempotent re-import).
  - `@repairos/print`: Code 128 through `bwip-js`, label sizes **57×32 mm** and **2×1 in**, A4/Letter paper setting.
  - Keyboard-wedge scan detection (≤ 60 ms between keys, R11), scan-anywhere, and `parseTicketNumberQuery`.
  - The daily cron (Vercel `GET /api/cron/daily`, 03:17 UTC; the worker `maintenance` queue), and the email outbox: `/dev/outbox`, which on staging is the Redis outbox.

**Deferred and why:**
- **Serialized / IMEI-tracked stock** (one row per unit, IMEI captured on receive and sale) → **Phase 2, with trade-in/buyback** (ROADMAP Phase 2 #6). It needs per-unit receive, sell and return flows, and those mostly matter for selling used devices, which is out of the MVP.
- **Multiple locations and stock transfers** → **Phase 2 #4** (PRODUCT.md §6). Movements and stock levels already carry `locationId` (always the primary location), so locations can be added without rewriting the ledger (C1).
- **Supplier catalogues / price feeds / ordering from suppliers, and emailing POs to suppliers** → after launch. Catalogues are Phase 2 in PRODUCT.md. Emailing POs needs email sent on the shop's behalf (reply-to, deliverability, attachments), and printing or "Save as PDF" covers the MVP (C5).
- **Retail sales and refunds that move stock** (`SALE`, `SALE_RETURN` movements) → **Sprint 5 (POS)**. Sprint 5's checkout uses the same ledger helper and the "Prevent selling below zero" setting.
- **Inventory reports** (valuation history, usage by period, margin by ticket or technician) → **Sprint 6 reports**. This sprint shows only the **current** inventory value and snapshots costs on ticket lines so the reports can be built.
- **Customer CSV import** (PRODUCT.md onboarding) is **not** in this sprint. Note that the existing `ImportWizard` is the **price-list** wizard; no customer import exists yet. Suggested for Sprint 7 "data import help", on the shared wizard built here (§10).
- Also out of the MVP: variants (colour/storage), kits/bundles, decimal quantities and units of measure, product images, landed cost/shipping allocation, several suppliers per product, a supplier-return (RMA) workflow (an adjustment reason covers it), tax on purchase orders, foreign-currency POs, FIFO/lot/expiry costing, automatic reordering, EAN/UPC symbology printing, a label designer.

Roles: **O** = Owner, **M** = Manager, **FD** = Front desk, **T** = Technician.

Conventions (same as Sprints 1–3):
- Timestamps are stored in UTC and shown in the **shop's** timezone and locale.
- Money is integer minor units plus the shop currency. **PKR prices and entered costs are whole rupees** (B6). A computed average cost may hold paisa and is **shown** rounded to whole rupees (C15).
- **Prices** are entered and shown in the shop's `pricesIncludeTax` mode, as in Sprint 3. **Costs are always excluding tax** (C16).
- Quantities are integers. Stock levels may be negative (C3).
- Errors use the existing `ApiError` shape. New `code`s are listed per area.
- Contracts first (`packages/contracts`). Pure helpers live in contracts with unit tests: `weightedAverageCost`, `suggestReorderQty`, `isLowStock`, `stockStatus`, `normaliseBarcode`, `suggestSku`, the product CSV row schema and header synonyms.
- Every new tenant table has `shopId`, goes through the scoped client, has an RLS policy and an isolation test.
- `stock_movements` is **append-only**: the app role has SELECT and INSERT only, like `terms_versions`.
- Side effects (digest emails, label print logs) run **after commit**.
- Stock-changing writes accept an **`Idempotency-Key`** (Sprint 2 pattern), so a double-click on shop Wi-Fi never receives or adjusts twice (C26).
- Lock order: see the end of this document. It extends Sprint 2/3 between ticket items (4b) and devices (5).

---

## 0. Permissions for this sprint

**One new permission key, `purchasing.receive`** (tech-lead ruling R1, amends C17); no other grant changes. Existing keys get their first enforced meaning:

| Key | Sprint 4 meaning | O | M | FD | T |
|---|---|---|---|---|---|
| `inventory.view` | Inventory list and product detail **without cost**: on-hand, on order, stock status, movement history (quantities only); global search and scan lookup of products; the dashboard low-stock tile; **print product labels** | ✓ | ✓ | ✓ | ✓ |
| `inventory.view_cost` | **Cost and margin everywhere**: average cost, movement cost and value, inventory value, PO amounts, the ticket line cost snapshot and margin hint, the cost column in CSV export | ✓ | ✓ | — | — |
| `inventory.manage` | Create, edit, archive and restore products (all fields incl. barcode, category, reorder settings, compatible models, tracking on/off); manage categories; **product CSV import/export**; edit average cost by hand (also needs `inventory.view_cost`) | ✓ | ✓ | — | — |
| `inventory.adjust` | Single-product **adjustment** (with reason), **set counted quantity**, **manual receive** (no PO), **stock take** (create, count, post, cancel) | ✓ | ✓ | — | — |
| `inventory.use_parts` | Add, change quantity of and remove **stocked** part lines on a ticket, which moves stock. Also needs `tickets.edit`, as in Sprint 3 | ✓ | ✓ | ✓ | ✓ |
| `purchasing.manage` | Suppliers (CRUD/archive), purchase orders (create, edit, mark ordered, **receive**, close short, cancel, print), "Create POs from low stock" | ✓ | ✓ | — | — |
| `purchasing.receive` (**new**, R1) | **Receive deliveries** against an ORDERED / PARTIALLY_RECEIVED PO: see the PO list and detail **without costs** (unless also `inventory.view_cost`), record received quantities (unit cost defaults to the PO line cost and cannot be changed without `purchasing.manage` + `inventory.view_cost`), print labels for received items. Cannot create, edit, order, close or cancel POs, or receive a DRAFT. | ✓ | ✓ | ✓ | — |
| `tickets.cancel` | In the Cancel dialog, choose which used parts **return to stock** (§3) | ✓ | ✓ | ✓ | — |
| `tickets.view` | Read the ticket's signature modes on `TicketDetail` (backlog BK5) | ✓ | ✓ | ✓ | ✓ |
| `settings.manage` | Settings → **Inventory**: "Prevent selling below zero", daily low-stock email on/off, SKU prefixes | ✓ | ✓ | — | — |
| `tax.manage` | Changing `pricesIncludeTax` now records `taxModeChangedAt` (BK6) | ✓ | ✓ | — | — |

Contracts:
- Add the key `purchasing.receive` (O, M, FD) to the fixed matrix and `SPRINT4_ENFORCED_PERMISSIONS` (`inventory.adjust`, `inventory.use_parts`, `purchasing.manage`, `purchasing.receive`). Existing shops get it through the matrix (it is code, not stored grants); check that no stored-grants table needs a migration.
- Update the JSDoc of `inventory.view`, `inventory.view_cost`, `inventory.manage`, `inventory.adjust`, `inventory.use_parts` and `purchasing.manage`.
- Update the snapshot test deliberately. `data.import` stays unused (reserved for onboarding import).

**Cost stripping is server-side.** Every product, movement, PO and ticket-item DTO leaves out cost fields unless the caller has `inventory.view_cost`: the field is absent, not null. A test calls each endpoint as FD and T and asserts that no cost key is present (C18).

Consequences:
- Front desk and technicians use parts on tickets and see stock, but never cost.
- Only O/M adjust stock, manage suppliers/POs and run stock takes. **FD may receive deliveries** on ordered POs (`purchasing.receive`, ruling R1), without seeing costs; over-receiving needs the same confirmation as for managers; adding a line that is not on the PO needs `purchasing.manage`.

---

## 1. Products (catalogue)

### Stories
**PD1. As an owner, I want one product list for parts and accessories, so that I can manage everything I stock.**
1. Given `inventory.view`, When I open **Inventory** (sidebar; replaces the `ComingSoon` page), Then I see the tabs **Products · Purchase orders · Suppliers · Stock take · Movements** (tabs I lack permission for are hidden).
2. The product table shows: name, SKU, barcode, category, kind (Part/Accessory), **on hand** (with a status badge: In stock / **Low** / **Out** / **Negative** / Not tracked), **on order**, price (in the shop's display mode), and, with `inventory.view_cost`, average cost and stock value. Preferred supplier is shown with `purchasing.manage`.
3. Filters: search (name, SKU, barcode, supplier SKU; trigram, any word order as in PL2), category, kind, **stock status** (All · In stock · Low · Out · Negative · Not tracked), preferred supplier, archived. Sort by name, on hand or last movement. Cursor paging.
4. With `inventory.view_cost`, a footer shows the **inventory value** = Σ max(onHand, 0) × average cost over tracked, active products. Products with unknown cost are counted separately ("12 products have no cost").
5. Settings → Price list → **Parts** is replaced by a link "Parts and accessories moved to Inventory". Old URLs redirect.
6. p95 < 200 ms for the list and search with 10,000 products.

**PD2. As an owner, I want full product details, so that pickers, labels, reorders and reports work.**
1. Given `inventory.manage`, the product form (side sheet, also used for New product) has these fields:
   - **name** (1–120) and **kind** (Part default / Accessory).
   - **SKU**, auto-suggested and editable (PD3).
   - **barcode** (optional; BC1).
   - **category** (choose one or create one inline).
   - **price** and **tax class** (Goods default / Services / Exempt).
   - **cost**: entered when creating; afterwards shown as "Average cost" (§2.3). Only with `inventory.view_cost`.
   - **track stock** (default **on** for new products).
   - **reorder point** (optional, 0–99,999) and **reorder quantity** (optional, 1–99,999).
   - **preferred supplier** (optional; picker needs `purchasing.manage`, others see the name read-only) and **supplier SKU** (optional, ≤ 40).
   - **compatible device models** (0–20 rows of type/brand/model, same suggestions as PL1).
   - internal **notes** (≤ 500).
2. When I create a tracked product, Then I can enter **Opening stock** (0–99,999) in the same form. It creates an `IMPORT` movement ("Opening stock") at the entered cost.
3. Saving writes audit `product.created` / `product.updated` with before/after for price, cost, tax class, barcode, SKU, tracking, reorder point/quantity and supplier (no free text). This extends the Sprint 3 actions.
4. Editing price or tax class never changes existing ticket lines (snapshot, B8).
5. **Archive** hides the product from pickers, search, low stock and digests. History and on-hand are kept. Archiving is blocked while an open PO has an unreceived line for the product (`409 PRODUCT_ON_OPEN_PO`). It warns when on-hand ≠ 0 ("4 in stock will stay on your books"). **Restore** brings it back. There is no hard delete.
6. Given only `inventory.view`, the product page is read-only and has no cost fields.

**PD3. SKU suggestion.**
1. A new product's SKU field is prefilled with `{prefix}{n}` from a per-shop counter: prefix **`P-`** for parts and **`A-`** for accessories (Settings → Inventory, 0–6 chars `[A-Z0-9-]`), `n` zero-padded to 5 (e.g. `P-00042`). The counter skips values already taken.
2. The suggestion is reserved only when the product is saved. An edited SKU is used as typed. The SKU is unique per shop case-insensitively, archived included (`409 PRODUCT_SKU_TAKEN`, existing code).
3. Changing the SKU of a product whose labels were printed shows: "Labels already printed with the old SKU won't scan".

**PD4. Track stock on/off.**
1. Products migrated from Sprint 3 start with **track stock off** and on-hand 0, so no fake negative stock appears for parts the shop never counted (C19).
2. Tracking turns **on** automatically on the first receive, opening stock, count or import with stock ("Stock tracking turned on for iPhone 13 screen"). The owner can also switch it on, which offers "Enter current stock" and creates a `COUNT` movement.
3. Switching tracking **off** is allowed. On-hand is frozen and hidden, and the product leaves low stock, digests and inventory value. New ticket lines are `NOT_TRACKED`. Earlier consumed lines still return stock if removed (§3), so the ledger stays balanced. Switching back on shows the frozen on-hand and offers a count.

**PD5. Categories.**
1. A flat per-shop list (name 1–40, unique case-insensitive, max 200), created inline in the product form or under Inventory → ⋯ → Categories (`inventory.manage`). It can be renamed. A category in use is deleted only after its products are moved to "No category" (confirmation with a count).

### Edge cases
- Product kind Part vs Accessory affects only defaults (SKU prefix, label "Show price" default) and the picker order. Both can go on tickets, and both will sell at POS in Sprint 5.
- Services (labour) stay in the price list (`Service`). There is no "service" product kind (C20).
- Same name, different SKU: allowed. The form warns "Another product is called iPhone 13 screen (P-00012)".
- Compatible models typed with different spacing are matched by `modelKey` (Sprint 3 normaliser). The Sprint 3 single compatible device is migrated as row 1.
- Price 0 is allowed (free accessory). Cost 0 is allowed and differs from "unknown" (null).
- Two managers edit at once: `version` → `409 STALE_RECORD`.

### Data
**Product** (Sprint 3 table, additions only; B11):
- `barcode?` (1–48 printable ASCII, trimmed; partial unique `(shopId, lower(barcode)) WHERE barcode IS NOT NULL`, archived included).
- `categoryId?`, `trackStock` (bool; default true for new rows, **false** backfilled for existing rows), `reorderPoint?` (0–99,999), `reorderQty?` (1–99,999).
- `preferredSupplierId?` (composite FK to `suppliers`), `supplierSku?` (≤ 40), `notes?` (≤ 500).
- `costMinor` now means **average cost** (nullable = unknown). `searchText` gains the barcode and supplier SKU.
- The Sprint 3 columns `deviceType/brand/model/modelKey` are kept read-only after the copy into `ProductCompatibleModel` and are dropped in Sprint 6 clean-up.

**ProductCategory** (new tenant table): `id`, `shopId`, `name`, `createdAt`. Unique `(shopId, lower(name))`.

**ProductCompatibleModel** (new tenant table): `id`, `shopId`, `productId`, `deviceType`, `brand`, `model?`, `modelKey?`, `position`. Max 20 per product. Index `(shopId, deviceType, brand, modelKey)` for picker ranking.

**ShopInventorySettings** (new tenant table, one row per shop, created by the migration and on shop creation): `preventNegativeStock` (bool, default **false**), `lowStockDigestEnabled` (bool, default true), `skuPrefixPart` (default `P-`), `skuPrefixAccessory` (default `A-`), `nextSkuNumber` (int), `nextPoNumber` (int, default 1), `lastDigestLocalDate?`, `lastDigestHash?`, `lastDigestAt?`, `version`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/products?q&categoryId&kind&stock=low\|out\|negative\|in\|untracked&supplierId&archived&sort&cursor&limit` | List/search with on-hand/on-order (cost fields only with `view_cost`) | `inventory.view` |
| `GET /api/products/:id` | Detail incl. stock, compat models, open PO lines | `inventory.view` |
| `GET /api/products/sku-suggestion?kind=` | Next free SKU | `inventory.manage` |
| `POST /api/products` · `PATCH /api/products/:id` (version) · `/archive` · `/restore` | Manage (extends Sprint 3 routes) | `inventory.manage` |
| `GET/POST/PATCH/DELETE /api/product-categories` | Categories | `inventory.view` (read) / `inventory.manage` |
| `GET/PATCH /api/shop/inventory-settings` | Settings → Inventory | `settings.view` / `settings.manage` |
| `GET /api/inventory/summary` | Counts by stock status + inventory value (value only with `view_cost`) | `inventory.view` |

Errors: `PRODUCT_SKU_TAKEN`, `PRODUCT_BARCODE_TAKEN` (with the other product's name and SKU), `PRODUCT_ARCHIVED`, `PRODUCT_ON_OPEN_PO`, `CATEGORY_DUPLICATE`, `STALE_RECORD`, `VALIDATION_FAILED`.

### Screens
- **Inventory → Products**: table, filters, status chips with counts, New product, Import, Export, bulk "Print labels" and "Archive".
  - States: loading; empty ("Add your first part or import a spreadsheet" + both buttons); no results; error; migrated-but-untracked banner ("23 parts don't track stock yet. Do a stock take or receive stock to start.").
- **Product page**: header (name, SKU, barcode, status badge), stock card (on hand, on order, reorder point, average cost and value for cost roles), actions (Adjust, Receive, Print labels, Edit, Archive), tabs **Movements · Purchase orders · Used on tickets**.
- **Settings → Inventory**: prevent selling below zero, daily low-stock email, SKU prefixes.

---

## 2. Stock levels and the movement ledger

### 2.1 Stories
**SL1. As an owner, I want every stock change recorded, so that I can always explain a number.**
1. On-hand changes **only** by inserting `StockMovement` rows. The matching `StockLevel.onHand` is updated **in the same transaction** by one API helper, `applyStockMovements(tx, moves)`. No other code writes `stock_levels`, and a lint/grep test enforces this.
2. Movement **kinds**:
   - `RECEIVE_PO` and `MANUAL_RECEIVE` (+).
   - `TICKET_USE` (−) and `TICKET_RETURN` (+).
   - `ADJUSTMENT` (±, with reason).
   - `COUNT` (±, variance from a count).
   - `IMPORT` (+, opening stock).
   - Reserved, not created this sprint: `SALE` and `SALE_RETURN` (Sprint 5), `TRANSFER_OUT` and `TRANSFER_IN` (Phase 2).
3. Each movement records: product, location (the primary location), kind, signed quantity (≠ 0), **on-hand after**, unit cost (see §2.3), average cost after, reason/note where relevant, references (ticket and line, PO and line and receipt, count, import batch), user, and time.
4. Given `inventory.view`, the product's **Movements** tab lists movements newest first: date, kind label, quantity (+/−), on-hand after, reference link (T-1042, PO-0007, Count #3), user first name, reason/note. With `inventory.view_cost` it also shows unit cost and value.
5. **Inventory → Movements** is the shop-wide ledger with filters (product, kind, user, date range) and **CSV export** (cost columns only with `view_cost`).
6. User actions are audited **once per action**: `stock.adjusted`, `stock.received_manual`, `stock_count.posted`, `purchase_order.received`, `products.imported` (counts and ids, no free text). Ticket use and return are not duplicated in the audit log: the ledger and the ticket timeline record them (C21).

**SL2. Integrity.**
1. `Σ quantity` of a product's movements always equals `onHand`. A test asserts this after every scenario in the API suite.
2. A daily step `stock-integrity-check` (daily cron and worker `maintenance` queue) compares the two per shop and logs an **error** (with shop and product ids) on any mismatch. It never "fixes" anything.
3. Movements are never updated or deleted. A mistake is corrected with a new `ADJUSTMENT` (reason "Correction").

**SL3. Stock status (pure helper `stockStatus`).**
- **Not tracked**: `trackStock = false`.
- **Negative**: onHand < 0, labelled "Owed to tickets".
- **Out**: onHand = 0.
- **Low**: reorderPoint set and onHand ≤ reorderPoint (C7).
- **In stock**: otherwise.
- A negative product is also low (C22).

### 2.2 Edge cases
- Two writers change the same product at once: the stock level row is locked (or updated with one conditional `UPDATE … RETURNING`), so on-hand never loses an update. There is a concurrency test with 20 parallel ticket adds.
- Product created untracked and later tracked: the stock level row is created on the first movement (`INSERT … ON CONFLICT DO NOTHING`, then locked).
- Movement on an archived product (e.g. returning a part from an old ticket): allowed. Archive never blocks returns.
- Erased customer: movements hold no personal data (ticket id only). Nothing to redact.

### 2.3 Costing (C4)
1. **Weighted average cost** per product (shop-wide), stored in `Product.costMinor`. It is updated only by **receipts** (`RECEIVE_PO`, `MANUAL_RECEIVE` with a cost) and by **opening stock** with a cost:
   - When `onHandBefore ≤ 0` or the average is unknown: `newAvg = receivedUnitCost`.
   - Otherwise: `newAvg = roundHalfUp((onHandBefore × avg + qty × unitCost) / (onHandBefore + qty))` in minor units.
2. Issues and returns (`TICKET_USE`, `TICKET_RETURN`, `ADJUSTMENT`, `COUNT`) **do not change** the average. Their `unitCostMinor` records the average at that moment, for value columns.
3. A manual receive without a cost uses the current average, so the average is unchanged.
4. With `inventory.manage` + `inventory.view_cost`, the average cost can be **edited by hand** (e.g. a wrong opening cost) with a required note. This writes audit `product.cost_changed` and creates **no** movement.
5. Ticket part lines **snapshot** `unitCostMinor` (the average when the line is added) for later margin reports. Changing the quantity keeps the snapshot.
6. Pure helper `weightedAverageCost()` has unit tests: first receipt, receipt on negative stock, unknown average, rounding at .5, PKR, large quantities (no overflow: compute in `bigint`).

### 2.4 Data
**StockLevel** (new tenant table): `id`, `shopId`, `productId`, `locationId` (FK `locations`; MVP = primary), `onHand` (int, may be negative), `updatedAt`. Unique `(shopId, productId, locationId)`.
- MVP API code reads "the level at the primary location". Phase 2 adds locations without changing movement rows (C1).
- On order is computed: Σ (qtyOrdered − qtyReceived) over lines of POs in DRAFT/ORDERED/PARTIALLY_RECEIVED.

**StockMovement** (new tenant table, append-only):
- `id`, `shopId`, `locationId`, `productId`.
- `kind` (text + CHECK, leakproof), `quantity` (int ≠ 0), `onHandAfter`.
- `unitCostMinor?`, `avgCostAfterMinor?`.
- `reason?` (adjustment code), `note?` (≤ 200).
- `ticketId?` (FK), `ticketItemId?` (**plain id, no FK**, because removed lines are deleted, as in Sprint 3), `purchaseOrderId?`, `purchaseOrderLineId?`, `receiptId?`, `stockCountId?`, `importBatchId?`.
- `createdByUserId?` (null = system, e.g. reopen), `createdAt`.
- Indexes: `(shopId, productId, createdAt DESC)`, `(shopId, createdAt DESC)`, `(shopId, ticketId)`. Scale target: 200,000 movements per shop.

---

## 3. Parts on tickets (C3)

### Stories
**TP1. As a technician, I want adding a part to a ticket to take it out of stock, so that stock is right without extra work.**
1. Given `tickets.edit` + `inventory.use_parts` and a non-closed ticket, the part picker now shows **on hand** per result ("3 in stock", "Out", "−1"). Results rank as in Sprint 3, using all compatible models of the product. Parts come before accessories, and the in-stock ones first within equal ranks.
2. When I add a line for a **tracked** product (directly, or as an included/separate part of a service, B5), Then in the same transaction a `TICKET_USE` movement of −quantity is written. The line gets `stockState = CONSUMED`, `stockedQuantity = quantity` and `unitCostMinor` = current average.
3. Untracked products, services and custom lines move no stock (`NOT_TRACKED`). Sprint 3 lines stay `NOT_TRACKED`: there are no retroactive movements.
4. If the product would go **below zero**:
   - When `preventNegativeStock` is **off** (default), the line is added. The response carries a warning that the UI shows as a toast ("iPhone 13 screen: stock is now −1. Order more?" with a link to the product). The line shows a **"Not in stock"** badge while the product is negative.
   - When it is **on**: `409 INSUFFICIENT_STOCK` `{productId, available}` "Only 0 in stock. Receive stock first or ask a manager to adjust it." Nothing is written. When a service's included parts are short, the whole add is refused and lists the short parts.
5. The ticket timeline `item_added` event gains "−1 from stock".

**TP2. Changing quantity and removing lines.**
1. Increasing the quantity writes `TICKET_USE` for the difference (same negative rule).
2. Decreasing it, or removing the line, asks **"Return {n} to stock?"** (default **Yes**). Answering No keeps the parts out of stock ("Part was used or damaged"), and the timeline records "not returned". Yes writes `TICKET_RETURN` for the difference.
3. Removing a service that has included parts applies the same choice per part in the Sprint 3 dialog.
4. `stockedQuantity` always equals the quantity currently out of stock for that line.

**TP3. Cancel and reopen.**
1. Given `tickets.cancel`, the **Cancel** dialog lists consumed part lines with a **"Return to stock"** checkbox each, checked by default. On cancel, the checked lines get `TICKET_RETURN` movements and `stockState = RETURNED` (`stockedQuantity = 0`). Unchecked lines stay `CONSUMED`. This happens in the cancel transaction.
2. **Collect** does not move stock (the parts went out with the device).
3. **Reopen** of a cancelled ticket takes lines in `RETURNED` back out of stock (`TICKET_USE`, `createdByUserId` = the user reopening, note "Ticket reopened"). Reopen is **never blocked** by `preventNegativeStock`: it restores a previous state, and the warning is shown instead (C23).
4. Lines remain read-only on closed tickets (Sprint 3 LI4). Sprint 5 adds "locked once invoiced"; returning stock on a **refund** is a Sprint 5 decision.

**TP4. Cost and margin on the ticket (view_cost only).**
1. With `inventory.view_cost`, the Quote panel shows per part line "Cost $42.00" and below the totals "Parts cost $84.00 · Margin $45.00 (35%)". Margin = Σ line net − Σ (unitCost × qty) over lines with a known cost. Lines with unknown cost show "Cost unknown". Nobody else sees any of this, and the API strips it (C18).

### Edge cases
- The product is archived or has tracking turned off after a line consumed it: removing the line still returns stock (TICKET_RETURN on an archived/untracked product is allowed; the frozen on-hand changes).
- The product is deleted? Not possible (archive only).
- The quote is converted from an estimate: a custom line, so no stock.
- A warranty ticket uses parts: consumed as normal (cost is real). Free-of-charge pricing is Sprint 5.
- Two techs add the last screen at once with `preventNegativeStock` on: the conditional update lets one succeed; the other gets `INSUFFICIENT_STOCK`.
- Line write retried by the Sprint 2 transaction retry: the movement rolls back with the attempt, so no double deduction.
- `itemsVersion` stale (Sprint 3): `409 STALE_RECORD` before any stock change.
- An erased customer's closed tickets: lines read-only, stock untouched.

### Data
**TicketItem** additions:
- `stockedQuantity` (int, default 0).
- `unitCostMinor?` (snapshot; stripped without `view_cost`).
- `StockState` gains `CONSUMED | RETURNED`. `RESERVED`, named in Sprint 3 B11, is **not** added (C3: deduct immediately).

`TicketDetail` / items DTO: `stock: { state, stockedQuantity, productOnHand? }` per line; `warnings: StockWarning[]` on write responses.

Errors: `INSUFFICIENT_STOCK`, plus the Sprint 3 errors.

---

## 4. Adjustments, manual receive and stock take

### Stories
**AD1. As a manager, I want to adjust one product's stock with a reason, so that breakage and losses are explained.**
1. Given `inventory.adjust`, **Adjust stock** on the product page (or a row action) offers three modes:
   - **Add** or **Remove** a quantity (1–99,999) with a **reason**:
     - Remove: Damaged, Lost/stolen, Returned to supplier, Used in shop, Correction, Other.
     - Add: Found, Correction, Other.
   - **Set counted quantity** (0–99,999).
2. A **note** (3–200 chars) is required for Other and Correction, and optional otherwise.
3. Add/Remove writes an `ADJUSTMENT` movement. Set-to writes a `COUNT` movement with quantity = counted − current; if the variance is zero, nothing is written ("Stock already matches").
4. **Remove may not take on-hand below zero** (`409 ADJUSTMENT_BELOW_ZERO` "Only 2 in stock"). Increases are always allowed, even from negative.
5. Audit `stock.adjusted` (product, kind, quantity, reason code).

**AD2. As a manager, I want to receive stock that didn't come on a PO, so that over-the-counter supplier purchases count.**
1. Given `inventory.adjust`, **Receive stock** on a product: quantity (1–99,999), unit cost (optional; excl. tax), optional supplier, optional note. This writes `MANUAL_RECEIVE`, updates the average cost (§2.3) and turns tracking on if it was off.
2. Afterwards, "Print {n} labels" is offered (§6).

**AD3. As an owner, I want a simple stock take, so that my numbers match the shelf.**
1. Given `inventory.adjust`, **Inventory → Stock take → New count** asks for the scope:
   - **All tracked products**.
   - **A category**.
   - **Low and negative only**.
   - **Selected products** (from the product list multi-select).
   - It also has an optional name ("December shelf count").
2. **One open count per shop** at a time (`409 STOCK_COUNT_OPEN` with a link).
3. The **count sheet** lists the products in scope (name, SKU, barcode, category; sortable by category/name; search). Each has a "Counted" input. **Expected** quantities are hidden by default, to avoid bias, behind a "Show expected" toggle.
   - Scanning a barcode adds +1 to that product's count, and adds the product to the count if it was outside the scope.
   - Counts save as you go (per line; several people can count at once, last write per line wins).
   - Each saved line stores `countedQty`, `countedAt`, `countedByUserId` and **`expectedAtCount`** (on-hand at the moment the line was saved; re-saving refreshes it).
4. **Review** shows per counted line: expected-at-count, counted, **variance**, value of variance (cost roles), and a flag "Stock changed by −1 since this was counted" when on-hand moved afterwards. Filters: variances only, uncounted. Summary: lines counted, uncounted, total variance units and value.
5. **Post** writes one `COUNT` movement per line with non-zero `counted − expectedAtCount`. Applying the delta, rather than setting the number, keeps ticket use that happened during the count (C24).
   - Uncounted lines are **skipped**, unless "Set uncounted products to 0" is ticked; then their expected = on-hand at post.
   - After posting, the count is `POSTED` and read-only. Audit `stock_count.posted` (count id, lines, variance units).
6. **Cancel** an open count: nothing is written. Max 5,000 lines per count.

### Edge cases
- A product is archived during a count: its line stays and can be posted.
- A count is posted while someone is typing: posting locks the count (`STOCK_COUNT_NOT_OPEN` for late saves; the UI says "This count was posted by Sara").
- Counted equals expected: no movement; the line is shown as "Matched".
- Untracked product in scope "Selected": posting turns tracking on (count = opening).

### Data
**StockCount** (new tenant table): `id`, `shopId`, `name?` (≤ 60), `scope` `ALL | CATEGORY | LOW | SELECTED`, `categoryId?`, `status` `OPEN | POSTED | CANCELLED`, `setUncountedToZero`, `createdByUserId`, `postedByUserId?`, `postedAt?`, `cancelledAt?`, `version`, `createdAt`. Partial unique `(shopId) WHERE status = 'OPEN'`.

**StockCountLine** (new tenant table): `id`, `shopId`, `countId`, `productId`, `expectedAtCount?`, `countedQty?`, `countedAt?`, `countedByUserId?`. Unique `(countId, productId)`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/products/:id/adjust` `{ mode, quantity, reason, note }` (Idempotency-Key) | Adjustment / set counted | `inventory.adjust` |
| `POST /api/products/:id/receive` `{ quantity, unitCostMinor?, supplierId?, note? }` (Idempotency-Key) | Manual receive | `inventory.adjust` |
| `GET /api/stock-movements?productId&kind&userId&from&to&cursor` · `GET /api/stock-movements/export.csv` | Ledger | `inventory.view` |
| `POST /api/stock-counts` · `GET /api/stock-counts[/:id]` · `PUT /api/stock-counts/:id/lines/:productId` `{ countedQty }` · `POST /api/stock-counts/:id/post` `{ setUncountedToZero }` · `POST /api/stock-counts/:id/cancel` | Stock take | `inventory.adjust` |

Errors: `ADJUSTMENT_BELOW_ZERO`, `STOCK_COUNT_OPEN`, `STOCK_COUNT_NOT_OPEN`, `PRODUCT_NOT_FOUND`, `VALIDATION_FAILED`.

---

## 5. Barcodes and scanning

### Stories
**BC1. As an owner, I want to store the barcode that's on the packaging, so that scanning finds the product.**
1. The barcode field accepts 1–48 printable ASCII characters (Code 128-safe), trimmed. Scanning into the field fills it (the Enter at the end of the scan does not submit the form). Unique per shop case-insensitively (`409 PRODUCT_BARCODE_TAKEN` "Already used by iPhone 13 screen (P-00012)").
2. A product without a barcode can still be scanned by its **SKU**: labels encode the SKU (§6). Lookup matches **barcode first, then SKU**, both exact and case-insensitive.

**BC2. Scanning everywhere (keyboard-wedge scanners; existing R11 detector).**
1. **Global search**: an exact barcode/SKU hit appears first in a new **Products** group (`inventory.view`), and Enter opens the product. Fuzzy product results (name/SKU) appear below tickets and customers.
2. **Scan anywhere** (no input focused): resolution order is **ticket number** (Sprint 3 PR3) → **product barcode** → **product SKU** → global search with the value (C25). An all-digit EAN parses as a ticket number only if such a ticket exists.
3. **Ticket part picker**: a scan adds the product. If the ticket already has a non-included line for it, its quantity goes +1 (TP2 rules).
4. **PO receive** (§8) adds +1 to that line's "receive now". **Stock take** (§4) adds +1 to counted. **Adjust / Receive dialogs**: a scan selects the product.
5. **Unknown code**: toast "No product with barcode 0194252707234", plus **Create product** (prefilled barcode) for `inventory.manage`. An archived match says "This product is archived" with Restore for `inventory.manage`.

### Edge cases
- The scanner sends Tab instead of Enter: both end a scan.
- Scanner prefixes/suffixes (e.g. `]C1`): AIM symbology identifiers at the start are stripped by `normaliseBarcode`.
- Leading zeros (UPC-A vs EAN-13 `0` prefix): lookup also tries the code with one leading `0` added or removed when it is all digits and 12/13 long (C25).
- Scans while a dialog is open go to the focused dialog input only (existing rule).

### API
`GET /api/products/lookup?code=` → `{ product | null, matchedBy: 'barcode' | 'sku' }` (`inventory.view`). Global search response gains `products[]`.

---

## 6. Product labels

### Stories
**LB1. As front desk, I want to print barcode labels for products, so that shelves and bins scan.**
1. Given `inventory.view`, **Print labels** on the product page, on a multi-selection in the product list, after a manual receive, and on a **PO receipt** (§8) opens a dialog listing the products with a **quantity** per product (1–100). The default is 1; on a receipt it defaults to the quantity received. The dialog also has the label size (the Sprint 3 setting, changeable for this print) and **Show price** (default on for accessories, off for parts).
2. Each label shows:
   - The product **name** (max 2 lines, ellipsis).
   - A **Code 128** barcode of the product's **barcode, or its SKU** when there is no barcode.
   - The SKU in text.
   - With Show price, the price in the shop's display mode with its suffix where the mode isn't the market default ("£12.99", "$9.99", "Rs 2,500 + tax").
3. The sizes are **57×32 mm** and **2×1 in** (`@page` size, margin 0, one label per page, as the Sprint 3 device label). Max **500 labels** per print job.
4. Rendered by `@repairos/print` `renderProductLabels(items, { size })`; web route `/print/products/labels?…` (ids and quantities in the query or session storage, never prices in the URL).
5. If a barcode can't fit the label width at the minimum module size (0.25 mm), that label prints "Barcode too long for this label size". The dialog warns before printing and suggests the other size or using the SKU.

### Edge cases
- Non-Latin product name: printed with the system font stack; the barcode is ASCII only (BC1).
- No price set / price 0: "Show price" prints "Free" for 0.
- Printer offline: the browser dialog handles it (Sprint 3 rule); no print log is needed for product labels (C27).

Out of scope: EAN/UPC symbology, a label designer, sheet labels (A4 3×8), direct printing without the dialog.

---

## 7. Suppliers

### Stories
**SU1. As an owner, I want a list of my suppliers, so that orders and reorders know who to buy from.**
1. Given `purchasing.manage`, **Inventory → Suppliers** has: **name** (1–80, unique among active suppliers, case-insensitive), contact name, email, phone (E.164 with the shop's country as default region; international allowed), website, address (free text ≤ 300), **our account number** (≤ 40), **lead time days** (0–180, informational), notes (≤ 500).
2. The list shows name, contact, phone, email, open POs, products with this preferred supplier. A supplier can be archived (hidden from pickers; existing POs keep it) and restored. No hard delete.
3. The supplier page shows details, open and past POs, and products that prefer it.
4. Audit `supplier.created`, `supplier.updated`, `supplier.archived`, `supplier.restored` (no contact details in payloads).
5. Users with `inventory.view` see only the preferred supplier's **name** on products.

### Edge cases
- Archiving a supplier with open POs: allowed with a warning; the POs continue.
- A supplier named in the CSV import that doesn't exist is created by the import (§10).
- Supplier contact details are business data, outside customer GDPR export/erase.

### Data
**Supplier** (new tenant table): `id`, `shopId`, `name`, `contactName?`, `email?`, `phone?`, `website?`, `address?`, `accountNumber?`, `leadTimeDays?`, `notes?`, `archivedAt?`, `version`, `createdByUserId`, `createdAt`, `updatedAt`. Partial unique `(shopId, lower(name)) WHERE archivedAt IS NULL`.

API: `GET/POST /api/suppliers`, `GET/PATCH /api/suppliers/:id`, `/archive`, `/restore` (`purchasing.manage`; `GET /api/suppliers?names=1` lite list for `inventory.view`). Errors: `SUPPLIER_DUPLICATE`, `SUPPLIER_ARCHIVED`.

---

## 8. Purchase orders and receiving (C8)

### Stories
**PO1. As an owner, I want to create a purchase order, so that I know what I ordered and what's still to come.**
1. Given `purchasing.manage`, **New purchase order** asks for a supplier (active). The PO is created as **DRAFT** with the next **gapless number** per shop (`PO-0001`, from `ShopInventorySettings.nextPoNumber`, taken last in the transaction like ticket numbers). POs are never deleted, so the numbers stay gapless (C28).
2. **Lines** (1–200, one line per product): product picker (scan works), quantity ordered (1–99,999), **unit cost** (excl. tax; defaults to the product's last PO unit cost from this supplier, else the average cost), supplier SKU (defaults to the product's). Line total = qty × unit cost; PO total = Σ lines. No tax, shipping or discounts on POs (C16).
3. Header fields: expected date (optional), **note to supplier** (printed, ≤ 1,000), internal note (≤ 1,000).
4. Audit `purchase_order.created`.

**PO2. Status flow.**

| From | Action | To | Rules |
|---|---|---|---|
| DRAFT | Mark as ordered | ORDERED | ≥ 1 line; sets `orderedAt`; supplier then fixed |
| DRAFT / ORDERED | Cancel | CANCELLED | Nothing received; reason optional; `purchase_order.cancelled` |
| DRAFT / ORDERED / PARTIALLY_RECEIVED | Receive (some) | PARTIALLY_RECEIVED | Any line still short. Receiving a DRAFT marks it ordered first |
| DRAFT / ORDERED / PARTIALLY_RECEIVED | Receive (rest) | RECEIVED | Every line received ≥ ordered |
| PARTIALLY_RECEIVED | **Close without the rest** | RECEIVED | `closedShort = true`; open quantities stop counting as on order; confirmation lists the shortfall (C29) |

- DRAFT: everything is editable.
- ORDERED / PARTIALLY_RECEIVED: lines can be added, quantities changed (≥ received), unreceived lines removed, costs of unreceived quantities changed, and the dates/notes edited.
- RECEIVED / CANCELLED: read-only.
- Invalid transitions: `409 PO_STATE_INVALID`. Edits use `version` (`STALE_RECORD`).

**PO3. As a manager, I want to receive a delivery, including part of an order, so that stock and cost are right.**
1. **Receive** opens a sheet with each line: ordered, received so far, **receive now** (default = remaining; 0–99,999), **unit cost** (default = line cost; editable when the invoice differs), and "Receive all" / "Clear". Scanning a product adds +1 to its "receive now". Scanning a product not on the PO offers **Add line**.
2. Receiving more than ordered is allowed after a confirmation ("2 more than ordered"). The line shows "+2 over".
3. On **Confirm**, one transaction:
   - Creates a **receipt** (number per PO, user, time, optional note).
   - Writes one `RECEIVE_PO` movement per line with quantity > 0 at the receipt cost, and updates the average cost (§2.3).
   - Turns tracking on where off, updates `qtyReceived`, and sets the PO status.
   - Audits `purchase_order.received` (PO, receipt, lines, units).
   - The request carries an `Idempotency-Key`, so a repeated submit returns the same receipt.
4. After receiving: "Print labels for 14 received items" (§6) and "Back to PO".
5. There is **no undo**. A wrong receipt is corrected with an adjustment (reason Correction) and is visible in the movement ledger (C30).

**PO4. As an owner, I want to print a purchase order, so that I can send it to my supplier.**
1. **Print** (any status) renders a full-page document (paper = Sprint 3 setting: Letter US, A4 GB/PK):
   - Shop logo, name, address, phone, tax ID (VAT / NTN-STRN).
   - Title **"Purchase order PO-0007"**; order date (or "Draft"), expected date, our account number.
   - Supplier block.
   - Lines: supplier SKU, our SKU, description, qty, unit cost, line total.
   - Total; "Prices exclude tax"; note to supplier.
   - DRAFT prints a "DRAFT" watermark.
2. Rendered by `@repairos/print` `renderPurchaseOrder()` at the web route `/print/purchase-orders/[id]`. The browser's "Save as PDF" is the way to email it (no supplier email in the MVP, C5).

**PO5. Purchase order list.**
1. **Inventory → Purchase orders**: number, supplier, status badge, ordered date, expected date (overdue in warning colour once past and not fully received), lines, units received/ordered, total (cost roles = all `purchasing.manage` holders).
2. Filters: status (default: open = DRAFT/ORDERED/PARTIALLY_RECEIVED), supplier, date. Search by number or product.

### Edge cases
- A product is archived after being put on a PO: blocked while an unreceived line exists (PD2.5). Receiving an archived product's line is allowed if it was archived another way (e.g. via import).
- A supplier is archived with open POs: the POs continue; new POs can't choose it.
- Cost 0 on receipt (free replacement parts): allowed. The average drops accordingly, and the dialog notes it.
- Two managers receive the same PO at once: the PO row lock serialises them; the second sees the updated remaining quantities (`STALE_RECORD` if its form was based on an older version, so over-receipt by race can't happen silently).
- Line quantity reduced below received: `400 VALIDATION_FAILED`.
- The PO number counter can't be skipped: the number is taken last in the creating transaction, which rolls back as a whole.

### Data
**PurchaseOrder** (new tenant table): `id`, `shopId`, `number` (unique per shop), `supplierId`, `status` (text + CHECK), `orderedAt?`, `expectedAt?` (date), `receivedAt?`, `cancelledAt?`, `closedShort` (bool), `supplierNote?`, `internalNote?`, `totalCostMinor`, `version`, `createdByUserId`, `createdAt`, `updatedAt`. Index `(shopId, status, createdAt)`.

**PurchaseOrderLine** (new tenant table): `id`, `shopId`, `purchaseOrderId`, `position`, `productId`, `description` (snapshot name), `supplierSku?`, `qtyOrdered`, `qtyReceived` (default 0), `unitCostMinor`, `lineTotalMinor`. Unique `(purchaseOrderId, productId)`.

**PurchaseOrderReceipt** (new tenant table): `id`, `shopId`, `purchaseOrderId`, `number` (1..n per PO), `note?`, `receivedByUserId`, `createdAt`. Lines are the movements with this `receiptId`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/purchase-orders?status&supplierId&q&cursor` · `GET /api/purchase-orders/:id` | List / detail incl. receipts (cost fields omitted without `inventory.view_cost`; `purchasing.receive`-only users see non-DRAFT POs only) | `purchasing.manage` or `purchasing.receive` |
| `POST /api/purchase-orders` · `PATCH /api/purchase-orders/:id` (version; header + lines) | Create / edit | `purchasing.manage` |
| `POST /api/purchase-orders/:id/order` · `/cancel` · `/close` | Transitions | `purchasing.manage` |
| `POST /api/purchase-orders/:id/receipts` `{ lines: [{lineId, quantity, unitCostMinor?}], note? }` (Idempotency-Key) | Receive (`unitCostMinor` honoured only with `purchasing.manage` + `inventory.view_cost`; otherwise the line cost is used) | `purchasing.manage` or `purchasing.receive` |
| `GET /api/purchase-orders/:id/print-data` | Print model | `purchasing.manage` |
| `POST /api/purchase-orders/from-low-stock` `{ groups: [{ supplierId, addToPoId?, lines }] }` | §9 LS4 | `purchasing.manage` |

Errors: `PO_STATE_INVALID`, `PO_EMPTY`, `PO_LINE_LIMIT`, `PO_LINE_DUPLICATE`, `SUPPLIER_ARCHIVED`, `PRODUCT_ARCHIVED`, `STALE_RECORD`, `VALIDATION_FAILED`.

---

## 9. Low stock

### Stories
**LS1. As an owner, I want to see what's running low, so that I reorder in time.**
1. **Inventory → Products** has the stock-status chips **Low** and **Negative** with counts. "Low" includes negative (C22).
2. Each low row shows on hand, reorder point, **on order**, suggested quantity (LS4) and the preferred supplier.
3. Products whose on-hand + on order > reorder point are still listed as low (the definition stays C7) but carry the badge **"Covered by PO-0007"**.

**LS2. Dashboard tile.**
1. Given `inventory.view`, the dashboard shows **"Low stock: 7 · Out of stock: 2"** (including negative). It links to the filtered list and is hidden when the shop tracks no products. It uses `GET /api/inventory/summary`.

**LS3. Daily low-stock email.**
1. When `lowStockDigestEnabled` (default on) and the shop has ≥ 1 low or negative product, **active Owners and Managers** with a verified email (and the per-user switch on, LS3.6) receive one email per day:
   - Subject: "{Shop}: 7 products low on stock".
   - Sections: **"Used on tickets but not in stock"** (negative) and **"Low stock"**. Rows show name, SKU, on hand, reorder point, on order, preferred supplier, up to 50 per section, then "and 12 more".
   - Buttons "Open low stock" and "Create purchase orders" (links into the app, no tokens).
   - **No costs** in the email.
2. **When it is sent** (C31):
   - Where a frequent scheduler exists (worker locally / always-on hosting): the `low-stock-digest` job runs **hourly** and sends at the first run at or after **08:00 shop time**, once per shop-local date (`lastDigestLocalDate`).
   - On Vercel staging, which has only the daily cron (03:17 UTC), the daily cron's `lowStockDigest` step sends to every shop whose last digest is **≥ 20 hours old**. It is idempotent per shop-local date, so running both never sends twice.
3. **Noise rule:** skipped when the low list (product ids + on-hand) is identical to the last digest (`lastDigestHash`), unless the last digest is ≥ 7 days old (C32).
4. It is sent through the existing `EmailProvider` / email queue. In dev it lands in the file outbox; on staging with `EMAIL_PROVIDER=disabled` it is recorded in the Redis outbox and visible on `/dev/outbox` to its addressees and the shop's O/M.
5. The email template lives in `@repairos/email` (`lowStockDigestEmail`) and is escaped like the existing templates.
6. Each recipient can turn it off: in **My profile → Email** ("Daily low-stock email", per membership), or through the footer link to that page. There is no tokenised unsubscribe; this is a staff operational email (C33). Shop-wide on/off is in Settings → Inventory.

**LS4. As an owner, I want to create purchase orders from the low-stock list in one click.**
1. Given `purchasing.manage`, **Create purchase orders** (on the Low filter, the dashboard tile and the email link) opens a dialog that **groups the low products by preferred supplier**.
   - Each row shows a ticked checkbox, product, on hand, on order, and an editable **suggested quantity**.
   - Suggested quantity: `needed = (reorderPoint ?? −1) − (onHand + onOrder) + 1`, then `max(reorderQty ?? 0, needed, 1)`. Rows with `needed ≤ 0` ("Covered by open POs") start unticked. This is the pure helper `suggestReorderQty`, unit-tested.
2. Products **without** a preferred supplier form a group "No supplier". You choose a supplier for the group or leave it unticked. There is an option "Make this the preferred supplier" (needs `inventory.manage`).
3. Per group: **create a new DRAFT PO** (default), or **add to the existing draft** for that supplier when one exists ("Add to PO-0012 (draft)"; adding to an existing line increases its quantity). Unit costs default as in PO1.2.
4. **Create** makes the POs in one transaction (gapless numbers in supplier-name order). It shows "Created PO-0013, PO-0014" with links. The POs are drafts, so the owner reviews and marks them ordered.

### Edge cases
- A shop with no tracked products: no tile and no email.
- An Owner with no verified email: skipped. A deactivated membership: skipped.
- The shop timezone changes on the digest day: at most one extra digest (local date key). Acceptable.
- An email provider failure: the Sprint 1 email retry policy applies. The digest marker is set **after** the send is queued, in the same transaction as the outbox insert, so a crash re-sends at most once.

### Data
`ShopInventorySettings.lowStockDigestEnabled`, `lastDigestLocalDate`, `lastDigestHash`, `lastDigestAt`; `Membership.lowStockDigest` (bool, default true; only used for O/M).

Worker: `inventory` queue with `low-stock-digest` (hourly, `upsertJobScheduler`) and `stock-integrity-check` (daily). The API's `runDaily()` gains the steps `lowStockDigest` and `stockIntegrityCheck`.

---

## 10. CSV import and export (C9)

### Stories
**IM1. As an owner moving from a spreadsheet or another tool, I want to import my products with stock and cost, so that I start with real numbers.**
1. Given `inventory.manage`, **Inventory → Products → Import** opens the shared import wizard. It is generalised from `ImportWizard.tsx` into a component with a pluggable "kind" (services, products). The steps are **Upload → Match columns → Check → Done**; the price list keeps its current steps.
2. **Template** download with example rows. Columns: `sku, name, kind, category, barcode, price, cost, tax_class, track_stock, reorder_point, reorder_qty, supplier, supplier_sku, compatible_models, opening_stock, active`.
3. **Upload**: same file rules as PL3 (UTF-8 / UTF-8 BOM, comma or semicolon, RFC 4180, ≤ 2 MB, ≤ 5,000 data rows).
4. **Match columns**: every file column is **auto-matched** by normalised header and synonyms kept in contracts, for example:
   - `sku`: Item code, Product code, Code.
   - `barcode`: UPC, EAN, GTIN.
   - `price`: Retail price, Sell price.
   - `cost`: Cost price, Unit cost, Purchase price.
   - `opening_stock`: Stock, Qty, Quantity, On hand, In stock.
   - The synonyms also cover the export headers of RepairDesk, RepairShopr and Square where public.
   - Each file column has a selector (a RepairOS field or **Ignore**) and shows 3 sample values. `name` and `price` must be matched ("Match a column to Name to continue").
   - Here I also choose **"When the SKU already exists: Update the product / Skip the row"**.
5. **Check** (preview, nothing written) shows each row's outcome: **Create**, **Update** (changed fields listed), **Unchanged**, **Skip** (existing, Skip mode), or **Error** with per-cell messages. It also shows **row warnings** that don't block:
   - "opening_stock ignored: product already has stock history – use a stock take".
   - "cost changes average cost from 12.00 to 14.00".
   - "New supplier: Mobile Sentrix", "New category: Screens".
   - "price rounded to whole rupees".
6. Matching rules:
   - By **SKU** (case-insensitive) when present.
   - A row **without SKU** matches an active product with the same name (case-insensitive) or creates one with an auto SKU, so re-importing the same file is idempotent (C34). A name matching 2+ products is an Error.
   - Duplicate SKUs or barcodes within the file make all the rows involved Errors.
   - A barcode used by another product is an Error.
7. Values:
   - `price` in major units, in the shop's display mode.
   - `cost` in major units, excl. tax.
   - PKR: whole rupees, decimals rounded half-up with a warning.
   - `kind` part/accessory (default part); `tax_class` goods/services/exempt (default goods).
   - `track_stock` yes/no (default yes); `active` yes/no.
   - `reorder_point`/`reorder_qty`/`opening_stock` are integers in range.
   - `compatible_models` = `TYPE:Brand:Model` separated by `;` (model optional).
   - `supplier` and `category` by name, created when missing.
8. **Opening stock** applies to **Create** rows, and to Update rows whose product has **no movements yet**. It creates one `IMPORT` movement per product at the row's cost (sets the average), and turns tracking on.
9. **Import {n} valid rows** applies them in **one transaction**:
   - Products version counter `products` (`ShopCounter`): `409 STALE_RECORD` when the catalogue changed after the preview.
   - Previews expire after 30 min (`IMPORT_PREVIEW_EXPIRED`).
   - Error rows are skipped and offered as an **error CSV**.
   - Audit `products.imported` (created/updated/skipped/errors, movements, new suppliers/categories).
   - p95 < 20 s for 5,000 rows with opening stock; the wizard shows progress.

**IM2. Export.**
1. **Export** downloads all products (active and archived) in the import column order, plus **export-only** columns `on_hand`, `on_order`; the import ignores these and the Match step shows them as "Export only – ignored".
2. `opening_stock` is left empty in exports. `cost` (= average cost) is included only for `inventory.view_cost`; since `inventory.manage` is O/M, they always have it.
3. UTF-8 with BOM; CSV-injection escaping as in PL3.7.
4. Importing a shop's own export gives "0 created, 0 updated".

### Edge cases
- Header row in another language or order: the Match step handles it. A file with no header row is out of scope ("The first row must contain column names").
- Excel scientific notation in barcodes (`1.94253E+11`): Error "barcode looks like a number Excel shortened – format the column as text".
- Leading zeros lost by Excel: warning when an all-digit barcode is 11 or 12 digits long ("may have lost a leading zero").
- Negative or decimal `opening_stock`: Error.
- Two managers import at once: version counter, as PL3.
- Import into a shop where a product has an open PO line and the row sets `active = no`: Error (PD2.5).

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/products/import-template.csv` · `GET /api/products/export.csv` | Downloads | `inventory.manage` |
| `POST /api/products/import/preview` (multipart; optional `mapping` + `existing=update\|skip`) | Parse, auto-map (returns the mapping when none was given), validate | `inventory.manage` |
| `POST /api/products/import/:previewId/commit` · `GET /api/products/import/:previewId/errors.csv` | Apply / error file | `inventory.manage` |

Errors: `CSV_INVALID`, `IMPORT_PREVIEW_EXPIRED`, `IMPORT_MAPPING_INVALID`, `STALE_RECORD`.

---

## 11. Backlog items included

**BK5. Expose pickup-signature mode to front desk** (BACKLOG, Sprint 3 web fixes).
1. `TicketDetail` gains `signatureModes: { intake: 'OFF'|'OPTIONAL'|'REQUIRED', pickup: … }`, read from `ShopTicketSettings` and readable with `tickets.view`.
2. The Collect dialog shows "Customer signature required" up front when pickup is REQUIRED, and disables Collect until the customer signs. The API rule (`400 SIGNATURE_REQUIRED`) is unchanged.
3. Test: a FD user without `settings.view` sees REQUIRED before submitting. Update `docs/BACKLOG.md`.

**BK6. Record when the shop's tax mode changed** (BACKLOG).
1. `Shop` gains `taxModeChangedAt?` and `pricesEnteredIncludingTax?`, the mode **before** the change. Both are set in the `PATCH /api/shop/tax-settings` transaction when `pricesIncludeTax` changes, and **cleared** when it changes back to that earlier mode.
2. They are exposed on the shop profile / `/api/me` shop info.
3. The "prices were entered in the other tax mode" banner shows, for every user with `pricelist.manage` on the **Price list** and with `inventory.manage` on **Inventory → Products**, while the fields are set. Count = active services/products with `updatedAt < taxModeChangedAt`: "Prices are not recalculated. 12 services and 40 products were entered excluding tax."
4. **"Prices are fine"** clears the fields for the whole shop (`POST /api/shop/tax-mode-notice/dismiss`, `pricelist.manage` or `inventory.manage`) and writes audit `shop.tax_mode_notice_dismissed`.
5. The browser-local `price-mode-flip` storage is removed (old keys ignored).
6. Test: two users and two browsers see the same banner; dismissing clears it for both. Update `docs/BACKLOG.md`.

---

## 12. US / UK / PK specifics
| Topic | US | UK | PK |
|---|---|---|---|
| Product price display | Excl. sales tax | Incl. VAT | Excl. tax (configurable); whole rupees |
| Shelf/product label price | Price as stored ("$9.99") | Must be the VAT-inclusive selling price for consumers (Price Marking Order 2004). An exclusive UK shop's labels say "excl. VAT" | Price as stored, with "+ tax" when exclusive |
| Costs, POs | Excl. tax (resale purchases are usually exempt with a resale certificate) | Excl. VAT (input VAT reclaimed when VAT-registered) | Excl. GST (input tax adjustable when registered); whole rupees |
| PO paper | Letter | A4 | A4 |
| PO tax ID | — | VAT number if set | NTN / STRN if set |
| Barcodes | UPC-A common (12 digits) | EAN-13 | EAN-13; many grey-market parts have none → SKU labels |
| Digest time | 08:00 local (hourly scheduler) / ~22:17–23:17 ET on staging | 08:00 / 03:17–04:17 on staging | 08:00 / 08:17 on staging |

Foreign-currency purchasing (e.g. PK shops buying in USD) is out of scope: enter the cost converted to the shop currency.

---

## Cross-cutting contract/data changes (summary)
- **contracts:**
  - DTOs and schemas for products (extended), categories, compatible models, stock levels, movements, adjustments, counts, suppliers, POs, receipts, inventory settings and the inventory summary.
  - The product CSV row schema, `PRODUCT_CSV_COLUMNS`, header synonyms and the mapping schema.
  - Pure helpers: `weightedAverageCost`, `stockStatus`, `isLowStock`, `suggestReorderQty`, `suggestSku`, `normaliseBarcode` + `barcodeVariants`, `onOrder`.
  - `StockMovementKind` and `AdjustmentReason` enums; `TicketItem.stock`; `TicketDetail.signatureModes`; `GlobalSearchResponse.products`; `SPRINT4_ENFORCED_PERMISSIONS`.
  - New error codes, audit actions and timeline payload additions.
- **Audit actions added:** `product.cost_changed`, `products.imported`, `product_category.created/updated/deleted`, `stock.adjusted`, `stock.received_manual`, `stock_count.posted`, `stock_count.cancelled`, `supplier.created/updated/archived/restored`, `purchase_order.created/ordered/received/closed/cancelled`, `shop.inventory_settings_updated`, `shop.tax_mode_notice_dismissed`. The Sprint 3 `product.updated` gains new fields. New group `inventory` ("Inventory & purchasing"). Entity types: `Supplier`, `PurchaseOrder`, `StockCount`, `ProductCategory`. No free text or personal data in payloads.
- **db (new tenant tables, isolation test each, 11):** ProductCategory, ProductCompatibleModel, ShopInventorySettings, StockLevel, StockMovement, StockCount, StockCountLine, Supplier, PurchaseOrder, PurchaseOrderLine, PurchaseOrderReceipt. Changes to Product, TicketItem (`stockedQuantity`, `unitCostMinor`, enum values), Shop (BK6), Membership (`lowStockDigest`), ShopCounter row `products`, and idempotency keys with a scope (or a sibling table).
  - Migration: `trackStock = false` for existing products; copy the Sprint 3 compatible device into `ProductCompatibleModel`; create `ShopInventorySettings` per shop; no stock levels created.
  - `stock_movements` grants: SELECT/INSERT only.
- **api:** an `inventory` module (stock helper, adjustments, counts, movements, summary, lookup), a `purchasing` module (suppliers, POs, receipts, from-low-stock), the product CSV service, ticket-line/cancel/reopen hooks into the stock helper, global search products, the digest + integrity steps in `runDaily`, and BK5/BK6.
- **worker:** `inventory` queue (`low-stock-digest` hourly, `stock-integrity-check` daily).
- **web:** the Inventory section (products, product page, movements, stock take, POs, receive sheet, suppliers), Settings → Inventory, the generalised import wizard with a Match step, part picker stock badges, line stock warnings, the Cancel dialog return-to-stock list, margin hint, dashboard tile, scan routing, My profile email switch, BK5/BK6 UI.
- **print:** `renderProductLabels` (2 sizes), `renderPurchaseOrder` (A4/Letter).
- **email:** `lowStockDigestEmail`.

## Lock order (extends `packages/db/README.md`)
New levels sit **between ticket items (4b) and devices (5)**, plus a counter level after 6. Rows of one level are locked in one statement sorted by id; product-keyed rows are sorted by `productId`.

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 1b | `shop_counters` row `products` (catalogue version) | `FOR UPDATE`, first statement | product create/edit/archive, product import commit (like `pricelist` for services) |
| 4b | `ticket_items` (Sprint 3) | as Sprint 3 | line writes, cancel, reopen |
| 4c | `suppliers` | `FOR SHARE` when a PO/product points at one; `FOR UPDATE` on supplier edit/archive | PO create/edit, from-low-stock, supplier writes |
| 4d | `purchase_orders` **or** `stock_counts` (one per transaction) | `FOR NO KEY UPDATE` | PO edit/transition/receive; count line save/post/cancel |
| 4e | `purchase_order_lines` / `stock_count_lines` | `FOR UPDATE`, sorted by id | receive, PO edit, count post |
| 4f | `products` | `FOR NO KEY UPDATE`, sorted by id; **only** when cost/tracking/fields change | receive (average cost), opening stock, tracking auto-on, product edit, import |
| 4g | `stock_levels` | conditional `UPDATE … RETURNING` / `FOR UPDATE`, sorted by productId | every movement (`applyStockMovements`) |
| — | `stock_movements` | insert only (no lock) | every movement |
| 6b | `shop_inventory_settings` row | `UPDATE` (last) | PO number, SKU counter, digest marker, Settings → Inventory |

Per path:

| Path | Locks |
|---|---|
| Ticket part add/change/remove | ticket → ticket items → stock levels |
| Ticket cancel | statuses → customer → ticket → ticket items → stock levels → device |
| Ticket reopen | status → customer → ticket → ticket items → stock levels |
| PO create / from low stock | suppliers (share) → POs (insert) → settings (number) |
| PO receive | PO → PO lines → products → stock levels |
| Manual receive / adjust | products (receive only) → stock levels |
| Count save / post | count → count lines → products (tracking auto-on) → stock levels |
| Product import commit | `products` counter → suppliers/categories (insert) → products → stock levels → settings (SKU counter) |
| Product create/edit | `products` counter → product → stock levels (opening stock) → settings (SKU counter) |

Ticket paths never lock products: the cost snapshot is read without a lock, which is fine because it is a snapshot. No inventory path takes a ticket lock after a stock level, so ticket and inventory paths cannot form a cycle.

## Definition of Done for Sprint 4
- [ ] **Ledger:** every stock change is a movement; `Σ movements = onHand` asserted across the API suite; `stock_movements` has no UPDATE/DELETE grant (test); integrity check logs mismatches.
- [ ] **Tickets:** add/increase/decrease/remove/cancel/reopen move stock exactly once, including a service's included parts. The return-to-stock choices work. `preventNegativeStock` blocks adds atomically (20-parallel concurrency test). Sprint 3 lines are unchanged (migration test).
- [ ] **Costing:** `weightedAverageCost` unit tests (§2.3.6); receive updates the average; ticket lines snapshot cost; **no cost field reaches FD/T** from any endpoint (contract test per route).
- [ ] **POs:** gapless numbers under concurrency; state machine tests for every allowed/refused transition; partial, over and close-short receipts; idempotent receive (same key twice → one receipt); print renders on A4 and Letter (Playwright screenshot).
- [ ] **Low stock:** status helper tests; tile; digest sent once per shop-local day (DST and timezone tests), noise rule, O/M only, no costs, visible in the staging outbox; create-POs-from-low-stock grouping and suggestion tests.
- [ ] **Stock take:** delta-from-expected-at-count posting, uncounted rule, one open count per shop.
- [ ] **CSV:** auto-mapping with synonyms, update/skip modes, opening stock only once, idempotent re-import of an export, error CSV, CSV injection, 5,000-row commit within the target.
- [ ] **Barcodes/labels:** lookup barcode→SKU with leading-zero variants; scan routing in search, scan-anywhere, part picker, PO receive and count (Playwright with simulated wedge input); labels render in both sizes with Code 128 of barcode or SKU.
- [ ] **Backlog:** BK5 and BK6 done with tests; `docs/BACKLOG.md` updated.
- [ ] Tenant isolation tests for the 11 new tables; cross-shop 404 for products, suppliers, POs, counts and movements.
- [ ] Permissions: every new route declares its permission; API tests for FD (no adjust, no PO, no cost) and T (same; can use parts).
- [ ] ROADMAP Definition of Done (Astryx only, axe, 1024 px, CI green, code review, docs/changelog incl. `packages/db/README.md` lock order).

## Riskiest items (in order)
1. **Stock correctness under concurrency and retries.** Every line path (service with included parts, quantity change, remove, cancel, reopen) must call the one helper, and transaction retries must not double-count. Mitigation: one helper and the invariant assertion in every test.
2. **Cost leakage.** Cost appears in many DTOs (products, movements, POs, lines, CSV). Mitigation: strip at the DTO mapper with a per-route contract test.
3. **Migration of Sprint 3 parts** (tracking off, compat copy) without changing any existing quote.
4. **CSV import at 5,000 rows with movements in one transaction** (time and lock duration on Neon). Batch inserts; measure early.
5. **Digest timing on Vercel** (daily cron only) and "exactly once per day".
6. **Scope:** 11 tables, two new API modules, a stock take and a generalised wizard. Watch the cut order.

**Cut order if the sprint slips** (first cut first):
1. The CSV **Match columns** UI (keep auto-matching by header + synonyms; unmatched columns are reported).
2. Labels from a PO receipt (keep labels from the product page/list).
3. "Add to existing draft PO" in LS4 (always a new draft).
4. The digest noise rule and the per-user switch (keep the shop toggle).
5. The compatible-models list (keep the Sprint 3 single compatible device).
6. The **stock take** (keep the single-product "Set counted quantity").
7. PO print (POs still work in-app).

**Never cut:** the ledger + same-transaction on-hand, ticket deduct/return, cost stripping, gapless PO numbers, idempotent receive, tenant isolation tests, BK5.

---

## Decisions

### Given by the tech lead (recorded as C1–C12)
| # | Decision |
|---|---|
| C1 | **One stock level per product per shop** (1 location in the MVP). `StockLevel` and `StockMovement` carry `locationId` = the shop's primary `Location`, so Phase 2 multi-location adds rows, not a ledger rewrite. No location UI. |
| C2 | Stock changes **only** through an append-only `StockMovement` (RECEIVE_PO, MANUAL_RECEIVE, TICKET_USE, TICKET_RETURN, ADJUSTMENT with reason, COUNT, IMPORT); on-hand is maintained in the same transaction; user actions are audit-logged. |
| C3 | Adding a stocked part line **deducts immediately**; removing it, reducing its quantity or cancelling the ticket returns it. **Negative stock is allowed** with a warning; the shop setting "Prevent selling below zero" (default off) blocks it. |
| C4 | **Weighted average cost**, updated on receiving; cost is snapshotted on ticket part lines; cost/margin visible only with **`inventory.view_cost`** (existing key, O/M). |
| C5 | Serialized/IMEI stock, transfers, supplier catalogues and emailing POs are deferred (Phase 2 / after launch, see "Deferred"). |
| C6 | Product fields: name, SKU (unique, auto-suggested), barcode (optional, unique when set, scannable everywhere), category, kind, cost, price, tax class, track stock, reorder point, reorder quantity, preferred supplier, compatible models, active/archived. |
| C7 | Low = tracked and on-hand ≤ reorder point; Low filter, dashboard tile, daily email to O/M through the existing cron + email outbox; one-click POs from low stock grouped by preferred supplier. |
| C8 | PO statuses DRAFT → ORDERED → PARTIALLY_RECEIVED → RECEIVED, or CANCELLED (from DRAFT/ORDERED with nothing received); partial per-line receiving with cost; RECEIVE_PO movements; average cost update; gapless PO numbers; printable PO; no supplier email. |
| C9 | Product CSV import on the import-wizard pattern (upload → map → preview with row errors → import), idempotent by SKU with update/skip chosen by the user, opening stock as IMPORT movements; CSV export of products. |
| C10 | Code 128 product labels on the Sprint 3 label sizes, with quantity, from the product page and from a received PO. |
| C11 | Single-product adjustment with required reason, and a simple stock take (count → review variances → post as COUNT movements). |
| C12 | The PKR whole-rupee rule and tax-inclusive/exclusive behaviour apply to product prices. |

### Open questions resolved (analyst, C13–C37)
| # | Decision | Reason |
|---|---|---|
| C13 | `StockLevel` is a table (not a column on Product), keyed `(shopId, productId, locationId)`. | It is the C1 extension point; one row per product today. |
| C14 | `RESERVED` stock state is **not** added (Sprint 3 B11 mentioned it); lines are `NOT_TRACKED`, `CONSUMED` or `RETURNED`, with `stockedQuantity`. | C3 deducts immediately; reservation would add a second state machine for no MVP gain. |
| C15 | Average cost is stored at minor-unit precision (PKR may hold paisa) and **shown** in whole rupees; entered PKR costs are whole rupees. | Rounding the stored average to whole rupees would drift over many receipts. |
| C16 | **Costs and POs are always excluding tax**, with no tax, shipping or discount on POs. | Registered shops reclaim input VAT/GST, and US resale purchases are usually untaxed; landed cost is out of scope. |
| C17 | *(Amended by R1: new key `purchasing.receive` for O/M/FD.)* **No other new permission keys or grant changes**. Adjust/count/manual receive = `inventory.adjust`; suppliers/POs/receiving = `purchasing.manage`; parts on tickets = `tickets.edit` + `inventory.use_parts`; product CSV = `inventory.manage` (not `data.import`); labels = `inventory.view`; settings = `settings.manage`. | The matrix is fixed and snapshot-tested (D3, B1); every need maps onto an existing key. |
| C18 | Cost fields are **absent** (not null) from DTOs without `inventory.view_cost`; checked per route by a test. | A UI-only hide leaks through the network tab and CSV. |
| C19 | Sprint 3 parts migrate with **tracking off**. New products default **tracking on**. Tracking turns on automatically on the first receive, count, opening stock or import with stock. | Avoids showing every existing part as negative the first time it is used. |
| C20 | No "service" product kind. Kinds stay PART / ACCESSORY; labour stays in the price list (`Service`); untracked products cover non-stock items. | Consistent with the Sprint 3 Product/Service split. |
| C21 | Movements are the stock audit trail. The audit log gets **one entry per user action** (adjust, receive, count post, import), not per ticket line, because ticket use and return are already on the ticket timeline and in the ledger. | Avoids doubling audit volume with no extra information. |
| C22 | A tracked product with **negative** on-hand counts as low even without a reorder point ("Owed to tickets"). A **null reorder point** otherwise means "never low". The default reorder point is empty. | Negative stock always needs ordering. Defaulting to 0 would flood digests with one-off parts. |
| C23 | Cancel offers **per-line "Return to stock"** (default ticked); remove/decrease asks "Return to stock?" (default yes). **Reopen** of a cancelled ticket re-deducts returned lines and is never blocked by "Prevent selling below zero"; the setting applies to adds and increases (and Sprint 5 sales). | Parts broken during a repair are real usage. A reopen restores a previous state. |
| C24 | A stock take posts **counted − expected-at-count** per line, keeping ticket use that happened during the count; uncounted lines are skipped unless "Set uncounted to 0" is ticked; one open count per shop. | The standard way to count without closing the shop; skipping uncounted lines avoids zeroing stock by accident. |
| C25 | Scan resolution: ticket number → product barcode → product SKU → search. Lookup is exact and case-insensitive, strips AIM prefixes, and tries a ±1 leading zero for 12/13-digit numeric codes. | Keeps Sprint 3 ticket scanning first. UPC-A vs EAN-13 is the most common mismatch. |
| C26 | Receipts, adjustments and manual receives take an **Idempotency-Key** (Sprint 2 key pattern with a scope), purged by the existing daily job. | A double submit on slow Wi-Fi must not double the stock. |
| C27 | Product label prints are not logged (no timeline/audit). | They have no customer or evidence value, unlike ticket prints. |
| C28 | PO numbers are assigned **at creation** as `PO-` + 4-digit zero-padded number (fixed prefix), and POs are never deleted, only cancelled. | Gapless like ticket numbers; a configurable prefix isn't needed. |
| C29 | An extra action, **"Close without the rest"**, moves a PARTIALLY_RECEIVED PO to RECEIVED (`closedShort`). Over-receiving is allowed after a confirmation. A DRAFT can be received directly. | Suppliers short-ship and over-ship; walk-in purchases skip the ordered step. |
| C30 | There is no receipt undo; corrections are adjustments. Receipts are grouped in `PurchaseOrderReceipt` (used for labels and history). | Keeps the ledger append-only and simple. |
| C31 | **Digest time:** 08:00 shop time when an hourly scheduler exists (worker); on Vercel staging the single daily cron (03:17 UTC) sends to shops whose last digest is ≥ 20 h old; once per shop-local date. | Vercel Hobby allows only daily crons. See "For the tech lead". |
| C32 | The digest is skipped when the low list is unchanged since the last one, unless that was ≥ 7 days ago. It contains no costs. | Reduces identical daily emails; emails get forwarded. |
| C33 | Digest recipients are active O/M with a verified email; per-membership switch in My profile; no tokenised unsubscribe. | Operational staff email; O/M own reordering. |
| C34 | CSV rows without SKU match by exact name (else they are created with an auto SKU). Opening stock is applied only to new products or products with no movements. Cost on Update sets the average cost (with a warning). Missing suppliers and categories are created. | Shop spreadsheets often lack SKUs; re-imports must not double stock. |
| C35 | The import wizard is **generalised** (kind = services | products) and gains a **Match columns** step with auto-mapping from header synonyms. The price list keeps its current flow. | C9 asks for mapping; a shared component lets Sprint 7 add customer import. |
| C36 | Categories are a flat per-shop list; compatible models are a child table (0–20) that replaces the Sprint 3 single compatible device (copied by migration, old columns dropped in Sprint 6). | Filters and reports need a stable category; parts often fit several models. |
| C37 | BK6: the shop stores `taxModeChangedAt` + `pricesEnteredIncludingTax`; the banner shows to every price-list/inventory manager until the mode is flipped back or someone clicks "Prices are fine" (shop-wide, audited). Count = items with `updatedAt` before the change. | One reliable banner for every user and browser. |

## Tech-lead rulings (2026-12-23)
- **R4 Screen-spec gaps:** `docs/screens/sprint4.md` §21 (G1–G23) and §22 (contract asks) are accepted as written and are part of this story: supplier name visible to all (linked for managers), SKU-change warning without print history, `/profile` page with the per-user digest switch, the extra endpoints and summary/list/quote fields, tile counts Low incl. negative.
- **R1 Front desk receives deliveries: yes.** New key `purchasing.receive` (O, M, FD), receive-only, no costs, see §0 and §8. Amends C17.
- **R2 Digest timing: accepted as designed (C31).** Staging on Vercel Hobby uses the daily catch-up; an hourly cron (Vercel Pro) is on the pre-launch list in docs/BACKLOG.md.
- **R3 Customer CSV import: Sprint 7** ("data import help") on the wizard generalised here. Added to docs/BACKLOG.md.
