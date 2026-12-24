# Sprint 6: Reports, billing, polish

**Goal: "Ready to charge."** The owner sees how the shop is doing (sales, payments, tax, margin, tickets, technicians, stock, cash) in **reports** that agree with the invoices to the penny, and can **export them to CSV** for the accountant. RepairOS starts **charging shops**: every new shop gets a **14-day free trial with no card**, then subscribes to the **Standard plan** through **Stripe Checkout**, manages the card and invoices in the **Stripe Customer Portal**, and can buy **SMS bundles**. When a trial ends or payments stop, the shop goes **read-only**: nobody is locked out of their own data or exports. The app gets the **polish** a paying customer expects: a useful dashboard, empty states everywhere, consistent loading and errors, fast lists, and an accessibility sweep.

**Already done (not repeated here):**
- **Sprint 1:** the fixed permission matrix with **`reports.view`**, **`reports.export`** (O, M) and **`billing.manage`** (Owner only) already defined but not yet enforced; the **seat limit** (`SEAT_LIMIT = 5`, active members + pending invites, checked under a shop lock, `403 SEAT_LIMIT_REACHED`); the shop cap (`SHOP_OWNED_LIMIT` 3, 5 creations per hour); the audit log; the shop's timezone, locale and currency.
- **Sprint 2:** ticket status categories (OPEN / WAITING / READY / CLOSED) and system roles (INITIAL / COLLECTED / CANCELLED); the `status_changed` and `assigned` timeline events; `createdAt` / `closedAt` on tickets; the dashboard summary (`GET /api/dashboard`); keyset cursor paging on the ticket and customer lists; global search.
- **Sprint 3:** the messaging pipeline and **SMS allowance** (`SMS_SEGMENTS_TRIAL` 50, `SMS_SEGMENTS_PLAN` 300, `BILLING_ASSUME_PAID`, per-shop override `smsMonthlyAllowance`, overflow of 50 for manual SMS, 80 % / 100 % owner emails, `sms_usage_months`); the email pipeline and the staging Redis outbox.
- **Sprint 4:** the stock ledger (`stock_movements` with `onHandAfter`, `unitCostMinor`, `avgCostAfterMinor`), weighted average cost on `products.costMinor`, `reorderPoint` / `reorderQty` / `preferredSupplierId`, purchase orders, the low-stock digest, cost stripping without **`inventory.view_cost`**.
- **Sprint 5:** everything §12 of `sprint5-pos-and-money.md` stored for reports: `businessDate` on invoices, payments, refunds, cash movements and sessions (E33); per-line tax snapshots on invoice and refund lines; tenders with kind and method label snapshot; `unitCostMinor` per invoice line; `technicianUserId` on ticket invoice lines and `createdByUserId` on invoices; category and line kind on invoice lines; line and order discounts with reasons; voids and refunds with reasons and restocked units; closed register sessions with expected / counted / over-short and the stored Z-report; warranty claims; `issuedAt`. The dashboard **Sales today** tile (G14 definition).

**Deferred and why:**
- **Background (async) exports, scheduled or emailed reports** → after launch. A one-year export of a 1–3 location shop is tens of thousands of rows and streams in seconds (F14). Async would need a file store, links that expire and a second Vercel Queue consumer for something no pilot needs yet.
- **Report rollup tables / caching** → after launch. Indexed aggregate queries meet the targets at pilot volumes (§8). Add rollups only if the slow-query log says so.
- **UK VAT return (MTD) boxes, the UK cash accounting scheme, US sales-tax filing by jurisdiction, PK FBR / provincial returns** → Phase 2 (accounting integrations). The tax summary reconciles to invoices and credit notes on the **invoice basis** (F9). It is the accountant's input, not a filing.
- **PDF reports** → after launch. Every report has a print-friendly view, and the browser can "Save as PDF" (same reasoning as Sprint 5 invoices).
- **Custom report builder, saved filters, comparison periods** (except the dashboard's "vs last week"), **commission calculation**, **technician self-stats ("My stats")** → after launch.
- **Metered SMS overage** → not planned. Bundles are prepaid (F31), so a shop never gets a surprise bill.
- **Annual → monthly switch in the app, more plan tiers, coupons managed in the app** → after launch. Annual → monthly goes through support (F27). Stripe promotion codes work at Checkout (F25).
- **Local Pakistani payment methods for the subscription** (JazzCash, Easypaisa, bank transfer) → Phase 2 (MARKETS.md). Pilots who can't pay by card get a **complimentary** period set by support (F35).
- **Multi-location plan / tier** → Phase 2 #4. The plan stays at 1 location (F29).
- **A platform admin back office** → after launch. Support actions this sprint are CLI scripts (F35).
- **Deleting a shop (and cancelling its subscription with it)** → after launch. `shop.delete` stays unenforced. Data retention after cancellation is an open question (Q4).
- **Our own dunning emails** → not planned. Stripe sends payment-failed and card-expiring emails (F23). RepairOS sends only the trial reminders, which Stripe can't send because the trial lives in our app (F18).
- **Charts beyond one** → after launch. Reports are tables first. The sales summary gets one bar chart if Astryx ships a chart component; otherwise it stays a table (cut item).

Roles: **O** = Owner, **M** = Manager, **FD** = Front desk, **T** = Technician.

Conventions (same as Sprints 1–5):
- Timestamps are stored in UTC and shown in the shop's timezone and locale. Money reports group by the stored shop-local **`businessDate`** (E33). Ticket and stock reports have no `businessDate` and convert timestamps with the shop's **current** timezone (F6).
- Money is integer minor units plus the shop currency. **Reports only add up stored amounts.** They never recompute tax, discounts or rounding. Ratios (margin %, warranty return rate) and medians come from pure helpers in `packages/contracts` with unit tests.
- **Reports are read-only.** Every report runs in one `READ ONLY` transaction at `REPEATABLE READ`, so the rows and totals of one response come from the same snapshot (F12).
- Every new tenant table has `shopId`, goes through the scoped client, has an RLS policy and an isolation test. Every report endpoint gets a cross-shop test (§8.3).
- Errors use the existing `ApiError` shape. New `code`s are listed per area.
- Side effects (emails, Stripe calls) run **after commit**, or **outside** any database transaction for Stripe calls that create objects (§B5).
- Lock order: see the end of this document.

---

## 0. Permissions for this sprint

**No new permission keys.** Three Sprint 1 keys get their first enforced meaning: `reports.view`, `reports.export` and `billing.manage`. No grant changes. A read-only shop removes write access from every role, Owner included, except for the allow-list in §B6 (F20).

| Key | Sprint 6 meaning | O | M | FD | T |
|---|---|---|---|---|---|
| `reports.view` | The **Reports** section and every report on screen (§1–§7), print view, the owner dashboard tiles (§P1). The Sprint 5 meaning (expected cash, session history, Sales today) is unchanged | ✓ | ✓ | — | — |
| `reports.export` | **CSV export** of any report the user can see (§7) | ✓ | ✓ | — | — |
| `inventory.view_cost` | **Cost, COGS, margin and inventory value at cost** columns in reports and their CSVs. Without it they are left out of the response and the CSV (not shown as blank) | ✓ | ✓ | — | — |
| `billing.manage` | **Settings → Billing**: subscribe, open the Customer Portal, switch to annual, change extra users, buy SMS bundles, see billing details | ✓ | — | — | — |
| (any member) | The **billing state** needed for banners: trial days left, read-only and why, "Ask the owner to subscribe" (`GET /api/billing/status`, limited fields) | ✓ | ✓ | ✓ | ✓ |
| `tickets.view` | Dashboard ticket tiles as today, plus the "Waiting for pickup > 3 days" list (§P1) | ✓ | ✓ | ✓ | ✓ |

Special rules:
- **Technicians and front desk see no reports** in the MVP. A technician's own stats are deferred.
- **Managers can't see or change billing.** They see the same banners as everyone, with "Ask the owner to subscribe" instead of a button. If a shop has several owners, all of them have `billing.manage`.
- **Cost needs both keys.** A report with cost columns needs `reports.view` for the report and `inventory.view_cost` for the cost columns. Today both are O/M, but the check is separate so a future role split stays safe.

Contracts:
- Add `SPRINT6_ENFORCED_PERMISSIONS` = `reports.view`, `reports.export`, `billing.manage`. Update the JSDoc of those three keys. Update the permission snapshot test deliberately. No data migration.

---

# Part A: Reports

## 1. The Reports section and shared rules

### Stories
**RP1. As an owner, I want one place for my numbers, so that I don't have to piece them together from invoices.**
1. Given `reports.view`, the sidebar **Reports** (replacing the `ComingSoon` page at `/reports`) shows the report list in groups:
   - **Money:** Sales summary (§2.1), Payments by method (§2.2), Tax summary (§2.3), Sales by item (§2.4), Staff sales (§2.5), Refunds and voids (§2.6), Money owed (§2.7).
   - **Repairs:** Tickets and turnaround (§3.1), Technician performance (§3.2).
   - **Stock:** Inventory value (§4.1), Low stock (§4.2).
   - **Cash:** Register sessions and variance (§5).
2. Each report has its own page (`/reports/sales`, `/reports/payments`, `/reports/tax`, `/reports/items`, `/reports/staff`, `/reports/refunds`, `/reports/owed`, `/reports/tickets`, `/reports/technicians`, `/reports/inventory-value`, `/reports/low-stock`, `/reports/registers`). The filters are in the URL, so a link or a browser bookmark reopens the same view.
3. Each report page shows: the title, the filters, a one-line **definition** ("Invoices issued in the period, excluding voids, minus credit notes issued in the period. Amounts as charged."), the totals first, then the rows, then **Export CSV** (with `reports.export`) and **Print**.
4. Without `reports.view`, `/reports` shows the Sprint 1 "You don't have access" page and the API answers `403 FORBIDDEN`.

**RP2. As an owner, I want to pick a period in my shop's own days, so that "yesterday" means my yesterday.**
1. Date filters are **shop-local dates**, inclusive at both ends (`from`, `to` as `YYYY-MM-DD`).
2. **Presets:** Today, Yesterday, This week, Last week, This month, Last month, Last 30 days, This year, Custom. "Today" is today in the shop's timezone. Weeks start on **Sunday for US** and **Monday for GB and PK** (from the shop locale) (F5).
3. Presets are worked out by one pure helper, `resolveReportRange(preset, todayLocal, weekStartsOn)`, in contracts. The API receives only `from` / `to`. The preset is kept in the URL for the label ("This month: 1–24 Dec 2026").
4. **Maximum range:** 366 days for every report (`400 REPORT_RANGE_TOO_LONG` "Pick up to one year."). `to` before `from` is `400 INVALID_DATE_RANGE`. Dates before the shop was created are allowed (they just return nothing). Future dates are allowed and return nothing.
5. **Group by** (where a report offers it): Day, Week, Month. Week and month buckets follow the same week start and calendar months.
6. Default period for every report: **This month**.

**RP3. Shared filters.**
1. **Staff:** a member of the shop, active or deactivated (deactivated members are listed as "Sara K. (inactive)"). What "staff" means is stated per report (salesperson, technician, closer).
2. **Payment method:** Cash, Card, or one of the shop's Other methods, including switched-off methods that have payments in the period. Matched on `method` + `otherMethodId`, not on the label text.
3. **Register:** active or archived registers.
4. **Category** and **line kind** (service / part / accessory / custom) for item reports.
5. An empty result shows the report's empty state (§P2): "No sales in this period" with "Try a longer period".

### Data and API
- Contracts: `ReportKey` enum; `ReportQuery` (from, to, groupBy?, staffUserId?, method?, otherMethodId?, registerId?, categoryId?, lineKind?); a `ReportMeta` block on every response (`from`, `to`, `timezone`, `currency`, `generatedAt`, `filters`, `definitionVersion`); one response schema per report with `totals` and `rows`.
- `GET /api/reports/:key?…` → JSON. `GET /api/reports/:key/export.csv?…` → CSV (§7).
- Errors: `REPORT_RANGE_TOO_LONG`, `INVALID_DATE_RANGE`, `REPORT_NOT_FOUND`, `FORBIDDEN`, `VALIDATION_FAILED`.

---

## 2. Money reports

### Counting rules (one table, used by every money report and by the dashboard)
| Record | Counted where | Rule |
|---|---|---|
| **Invoice** (not void) | Sales, tax, items, staff, technicians | On its own `businessDate`, with its stored line amounts |
| **Voided invoice** | **Refunds and voids** only (and the Z-report) | Left out of all sales, tax and margin totals, **even if voided on a later date** (F7). It never happened as a sale |
| **Credit note** (invoice refund) | Sales, tax, items, staff, technicians | **Subtracted** on the credit note's own `businessDate`, not the invoice's (F8). Lines at their stored refund amounts and original tax rate |
| **Deposit** (payment kind DEPOSIT) | **Payments** only (money in) | Not a sale and carries no tax (E23). It becomes part of a sale when the invoice is issued |
| **Deposit applied** at checkout | Nowhere as money | The invoice already counts as a sale; the deposit was already counted as money in when it was taken. Shown as a memo line in Payments |
| **Deposit return** (DEPOSIT_RETURN) | **Payments** (money out) | Also listed in Refunds and voids, with no credit-note number |
| **Payment of a voided invoice** | Nowhere | The void gave the money back. Left out of Payments, listed under the void |
| **Cash rounding** (`roundingMinor`) | **Payments**, as its own row under Cash | Never changes sales or tax (E7) |
| **Balance due** | **Money owed** | A sale with money owed is still a sale on its issue date |
| **Zero-total invoice** ("No charge") | Counted in invoice count; amounts 0 | So warranty and no-charge work shows up in counts |
| **Pay-in / pay-out** | **Register sessions** only | Not sales, not payments |

### 2.1 Sales summary
**SR1. As an owner, I want sales by day, so that I see how the shop is doing.**
1. Rows per bucket (day / week / month): **Invoices** (count), **Gross sales** (Σ `grossSubtotalMinor`), **Discounts** (Σ line + order discount), **Net sales excl. tax** (Σ `subtotalMinor`), **Tax** (Σ `taxTotalMinor`), **Total incl. tax** (Σ `totalMinor`); then **Refunds** (count of credit notes, Σ net, Σ tax, Σ total); then **Net after refunds** (net sales − refund net; and total − refund total). With `inventory.view_cost`: **COGS** and **Gross profit** (§2.4 rule) and **Margin %**.
2. A totals row for the whole period. Average sale = total incl. tax ÷ invoices (shown when invoices > 0).
3. **Inclusive-price shops (UK):** the same columns, because invoices store net and tax separately either way. The definition line says "Net sales excl. VAT".
4. Filters: period, group by, register, salesperson.
5. **Reconciliation:** for any period, Σ row totals = the totals row = Σ the invoices' and credit notes' stored columns in plain SQL (test).

### 2.2 Payments by method
**SR2. As an owner, I want money taken by payment method, so that I can match cash and card to the bank.**
1. One row per method (Cash, Card, each Other label), grouped by day when chosen: **Sales payments** (SALE), **Deposits taken** (DEPOSIT), **Refunded** (REFUND, negative), **Deposits returned** (DEPOSIT_RETURN, negative), **Net**. Cash also shows **Cash rounding** and **Change given** as memo columns (change is already netted in `amountMinor`).
2. Totals row. Memo lines: "Deposits applied to invoices in this period: $350.00" and "Owed at the end of the period: see Money owed".
3. Money is counted on the **payment's** `businessDate` (when the money moved), not the invoice's.
4. The definition line explains the difference: "Money that moved in the period. Sales are on the Sales summary."
5. Filters: period, group by, method, register, staff (who took the payment).

### 2.3 Tax summary
**SR3. As an owner, I want tax collected per rate, so that my accountant can file.**
1. One row per **tax rate snapshot** (rate name + `rateMilliPct` + tax class): **Taxable net**, **Tax**, from invoice lines (non-void, by invoice `businessDate`) **minus** refund lines (by credit note `businessDate`). Separate rows for **0 % rates** and **Exempt** lines (net only). A rate renamed or archived later keeps its old row, because the name is snapshotted.
2. **Totals:** net and tax. **Reconciles exactly:** Σ tax rows = Σ invoice `taxTotalMinor` − Σ refund `taxMinor` for the period, and Σ net rows (incl. 0 % and exempt) = Σ invoice `subtotalMinor` − Σ refund `netMinor` (test, every market).
3. **Market views** (the same data, grouped differently):
   - **US:** by rate name ("NY combined 8.875 %"), plus "Not taxed" (0 % / exempt). Labour taxed at 0 % shows as its own row.
   - **UK:** "VAT on sales" by rate (20 %, 5 %, 0 %, Exempt), with the totals labelled "Net sales excl. VAT" and "Output VAT". A note says: "This is not a VAT return. Your accountant uses these totals for boxes 1 and 6." No box numbers are computed (F9).
   - **PK:** two groups, **Goods (GST)** and **Services (provincial sales tax)**, each with its own subtotal, because they are filed separately. The services group shows the rate name the shop entered (e.g. "Punjab services 16 %").
4. **Invoice basis only:** tax is counted when the invoice is issued, not when it is paid. The definition says so.
5. With **cost** and no other filters: none (tax has no cost).
6. Filters: period, group by (Day / Month / none, default none).

### 2.4 Sales by item
**SR4. As an owner, I want to see what sells and what earns, so that I stock and price the right things.**
1. One row per **product or service** (or custom line, grouped as "Custom lines"): kind, category, **Quantity sold**, **Quantity refunded**, **Net sales** (invoice line net − refund line net), and with `inventory.view_cost`: **COGS**, **Gross profit**, **Margin %**.
2. **Group by category** instead of item (toggle). Uncategorised items in "No category".
3. **COGS rule (F10):** COGS = Σ (`unitCostMinor` × quantity) of invoice lines **minus** Σ (`unitCostMinor` × `restockedQuantity`) of refund lines. Goods that came back to stock leave COGS; goods refunded without restock (a faulty part fitted in a device) stay a cost.
   - **Service lines** have no cost of their own: COGS 0 (labour is not COGS; their parts are separate included lines).
   - **Part, accessory or custom lines with no cost** (`unitCostMinor` null): left out of COGS and margin and counted as "Cost unknown: 3 lines, $45.00 net". Margin % is computed only over lines with a known cost and says so ("Margin on lines with a known cost").
   - **Warranty lines** (price 0, `warrantyClaim`) bring cost with no sales: they lower margin. Their cost is also shown as **Warranty cost** (§3.2).
4. Ticket and retail sales are both included. A **line kind** filter separates repairs (service + parts on tickets) from retail (lines without a ticket).
5. Sort by net sales (default), quantity, or gross profit. Top 500 rows on screen with "Export CSV for all rows".
6. Filters: period, category, line kind, salesperson.

### 2.5 Staff sales
**SR5. As an owner, I want sales, discounts, refunds and voids per person, so that I know who does what at the till.**
1. One row per **salesperson** (`invoices.createdByUserId`): **Invoices**, **Net sales**, **Discounts given** (line + order, on their invoices), **Discount %** of gross, **Refunds issued** (count and total, by `refunds.createdByUserId`), **Voids** (count and total, by who voided), **Payments taken** (count and total, by `payments.createdByUserId`).
2. Line discounts set on a ticket before checkout are attributed to the person who **checked out** (the invoice creator), because that is what is stored. The definition line says so (F11).
3. Totals row. Filters: period, staff.

### 2.6 Refunds and voids
**SR6. As an owner, I want a list of every refund and void, so that I can spot problems.**
1. One row per **credit note**, **deposit refund** and **voided invoice** in the period (credit notes and deposit refunds by their `businessDate`, voids by the voided invoice's `businessDate`): date, document number (CN-00007 / deposit refund / INV-00042 VOID), original invoice, customer (bill-to snapshot, "Walk-in"), reason, note (first 80 characters), amount, money out per method, restocked units, user.
2. Totals: count and amount by type; by reason.
3. Filters: period, type (refund / deposit refund / void), staff, reason.
4. Cursor-paged on screen (50 per page). The CSV has every row.

### 2.7 Money owed
**SR7. As an owner, I want to know who owes me money, so that I can chase it.**
1. A **snapshot as of now** (no date range): every non-void invoice with `balanceDueMinor > 0`: number, issue date, customer, total, paid, balance due, **days outstanding**, unpaid reason.
2. Totals and **age buckets**: 0–30, 31–60, 61–90, over 90 days.
3. Row → the invoice (Take payment there).
4. Filter: customer search, age bucket.

---

## 3. Repair reports

### Ticket timing data (new, F13)
Status history lives in `ticket_events`, which is fine for one ticket but slow to aggregate. The ticket gets two set-once columns:
- **`firstReadyAt`**: the first time the ticket entered a READY-category status (incl. Unrepairable). Set by the status-change helper in the same transaction, never changed afterwards (reopen and later READY moves don't move it).
- **`firstReadyAssigneeUserId`**: the assignee at that moment ("who finished it").

**Migration backfill:** from the earliest `status_changed` event into a READY status per ticket; the assignee is taken from the latest `assigned` event before that moment, else the ticket's current assignee. Tickets that went straight to Collected or Cancelled without READY keep null.

Index `(shopId, firstReadyAt)` and `(shopId, firstReadyAssigneeUserId, firstReadyAt)`.

### 3.1 Tickets and turnaround
**TR1. As an owner, I want ticket counts and how long repairs take, so that I can promise realistic times.**
1. **Counts in the period**, by day / week / month: **Checked in** (created), **Completed** (`firstReadyAt` in the period), **Collected** (closed in the period with the Collected system status), **Cancelled** (closed in the period with the Cancelled status, also split by cancel reason). Warranty tickets are counted in the same columns and also shown in a **Warranty** column.
2. **Turnaround** for tickets completed in the period (excluding cancelled): **median** and **90th percentile** of **check-in → first ready** (F13), shown in days with one decimal ("2.4 days"), hours under one day ("5 h"). Calendar time, not opening hours (F13).
3. **Waiting for pickup:** median of **first ready → collected** for tickets collected in the period. **Time to pay:** median of **first ready → invoice issued** for invoiced tickets in the period.
4. **Breakdowns:** by **device type** (phone, tablet, laptop, …) and by **brand** (top 10 + Other): count completed and median turnaround.
5. **Open now** (snapshot, not the period): count by current status, with the **oldest** ticket per status and how long it has been there (`statusChangedAt`).
6. **Time in status** (cut item 3): for status changes that *left* a status in the period, the median hours spent in each status (from `status_changed` events with a window function). Shows the bottleneck ("Awaiting parts: median 3.1 days").
7. Filters: period, group by, technician (`firstReadyAssigneeUserId` for completed; current assignee for open), device type.
8. Medians and percentiles are computed in SQL (`percentile_cont`), not by loading tickets.

### 3.2 Technician performance
**TR2. As an owner, I want to see each technician's work, so that I can coach and plan.**
1. One row per technician (anyone who finished a ticket or has open tickets assigned, plus **Unassigned**):
   - **Completed:** tickets with `firstReadyAt` in the period and `firstReadyAssigneeUserId` = them.
   - **Median turnaround** of those tickets (check-in → first ready).
   - **Repair revenue:** Σ net of **ticket** invoice lines with `technicianUserId` = them (invoices in the period, non-void) − Σ net of refund lines on those lines in the period.
   - With `inventory.view_cost`: **Parts cost** (COGS of their ticket part lines, §2.4 rule) and **Gross profit**.
   - **Warranty returns:** warranty tickets **created** in the period whose original ticket was completed by them, and the **rate** = returns ÷ completed in the same period ("approximate: compares returns and repairs in the same period"). **Warranty cost** (with `inventory.view_cost`): cost of parts on warranty lines of those tickets.
   - **Open now:** tickets currently assigned, and how many are overdue.
2. Totals row. Deactivated technicians show "(inactive)".
3. Attribution uses who **finished** the ticket (first ready), not who checked it in (F13). Revenue uses the technician on the invoice line (assignee at checkout, Sprint 5 §12.5). They are almost always the same person; when not, each figure follows its own definition and the definition line says so.
4. Filters: period, technician.

---

## 4. Stock reports

### 4.1 Inventory value
**IR1. As an owner, I want to know what my stock is worth, so that I can value the business and spot dead stock.**
1. **Current** (default): every tracked product with stock: SKU, name, category, **on hand**, and with `inventory.view_cost` **average cost** and **value at cost** (on hand × `costMinor`); for everyone with `reports.view`, **value at selling price** (on hand × `priceMinor`, as entered, labelled "incl. VAT" for inclusive shops) and **last sold** date (latest SALE movement).
2. **Totals** by category and overall: units, value at cost, value at price.
3. **Rules:**
   - Products with **negative** on-hand are listed in a separate block ("Stock below zero: count these") and add **0** to value.
   - Products with **unknown cost** add 0 to value at cost and are counted ("Cost unknown for 4 products").
   - **Archived** products with stock are included and marked "Archived".
   - Untracked products and services are not stock and are left out.
4. **As of a past date** (F15): pick a date; for each product the last ledger movement **on or before the end of that shop-local day** gives `onHandAfter` and `avgCostAfterMinor`. Products with no movement by then are left out. The definition says "From the stock ledger. Price is today's price." (Price history isn't stored, so value at price as of a date uses today's price and is labelled so.)
5. **Slow movers** (cut item 5): a "Not sold in 90 days" filter on the current view.
6. Filters: category, include archived (default on), as-of date.

### 4.2 Low stock
**IR2. As a manager, I want a low-stock list I can order from, so that I don't run out of parts.**
1. Tracked, active products with a `reorderPoint` and on hand ≤ reorder point (the Sprint 4 low-stock rule): SKU, name, category, on hand, reorder point, **on order** (open PO lines, ordered − received), **suggested order** (`reorderQty` if set, else reorder point − on hand − on order, never below 0), preferred supplier, supplier SKU, and with `inventory.view_cost` the **last cost** and **order value**.
2. Grouped by **preferred supplier** (no supplier last).
3. **Create purchase order** for one supplier's group opens the Sprint 4 PO form pre-filled with those lines and suggested quantities (`purchasing.manage`; cut item 6).
4. A snapshot as of now; no date range. Filters: supplier, category.

---

## 5. Register sessions and variance

**CR1. As an owner, I want to see cash over and short across sessions, so that I notice a pattern early.**
1. Sessions **closed** in the period (by the shop-local date of `closedAt`): register, session number, opened by / at, closed by / at, **expected**, **counted**, **over/short** (warning colour beyond the shop's threshold), opening variance, close note, notes count, card terminal difference when entered.
2. **Totals:** sessions, total over, total short, net, sessions beyond threshold. **By closer:** sessions closed, net over/short, sessions beyond threshold.
3. Row → the stored Z-report (Sprint 5, reprintable).
4. **Open sessions** are listed above the table ("Main register open since yesterday 09:02") and are not in the totals.
5. Filters: period, register, closer.
6. The numbers come from the stored session columns, never recomputed (E13).

---

## 6. Print-friendly view

**PV1. As an owner, I want to print a report, so that I can hand it to my accountant.**
1. **Print** on every report opens the browser print dialog with a print stylesheet: shop name, report title, period and timezone ("1–31 Dec 2026, Europe/London"), filters, "Generated 24 Dec 2026 14:05 by Sara K.", the totals, then the rows. No sidebar, buttons or filters.
2. Paper by country (Letter for US, A4 for GB/PK, Sprint 3 B19), **landscape** for reports with more than 7 columns.
3. Table headers repeat on every page; a row never splits across pages; amounts never wrap.
4. Long reports print what the screen holds (top 500 rows for items, the current page for paged lists) and say "Showing 500 of 1,240 rows. Export CSV for all rows."

---

## 7. CSV export

**EX1. As an owner, I want to download any report as CSV, so that I can open it in Excel or send it to my accountant.**
1. Given `reports.export`, **Export CSV** downloads the report with the same filters. The download is **synchronous and streamed** (F14).
2. **Format (F16):**
   - UTF-8 with a **byte-order mark** (so Excel opens £ and Rs correctly), comma separator, CRLF line ends, RFC 4180 quoting (fields with comma, quote, CR or LF are quoted; quotes doubled).
   - First row: column headers in English. Then one line per row; the totals row last, labelled "Total".
   - **Money** as plain decimal major units without currency symbols or thousands separators ("1299.00", PKR "1500"), and a **Currency** column. Negative amounts with a leading minus.
   - **Dates** as `YYYY-MM-DD`, date-times as shop-local `YYYY-MM-DD HH:mm`, with a `Timezone` column on rows that have a time (no comment rows: they break CSV parsers).
   - File name: `repairos-{report}-{from}_{to}.csv` (`repairos-sales-2026-12-01_2026-12-31.csv`); snapshots use the date of export.
3. **CSV injection (F17):** every **text** cell (names, descriptions, notes, reasons, references, SKUs, labels) whose first character is `=`, `+`, `-`, `@`, tab or carriage return is prefixed with a single quote `'`. Numeric and date columns that the API writes itself are never prefixed (so −12.50 stays a number). One helper `csvCell()` in contracts, unit-tested with each trigger character, a formula like `=HYPERLINK(...)`, and leading spaces before `=`.
4. **Cost columns** are left out of the file (not blank) without `inventory.view_cost`.
5. **Caps:** at most **100,000 rows** per export (`413 EXPORT_TOO_LARGE` "This export has more than 100,000 rows. Pick a shorter period."); the row count is checked with a `count(*)` before streaming. The 366-day range cap applies. Rate limit **30 exports per user per hour** (`429 RATE_LIMITED`).
6. **Detail exports** (cut item 4): from Sales summary, **Export invoice lines** gives one row per invoice line (invoice number, date, customer bill-to name, kind, description, SKU, quantity, unit price, discount, net, tax rate name, rate, tax, total, technician, salesperson, and cost with `inventory.view_cost`) and credit-note lines as negative rows. This is what accountants usually ask for.
7. Every export writes audit **`report.exported`** (report key, from, to, row count; no filter text).
8. Personal data: exports contain customer **bill-to names** (as the invoices do) but **no phone numbers, emails or addresses** (F17). The GDPR customer export (Sprint 2) is the place for one customer's data.

---

## 8. Report performance and tenant safety

### 8.1 Targets (measured on the large seed, §P4)
| Request | p95 |
|---|---|
| Any report, 31-day range | **< 300 ms** (PRODUCT.md p95) |
| Any report, 366-day range | **< 1,000 ms** |
| CSV export, 100,000 rows | first byte < 1 s, complete < 15 s |
| Dashboard (§P1) | < 300 ms |

The **large seed** (`pnpm db:seed:large`, dev and CI only) creates one shop with 20,000 tickets, 50,000 invoices / 150,000 invoice lines, 3,000 credit notes, 60,000 payments, 5,000 products with 200,000 stock movements, 10,000 customers and 700 register sessions spread over two years, plus a second small shop for isolation checks.

### 8.2 Query budget
1. Every number is computed by **SQL aggregates** (`SUM`, `COUNT`, `FILTER`, `percentile_cont`, `GROUP BY`) in the database. No report loads rows into Node to add them up (CSV streams rows, it doesn't sum them in JS; the totals row is its own aggregate).
2. **At most 5 SQL statements** per report request, no N+1 (names of users, categories and registers are joined, not fetched per row).
3. **`statement_timeout` 10 s** inside the report transaction (CSV: 30 s); a timeout returns `503 REPORT_TIMEOUT` "This report took too long. Pick a shorter period." and logs `ALERT report-timeout key=…`.
4. **New indexes** (each with the query it serves written above it, as in the schema today):
   - `refunds (shopId, businessDate)` (missing today);
   - `invoices (shopId, businessDate) INCLUDE (status, …)` stays as is; add `invoices (shopId, createdByUserId, businessDate)`;
   - `invoice_lines (shopId, invoiceId)` exists; add `invoice_lines (shopId, technicianUserId)` partial `WHERE technicianUserId IS NOT NULL`;
   - `refund_lines (shopId, refundId)` exists;
   - `payments (shopId, businessDate, method)` exists;
   - `register_sessions (shopId, closedAt DESC) WHERE status = 'CLOSED'`;
   - `tickets (shopId, firstReadyAt)`, `tickets (shopId, firstReadyAssigneeUserId, firstReadyAt)`, `tickets (shopId, closedAt)` covered by the existing closed index;
   - `stock_movements (shopId, productId, createdAt DESC, seq DESC)` exists (as-of value).
5. Every report query gets an `EXPLAIN (ANALYZE, BUFFERS)` check on the large seed in a CI-only test that fails on a sequential scan of a table over 10,000 rows.

### 8.3 Tenant safety
1. Reports use raw SQL (aggregates), so they **must** run through the scoped transaction helper that sets the RLS shop context. RLS is the backstop; every query **also** filters `"shopId" = $1` explicitly (index use and defence in depth). Report code never builds SQL from strings: only tagged templates with parameters.
2. Joins across tables join on **both** `shopId` and the id (composite keys), so a wrong id can't pull another shop's row.
3. **Isolation test per report:** two shops with different data; every report and every CSV for shop A contains none of shop B's ids, names or amounts, and shop A's totals equal plain SQL sums over shop A only. Requesting a report with shop B's `registerId`, `staffUserId` or `categoryId` returns an empty report (filters are scoped too), not an error that confirms the id exists.

---

# Part B: Billing

## B0. Plan and prices

| | US | UK | PK |
|---|---|---|---|
| Billing currency | USD | GBP | **USD** (F26) |
| Standard monthly | $50 | £40 | **Open question Q1** (working figure $20) |
| Standard annual (20 % off) | $480 | £384 | Q1 (working $192) |
| Extra user, monthly / annual | $5 / $48 | £4 / £38.40 | Q1 |
| SMS bundle 1,000 segments (one-off) | $15 | £12 | Not offered (F32) |
| Included | 1 location, 5 users, 300 SMS/month | same | same (WhatsApp is the main channel) |
| Trial | 14 days, no card, 50 SMS | same | same |

- Prices are **exclusive of tax** ("+ tax where applicable", F34).
- Prices live in **Stripe** as Prices with **lookup keys** (`standard_month_usd`, `standard_year_gbp`, `extra_user_month_usd`, `sms_1000_gbp`, `standard_month_pk`, …). The API resolves lookup keys to price ids at startup and caches them (F24). A setup script `pnpm billing:stripe-setup` creates the Product and Prices idempotently in the account of the keys it is given (test mode on staging).
- The app shows prices from a **display table in contracts** (`PLAN_DISPLAY_PRICES`), and a startup check in non-production logs a warning if Stripe's amounts differ. Stripe is the truth at checkout.
- Which column a shop uses is decided by the **shop's country** at the time it first subscribes (US → USD, GB → GBP, PK → PK prices in USD), stored as `priceRegion` on the billing row. A Stripe customer's currency can't change after the first subscription, so later country changes don't change the price (support case).

## B1. Trial

**BL1. As a new shop owner, I want to try RepairOS for 14 days without a card, so that I can see if it fits.**
1. On shop creation, the shop gets a billing row with status **TRIALING** and **`trialEndsAt` = the end of the 14th shop-local day** after creation (23:59:59 in the shop's timezone), so a trial never ends in the middle of a working day (F18).
2. **Nothing is created in Stripe** during the trial (no customer, no subscription) (F18). Trials that never convert leave nothing to clean up.
3. During the trial everything works, with these limits: **5 users** (the plan limit, F29), **50 SMS segments per month** (F30), no extra users, no SMS bundles (`409 SUBSCRIPTION_REQUIRED` "Subscribe to buy SMS bundles.").
4. **Banners:** from **4 days left**, everyone sees "Your trial ends in 4 days" (Owner: **Subscribe**; others: "Ask the owner to subscribe"). On the last day: "Your trial ends today". The Billing page always shows the days left.
5. **Emails to owners** (daily job, once each): **3 days before** the end ("Your RepairOS trial ends on 27 Dec") and **on the day it ended** ("Your trial has ended. Your data is safe: subscribe to keep working."). Stored as `trialReminderSentAt` / `trialEndedEmailSentAt`.
6. **Existing shops** (staging, demo, QA) get `trialEndsAt` = the end of the 14th day **after the migration**, not after their creation date, so nobody is locked out on deploy (F19). Demo-seed shops get a **COMPLIMENTARY** row with no end date.
7. A trial can be **extended** only by support (CLI, F35). There is no self-service extension.

## B2. Subscribe

**BL2. As an owner, I want to subscribe with my card, so that my shop keeps working after the trial.**
1. Given `billing.manage`, **Settings → Billing** shows the plan, the price for my region, a **Monthly / Annual** choice (annual shows "Save 20 %") and **Subscribe**.
2. **Subscribe** calls `POST /api/billing/checkout` `{ interval }`, which:
   - creates the shop's **Stripe Customer** if it has none (name = shop name, email = the subscribing owner's email, `metadata.shopId`; Stripe idempotency key `customer-{shopId}`), and stores `stripeCustomerId`;
   - **expires** any earlier open Checkout Session of this shop (`pendingCheckoutSessionId`), so two tabs can't start two subscriptions (F22);
   - creates a **Checkout Session** in subscription mode with the plan price only (extra users are added later, B4), `client_reference_id = shopId`, `subscription_data.metadata.shopId`, `billing_address_collection: required`, `tax_id_collection.enabled: true`, `customer_update { address, name: auto }`, `allow_promotion_codes: true`, `automatic_tax.enabled` from configuration (F34), `success_url` `/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`, `cancel_url` `/settings/billing?checkout=cancelled`, and **expires after 30 minutes**;
   - **keeps the remaining trial:** if the shop is TRIALING and more than 48 hours remain, `subscription_data.trial_end = trialEndsAt`, so the first charge happens when the trial ends; otherwise the first charge is immediate (Stripe needs a trial end at least 48 hours ahead) (F21);
   - returns the session URL; the browser goes there.
3. Back on `success_url`, the page calls `POST /api/billing/sync` `{ sessionId }`, which retrieves the session and its subscription from Stripe and applies them (B5) at once, so the owner doesn't wait for the webhook. The page shows "You're subscribed. Thank you!" or, while the payment is still processing, "Payment processing…" and polls `GET /api/billing/status` every 3 s for up to 60 s.
4. **Cancelled** at Checkout: "No change. You can subscribe any time."
5. Audit `billing.checkout_started` (interval) and, when the subscription arrives, `billing.subscribed` (interval, priceRegion).
6. A shop that already has a live subscription (any status except CANCELED / INCOMPLETE_EXPIRED) gets `409 SUBSCRIPTION_EXISTS` and the page shows **Manage billing** instead.
7. **Resubscribe** after cancellation or an unpaid stop: the same flow; no trial (the trial is used once per shop).

## B3. Billing page and the Customer Portal

**BL3. As an owner, I want to manage my card, invoices and cancellation, so that I'm in control.**
1. Settings → Billing shows, for `billing.manage`:
   - status in words ("Active · Monthly · next payment $50.00 on 24 Jan 2027", "Trial · 6 days left", "Payment failed · update your card by 7 Jan", "Cancels on 24 Jan 2027", "Read-only since 3 Jan 2027");
   - **users**: "4 of 5 used" (+ extra users, B4);
   - **SMS this month**: used / allowance, bundle credits left, Buy SMS (B7);
   - **Manage billing** → the Stripe **Customer Portal**.
2. `POST /api/billing/portal` creates a portal session (return URL `/settings/billing`) and returns its URL.
3. **Portal configuration** (set by the setup script, F27): update payment method ✓, billing address and tax ID ✓, invoice history (download PDFs) ✓, **cancel subscription at period end** ✓ with a cancellation reason survey, **subscription update ✗** (plan, interval and quantity changes happen in the app, B4, because the portal can't update a subscription with two items).
4. After the owner cancels in the portal, the page shows "Your subscription ends on 24 Jan 2027. Everything works until then." with **Resume subscription** (`POST /api/billing/resume`, which clears `cancel_at_period_end`). Audit `billing.cancel_scheduled` / `billing.resumed` (from the webhook).
5. Stripe's emailed **receipts and invoices** go to the customer email; RepairOS doesn't send its own.
6. Managers who open `/settings/billing` see the status line only, and "Only the shop owner can change billing."

## B4. Plan changes: annual and extra users

**BL4. As an owner, I want to switch to annual billing, so that I save 20 %.**
1. On a monthly subscription, **Switch to annual** shows the price and that the unused part of the month is credited. `POST /api/billing/plan` `{ interval: 'year' }` updates the subscription item prices (plan and extra users) with `proration_behavior: always_invoice`, so the annual charge happens now minus the credit.
2. **Annual → monthly** is not self-service in the MVP: "To switch back to monthly, contact support." (F27). `409 PLAN_CHANGE_NOT_ALLOWED`.
3. Audit `billing.plan_changed` (from, to).

**BL5. As an owner, I want more than 5 users, so that my whole team can log in.**
1. On an active subscription (ACTIVE, or TRIALING with a subscription), **Extra users** has a number (0–20) with the price ("+ $5/month each"). `PUT /api/billing/seats` `{ extraSeats, version }` sets the quantity of the extra-user item (added to the subscription when first > 0):
   - **More:** `proration_behavior: always_invoice` (charged now for the rest of the period); the seat limit rises when Stripe confirms (the API applies the returned subscription in the same request).
   - **Fewer:** allowed only if active members + pending invites ≤ 5 + new extra seats, else `409 SEATS_IN_USE` "You have 7 users. Deactivate 1 before removing a seat."; `proration_behavior: create_prorations` (credit on the next invoice).
2. The **seat limit** everywhere (invites, reactivate, Sprint 1 rules) becomes `5 + extraSeats` while the shop has full access (F29). The Sprint 1 message changes to: "Your plan includes {n} users. Add users in Settings → Billing." (Owner) / "Ask the owner to add users." (Manager).
3. During the **trial** the limit is 5 and extra users aren't offered ("Extra users are available after you subscribe").
4. In **read-only**, seats don't matter (nobody can invite).
5. Audit `billing.seats_changed` (from, to).

## B5. Webhooks and keeping in sync

**BL6. As the product, I want Stripe's state applied reliably, so that a shop is never wrongly locked or wrongly free.**
1. **Endpoint** `POST /api/billing/webhooks/stripe` (no session; the existing webhook per-IP rate limit). The raw body is kept for verification (Nest `rawBody`, and the Vercel function reads it unparsed).
2. **Signature:** verified with `STRIPE_WEBHOOK_SECRET` (the `Stripe-Signature` header, 5-minute tolerance, constant-time compare via the Stripe library). Invalid or missing → `400 WEBHOOK_SIGNATURE_INVALID`, logged without the body.
3. **Idempotency:** each event id is inserted first into the platform table `billing_webhook_events` (unique `eventId`); a duplicate returns `200` and does nothing. If processing fails, the row is deleted in the same transaction (the insert rolls back) and the endpoint returns `500`, so Stripe retries.
4. **Out-of-order events (F22):** the handler never applies the event's embedded object as the truth. For any event about a subscription, checkout session or invoice, it **retrieves the current subscription from Stripe** and applies that. An older event arriving late therefore applies the newest state. Applying the same state twice changes nothing.
5. **Which shop:** `metadata.shopId` on the subscription (or `client_reference_id` on the session), **cross-checked** against the stored `stripeCustomerId` of that shop. A mismatch or unknown shop → logged `ALERT billing-webhook-unknown-shop`, `200` (Stripe must not retry forever), nothing applied.
6. **Events handled:** `checkout.session.completed`, `checkout.session.async_payment_succeeded` / `_failed`, `customer.subscription.created` / `updated` / `deleted` / `paused` / `resumed`, `invoice.paid`, `invoice.payment_failed`. Everything else is acknowledged and ignored. SMS bundle payments are `checkout.session.completed` with `mode = payment` (B7).
7. **Applying a subscription** (`applySubscription(shopId, sub)`, one transaction, locks the billing row):
   - Ignore a subscription that isn't the shop's current one if the current one is live and newer (`created` later) (two-tab race, F22: logs `ALERT billing-duplicate-subscription` for support to refund the extra one).
   - Map Stripe status → ours: `trialing` → TRIALING (with `hasPaymentMethod`), `active` → ACTIVE, `past_due` → PAST_DUE (set `pastDueSince` if empty), `unpaid` / `paused` → UNPAID, `canceled` → CANCELED, `incomplete` → keep the previous status (payment in progress), `incomplete_expired` → previous status (TRIALING or TRIAL_ENDED).
   - Store `stripeSubscriptionId`, `stripeStatus`, `interval`, `currentPeriodEnd`, `cancelAtPeriodEnd`, `trialEndsAt` (from Stripe while a Stripe trial runs), `extraSeats` (quantity of the extra-user item), `stripeSyncedAt`; clear `pastDueSince` when ACTIVE.
   - Audit `billing.status_changed` (from, to; actor system) only when the status changes.
8. **Stripe calls** are never made inside a database transaction. Order: lock the billing row and read it → commit → call Stripe (with a Stripe idempotency key derived from the request's `Idempotency-Key`) → apply the result in a new transaction. A crash between the call and the apply is repaired by the webhook or the daily sync.
9. **Daily reconciliation** (daily cron): for shops with a `stripeSubscriptionId` whose `stripeSyncedAt` is older than 24 h, retrieve and apply. Catches missed webhooks.

## B6. Access states and read-only mode

**BL7. As a shop owner whose trial ended or payment failed, I want my data still there and readable, so that I'm never held hostage.**
1. One pure helper **`billingAccess(billing, now)`** in contracts returns `{ mode: 'FULL' | 'READ_ONLY', reason?, banner?, smsAllowance, seatLimit }`. It is computed on every request (with the shop context, one indexed read), so a trial ends on time with no job (F20).

| Status | Access | Banner (all users) |
|---|---|---|
| TRIALING (before `trialEndsAt`) | FULL | from 4 days left |
| TRIALING after `trialEndsAt` with no subscription = **TRIAL_ENDED** | **READ_ONLY** (reason `TRIAL_ENDED`) | "Your trial has ended. Subscribe to keep working." |
| ACTIVE | FULL | "Cancels on …" when `cancelAtPeriodEnd` (owners only) |
| PAST_DUE, less than **14 days** since `pastDueSince` | FULL | Owners: "Payment failed. Update your card by 7 Jan to avoid read-only mode." Others: nothing until day 7, then "Billing needs attention. Ask the owner." |
| PAST_DUE for 14 days or more | **READ_ONLY** (`PAYMENT_FAILED`) | "Payment failed. Update the card to unlock." |
| UNPAID | READ_ONLY (`PAYMENT_FAILED`) | same |
| CANCELED | READ_ONLY (`CANCELED`) | "Your subscription has ended. Subscribe to keep working." |
| COMPLIMENTARY (until `complimentaryUntil`, or forever if empty) | FULL | — |

2. **Read-only means:** every user can sign in and **read everything**: tickets, customers, invoices, reports, settings, print and reprint every document, **export** reports (CSV), customer **GDPR export and erase**, timesheet export. Nothing new can be created or changed.
3. **Still allowed in read-only** (allow-list, decorator `@AllowedWhenReadOnly`):
   - auth, profile, password, sign-out, shop switcher;
   - everything under `/api/billing/*` (so the owner can pay);
   - `GET` / `HEAD` on every route, report exports, print data;
   - customer export and **erase** (GDPR must keep working);
   - **closing an open register session** (so the cash count is recorded), and **clock-out** of an open time entry;
   - **deactivating** staff;
   - public pages (`/s/[token]` status page, quote approval, unsubscribe): they keep working fully, because the customer's device is in the shop and the customer did nothing wrong (F20).
4. **Blocked in read-only:** every other write, with `402 SHOP_READ_ONLY` `{ reason }` "This shop is read-only because the trial has ended. The owner can subscribe in Settings → Billing." The web disables write buttons with a tooltip (one `useCanWrite()` hook from `/api/me`, which now includes the billing access) and shows the banner on every page.
5. **Messaging in read-only:** no automatic customer messages are sent (SMS allowance 0, automatic email notifications skipped and logged as "Not sent: shop read-only"); the low-stock digest stops; the trial-ended email to owners still goes out. Queued messages already planned are not sent.
6. **The switch happens between requests.** A request that started with FULL access finishes (a checkout at 23:59:59 completes). The POS cart stays in the browser, so after subscribing the sale can be completed.
7. **Unlocking:** as soon as a subscription is ACTIVE (or TRIALING with a card), access is FULL again on the next request; nothing was deleted or changed.
8. **No data is deleted** automatically in the MVP, however long a shop stays read-only (F33). The retention policy is open question Q4.
9. The dashboard and the Billing page show the reason and the one action that fixes it.

## B7. SMS allowance and bundles

**BL8. As the product, I want the SMS allowance to follow the shop's plan, so that trials and paying shops get what was promised.**
1. The monthly SMS allowance (calendar month, as today) becomes (F30):
   - the per-shop override `smsMonthlyAllowance`, if set (support), else
   - **TRIALING: 50** (`SMS_SEGMENTS_TRIAL`), **FULL access with a subscription or COMPLIMENTARY: 300** (`SMS_SEGMENTS_PLAN`), **READ_ONLY: 0**.
2. **`BILLING_ASSUME_PAID` is removed.** Its replacement is `BILLING_PROVIDER=none` (B9). If the old variable is still set, the API and worker log a warning naming the replacement.
3. `loadShopCtx` (packages/notifications) reads the billing row and calls `billingAccess`, so the API and worker use the same rule.
4. The 80 % / 100 % owner emails and the 50-segment overflow for manual SMS stay as they are.

**BL9. As an owner, I want to buy extra SMS when I run out, so that customers keep getting updates.**
1. Given `billing.manage` and a subscription with FULL access, **Buy SMS** offers **1,000 SMS segments** for $15 / £12. `POST /api/billing/sms-bundles/checkout` creates a Checkout Session in **payment mode** (same customer, `metadata.shopId`, `metadata.kind = sms_bundle`, `metadata.segments = 1000`, automatic tax as for the plan), returns the URL.
2. When the payment succeeds (`checkout.session.completed` with `payment_status = paid`, or `async_payment_succeeded`), one transaction inserts an **`sms_credit_grants`** row (unique on the Checkout Session id, so a repeated event can't credit twice) and adds the segments to the shop's **credit balance** (`shop_sms_credits.balance`). Audit `billing.sms_bundle_purchased` (segments, amount).
3. **Order of use (F31):** monthly allowance → **bundle credits** → the existing 50-segment overflow (manual SMS only). Automatic and manual SMS both use credits. Each SMS charged to credits is recorded on the message (`creditCharged`) and the month (`sms_usage_months.creditSegments`).
4. **Credits don't expire** while the shop exists (F31). They can't be used in read-only (allowance 0 and no sending), and are usable again after resubscribing.
5. Bundles are **not offered to PK shops** in the MVP (F32): "SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS." `409 SMS_BUNDLE_UNAVAILABLE`.
6. A bundle refund is a support action in the Stripe dashboard plus `pnpm billing:sms-credits --shop … --adjust -1000` (writes a negative grant, never below 0). No automatic handling of `charge.refunded`.
7. Billing page shows: "SMS this month: 212 of 300 · Bundle credits: 1,000 left".

## B8. Extra shops (backlog item "Billing ties extra shops to subscriptions")

**BL10. As the product, I want each shop to pay for itself, so that free trials can't be multiplied.**
1. **Billing is per shop** (F28): each shop has its own billing row, its own Stripe customer and subscription, its own invoices. There is no account-level bundle of shops in the MVP.
2. **Creating a shop** (`POST /api/shops`): allowed when the user owns **no shop**, or **every** shop they own has a subscription with FULL access (ACTIVE, PAST_DUE in grace, COMPLIMENTARY, or TRIALING with a subscription). Otherwise `403 SHOP_LIMIT_REACHED` "Subscribe {shop name} before creating another shop." with a link to that shop's billing.
3. The second shop gets its own 14-day trial (the owner has proven they pay).
4. The flat `SHOP_OWNED_LIMIT` stays as a **safety cap, raised to 10**, and the 5-per-hour creation limit stays. Both still answer `403 SHOP_LIMIT_REACHED` / `429 RATE_LIMITED`.
5. Update docs/BACKLOG.md: move the item to done.

## B9. Providers and environments

**BL11. As a tester, I want staging to work without Stripe keys, so that billing can be tested before the owner sets up Stripe.**
1. `BILLING_PROVIDER` = `stripe` | `fake` | `none` (F23):
   - **`stripe`**: the real Stripe API with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (both required at startup; the price lookup keys must resolve, else startup fails naming the missing key).
   - **`fake`** (staging and dev default): no network calls. **Checkout** redirects to an in-app page `/settings/billing/test-checkout` saying "Test payment: no money moves" with **Pay** and **Payment fails**. **Manage billing** opens `/settings/billing/test-portal` with **Cancel at period end**, **Resume**, **Make the next payment fail**, **Pay the failed payment**, **End the period now**. On staging only, the Billing page also has **End trial now** (to test read-only) and **Skip 14 days of past due**. Each action produces a fake subscription object and goes through the **same `applySubscription`** code as Stripe, so the state machine is tested the same way. SMS bundle checkout works the same.
   - **`none`**: billing is off: every shop is treated as COMPLIMENTARY (FULL access, plan SMS allowance). For local demos; replaces `BILLING_ASSUME_PAID=1`.
2. **Guards:** a production deployment (no `REPAIROS_ENV`) refuses to start unless `BILLING_PROVIDER=stripe`. `fake` and `none` need `NODE_ENV` development/test or `REPAIROS_ENV=staging`. With `stripe` on staging, a **live** key (`sk_live_`) is refused: staging uses **test mode** keys only.
3. Staging starts with `fake`. When the owner has a Stripe account (Q2), staging switches to `stripe` with test keys and the Stripe test clock / test cards (4242…, 4000 0000 0000 0341 for failures) are used in the QA plan.
4. `.env.example` and `docs/DEPLOY.md` list `BILLING_PROVIDER`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_AUTOMATIC_TAX`, and the Stripe dashboard settings to make (retry schedule: Smart Retries for 2 weeks then mark the subscription **unpaid**; customer emails for failed payments and expiring cards on; the webhook endpoint and its events).

## B10. Tax on the RepairOS subscription

1. Prices are tax-exclusive. Checkout and the portal **collect the billing address and tax ID** (VAT number, EIN) from every subscriber, so tax can be applied correctly whenever it is switched on (F34).
2. `STRIPE_AUTOMATIC_TAX=1` turns on **Stripe Tax** (`automatic_tax.enabled`) on Checkout Sessions and subscription updates. **Off by default**; turning it on in live mode depends on where RepairOS is registered for tax (open question Q3).
3. Nothing about RepairOS's own tax touches the shops' tax engine.

## B11. Support scripts (no admin UI)
CLI scripts in `packages/db/scripts` (run by the tech lead against an environment; each writes an audit row with actor `system` and the note):
- `billing:comp --shop <id> [--until YYYY-MM-DD] --note "PK pilot"`: set COMPLIMENTARY (pilots paying by bank transfer, F35).
- `billing:extend-trial --shop <id> --days 7 --note …`: move `trialEndsAt` (max 30 days per run).
- `billing:sms-credits --shop <id> --adjust <±n> --note …`.
- `billing:sync --shop <id>`: retrieve and apply from Stripe.

### Data (billing)
**ShopBilling** (new tenant table, one row per shop, created on shop creation and by the migration): `id`, `shopId` (unique), `plan` (`STANDARD`), `status` (`TRIALING | ACTIVE | PAST_DUE | UNPAID | CANCELED | COMPLIMENTARY`, text + CHECK; TRIAL_ENDED is derived, not stored), `trialEndsAt`, `trialReminderSentAt?`, `trialEndedEmailSentAt?`, `priceRegion?` (`US | GB | PK`, set at first subscribe), `interval?` (`month | year`), `stripeCustomerId?` (unique), `stripeSubscriptionId?` (unique), `stripeStatus?`, `hasPaymentMethod` (bool), `currentPeriodEnd?`, `cancelAtPeriodEnd` (bool), `pastDueSince?`, `extraSeats` (int, default 0, 0–20), `pendingCheckoutSessionId?`, `complimentaryUntil?`, `complimentaryNote?`, `stripeSyncedAt?`, `version`, `createdAt`, `updatedAt`. Index `(status, trialEndsAt)` for the daily reminder job (the job runs per shop through the scoped client after a SECURITY DEFINER function lists due shop ids, like the low-stock digest).

**BillingWebhookEvent** (new **platform** table, no `shopId`, like `provider_webhook_events`): `eventId` (unique), `type`, `shopId?` (for support lookups), `receivedAt`, `processedAt`. Purged after 30 days by the daily job.

**SmsCreditGrant** (new tenant table, append-only): `id`, `shopId`, `segments` (signed, ≠ 0), `source` (`BUNDLE | SUPPORT`), `stripeCheckoutSessionId?` (unique), `amountMinor?`, `currency?`, `note?`, `createdAt`.

**ShopSmsCredits** (new tenant table, one row per shop): `shopId`, `balance` (≥ 0, CHECK), `updatedAt`. Cached sum of grants minus credit use, kept by one helper.

Changes: `sms_usage_months.creditSegments` (int, default 0); `messages.creditCharged` (int, default 0); `tickets.firstReadyAt`, `tickets.firstReadyAssigneeUserId` (§3).

### API (billing)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/billing/status` | Access mode, reason, banner, trial days left, seats used/limit, SMS used/allowance/credits (members get the limited fields) | any member |
| `GET /api/billing` | Full billing details (plan, interval, prices, next payment, cancel date) | `billing.manage` |
| `POST /api/billing/checkout` `{ interval }` (Idempotency-Key) | Start subscription Checkout | `billing.manage` |
| `POST /api/billing/sync` `{ sessionId }` | Apply a completed Checkout at once | `billing.manage` |
| `POST /api/billing/portal` | Customer Portal session | `billing.manage` |
| `POST /api/billing/plan` `{ interval }` (Idempotency-Key) | Monthly → annual | `billing.manage` |
| `PUT /api/billing/seats` `{ extraSeats, version }` (Idempotency-Key) | Extra users | `billing.manage` |
| `POST /api/billing/resume` | Undo cancel at period end | `billing.manage` |
| `POST /api/billing/sms-bundles/checkout` (Idempotency-Key) | Buy a bundle | `billing.manage` |
| `POST /api/billing/webhooks/stripe` | Stripe webhooks | signature |
| `POST /api/billing/test/*` | Fake provider actions (404 unless `fake`) | `billing.manage` |

Errors: `SHOP_READ_ONLY` (402), `SUBSCRIPTION_EXISTS`, `SUBSCRIPTION_REQUIRED`, `PLAN_CHANGE_NOT_ALLOWED`, `SEATS_IN_USE`, `SEAT_LIMIT_REACHED` (new message), `SHOP_LIMIT_REACHED` (new rule), `SMS_BUNDLE_UNAVAILABLE`, `WEBHOOK_SIGNATURE_INVALID`, `BILLING_NOT_CONFIGURED` (503, provider can't serve the request), `BILLING_PROVIDER_ERROR` (502, Stripe error or timeout; nothing changed in RepairOS), `STALE_RECORD`, `IDEMPOTENCY_KEY_REQUIRED`.

### Edge cases (billing)
- **Owner abandons Checkout:** the session expires after 30 minutes; nothing changed.
- **Card needs 3-D Secure (UK/EU):** handled by Checkout; for later renewals Stripe emails the customer; the status is PAST_DUE until confirmed.
- **Two owners subscribe at the same time in two tabs:** the second Checkout creation expires the first session; if both still complete, the webhook keeps the older subscription and alerts support (F22).
- **Webhook arrives before the success redirect / after it / twice / out of order:** all apply the same retrieved state (B5).
- **Webhook secret rotated:** old signatures fail with 400; Stripe retries for 3 days, so rotating with the dashboard's overlap period loses nothing.
- **Stripe is down when the owner clicks Subscribe:** `502 BILLING_PROVIDER_ERROR` "Stripe is not responding. Try again in a minute." Shop access is unchanged.
- **Trial ends while a cashier is mid-sale:** the cart stays in the browser; Complete sale gets 402 with the banner; after subscribing the same cart completes (the idempotency key is new, so no conflict).
- **Shop changes country after subscribing:** the price region stays; support can migrate.
- **A subscription is deleted in the Stripe dashboard by mistake:** webhook → CANCELED → read-only; support resubscribes or sets COMPLIMENTARY.
- **Downgrade below used seats via the portal** can't happen (portal subscription updates are off).
- **Shop with several owners:** any owner can subscribe; the Stripe customer email is the first subscriber's; changes are audited by user.
- **Erasing the owner's account / leaving the shop:** the Stripe customer keeps working; another owner manages billing (transfer ownership wizard is out of scope, Sprint 1).

---

# Part C: Dashboard and polish

## P1. Dashboard

**DB1. As an owner, I want the numbers that matter on the first screen, so that I see the day at a glance.**
1. With `reports.view`, the dashboard (Sprint 2 + Sprint 5 tiles) adds a **Business** row, each tile linking to its report with the same period:
   - **Sales today** (exists) and **This week vs last week** (net sales, same days of the week so far, with ▲/▼ and %, text not colour only);
   - **Completed this week** (tickets first ready) and **Median turnaround, last 30 days**;
   - **Money owed** (count, total → Money owed);
   - **Low stock** (count of products at or below reorder point → Low stock report);
   - **Cash variance, last 7 days** (net over/short of closed sessions, warning colour beyond threshold).
2. For everyone with `tickets.view`: a **Waiting for pickup over 3 days** list (top 5 READY tickets by `firstReadyAt`, with customer and "ready 5 days ago", → ticket list view `ready` sorted oldest first).
3. **Getting started** checklist (Owner, until dismissed or all done; F36): Shop details and logo · Tax rates checked · Price list (at least 5 services) · Invite your team · Add products (or import CSV) · Open the register · Check in your first device · Subscribe. Each item is derived from data (no stored ticks except "dismissed") and links to the place to do it.
4. **Billing banner** on top when B1.4 / B6 apply.
5. The dashboard stays **one request** (`GET /api/dashboard`), ≤ 8 SQL statements, p95 < 300 ms on the large seed; blocks are included only for users with the keys (`business` block only with `reports.view`). Tiles use the same helpers as the reports, so a tile and its report always agree (test).

## P2. Empty states

**ES1. As a new user, I want every empty page to tell me what to do, so that I'm never staring at a blank table.**
1. Every list and report uses the **Astryx empty-state pattern** (find it with `npx @astryxdesign/cli search empty`) with: an icon, a title, one sentence, and **one primary action** when the user is allowed to do it (otherwise no button).
2. **Two kinds of empty**, always distinguished:
   - **Nothing yet** (first use): "No tickets yet · Check in a device to start tracking a repair. · [Check in a device]".
   - **No results** (filters or search): "No tickets match these filters · [Clear filters]". Never the first-use message when filters are set.
3. Pages to cover (designer writes the copy in the screen spec): tickets (each view), technician queue, customers, customer tabs (devices, tickets, invoices, messages), price list, products, categories, suppliers, purchase orders, stock movements, stock counts, invoices, credit notes, register history, the 12 reports, staff (only the owner), invites, audit log, message log, notification templates, timesheets, global search ("No matches for 'xyz'").
4. Each empty state has a Playwright check in the a11y sweep (P5) on a fresh shop.

## P3. Loading and error consistency

**LE1. As a user, I want loading and errors to look and behave the same everywhere, so that I always know what's happening.**
1. **Loading:** lists and reports show **skeleton rows** (Astryx skeleton) after 200 ms; buttons that submit show their own spinner and are disabled; no full-page spinners except the first app load.
2. **Errors** (one component per kind):
   - **Page could not load** (network or 5xx): message, **Try again**, and the request id from the `x-request-id` header for support.
   - **403:** the existing "You don't have access" page.
   - **404:** "Not found" with a link back to the list (no "it belongs to another shop" hint).
   - **402 read-only:** the billing banner (B6), not an error toast.
   - **409 conflicts** (`STALE_RECORD`, `TOTALS_CHANGED` …): the existing inline banners stay.
   - **Mutation failures:** a toast with the API message; form field errors inline.
3. **Offline:** a top banner "You're offline. Changes won't be saved." while `navigator.onLine` is false; writes are disabled until back.
4. A shared `useApiQuery` / error-boundary convention in `apps/web` and a lint rule (or review checklist item) that every route segment has `loading.tsx` and `error.tsx`.

## P4. Performance

**PF1. As a busy front desk, I want the app to stay fast as the shop grows, so that the counter never waits.**
1. **Large seed** (§8.1) used by a CI performance job against Postgres in Docker.
2. **Every list endpoint** is checked: keyset cursor paging (25/50/100, default 50), no `OFFSET`, total counts only where the UI shows them (and then from an index-only count or capped at "10,000+"). Lists found without cursor paging get it this sprint (the backend engineer lists them in the PR).
3. **Slow query log:** `pg_stat_statements` on staging (Neon supports it) and the API logs any statement over **200 ms** as `ALERT slow-query` with its normalised text (no parameters). Everything over 100 ms p95 on the large seed is fixed (index or rewrite) or listed in the PR with a reason.
4. **API targets** (PRODUCT.md): p95 < 300 ms for list, detail, search, dashboard; checkout < 400 ms (Sprint 5). A k6 or autocannon script in the repo measures them; the full load test is Sprint 7.
5. **Web:** route-level code splitting for Reports and Settings; the first load JS of the dashboard and ticket list stays under the budget the frontend engineer sets from today's size (recorded in the PR); the dashboard's **LCP < 2.5 s** on staging (Lighthouse, desktop).
6. **N+1 check:** an API test helper counts SQL statements per request for the 10 busiest routes and fails above a fixed budget.

## P5. Accessibility sweep

**AX1. As a user who relies on a keyboard or screen reader, I want every page to work for me.**
1. **axe on every page:** one Playwright spec visits **every route** in a route manifest (generated from `apps/web` app directory, so a new page is covered automatically) as Owner and as Front desk, at 1024 px and 1440 px, and runs axe **WCAG 2.1 AA** with no exceptions. It waits for animations to finish before scanning (fixes the Sprint 5 O6 flake: Playwright `reducedMotion: 'reduce'` plus waiting for dialog transitions).
2. **Keyboard-only E2E** for the three core flows: check in a device, check out with split tenders, close the register. No mouse, visible focus at every step, no trap, Esc closes dialogs and focus returns to the opener.
3. **Checks across the app:** a **skip to content** link; one `h1` per page; landmarks (nav, main); every icon-only button has a label; tables have header cells and captions on reports; status and over/short colours always have text or an icon too; form errors linked to their fields (`aria-describedby`) and announced; toasts in a polite live region; 200 % zoom at 1024 px with no lost content; respects reduced motion.
4. Report tables: numbers right-aligned, column headers say the unit ("Net sales ($)"), totals rows marked as such for screen readers.
5. Findings that can't be fixed this sprint are listed in `docs/qa/sprint6.md` with a severity; none may be "serious" or "critical" in axe terms at release.

## P6. Backlog items that fit
1. **Stale-tab test and banner** (Sprint 1 M3 follow-up): the "You're now working in {shop}" banner and the two-tab Playwright test. The API and web header work are already done.
2. **Shared store for auth rate limits** (before the beta): move express-rate-limit's auth limits to the existing Redis store (`rate-limit-store.ts`), fail-open with the same ALERT line.
3. **Custom ticket line warranty field** (Sprint 5 QA O4): the ticket line editor gets the optional warranty days field the POS custom line already has.
4. **Ticket item DTO `warrantyClaim`** (Sprint 5 QA O5): expose the flag so the UI doesn't infer it from price and reason.
5. Hourly low-stock digest, customer CSV import and messaging go-live stay where BACKLOG puts them (production / Sprint 7 / launch).

---

## US / UK / PK specifics
| Topic | US | UK | PK |
|---|---|---|---|
| Week starts | Sunday | Monday | Monday |
| Tax summary | By rate name; labour at 0 % as its own row | Output VAT by rate (20/5/0/Exempt); "not a VAT return" note; invoice basis | Goods (GST) and Services (provincial) groups with subtotals |
| Money in CSV | 2 decimals | 2 decimals | Whole rupees |
| Paper for print | Letter landscape | A4 landscape | A4 landscape |
| Subscription | $50 / $480, USD | £40 / £384, GBP | USD, price Q1 |
| SMS bundles | $15 / 1,000 | £12 / 1,000 | Not offered (WhatsApp) |
| Tax on subscription | Address + EIN collected; Stripe Tax off until Q3 | Address + VAT number collected | Address collected |
| Pilots who can't pay by card | — | — | COMPLIMENTARY by support script (F35) |

---

## Cross-cutting contract/data changes (summary)
- **contracts:**
  - Report schemas: `ReportKey`, `ReportQuery`, `ReportMeta`, one response per report; `resolveReportRange`, `weekStartsOn(locale)`, `marginPct`, `formatDuration`, `csvCell` / `csvRow` (injection-safe), `REPORT_MAX_RANGE_DAYS = 366`, `EXPORT_MAX_ROWS = 100_000`.
  - Billing: `BillingStatus`, `BillingAccess`, `billingAccess(billing, now)` (pure, unit-tested for every row of the B6 table and the 14-day boundaries in each market's timezone), `trialEndsAtFor(createdAt, timezone)`, `smsAllowanceFor`, `seatLimitFor`, `PLAN_DISPLAY_PRICES`, `PRICE_LOOKUP_KEYS`, DTOs for every billing route.
  - Dashboard `business` block and `waitingForPickup` list; `MeResponse.billing` (access mode, reason).
  - `SPRINT6_ENFORCED_PERMISSIONS`; new error codes; audit actions.
- **Audit actions added** (group `billing`, "Billing"; entity type `ShopBilling`): `billing.checkout_started`, `billing.subscribed`, `billing.status_changed`, `billing.plan_changed`, `billing.seats_changed`, `billing.cancel_scheduled`, `billing.resumed`, `billing.sms_bundle_purchased`, `billing.complimentary_set`, `billing.trial_extended`, `billing.sms_credits_adjusted`; group `reports`: `report.exported`. Payloads hold ids, statuses, amounts and counts; no card or Stripe secret data.
- **db:** new tenant tables **ShopBilling**, **SmsCreditGrant**, **ShopSmsCredits** (3 isolation tests); new platform table **BillingWebhookEvent**; columns on `tickets`, `sms_usage_months`, `messages`; the indexes in §8.2; migration: a billing row per existing shop (TRIALING, 14 days from migration; demo shops COMPLIMENTARY), `shop_sms_credits` rows at 0, the `firstReadyAt` backfill. Grants: SELECT/INSERT only on `sms_credit_grants`.
- **api:** a `reports` module (one service per report group, shared range/CSV helpers), a `billing` module (provider interface with `stripe` / `fake` / `none` adapters, Checkout, portal, webhooks, `applySubscription`, daily reconciliation and trial reminders in the daily cron), the read-only guard (global, with `@AllowedWhenReadOnly`), seat limit from billing, shop-creation rule, `loadShopCtx` billing allowance and credit use, dashboard additions, slow-query logging.
- **worker / Vercel:** the daily job gains trial reminders, billing reconciliation and the webhook-event purge; SMS sending uses credits; automatic messages skip read-only shops.
- **web:** Reports section (12 report pages, filters, print styles, CSV download), Settings → Billing (+ test checkout/portal pages for `fake`), billing banners and `useCanWrite()`, dashboard tiles and Getting started, empty states, loading/error components, offline banner, a11y fixes, stale-tab banner.
- **email:** `trialEndingEmail`, `trialEndedEmail`.
- **print:** none (reports use the browser print stylesheet).

## Lock order (extends `packages/db/README.md`)
New levels: **1a `shop_billing`** (right after the shop row, before registers) and **7 `shop_sms_credits`** (after `sms_usage_months`, which the messaging path already locks). Reports take **no locks** (read-only snapshot).

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 1 | shop (existing advisory/shop lock) | as Sprint 1 | invites/seat checks, shop creation |
| 1a | `shop_billing` | `FOR UPDATE` | apply subscription, seats change (before and after the Stripe call, in separate transactions), trial reminders, support scripts; `FOR SHARE` in invite/reactivate seat checks |
| (Sprint 3) | `sms_usage_months` | as Sprint 3 | SMS send |
| 7 | `shop_sms_credits` | `FOR UPDATE` | SMS send that uses credits (after the usage month); bundle grant (alone) |

| Path | Locks |
|---|---|
| Webhook / sync apply | billing event insert (platform) → `shop_billing` |
| Seats change | `shop_billing` (read version) → commit → Stripe → `shop_billing` (apply) |
| Invite / reactivate | shop → `shop_billing` (share, seat limit) → memberships/invites (Sprint 1) |
| Bundle grant | billing event insert → `sms_credit_grants` insert → `shop_sms_credits` |
| SMS send | Sprint 3 path → `sms_usage_months` → `shop_sms_credits` |

No path locks `shop_billing` after a Sprint 2–5 row, and no billing path touches money or stock rows.

## Definition of Done for Sprint 6
- [ ] **Report correctness:** for every money report, totals equal plain SQL sums of stored invoice / refund / payment columns for US, UK and PK shops (incl. voided invoices voided on a later day, refunds in a later period, deposits, cash rounding, zero invoices, 0 % and exempt rows, PKR whole rupees). The tax summary reconciles to invoice and credit-note tax totals exactly. COGS follows F10 (restocked vs not). Turnaround medians checked against a hand-computed fixture.
- [ ] **Dates:** presets and week starts per market; a shop in `America/Los_Angeles` and one in `Asia/Karachi` produce the right "today" around midnight UTC (frozen clock tests); `businessDate` grouping doesn't move after a timezone change.
- [ ] **Cost visibility:** no cost, COGS, margin or value-at-cost field in any report JSON or CSV for a user without `inventory.view_cost` (test with a role stub); FD and T get 403 on every report route.
- [ ] **CSV:** BOM, quoting, injection escaping (each trigger character), row cap, range cap, rate limit, audit row; opens correctly in Excel and Google Sheets with £ and Rs (manual QA screenshot).
- [ ] **Performance:** §8.1 targets met on the large seed in CI; no sequential scan over 10,000 rows in report queries; dashboard ≤ 8 statements.
- [ ] **Tenant isolation:** every report and CSV, cross-shop filter ids, the 3 new tenant tables, billing routes (shop A's owner can't read or change shop B's billing), webhook with a mismatched `shopId` / customer.
- [ ] **Billing state machine:** `billingAccess` unit tests for every B6 row and boundary; `fake` provider E2E: trial → subscribe → active; subscribe with trial days left (no charge until trial end); payment fails → past due banner → 14 days → read-only → pay → full; cancel at period end → resume; cancel → read-only → resubscribe; switch to annual; extra users up/down incl. `SEATS_IN_USE`; SMS bundle → credits → used after allowance.
- [ ] **Stripe (test mode, once Q2 keys exist):** signature check (valid, invalid, old timestamp), duplicate event, out-of-order `updated` events, checkout success before/after webhook, two-tab duplicate subscription alert; the same scenarios run against recorded Stripe fixtures in CI without keys.
- [ ] **Read-only:** every write route returns 402 except the allow-list (generated route test over all controllers); GET, exports, GDPR erase, register close, clock-out, billing and public pages work; automatic messages not sent.
- [ ] **SMS allowance:** trial 50, paid/complimentary 300, read-only 0, override wins, credits after allowance, `BILLING_ASSUME_PAID` warning.
- [ ] **Extra shops:** creation refused while an owned shop is unpaid; allowed when all are paid; safety cap 10.
- [ ] **Environments:** production refuses `fake`/`none`; staging refuses `sk_live_`; staging works end to end with `fake` and no Stripe keys.
- [ ] **Polish:** empty state on every listed page (fresh-shop Playwright pass); loading/error components used on every route segment; offline banner; axe AA on every route in the manifest at 1024 and 1440 for O and FD; keyboard-only E2E for check-in, checkout, register close.
- [ ] Docs: `docs/DEPLOY.md` (billing variables and Stripe dashboard setup), `.env.example`, `docs/ARCHITECTURE.md` "SMS allowance until billing exists" replaced by "SMS allowance and billing", `docs/BACKLOG.md` (extra shops done; stale-tab and rate-limit store done if shipped), `packages/db/README.md` lock order, decision log.
- [ ] ROADMAP Definition of Done (Astryx only, axe, 1024 px, CI green, code review).

## Riskiest items (in order)
1. **Read-only guard coverage:** one write route that forgets the guard gives free use; one read route wrongly blocked locks owners out of their data. Mitigation: a global guard with an explicit allow-list, plus a generated test over every controller route.
2. **Webhook correctness** (signatures, duplicates, ordering, two-tab races). Mitigation: always retrieve-then-apply, one `applySubscription`, the `fake` provider using the same code, recorded fixtures.
3. **Report numbers that don't match invoices.** Mitigation: the counting rules table, plain-SQL reconciliation tests per market.
4. **Report speed on Neon** with year-long ranges. Mitigation: indexes up front, the large seed in CI, timeouts that fail clearly.
5. **Scope:** 12 reports, a billing module and an app-wide sweep in two weeks. Watch the cut order.
6. **External dependency:** real Stripe testing waits on the owner's Stripe account (Q2); the `fake` provider keeps the sprint unblocked.

**Cut order if the sprint slips** (first cut first):
1. The sales summary chart (tables only).
2. Low stock → Create purchase order (keep the list and CSV).
3. Time in status (keep turnaround and counts).
4. Invoice-line detail export (keep report CSVs).
5. Slow movers filter on inventory value.
6. Inventory value **as of a date** (keep current value).
7. Extra users (keep the 5-user limit and the Sprint 1 message, updated to "Extra users are coming soon").
8. Getting started checklist on the dashboard.
9. Money owed age buckets (keep the list).
10. Keyboard-only E2E for register close (keep check-in and checkout).

**Never cut:** sales summary, payments by method, tax summary (with reconciliation), technician performance, tickets and turnaround, current inventory value, low stock, register variance, CSV export with injection escaping, cost stripping, report tenant isolation; trial, Checkout, Customer Portal, webhooks (signature + idempotency + retrieve-then-apply), read-only mode with its allow-list, SMS allowance from billing, the `fake` provider for staging, the extra-shops rule; empty states, axe on every route.

---

## Decisions (analyst, F1–F36)
Sprint 1 used D1–D10, Sprint 2 A, Sprint 3 B, Sprint 4 C and Sprint 5 E, so this sprint uses **F**.

| # | Decision | Reason |
|---|---|---|
| F1 | **No new permission keys.** Enforce `reports.view` (reports on screen), `reports.export` (CSV) and `billing.manage` (Owner only); cost columns additionally need `inventory.view_cost`. | The Sprint 1 matrix already has the right keys and grants; a new key would only duplicate them. |
| F2 | **Twelve fixed reports**, no report builder: sales summary, payments by method, tax summary, sales by item, staff sales, refunds and voids, money owed, tickets and turnaround, technician performance, inventory value, low stock, register sessions. | Covers PRODUCT.md §9 plus E6 (discounts by user) and E37 (warranty cost); fixed reports can be tested to the penny. |
| F3 | **Front desk and technicians see no reports** in the MVP. | `reports.view` is O/M by design (D3); technician self-stats are a later feature with its own privacy questions. |
| F4 | **Filters live in the URL**; default period This month; max range 366 days for every report and export. | Shareable, bookmarkable views; one cap keeps every query bounded. |
| F5 | **Date presets are worked out in the shop's timezone by one helper**; weeks start Sunday (US) or Monday (GB, PK) from the locale. | "Yesterday" must be the shop's yesterday; local week conventions differ. |
| F6 | Money reports use the stored **`businessDate`**; ticket and stock reports convert timestamps with the shop's **current** timezone. | Sprint 5 stored business dates for money (E33); tickets have none, and a timezone change is rare enough not to snapshot. |
| F7 | **A voided invoice is out of every sales, tax and margin total, even if voided on a later day**; it appears only in Refunds and voids and the Z-report. | A void means the sale never happened (E18); voids only happen while the session is open, so totals change at most within hours. |
| F8 | **Credit notes are subtracted on their own `businessDate`**, at their stored amounts and original tax rate; a refund never changes the period of the original sale. | Matches how tax is reported (credit in the period issued) and keeps closed periods stable. |
| F9 | **Tax summary on the invoice basis**, per stored rate snapshot, reconciling exactly to invoice and credit-note tax totals; market groupings (US by rate, UK output VAT with a "not a VAT return" note, PK goods vs services). No VAT return boxes, no cash accounting. | Gives the accountant a correct input without RepairOS claiming to file; filing logic is Phase 2 accounting work. |
| F10 | **COGS = invoice line cost − cost of restocked refund units**; services cost 0; lines with unknown cost are left out of margin and counted; warranty lines add cost with no sales. | Uses only Sprint 4/5 snapshots; restocked goods aren't a cost, fitted parts are; showing unknown cost honestly beats a wrong margin. |
| F11 | **Discounts are attributed to the invoice creator** (who checked out), including line discounts set on the ticket earlier. | That's what is stored (Sprint 5 §12.7); per-line discount authorship would need a new snapshot for little gain. |
| F12 | **Each report runs in one READ ONLY, REPEATABLE READ transaction** with a 10 s statement timeout (30 s for CSV). | Totals and rows come from one snapshot; a runaway query can't hurt the counter. |
| F13 | **New set-once ticket columns `firstReadyAt` and `firstReadyAssigneeUserId`**, backfilled from status history; turnaround = check-in → first ready in calendar time; technician "completed" = who was assigned at first ready; revenue follows the invoice line's technician. | Aggregating events per ticket is slow; first ready is when the repair was done (reopen doesn't reset it); opening-hours maths would need business-hours history and isn't worth it now. |
| F14 | **CSV export is synchronous and streamed**, capped at 100,000 rows and 366 days, 30 exports per user per hour; no async exports. | Fits shops with 1–3 locations in seconds; async needs file storage, expiring links and a new queue for no current need. |
| F15 | **Inventory value as of a date comes from the ledger** (last movement's `onHandAfter` and `avgCostAfterMinor`); value at price uses today's price, labelled. | The ledger already stores both; price history isn't stored. |
| F16 | **CSV format:** UTF-8 with BOM, comma, CRLF, RFC 4180 quoting, decimal major units with a currency column, ISO dates, shop-local times with a timezone column, totals row last. | Opens correctly in Excel and Sheets in all three markets and imports cleanly into accounting tools. |
| F17 | **CSV injection:** text cells starting with `= + - @`, tab or CR get a leading `'`; generated numbers and dates are never escaped. Exports hold bill-to names but no phone, email or address. | OWASP guidance without breaking negative numbers; keeps personal data in exports to what invoices already show. |
| F18 | **The trial lives in RepairOS, not Stripe:** 14 days ending at 23:59:59 shop time on day 14; no Stripe objects until the owner subscribes; RepairOS sends the trial reminder emails (3 days before, on the end day). | "No card required"; non-converting trials leave nothing in Stripe; a trial never ends mid-shift; Stripe can't email about a trial it doesn't know. |
| F19 | **Existing shops get 14 days from the migration**; demo-seed shops are COMPLIMENTARY. | Nobody is locked out on deploy; testers keep working. |
| F20 | **When access ends, the shop goes read-only, never locked:** everyone can sign in, read, print, export and GDPR-erase; billing, register close, clock-out, staff deactivation and public customer pages keep working; other writes get `402 SHOP_READ_ONLY`. Access is computed per request by one pure helper. | A shop's records (and its customers' devices) must never be held hostage; read-only is enough pressure to pay; no job needed at trial end. |
| F21 | **Subscribing during the trial keeps the remaining trial days** (`trial_end` = our trial end when more than 48 hours remain; otherwise charge now). | Rewards early conversion instead of punishing it; Stripe requires a trial end at least 48 hours ahead. |
| F22 | **Webhooks: verify signature, store the event id first, then retrieve the current subscription from Stripe and apply it** through one `applySubscription`; a newer live subscription wins over an older one; duplicates and races alert support. A new Checkout expires the previous one. | Retrieve-then-apply makes ordering irrelevant and repeats harmless; Stripe sends events at least once and in any order. |
| F23 | **`BILLING_PROVIDER` = stripe / fake / none.** Production requires stripe; staging and dev default to fake (in-app test checkout and portal through the same state machine); none = everyone complimentary (replaces `BILLING_ASSUME_PAID`); staging refuses live keys. Stripe sends payment-failed and card emails. | The app must work on staging without Stripe keys; one code path for state changes; no risk of real charges on staging. |
| F24 | **Prices are Stripe Prices found by lookup key**, created by an idempotent setup script; the app shows prices from a display table in contracts. | No price ids in env vars; the same script sets up test and live accounts; display doesn't depend on a network call. |
| F25 | **Stripe Checkout for subscribing and bundles** (billing address, tax ID, promotion codes on), **Customer Portal for card, invoices, billing details and cancel at period end**. | Hosted pages keep RepairOS out of PCI scope and handle 3-D Secure; promotion codes are free to enable for pilots and launch offers. |
| F26 | **PK shops are billed in USD** through Stripe at a PK-specific price (amount open, Q1); USD and GBP shops pay $50 / £40. | Stripe can't onboard PK merchants but the US/UK entity can charge PK cards; PK cards handle USD best for foreign merchants; a local price needs local payment methods (Phase 2). |
| F27 | **Plan changes happen in the app**: monthly → annual immediately with proration (charged now); annual → monthly through support; portal subscription updates off. | The portal can't update a subscription with two items (plan + extra users); the reverse switch needs schedules and is rare. |
| F28 | **Billing is per shop** (own customer, subscription, trial). Creating a shop is allowed only when every shop the user owns is paid (or none exists); the flat cap stays as a safety net, raised to 10. | "$50/store/month"; stops multiplying free trials without blocking real multi-store owners (closes the backlog item). |
| F29 | **Seat limit = 5 + extra users** (0–20 at $5 / £4 a month each), changed in the app on an active subscription; no extra users in the trial; reducing below used seats is refused. **Location limit stays 1** with no way to add locations (Phase 2). | Delivers the Sprint 1 promise ("extra users are $5/month"); a seat bought must be paid for; multi-location is a separate tier. |
| F30 | **SMS allowance from billing:** trial 50, paid or complimentary 300, read-only 0, per-shop override wins, calendar month as today. | Replaces `BILLING_ASSUME_PAID` with the real plan; keeps the Sprint 3 usage table and emails. |
| F31 | **SMS bundles are one-off prepaid purchases** (1,000 segments) through Checkout, credited by the webhook once per session, used after the monthly allowance and before the manual overflow, never expiring. No metered overage. | No surprise bills for small shops; one-off payments are simple and idempotent; expiry rules aren't worth the support load at this size. |
| F32 | **No SMS bundles for PK shops** in the MVP. | PK uses WhatsApp, and PK SMS needs a local gateway that isn't live. |
| F33 | **No automatic deletion of shop data** however long a shop is read-only, in the MVP. | Deleting data is irreversible and needs a published policy (Q4). |
| F34 | **Subscription prices are tax-exclusive; Checkout collects billing address and tax ID; Stripe Tax is behind `STRIPE_AUTOMATIC_TAX`, off by default.** | Collecting the data now makes tax switchable later without asking customers again; whether and where to charge tax is a registration decision (Q3). |
| F35 | **Support actions are CLI scripts** (complimentary period, trial extension, SMS credit adjustment, resync), audited as system with a note. Pilots who can't pay by card are COMPLIMENTARY until a date. | A back office isn't needed for 10 pilots; PK pilots may pay by bank transfer (Phase 2 local payments). |
| F36 | **Dashboard: report-backed tiles with `reports.view`, a "waiting for pickup over 3 days" list for everyone, and an owner Getting started checklist derived from data.** Tiles use the same helpers as reports. | "Numbers at a glance" for owners (PRODUCT.md personas); trial conversion depends on setup; tile and report must never disagree. |

## Open questions (product owner / legal / accountant)
Everything else above is decided. These need a person with authority, money or an account:
1. **Pakistan prices (product owner):** the PK plan price in USD (working figure **$20/month, $192/year**, close to the PKR 5,999 working price in the decision log), the PK extra-user price, and confirmation of the derived UK prices (extra user **£4**, SMS bundle **£12 / 1,000**). Needed before the PK beta; the code takes them from Stripe lookup keys, so changing them is configuration.
2. **Stripe account (product owner):** create the Stripe account for the RepairOS legal entity (US or UK), give test-mode keys for staging, set the statement descriptor and portal branding, and decide when to go live. Until then staging runs on the `fake` provider (F23).
3. **Tax on the subscription (accountant):** where RepairOS must register to charge sales tax / VAT on its own subscription (US states taxing SaaS, UK VAT, Pakistan), and whether to enable Stripe Tax (it costs a fee per transaction) at live launch (F34).
4. **Terms and data retention (legal):** subscription terms (auto-renewal, cancellation, refunds of unused annual time), and how long a cancelled or read-only shop's data is kept before deletion, with notice to the owner (F33). Needed before paid launch; add to the pre-launch legal review in docs/BACKLOG.md.

## Tech-lead rulings (2026-12-24)
- **R1 Prices (Q1):** build with the working figures as configuration in contracts (US $50 / $480, UK £40 / £384 if that is what B0 says, PK $20 / $192 USD, extra user $5 / £4, SMS bundle per B0/F31). They are **not final**: the product owner confirms them before go-live. Nothing customer-facing ships with them until then.
- **R2 Stripe account (Q2):** staging and dev run on `BILLING_PROVIDER=fake`. The fake provider must let a tester "subscribe", open a fake portal, buy a bundle and trigger payment-failed / canceled events from a dev-only page, so every billing state can be demoed without Stripe. The Stripe provider is built and tested against Stripe's test-mode API shapes with recorded fixtures (no network in tests). Creating the Stripe account, keys, branding and go-live is on the pre-launch list.
- **R3 Tax on our subscription (Q3):** `STRIPE_AUTOMATIC_TAX` stays off; accountant review is on the pre-launch list.
- **R4 Terms and retention (Q4):** F33 stands (no automatic deletion). Legal review of subscription terms and retention goes on the pre-launch list.
- **R5 Staging data:** demo seed shops are complimentary (F19). Shops testers create on staging start a 14-day trial and can be unlocked through the fake checkout.
- **R6 Screen-spec gaps and contract asks:** `docs/screens/sprint6.md` gaps G1–G28 and contract asks 1–15 are accepted with the designer's proposals and are part of this story. In particular: charts are a small token-coloured SVG component, no `recharts` dependency (G1); the fake provider's controls live in a staging-only "Test controls" card on Settings → Billing plus the fake checkout/portal pages, and "Payment fails" simulates a failed renewal immediately (G8); a complimentary period that ends makes the shop read-only with reason `COMPLIMENTARY_ENDED` (G10); "Money owed" replaces the Sprint 5 "Balance due" tile (G6); CSV streams always end with the Total row or an explicit truncation marker (G4); the read-only allow-list is exported from contracts (G9).
