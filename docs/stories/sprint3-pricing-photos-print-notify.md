# Sprint 3: Tickets II & notifications

**Goal:** the shop can **price a repair** from its own price list, **document the device with photos**, **print intake paperwork** (receipt and device label) and **get the customer's signature**, and the customer is **kept informed automatically** (SMS, WhatsApp, email and a public status page where they can approve the quote).

**Already done (not repeated here):** Sprint 1 tax rates (`rateMilliPct`, goods/services defaults, `pricesIncludeTax`, snapshot rule in `tax.ts`), fixed permission matrix, audit log, business hours, `EmailProvider` + worker `email` queue, file outbox in dev. Sprint 2 customers (preferred channel, `isWhatsapp` phone, per-channel **service opt-out** flags, append-only consent events), devices, tickets (gapless numbers, `estimateMinor`, statuses with `notifyCustomer` recorded as `notifyPending` on `status_changed` events), timeline with reserved kinds (`attachment_added`, `message_sent`, `approval_requested`, `approval_decided`, `item_added`, `item_removed`), customer-visible notes, global search with exact ticket-number jump, Print menu placeholder, `X-Shop-Id` guard, erase/export rules A11-b/c/d.

**Deferred and why:**
- **Stock** (stock levels, `StockMovement`, parts consumed by tickets, suppliers, purchase orders) → Sprint 4. This sprint defines the minimal **Product** record that Sprint 4 extends (§2.2).
- **Invoices, payments, the "balance due" guard on Collect, warranty rules, ticket-level/POS discounts** → Sprint 5. Ticket lines here are a **quote**, not an invoice.
- **SMS bundles and Stripe metering** → Sprint 6. This sprint counts and enforces the 300-segment quota (§6.9).
- **Editable issue chips and checklist items** (A18 said "with the price list") → **Sprint 6 polish** (decision B30): the built-in lists work and this sprint is already the largest.
- **Local SMS gateway for Pakistan** → after the PK pilot (B21). PK sends WhatsApp + email in MVP.

Roles: **O** = Owner, **M** = Manager, **FD** = Front desk, **T** = Technician.

Conventions (same as Sprints 1–2):
- Timestamps stored in UTC, shown in the **shop's** timezone and locale. Money = integer minor units + shop currency; **PKR amounts are always whole rupees** (multiples of 100 minor units), including tax (B6).
- Errors use the existing `ApiError` shape; new `code`s are listed per area.
- Contracts first (`packages/contracts`), then API, then UI. Pure money/tax/segment/template functions live in contracts and are unit-tested.
- Every new tenant table has `shopId`, goes through the scoped client, has an RLS policy and an isolation test. Platform-level tables (no `shopId`) are named as such.
- Side effects (queueing messages, deleting stored files) run **after commit** (`afterCommit`), as in Sprint 2.
- Lock order for new writes extends the Sprint 2 order: shop → status → customer → ticket → **ticket items / quote / attachments** → device → counters.

---

## 0. Permissions for this sprint

**No new permission keys** (B1). Existing keys get their first enforced meaning:

| Key | Sprint 3 meaning | O | M | FD | T |
|---|---|---|---|---|---|
| `tickets.view` | See ticket lines, totals, quotes, photos, signatures, message history on a ticket; **print** intake receipt and label; read the price list (search services/parts to add) | ✓ | ✓ | ✓ | ✓ |
| `tickets.create` | Capture the intake signature during check-in | ✓ | ✓ | ✓ | — |
| `tickets.edit` | Add/remove/change quantity of lines **at list price**; add **custom lines** (B4); send quote; record a phone/in-person approval; upload photos; change photo visibility; delete **own** photo within 10 min; **Send update** to the customer; mute updates for a ticket; capture a signature after check-in | ✓ | ✓ | ✓ | ✓ |
| `tickets.cancel` | Capture the **pickup** signature in the Collect dialog | ✓ | ✓ | ✓ | — |
| `pos.discount` | **Override a line's unit price** and give a **line discount** (B3) | ✓ | ✓ | — | — |
| `pricelist.manage` | Settings → Price list: create/edit/archive services, CSV import/export | ✓ | ✓ | — | — |
| `inventory.view` | See parts (name, SKU, price) in pickers | ✓ | ✓ | ✓ | ✓ |
| `inventory.view_cost` | See part **cost** (price list, part form, line margin hint) | ✓ | ✓ | — | — |
| `inventory.manage` | Create/edit/archive the minimal **part** records (§2.2) | ✓ | ✓ | — | — |
| `customers.manage` | Reset (revoke) a ticket's public link | ✓ | ✓ | ✓ | — |
| `customers.export_delete` | Delete **any** photo at any time (privacy removal); export/erase now include files (§3.6) | ✓ | ✓ | — | — |
| `notifications.manage` | Settings → Notifications: channels, templates, quiet hours, usage, shop-wide message log, unmatched inbound messages | ✓ | ✓ | — | — |
| `settings.manage` | Settings → Receipts & printing (logo, terms, footer, paper, label size, tax IDs); quote/signature settings in Settings → Tickets | ✓ | ✓ | — | — |

Contracts: add `SPRINT3_ENFORCED_PERMISSIONS` (`pricelist.manage`, `notifications.manage`, `pos.discount`, `inventory.view`, `inventory.view_cost`, `inventory.manage`) and update the JSDoc of `tickets.edit`, `pos.discount` and `inventory.manage` in `permissions.ts`. Snapshot test updated deliberately; **no grant changes**.

Consequences: Front desk and Technicians price repairs from the list but **cannot discount or change a list price** (Sprint 1 D3); they can add a clearly flagged custom line when a service is missing (B4). Technicians cannot capture the intake/pickup signature (they don't check in or collect).

---

## 1. Price list (services catalogue)

### Stories
**PL1. As an owner, I want a price list of repair services by device, so that everyone quotes the same price.**
1. Given `pricelist.manage`, When I open Settings → Price list → Services and click New service, Then I enter: **name** (e.g. "Screen replacement"), **applies to** = device type (or "Any type"), brand (or "Any brand"), model (or "Any model"; model suggestions from the built-in catalogue and the shop's devices), **price**, **tax class** (Services (default) / Goods / Exempt), optional **tax rate** override (else the shop default for the class), **estimated duration** (optional), **warranty days** (default 90), optional **code**, optional **issue link** (one of the built-in issue codes, e.g. Screen cracked), **linked default parts** (0–10, each with quantity and *Included in price* (default) or *Charged separately*), internal notes.
2. The price field is labelled "incl. tax" or "excl. tax" per the shop's `pricesIncludeTax`; PKR accepts whole rupees only (decimals rounded half-up on input, as `parseMajorAmount`).
3. When I save, Then the service is created and appears in the list; `service.created` is audited (name, price, tax class; no free text).
4. Given an active service already exists with the same name and the same type/brand/model, Then `409 SERVICE_DUPLICATE` "This service already exists for iPhone 13" with a link.
5. Editing a price writes `service.updated` (before/after price, tax class, active) and **never changes existing ticket lines** (they keep their snapshot, B8).
6. I can **archive** (hidden from pickers, kept on old lines) and **restore**. No hard delete.

**PL2. As front desk, I want to find "iPhone 13 screen" in two seconds, so that quoting doesn't slow check-in.**
1. Given `tickets.view`, When I type in the service picker (debounced 150 ms, min 2 chars), Then active services match on name, code, brand and model words in any order ("13 screen iphone" works), case- and accent-insensitive.
2. Given the ticket's device is known, Then results rank: **exact model** → same brand, any model → same type, any brand → any type; within a group, name match first. Services for **another model** are shown only when I search for that model explicitly, under "Other models".
3. Given the ticket has issue chips linked to services (e.g. Screen cracked → "Screen replacement – iPhone 13"), Then those services appear as **suggestions** before I type ("Suggested for this device").
4. Each result shows name, applies-to, price (in the shop's display mode), duration, warranty days. Enter adds it.
5. p95 < 150 ms with 5,000 services (B10).

**PL3. As an owner, I want to import and export the price list as CSV, so that I can set it up from a spreadsheet.**
1. Given `pricelist.manage`, When I choose Import, Then I can download a **template CSV** with example rows and columns: `code, name, device_type, brand, model, price, tax_class, tax_rate_name, duration_minutes, warranty_days, issue_code, linked_parts, active`.
2. When I upload a file (UTF-8 or UTF-8 with BOM, comma or semicolon separator auto-detected, ≤ 2 MB, ≤ 5,000 data rows), Then a **preview** shows every row with an outcome: **Create**, **Update** (changed fields listed), **Unchanged**, or **Error** with per-cell messages ("Row 14: price 'abc' is not a number", "Row 20: device_type 'Mobile' – use PHONE, TABLET, …", "Row 31: part SKU 'BAT-13' not found").
3. Matching: by `code` when present, else by (name, device_type, brand, model) case-insensitively; empty type/brand/model = "any".
4. `price` is in major units with `.` decimals (e.g. `129.00`, PKR `4999`), interpreted in the shop's display mode (incl./excl. tax). `linked_parts` = `SKU:qty:included|separate` separated by `;`.
5. When I click "Import {n} valid rows", Then valid rows are applied in **one transaction**, invalid rows are skipped and offered as an **error CSV** download; `pricelist.imported` is audited with counts (created/updated/skipped).
6. Duplicate rows inside the file (same match key twice) → both rows are errors.
7. **Export** downloads all services (active and archived, with `active` column) in the same format, UTF-8 with BOM; cells starting with `=`, `+`, `-`, `@`, tab or CR are prefixed with `'` (CSV injection).
8. Import is idempotent: importing the export of the same shop gives "0 created, 0 updated".

**PL4. US/UK/PK pricing.**
1. Prices are entered and shown as the shop sets `pricesIncludeTax` (US default exclusive, UK inclusive, PK exclusive by default), with the label "incl. VAT" / "excl. sales tax" / "excl. tax" using the shop's tax name.
2. PK: tax class defaults: services → "Sales tax on services", parts → "GST"; amounts are whole rupees everywhere (B6).
3. US: services default tax class **Services**; a US shop whose state doesn't tax labour sets the services default rate to 0% in Sprint 1 settings (no new setting).
4. Changing the shop's `pricesIncludeTax` later does not change stored prices: a warning in tax settings says "Prices in your price list are not recalculated. {n} services were entered including tax." (data unchanged; B7).

### Edge cases
- Service for "Any type" with a model set: invalid (model needs a type and a brand).
- Model typed with different spacing/case ("iphone13", "iPhone 13 "): matched through a normalised `modelKey` (lower-case, unaccented, spaces and dashes removed).
- Price 0 allowed (e.g. "Free diagnostic"), shown as "Free".
- A linked part is archived later: it is skipped when the service is added, with a toast "Part 'X' is archived and was not added".
- Tax rate override archived later: the service falls back to the class default and shows a warning badge in the list.
- Import file with Excel-style quotes, embedded newlines, trailing empty rows: parsed per RFC 4180; empty rows ignored.
- Import with a header in another order or extra unknown columns: columns are matched by header name; unknown columns are reported once and ignored; missing required columns (`name`, `price`) fail the whole file.
- Two managers import at once: the second preview is invalidated if the first commits (preview carries the price-list `version`; `409 STALE_RECORD`).

### Data
**Service** (new tenant table): `id`, `shopId`, `code?` (1–20, `[A-Za-z0-9-_.]`, unique per shop case-insensitive), `name` (1–80), `deviceType?` (DeviceType; null = any), `brand?` (≤40; null = any), `model?` (≤60; null = any; requires brand and type), `modelKey?` (normalised), `issueCode?` (IssueCode), `priceMinor` (int 0–100,000,000; PKR multiple of 100), `taxClass` `GOODS | SERVICES | EXEMPT`, `taxRateId?`, `durationMinutes?` (5–43,200), `warrantyDays` (0–730, default 90), `notes?` (≤500, internal), `archivedAt?`, `version`, `createdByUserId`, `createdAt`, `updatedAt`, `searchText` (lower unaccent of name, code, brand, model). Partial unique (shopId, lower(name), deviceType, brand, modelKey) where `archivedAt IS NULL` (nulls treated as "any" via `COALESCE`). Indexes: GIN trigram on `searchText`; `(shopId, deviceType, brand, modelKey)`; `(shopId, issueCode)`.

**ServicePart** (new tenant table): `id`, `shopId`, `serviceId`, `productId`, `quantity` (1–99), `chargeMode` `INCLUDED | SEPARATE`, `position`. Unique (serviceId, productId). Max 10 per service.

**ShopCatalogVersion**: `ShopCounter (shopId, name='pricelist')` row reused as the price-list version for import concurrency.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/services?q&deviceType&brand&model&issueCode&archived&cursor&limit` | List/search; with `deviceId` param ranks for that device (PL2) | `tickets.view` |
| `GET /api/services/:id` | Detail incl. linked parts | `tickets.view` |
| `POST /api/services` · `PATCH /api/services/:id` (version) | Create / edit | `pricelist.manage` |
| `POST /api/services/:id/archive` · `/restore` | Archive / restore | `pricelist.manage` |
| `POST /api/services/import/preview` (multipart CSV) | Parse + validate → preview id + rows | `pricelist.manage` |
| `POST /api/services/import/:previewId/commit` | Apply valid rows | `pricelist.manage` |
| `GET /api/services/export.csv` · `GET /api/services/import-template.csv` | Downloads | `pricelist.manage` |

Errors: `SERVICE_DUPLICATE`, `SERVICE_ARCHIVED`, `CSV_INVALID` (file-level), `IMPORT_PREVIEW_EXPIRED` (previews kept 30 min in Redis), `STALE_RECORD`.

### Screens
- **Settings → Price list** with tabs **Services** · **Parts**. Services: search, filters (type, brand, archived), table (name, applies to, price, tax class, duration, warranty, linked parts count), New service, Import, Export. States: loading, empty ("Add your first service or import a spreadsheet" + both buttons), no results, error.
- **Service editor** (side sheet): fields above, linked-parts repeater with part picker (shows cost to `inventory.view_cost` only).
- **Import wizard** (dialog): Upload → Preview (counts per outcome, filter to errors, row table) → Done (summary + error CSV). States: parsing, file error, preview expired, committing, committed.

### Out of scope
Price tiers per customer group, time-based or promotional pricing, variable pricing by colour/storage, bundles/packages, multi-currency, price history screen (audit covers it), supplier price feeds, seeded starter prices (prices vary too much; the template CSV has examples), editing issue/checklist presets (B30).

---

## 2. Ticket line items, totals and the quote

### 2.1 Stories
**LI1. As a technician or front desk, I want to add services and parts to a ticket, so that the customer gets an itemised quote.**
1. Given `tickets.edit` and a **non-closed** ticket, When I open the **Quote** panel on the ticket detail (or the Quote section in check-in), Then I can add a **service** (PL2 picker), a **part** (part picker: name, SKU, price) or a **custom line** (B4).
2. Adding a service also adds its linked parts: *Included* parts as lines at **price 0** labelled "Included in {service}", *Separate* parts at their own price. They are separate lines so Sprint 4 can consume stock from them.
3. Each line has: description (snapshot of the name, editable 1–120 chars), quantity (integer 1–999; services default 1), unit price (snapshot), tax class + tax rate (snapshot name and `rateMilliPct`), line discount, warranty days (services only), computed line net/tax/total.
4. I can change quantity and description and remove a line. Removing a service asks "Also remove the 2 included parts?" (default yes).
5. Every add/change/remove writes a timeline event (`item_added`, `item_changed`, `item_removed`) with the line description and amounts.
6. The panel shows **totals**: subtotal, discount total (if any), tax per rate ("VAT 20%: £21.50"; inclusive shops show "includes VAT £21.50"), **Total**. Exempt lines show "Exempt" and are not in any tax row.
7. Max **50 lines** per ticket; line total ≤ 1,000,000 major units; ticket total ≤ 10,000,000 major units.

**LI2. As a manager, I want to override a price or give a discount on a line, so that I can match a competitor or fix a mistake.**
1. Given `pos.discount`, When I edit a line's unit price or discount, Then I can set a new unit price (≥ 0) or a discount as an amount or a percentage (0.01–100%, stored as an amount in minor units, percentage kept for display); a **reason** is required (Price match, Goodwill, Repeat customer, Bundle, Mistake, Other + text ≤ 100).
2. Without `pos.discount`, the price and discount fields are read-only and the API returns `403 FORBIDDEN` for those fields (quantity/description still editable).
3. Overrides and discounts are shown on the line ("was $129.00", "−10%") and written to the timeline and to the audit log (`ticket_item.price_overridden`, `ticket_item.discounted`: line id, before/after minor amounts, reason code).
4. A discount can't exceed the line's gross amount (`400 VALIDATION_FAILED` "Discount can't be more than the line amount").

**LI3. Tax per line (shared engine).**
1. All arithmetic is in one pure, unit-tested contracts module `computeLine()` / `computeTicketTotals()` (MARKETS.md "Tax engine"), used by API, web, print and the public page; the API stores the computed amounts and the web never computes its own.
2. **Rate for a line** = the service's override rate if set, else the shop default for its tax class (`isDefaultGoods` / `isDefaultServices`); EXEMPT = no tax. The rate's `name` and `rateMilliPct` are **snapshotted on the line** (Sprint 1 snapshot rule).
3. **Exclusive** (`pricesIncludeTax=false`): `gross = unit × qty`; `net = gross − discount`; `tax = roundHalfUp(net × rate / 100,000)`; `total = net + tax`.
4. **Inclusive** (`pricesIncludeTax=true`): `gross = unit × qty` (tax-inclusive); `afterDiscount = gross − discount`; `net = roundHalfUp(afterDiscount × 100,000 / (100,000 + rate))`; `tax = afterDiscount − net`; `total = afterDiscount`.
5. Rounding is **per line, half-up** to the minor unit; for whole-unit currencies (PKR) to **whole rupees** (B6). Totals are sums of line amounts (never re-rounded), so receipts always add up.
6. Totals: `subtotal = Σ net`, `discountTotal = Σ discount`, `taxLines = Σ tax grouped by (rate name, rateMilliPct)` in descending rate order, `total = Σ total`.
7. The ticket snapshots `pricesIncludeTax` at creation (new column, backfilled from the shop); a later change of the shop setting doesn't change existing tickets (B7).
8. Test vectors (in `tax-engine.test.ts`) cover at least: US 8.875% exclusive with odd cents; UK 20% inclusive £129.99 (net 108.33, VAT 21.66); PK 18% goods + 16% services exclusive whole rupees (Rs 4,999 × 16% = 799.84 → **Rs 800**); discount + tax; quantity 3; exempt; 0% rate; included part at 0; half-up at exactly .5.

**LI4. Pricing lock (which statuses lock pricing).**
1. Lines can be added, changed and removed while the ticket's category is **open, waiting or ready**.
2. When the ticket is **closed** (Collected, Cancelled, custom closed), lines are **read-only** (`409 TICKET_CLOSED`). Reopen (≤ 7 days) unlocks them.
3. Sprint 5 adds: once an invoice exists for the ticket, lines are locked (invoice is immutable). The lock is one helper `canEditLines(ticket)` so Sprint 5 adds the condition in one place.
4. Changing lines after a quote was **sent** or **approved** is allowed (work continues) but the quote becomes **out of date** (§2.3).

**LI5. Estimate → quote total (migration path, B9).**
1. Sprint 2 tickets keep `estimateMinor` (no data migration of amounts). The ticket gets `quoteSource` derived at read time: `lines` if the ticket has ≥ 1 line, else `estimate` if `estimateMinor` is set, else `none`.
2. **Quote total** shown everywhere (list column, detail header, receipt, public page, `{{quote.total}}`) = line total when `lines`, else the estimate (labelled "Estimate (approximate)").
3. In check-in, the Sprint 2 **Estimate** field becomes the **Quote** section: a service picker (suggestions from the chosen issues) plus "Or enter a rough estimate" (the old field), which is hidden once a line is added.
4. On the ticket detail, a ticket with only an estimate shows "Turn estimate into a line" (`tickets.edit`): creates one **custom line** "Repair estimate" at that amount (services tax class), then `estimateMinor` stays as history ("Original estimate $120") and is no longer editable.
5. Contracts: `TicketDetail.estimate` stays (read-only once lines exist); new `TicketDetail.quote` `{ source, lines, totals, revision?, approval? }`; `TicketListItem.quoteTotal: Money | null`.
6. Sending a quote for approval needs `source = lines` (an itemised quote is what the customer approves). The send dialog offers the conversion in one click.

### 2.2 Parts (minimal record; Sprint 4 extends it)
**PA1. As an owner, I want simple part records now, so that quotes can include parts before stock tracking exists.**
1. Given `inventory.manage`, When I open Settings → Price list → Parts, Then I can create/edit/archive a part: **name** (1–120), **SKU** (1–40, unique per shop case-insensitive), **cost** (optional, visible with `inventory.view_cost`), **price**, **tax class** (Goods default / Services / Exempt), optional compatible device (type/brand/model, for picker ranking).
2. Given `inventory.view`, parts appear in the ticket part picker (name, SKU, price; ranking by compatible device like PL2).
3. No stock quantity is shown or tracked; the picker says "Stock tracking arrives with Inventory".
4. Audit `product.created`, `product.updated` (price/cost/tax class before/after), `product.archived`, `product.restored`.

**How Sprint 4 extends it without migration pain (B11):**
- The table is the final **`Product`** entity from ARCHITECTURE.md (not a temporary "Part" table) with `kind` `PART | ACCESSORY` (Sprint 3 creates PART only), so Sprint 4 adds columns (`barcode`, `trackStock` default false → true on first receipt, `reorderPoint`, `supplierId`, `isSerialized`) as **nullable/defaulted additions** and new tables (`StockLevel`, `StockMovement`) that reference `Product.id`. No renames, no data copy.
- `TicketItem.productId` already references `Product`; `TicketItem` has `stockState` `NOT_TRACKED` (Sprint 3 default) so Sprint 4 adds `RESERVED | CONSUMED | RETURNED` and links `StockMovement.ticketItemId`. Lines created in Sprint 3 stay `NOT_TRACKED` (no retroactive stock movements).
- SKU uniqueness and cost/price fields are final; Sprint 4's inventory CSV import uses the same SKU match key.

### 2.3 Quote approval
**QA1. As front desk, I want to send the quote to the customer, so that they can approve it from their phone.**
1. Given `tickets.edit`, a non-closed ticket with ≥ 1 line and a total > 0, When I click **Send quote**, Then a dialog shows the lines, total, validity ("Valid until 23/12/2026", shop setting, default 14 days), the channel that will be used (§6.3) and a message preview; I can switch to another allowed channel or choose **"Copy link only"**.
2. On send, a **quote revision** is created: an immutable snapshot of lines, totals, currency, `pricesIncludeTax`, terms version, `expiresAt`; the revision number increments (`Q1`, `Q2`…). Any earlier pending revision becomes **superseded** (its approve button disappears).
3. The message (template "Quote ready", §6.5) contains `{{links.approval}}` = the ticket's public link with `#quote`.
4. If the ticket is in an open/waiting status and Settings → Tickets **"When a quote is sent, move to"** is set (default **Awaiting approval**), Then the ticket moves there (system status change, timeline "Status changed by system: quote sent"). Ready statuses are not moved.
5. Timeline: `approval_requested` (revision, total, channel, message id).

**QA2. As a customer, I want to approve or decline the quote on my phone, without logging in.**
1. Given I open the public link (§6.10) and a **pending, unexpired** revision exists, Then the page shows the itemised quote (descriptions, quantities, line totals, discounts, tax lines, total in the shop currency/format), the warranty days per service, the shop's terms (collapsed, version shown) and two buttons **Approve quote** and **Decline**.
2. Approve: a checkbox "I approve this repair for {total} and accept the terms" is required; optional "Your name" (prefilled with the customer's first name). Decline: optional reason (≤ 500 chars).
3. When I confirm, Then the decision is recorded **once** with: revision id, decision, timestamp (server), **IP address**, user agent, **channel** = `LINK` plus the channel of the message that delivered the link if known (`via: SMS|WHATSAPP|EMAIL|PRINT|COPIED`), typed name, reason. The page shows "Thanks – {shop} has been told." Repeating the request returns the same result (idempotent per revision).
4. **Approved** → if the ticket is still in the status set as "quote sent" status, it moves to **"When approved, move to"** (default **In repair**; can be "Don't change status"); otherwise the status is left alone and a banner on the ticket says "Quote approved while ticket was in {status}". **Declined** → status unchanged by default ("When declined, move to": default "Don't change status"); the ticket shows a **"Quote declined"** badge and appears in a "Quote declined" filter so staff can call the customer or cancel with the existing reason "Customer declined estimate".
5. Timeline: `approval_decided` (revision, decision, via, reason if any). Staff who have the ticket open see it live on next refetch (focus / 30 s polling on the detail page).
6. Given the revision is superseded, expired, or the ticket is closed, Then the page shows the state ("This quote was updated – see the latest below" / "This quote expired on … Contact {shop}" / no buttons) and the API returns `409 QUOTE_NOT_PENDING`.

**QA3. As front desk, I want to record an approval the customer gave by phone or at the counter.**
1. Given `tickets.edit` and a pending revision (or the current lines, which creates a revision first), When I choose **Record approval**, Then I pick Approved/Declined, channel **Phone** or **In person**, and a note (3–200 chars, required); optionally capture an on-screen signature (in person, §5).
2. It is recorded like QA2 with `recordedByUserId` and no IP; audit `quote.decision_recorded` (ticket id, revision, decision, channel).

**QA4. Quote out of date.**
1. Given a revision was sent or approved, When anyone changes the lines so that the totals or any line differ, Then the Quote panel shows "Changed since Q2 was {sent|approved} ({old total} → {new total})" with **Send updated quote** and **Record approval**.
2. Work is never blocked by an out-of-date quote (B12); Sprint 5 checkout will show the approved vs current total.

### 2.4 Edge cases
- Ticket currency differs from shop currency (shop can't change currency, Sprint 1): not possible; API asserts it.
- Tax rate archived after a line was added: the line keeps its snapshot; new lines use the current default. If the shop has **no** default rate for a class (impossible by D1) the API returns `409 TAX_RATE_MISSING`.
- Inclusive shop, 100% discount: net 0, tax 0, total 0 (allowed with a reason).
- Quantity edit on an "Included" part: allowed (e.g. 2 screws), price stays 0.
- Service removed whose included parts were edited: the confirm dialog lists them; parts can be kept as standalone lines.
- Two people edit lines at once: lines carry the ticket's `itemsVersion`; the second write gets `409 STALE_RECORD` "The quote changed. Reloaded." (lines don't bump the ticket `version`, like notes – B13).
- Customer approves at the same moment staff sends a new revision: whichever commits first wins under the ticket row lock; the approval of a superseded revision returns `QUOTE_NOT_PENDING` and the page reloads to the new revision.
- Customer approves twice from two tabs: idempotent; one decision.
- Erased customer: quote panel read-only once the ticket is closed (erase requires no open tickets).
- Warranty ticket: lines allowed; free-of-charge pricing rules come in Sprint 5 (staff can use a 100% discount with reason "Goodwill" if O/M).
- Ticket total 0 (e.g. free diagnostic only): sending a quote is blocked ("Nothing to approve").

### 2.5 Data
**Product** (new tenant table, final Sprint 4 entity): `id`, `shopId`, `kind` `PART | ACCESSORY` (S3: PART), `name` (1–120), `sku` (1–40; unique (shopId, lower(sku))), `costMinor?`, `priceMinor` (0–100,000,000; PKR whole), `taxClass`, `deviceType?`, `brand?`, `modelKey?`, `archivedAt?`, `version`, `createdByUserId`, `createdAt`, `updatedAt`, `searchText`. GIN trigram on `searchText`.

**TicketItem** (new tenant table): `id`, `shopId`, `ticketId`, `position`, `kind` `SERVICE | PART | CUSTOM`, `serviceId?`, `productId?`, `parentItemId?` (included part → its service line), `chargeMode?` `INCLUDED | SEPARATE`, `description` (1–120), `quantity` (1–999), `listUnitPriceMinor?` (catalogue price at add time; null for custom), `unitPriceMinor`, `priceOverrideReason?`, `discountMinor` (≥ 0), `discountPercentBp?` (display), `discountReason?`, `taxClass`, `taxRateId?`, `taxRateName?`, `rateMilliPct` (0 for exempt), `netMinor`, `taxMinor`, `totalMinor`, `warrantyDays?`, `stockState` `NOT_TRACKED` (S4 adds values), `createdByUserId`, `createdAt`, `updatedAt`. Index (shopId, ticketId, position).

**Ticket** additions: `pricesIncludeTax` (bool, backfilled from shop), `itemsVersion` (int, default 0), denormalised `quoteTotalMinor?` (for list column; updated in the same transaction as lines), `quoteDeclinedAt?` (badge/filter; cleared by a newer revision).

**QuoteRevision** (new tenant table, immutable): `id`, `shopId`, `ticketId`, `number` (1..n per ticket), `snapshot` (jsonb: lines + totals + currency + pricesIncludeTax), `totalMinor`, `termsVersionId?`, `sentVia?` `SMS | WHATSAPP | EMAIL | COPIED | NONE`, `messageId?`, `expiresAt`, `state` `PENDING | APPROVED | DECLINED | SUPERSEDED | EXPIRED` (expired derived at read time; stored on decision), `createdByUserId`, `createdAt`. Unique (ticketId, number).

**QuoteDecision** (new tenant table, append-only, one per revision): `id`, `shopId`, `ticketId`, `revisionId` (unique), `decision` `APPROVED | DECLINED`, `channel` `LINK | PHONE | IN_PERSON`, `via?`, `signerName?` (≤ 80), `reason?` (≤ 500), `ip?` (inet), `userAgent?` (≤ 300), `signatureAttachmentId?`, `recordedByUserId?`, `createdAt`.

**ShopTicketSettings** additions: `quoteValidityDays` (1–90, default 14), `quoteSentStatusId?` (default Awaiting approval), `quoteApprovedStatusId?` (default In repair), `quoteDeclinedStatusId?` (default null), `intakeSignature` `OFF | OPTIONAL | REQUIRED` (default OPTIONAL), `pickupSignature` `OFF | OPTIONAL | REQUIRED` (default OFF). Target statuses must be non-closed and not hidden (`400`); hiding a status that is a target → warning and the setting falls back to "Don't change status".

### 2.6 API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/products?q&deviceId&archived&cursor` · `GET /api/products/:id` | Part list/search (cost only with `inventory.view_cost`) | `inventory.view` |
| `POST /api/products` · `PATCH /api/products/:id` · `/archive` · `/restore` | Manage parts | `inventory.manage` |
| `GET /api/tickets/:id/items` | Lines + totals + quote state | `tickets.view` |
| `POST /api/tickets/:id/items` `{ itemsVersion, serviceId \| productId \| custom, quantity?, unitPriceMinor?, discount? }` | Add (with included parts) | `tickets.edit` (+ `pos.discount` for price/discount) |
| `PATCH /api/tickets/:id/items/:itemId` `{ itemsVersion, … }` | Change qty/description/price/discount | `tickets.edit` (+ `pos.discount`) |
| `DELETE /api/tickets/:id/items/:itemId?withIncluded=true` (`itemsVersion` in body) | Remove | `tickets.edit` |
| `POST /api/tickets/:id/items/from-estimate` | Turn estimate into a line | `tickets.edit` |
| `POST /api/tickets/:id/quote/send` `{ channel?: …, copyOnly?: bool }` | New revision + message | `tickets.edit` |
| `POST /api/tickets/:id/quote/decision` `{ revisionId, decision, channel, note, signature? }` | Record phone/in-person decision | `tickets.edit` |
| `GET /api/tickets/:id/quote/revisions` | History | `tickets.view` |

Errors: `TICKET_CLOSED`, `STALE_RECORD`, `ITEM_LIMIT_REACHED`, `SERVICE_ARCHIVED`, `PRODUCT_ARCHIVED`, `TAX_RATE_MISSING`, `QUOTE_EMPTY`, `QUOTE_NOT_PENDING`, `FORBIDDEN` (price/discount without `pos.discount`).

### 2.7 Screens
- **Ticket detail → Quote panel** (new card under Issues & intake): line table (description, qty, unit, discount, tax, total; badges Custom / Included / Price changed), add bar (Service · Part · Custom line), totals block, quote status strip ("Q2 sent by WhatsApp 10:42 · Pending", "Approved by link 11:05", "Declined", "Out of date"), actions Send quote / Record approval / Revisions. States: empty ("No items yet. Add a service from your price list."), loading, saving line, stale reload, read-only (closed), price list empty ("Your price list is empty" + link for `pricelist.manage`, custom line otherwise).
- **Check-in → Quote section** (replaces Estimate): suggestions, picker, compact lines, "Or enter a rough estimate".
- **Dialogs:** Edit line (price/discount with reason for `pos.discount`), Remove service, Send quote (channel, preview, validity), Record approval, Revisions (list with snapshot view).
- **Settings → Price list → Parts** tab.
- **Ticket list:** new column "Quote" (total), filter "Quote declined" / "Awaiting approval".

### 2.8 Out of scope
Stock reservation/consumption (S4), invoices/payments/deposits (S5), ticket-level discounts and coupons (S5 POS), warranty-free pricing rules (S5), decimal quantities, labour time tracking, multiple quotes/options per ticket ("good/better/best"), e-signature of the quote on the public page (a checkbox + typed name is the MVP), approval reminders (Phase 2).

---

## 3. Photos and attachments

### Stories
**PH1. As front desk, I want to photograph the device at check-in, so that its condition is documented.**
1. Given `tickets.create` in check-in (or `tickets.edit` on the ticket detail), When I use the **Photos** area, Then on a phone/tablet **Take photo** opens the rear camera (`<input type="file" accept="image/*" capture="environment">`) and I can take several in a row; on desktop I can **drag and drop** or browse; paste from clipboard also works.
2. Accepted inputs: JPEG, PNG, WebP, HEIC/HEIF; up to **15 MB** per file before processing; up to **20 photos per ticket** (B14). The browser first downsizes to max 2560 px on the long edge as JPEG (faster on shop Wi-Fi); the server never trusts that (PH4).
3. Each upload shows progress, then a thumbnail; failed uploads show "Retry" and never block ticket creation (photos taken during check-in upload in the background and attach after the ticket is created; if the page is left before upload completes, a warning asks to stay).
4. Each photo is **Internal** by default; a switch "Show to customer" per photo (B15).
5. Optional caption (≤ 120) and a **"Shows a person or personal data"** flag (e.g. a face, an ID, messages on screen) (B17).
6. Timeline: `attachment_added` (one event per upload batch within 60 s: "Sam added 4 photos"), thumbnails clickable.

**PH2. As a technician, I want to add photos during the repair, so that I can show damage found inside (e.g. liquid damage).**
1. Same as PH1 from the ticket detail and from the technician's queue row menu ("Add photo").
2. Photos are allowed on **closed** tickets too (e.g. a photo at pickup), like notes.
3. The gallery shows all photos with uploader, time, visibility badge; full-size view with swipe/arrow keys.

**PH3. As an owner, I want photo deletion to be controlled and audited, so that evidence for disputes can't vanish.**
1. The uploader can delete their own photo within **10 minutes** (mistakes, blurry shots), with `tickets.edit`.
2. After that, only `customers.export_delete` (O/M) can delete, with a reason (Wrong ticket, Shows personal data, Customer request, Other + text).
3. Deletion removes the stored files (original-size and thumbnail) **after commit** through a worker job; the DB row becomes a tombstone (`deletedAt`, `deletedByUserId`, `deleteReason`); the timeline shows "Photo deleted by Sam (reason)"; audit `attachment.deleted` (attachment id, ticket id, reason code; no file name).
4. **Signatures can't be deleted** by anyone except through customer erase.
5. Visibility changes write `attachment_visibility_changed` to the timeline.

**PH4. Upload safety (security).**
1. The API sniffs the **magic bytes** (not the extension or `Content-Type`) and accepts only JPEG, PNG, WebP, HEIC/HEIF; anything else → `415 UNSUPPORTED_FILE_TYPE`.
2. Images are **decoded and re-encoded** server-side (sharp): auto-rotated per EXIF orientation, then **all metadata stripped** (EXIF, GPS, XMP, ICC reduced to sRGB), output JPEG quality 82, max 2560 px long edge; thumbnail 400 px. The original upload is never stored.
3. Decompression-bomb guard: reject images over 50 megapixels or that fail to decode within 10 s (`422 IMAGE_UNREADABLE`).
4. Request body limit 15 MB at the proxy and in the API; per-user upload rate limit 60/10 min; per-shop storage soft cap 5 GB (warning to owner; B16).
5. Stored object keys are random (`shops/{shopId}/att/{attachmentId}/{full|thumb}.jpg`), contain **no names or ticket numbers**, the bucket is **private**; files are served through **short-lived signed URLs** (5 min, `Content-Disposition: inline`, `Content-Type: image/jpeg`, `X-Content-Type-Options: nosniff`) issued only after the permission/tenant check.
6. SVG is never accepted (script risk), including for the logo.

**PH5. Storage behind an interface.**
1. A `FileStorage` interface in the API (`put(key, bytes, contentType)`, `getSignedUrl(key, ttl)`, `delete(key)`, `head(key)`) with adapters: **S3-compatible** (Cloudflare R2 in production, any S3 for tests via MinIO optional) and **local disk** for dev/test (files under `.storage/`, gitignored; signed URLs served by an API route that verifies an HMAC and expiry).
2. Config: `STORAGE_DRIVER=r2|local`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `STORAGE_URL_SIGNING_KEY` (local) in `.env.example`; production refuses to start with `local`.
3. The same storage holds the **shop logo** (§4) and **signatures** (§5).

**PH6. Erase and export interplay (A11-b/c), decision B17.**
1. **Export** (A11-c) becomes a **ZIP**: `customer.json` (as today, plus `attachments[]` metadata, quote decisions with IP, messages with bodies and delivery status) and `files/` with every non-deleted photo and signature on the customer's tickets.
2. **Erase**: deletes **all signatures**, all photos flagged **"Shows a person or personal data"**, and IP/user agent on quote decisions; message recipient addresses and bodies are replaced by `[erased]` (A11-b); the ticket's public link is revoked. **Device photos not flagged are kept** as repair records (like ticket notes). The erase dialog shows the counts and offers **"Also delete all {n} other photos"** (unticked by default).
3. Captions are free text and are redacted by the A11-b rule like notes.

### Edge cases
- iOS HEIC from the photo library: converted to JPEG in the browser where possible; otherwise sent as HEIC and decoded on the server; if the server build can't decode HEIC → `415` with "Take the photo again with the camera button".
- Photo limit reached: the add button is disabled with "20 photos per ticket"; API `409 ATTACHMENT_LIMIT_REACHED`.
- Upload in progress while the ticket is closed by someone else: the upload still attaches (closed tickets accept photos).
- Ticket in another shop (stale tab): `409 ACTIVE_SHOP_CHANGED` before any bytes are stored.
- Storage outage: upload fails with `503 STORAGE_UNAVAILABLE`, retry offered; ticket creation is never rolled back for a photo.
- Orphaned objects (stored but DB commit failed): written under a `tmp/` prefix first and moved/recorded in the commit; a daily maintenance job deletes `tmp/` objects older than 24 h.
- A photo marked customer-visible on a ticket whose customer is later erased: kept only if not flagged; the public link is revoked anyway.

### Data
**Attachment** (new tenant table): `id`, `shopId`, `ticketId?` (null for the shop logo), `kind` `PHOTO | SIGNATURE | LOGO`, `visibility` `INTERNAL | CUSTOMER` (signatures INTERNAL), `caption?` (≤ 120), `containsPersonalData` (bool), `storageKey`, `thumbKey?`, `contentType` (`image/jpeg` / `image/png` for signatures/logo), `width`, `height`, `byteSize`, `sha256`, `uploadedByUserId`, `createdAt`, `deletedAt?`, `deletedByUserId?`, `deleteReason?`. For signatures: `signatureContext` `INTAKE | PICKUP | QUOTE`, `termsVersionId?`, `signerName?`. Index (shopId, ticketId, createdAt). Count limit enforced under the ticket row lock.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/tickets/:id/attachments` (multipart, one file; `visibility`, `caption`, `containsPersonalData`) | Upload photo | `tickets.edit` (or `tickets.create` within 30 min of creating the ticket, for check-in uploads) |
| `GET /api/tickets/:id/attachments` | List with signed thumb/full URLs (5 min) | `tickets.view` |
| `PATCH /api/tickets/:id/attachments/:aid` `{ visibility?, caption?, containsPersonalData? }` | Edit | `tickets.edit` |
| `DELETE /api/tickets/:id/attachments/:aid` `{ reason? }` | Delete (own ≤ 10 min, else O/M) | `tickets.edit` / `customers.export_delete` |
| `GET /api/files/local/:key?exp&sig` | Dev/local adapter only | signature |

Errors: `UNSUPPORTED_FILE_TYPE` (415), `FILE_TOO_LARGE` (413), `IMAGE_UNREADABLE` (422), `ATTACHMENT_LIMIT_REACHED`, `ATTACHMENT_DELETE_WINDOW_PASSED`, `STORAGE_UNAVAILABLE`, `RATE_LIMITED`.

### Screens
- **Check-in → Photos** (inline strip after Condition): Take photo / Add files, thumbnails with progress, per-photo menu (Show to customer, Personal data, Caption, Remove).
- **Ticket detail → Photos card**: grid, filter All/Customer-visible, lightbox, upload drop zone. States: empty ("No photos yet"), uploading, failed (Retry), limit reached, deleted tombstone in timeline.
- **Erase dialog** update (counts of signatures/photos/messages; "Also delete all other photos").

### Out of scope
Video, PDF/document attachments, annotations/drawing on photos, before/after comparison view, photos on customer or device records (only on tickets), customer uploads from the public page, image AI (damage detection), per-shop storage billing (B16 caps only).

---

## 4. Printing

### Stories
**PR1. As front desk, I want to print an intake receipt, so that the customer leaves with proof of what they left.**
1. Given `tickets.view`, When I choose **Print → Intake receipt** on the ticket (or "Print receipt" on the check-in success toast, or shortcut **P** on the ticket detail), Then a print view opens in a new tab and calls the browser print dialog.
2. Formats: **80 mm thermal** and **full page** (A4 or US Letter). The default comes from Settings → Receipts & printing (per device: the last format used on this browser is remembered); full-page default paper is **Letter for US, A4 for GB/PK** (B19).
3. Content (in order): shop logo (grayscale on thermal), shop name, address, phone, **VAT number (GB) / NTN and STRN (PK)** if set; title "Repair intake receipt – not a tax invoice"; **ticket number** big + **Code 128 barcode** of the ticket number; date/time of check-in; staff first name; customer name and primary phone; device (type, brand model, colour, IMEI/serial **last 4 only**); lock type ("PIN given" / "No passcode") – **never the passcode**; issues and description; **condition checklist** (Fail items first; "Untested" summarised); condition notes; **accessories left**; **quote** (lines + totals, or "Estimate (approximate) $X", or "Quote to follow"); due date; **terms & conditions** (current version, version number printed); **signature** image with name and time if captured, else a blank signature line "Customer signature"; **QR code** to the public status page with "Track your repair" (if notifications/public page enabled); receipt footer text.
4. Thermal layout uses a single 72 mm printable column, 12 pt minimum for the ticket number, no colours; A4/Letter uses two columns for device/customer and prints terms in full.
5. Each print request writes a timeline event `printed` (`document: intake_receipt | device_label`, `format`, `copy` = 1 for the first, n for reprints: "Reprinted intake receipt (copy 2)").

**PR2. As a technician, I want a device label with a barcode, so that devices on the shelf are never mixed up.**
1. Given `tickets.view`, When I choose **Print → Device label**, Then a label prints with: ticket number (largest text), **Code 128 barcode** of the ticket number, customer **first name + last initial** ("Ali K."), device brand model, due date, Urgent marker if urgent. No phone, no passcode, no full name (shelf privacy, B20).
2. Label sizes: **57 × 32 mm** (default) and **2 × 1 in (51 × 25 mm)**; choose in settings. Print CSS uses `@page { size: … ; margin: 0 }`.
3. Copies 1–5 per print (e.g. one on the device, one on the bag).
4. Reprints are logged as in PR1.5.

**PR3. As front desk, I want to scan a label to open the ticket, so that pickup is instant.**
1. The barcode encodes the ticket's display label (`{prefix}{number}`, e.g. `T-1042`); `parseTicketNumberQuery()` is extended to accept **any** 0–5 letter/dash prefix followed by digits, so labels printed before a prefix change still resolve (B18).
2. A USB/Bluetooth scanner in **keyboard-wedge** mode types the label + Enter: in the global search box this hits the Sprint 2 exact-match jump; in any ticket/customer search box it filters to the ticket.
3. **Scan anywhere:** when no input has focus, a burst of ≥ 4 characters within 100 ms ending in Enter is treated as a scan and opens the ticket directly (or the global search with the value if no exact match). Disabled while a dialog is open.
4. The intake receipt barcode works the same way.

**PR4. As an owner, I want to set my terms, footer and paper, so that the paperwork fits my shop.**
1. Given `settings.manage`, Settings → **Receipts & printing** has: **logo** upload (PNG/JPEG/WebP ≤ 2 MB, re-encoded PNG ≤ 1024 px, PH4 rules; removing allowed), **repair terms & conditions** (plain text with line breaks, ≤ 5,000 chars), **receipt footer** (≤ 300 chars), **full-page paper** (A4/Letter), **default receipt format** (Thermal 80 mm / Full page), **label size**, **tax IDs** (GB: VAT number; PK: NTN, STRN; validated loosely: GB `GB` + 9 or 12 digits optional prefix; PK NTN 7–8 digits with optional check digit, STRN 13 digits), **show QR code on receipt** (default on).
2. Saving new terms creates a new **terms version** (number + text + who + when, immutable); signatures and quote revisions point at the version shown at the time.
3. New shops get **default sample terms** per country (data protection, unclaimed devices after 90 days, liability for data loss, passcode use, warranty covers the work done only) with a banner "These are sample terms. Review them with your adviser." (B23)
4. Audits: `shop.logo_updated`, `shop.print_settings_updated`, `terms.published` (version number).
5. Preview button shows a sample receipt and label with the seed ticket.

**PR5. Replace the Sprint 2 Print placeholder.**
1. The disabled Print menu (`ComingSoon`) becomes active with **Intake receipt**, **Device label**, and a disabled **Invoice** item ("Coming with checkout").
2. After check-in, the success toast offers **Print receipt** and **Print label**; Settings → Receipts & printing has "After check-in, open: Nothing / Receipt / Label" (default **Nothing**, to protect the 60-second path; B22).

### Edge cases
- Printer offline/no paper: the browser dialog handles it; we can't detect it. The `printed` event is logged when the print view is **opened** (recorded as "print requested"), so a failed print may show as printed; staff simply reprint.
- Pop-up blocked: print opens in the same tab with a Back button instead.
- Safari/iPad: printing from a new tab works with AirPrint; thermal printers on iPad need an AirPrint-capable model (documented in the help text, not solved).
- Very long issues/terms on thermal: wraps; no truncation of terms; checklist collapses to "All passed" if nothing failed.
- Erased customer: receipt prints "Erased customer", no phone; label "Erased customer".
- No logo: shop name only. Logo with transparency on thermal: flattened on white.
- Non-Latin text (Urdu customer name): printed with the system font stack that supports it; barcode is ASCII only (ticket number).
- Prefix contains only digits? Not possible (`[A-Z-]`).

### Data
**ShopPrintSettings** (new tenant table, one row per shop): `logoAttachmentId?`, `receiptFooter?`, `paperSize` `A4 | LETTER`, `defaultReceiptFormat` `THERMAL_80 | FULL_PAGE`, `labelSize` `57x32 | 51x25`, `afterCheckIn` `NONE | RECEIPT | LABEL`, `showQrCode`, `vatNumber?`, `ntn?`, `strn?`, `version`.
**TermsVersion** (new tenant table, immutable): `id`, `shopId`, `number` (1..n), `body` (≤ 5,000), `createdByUserId?` (null = seeded sample), `createdAt`. Current = highest number.
Timeline type `printed` (new): `{ document, format, copy }`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/tickets/:id/print-data?document=intake_receipt\|device_label` | Everything the template needs (shop, ticket, lines, terms, signed logo/signature URLs) | `tickets.view` |
| `POST /api/tickets/:id/print-log` `{ document, format, copies }` | Timeline `printed` | `tickets.view` |
| `GET/PATCH /api/shop/print-settings` | Settings | `settings.view` / `settings.manage` |
| `POST /api/shop/logo` (multipart) · `DELETE /api/shop/logo` | Logo | `settings.manage` |
| `GET /api/shop/terms` · `POST /api/shop/terms` `{ body }` · `GET /api/shop/terms/versions` | Terms | `tickets.view` (read) / `settings.manage` |

Print templates are React components in `packages/print` (owned by frontend/integrations), rendered by a web route `/print/tickets/[id]/[document]?format=` with print CSS; barcodes and QR via `bwip-js` rendered to SVG (ARCHITECTURE.md).

### Screens
- **Print views** (intake receipt thermal, intake receipt A4/Letter, device label 57×32 / 51×25): render, auto-open dialog, "Print again" / "Close" bar hidden in print.
- **Print menu** on ticket header; toast actions after check-in.
- **Settings → Receipts & printing**: logo, terms editor (with version history list), footer, paper/format/label, tax IDs, QR toggle, Preview.

### Out of scope
Invoice/sales receipt printing (S5), direct printing without the dialog (PrintNode/QZ Tray, later), 58 mm thermal, label designer, custom receipt templates/HTML, printing photos, emailing the intake receipt as PDF (the status link replaces it), multi-language receipts.

---

## 5. Customer signature

**SG1. As front desk, I want the customer to sign on screen at intake, so that they accept our terms.**
1. Given `tickets.create` and Settings → Tickets `intakeSignature` = OPTIONAL or REQUIRED, Then check-in shows a **Signature** section: "Hand to customer" opens a full-screen customer view with the shop name, device, issues, quote total (or estimate), the **current terms** (scrollable) and a signature pad (pointer events: finger, stylus, mouse), "Clear" and "Done".
2. With REQUIRED, the ticket can't be created without a signature (`400 SIGNATURE_REQUIRED`); with OPTIONAL the section can be skipped ("Skip signature").
3. On create, the signature is stored as a **PNG attachment** (`kind=SIGNATURE`, context INTAKE) linked to the **terms version** shown and the signer name (defaults to the customer's display name, editable), in the same request as the ticket (the image is uploaded to a temp key first and committed with the ticket).
4. The signature appears on the ticket (Signatures card: image, name, time, "Terms v3"), on the intake receipt, and in the timeline (`signature_captured`).
5. A signature can also be captured **after** check-in from the ticket detail ("Get signature", `tickets.edit`) if none exists for INTAKE.
6. Validation: the pad must contain a stroke covering at least 2% of the area (rejects accidental taps); PNG ≤ 200 KB, max 1200×400, transparent background flattened white.

**SG2. As front desk, I want an optional pickup signature, so that I have proof the device was handed back.**
1. Given `tickets.cancel` and `pickupSignature` OPTIONAL/REQUIRED, the **Collect** dialog shows "Customer signature on pickup" (context PICKUP, linked to the current terms version); REQUIRED blocks Collect without it (`400 SIGNATURE_REQUIRED`).
2. Shown on the ticket and timeline like SG1.

Edge cases: terms changed between opening the customer view and signing → the version displayed is the one stored (the client sends `termsVersionId`; the API accepts any existing version of this shop). Customer refuses to sign with REQUIRED → staff can't create the ticket; O/M can switch the setting (documented). Signature on an erased customer → deleted by erase (§3.6). Device without touch (desktop) → mouse signing works; a USB signature pad is out of scope.

Out of scope: signatures on the public page, typed/biometric e-signature compliance (ESIGN/eIDAS advanced), signature on quote approval by link (QA2 uses checkbox + name), signing several documents.

---

## 6. Customer notifications

### 6.1 Channels and providers (decisions B21–B26)
| | US | UK | PK |
|---|---|---|---|
| **SMS** | Twilio, **per-shop toll-free number** with toll-free verification (simpler than 10DLC for a platform with many small brands) | Twilio, **per-shop UK mobile number** (two-way, so STOP and replies work; alphanumeric sender later) | **Off in MVP** (B21). Manual "Open SMS app" link on a phone/tablet as fallback |
| **WhatsApp** | Optional (same as PK) | Optional | **Default channel.** Mode A "**Click-to-chat**" (works on day one, manual) or Mode B "**WhatsApp API**" (automatic, via Twilio WhatsApp senders on the shop's own number) |
| **Email** | Existing `EmailProvider` (Resend), from "{Shop} via RepairOS <updates@…>", reply-to = shop's notification email | same | same |

- Each shop gets its own **Twilio subaccount** (isolation of numbers, opt-out lists, credentials and usage); subaccount SID + auth token are stored encrypted with `FIELD_ENCRYPTION_KEY` (B24).
- Provisioning a number / WhatsApp sender is **assisted** by RepairOS staff in MVP (a "Request SMS number" / "Connect WhatsApp" form collects the business details; status Pending → Active). Self-serve embedded signup is Phase 2. The **purchase and registration step needs the product owner's go-ahead** before the first real number (cost and external registration; tracked as a launch task, not an open question).
- `MessagingProvider` interface (MARKETS.md) with methods `send({ channel, to, body | template, statusCallback })`, `parseStatusWebhook(req)`, `parseInboundWebhook(req)`, `verifySignature(req)`; adapters: `twilio-sms`, `twilio-whatsapp`, `file-outbox` (dev/test: writes to `.outbox/` like email and simulates delivery callbacks), `manual` (click-to-chat / SMS link).

### 6.2 Triggers
**NT1. As an owner, I want customers told automatically when their repair reaches key statuses, so that the phone stops ringing.**
1. Given Settings → Notifications **"Send automatic updates"** is on (default **on**) and the ticket isn't muted, When a ticket **enters** a status whose `notifyCustomer` is true (including **creation** in the INITIAL status), Then one message is planned for the customer through the channel chosen by §6.3, using that status's template (§6.5).
2. The message is queued with a **60-second grace delay** (B27): if the ticket leaves that status within the delay (mis-click), the message is **skipped** ("Not sent: status changed").
3. At send time the worker re-checks: ticket still in that status, not closed unless the status is closed, customer not erased, channel still allowed, quiet hours (§6.8), quota (§6.9). Otherwise the message becomes `SKIPPED` with a reason, or `SCHEDULED` for later.
4. Historic Sprint 2 `notifyPending` events are **never** sent (no backfill); only changes after the feature is enabled.
5. Rate guard: at most **5 automatic messages per ticket per day** and 500 per shop per hour; more are `SKIPPED (limit)` with a warning on the ticket (loop/abuse guard).
6. Quote sent (QA1) uses the **Quote ready** template; the status change it may cause doesn't send a second message in the same minute (the quote message wins; the status message is `SKIPPED (superseded)`).

**NT2. As front desk, I want to send an update manually, so that I can answer "any news?" in one click.**
1. Given `tickets.edit`, When I click **Send update** on the ticket, Then a dialog lets me choose a template (current status template, "Quote ready", "Ready for pickup", **Custom message**) and the channel (default from §6.3; other allowed channels selectable; disallowed ones shown disabled with the reason: "Opted out of SMS", "No email", "Outside WhatsApp 24-hour window – use a template").
2. The preview shows the rendered text, character count and SMS segments; Custom message ≤ 640 characters.
3. Sending writes `message_sent` on the timeline; manual sends ignore the per-ticket automatic limit but respect opt-outs, the quota rules (§6.9) and quiet hours (with "Send now anyway" for manual only, see §6.8).

**NT3. As front desk, I want to mute updates for one ticket (e.g. a dealer who doesn't want messages).**
1. Given `tickets.edit`, a "Customer updates: On/Muted" switch on the ticket; muted tickets plan no automatic messages; manual sends still work. Check-in shows "Updates will go by WhatsApp to 0300 1234567" with a "Don't send updates" link that mutes the ticket.

### 6.3 Channel selection and fallback (B25)
Pure function `pickChannels(customer, shopChannels, country, purpose)` in contracts, returning an ordered list of usable channels with reasons for the excluded ones:
1. **Order:** the customer's **preferred channel** first; then the country fallback order — **PK:** WhatsApp → Email → SMS; **US/UK:** SMS → Email → WhatsApp. Preferred **Phone call** means "no preference for messages": use the country order (the ticket shows "Prefers a call").
2. **Remove** a channel when: the shop hasn't enabled it (or it's pending); the customer has **service opt-out** for it; the address is missing or unusable (SMS needs a **mobile** number in the **shop's country** — no international SMS, B26; WhatsApp needs the `isWhatsapp` phone; email needs an email); the customer is erased.
3. **Fallback on failure:** if the provider **rejects** the send or reports the recipient **isn't on WhatsApp / is unreachable** (permanent errors), the next channel in the list is tried once, automatically; temporary errors retry the same channel 3× with backoff (30 s, 2 min, 10 min). SMS "undelivered" after it was sent does **not** trigger a fallback (avoids duplicate messages); it is shown as failed with a "Send another way" button.
4. If no channel is usable, the message is recorded `BLOCKED` ("No way to reach the customer: opted out of SMS, no email") on the timeline — never silently dropped.
5. **Manual channels** (WhatsApp click-to-chat, SMS app link) produce a **To send** task instead of an automatic send (§6.4).

### 6.4 WhatsApp specifics (B22, B23)
1. **Mode A – Click-to-chat (default for every shop):** an automatic WhatsApp message becomes a **"To send"** item on the dashboard ("Updates to send (3)") and on the ticket. Tapping **Open WhatsApp** opens `https://wa.me/{e164 without +}?text={rendered text}` in a new tab (WhatsApp / WhatsApp Business on the shop's own phone, tablet or WhatsApp Web) and marks the message `SENT_MANUALLY` (delivery unknown). Items not opened within **24 h** become `SKIPPED (not sent)`. The rendered text is the shop's editable WhatsApp template text (no Meta approval needed: the shop sends from its own app).
2. **Mode B – WhatsApp API (assisted setup):** the shop's own number is registered as a Twilio WhatsApp sender under the shop's WhatsApp Business Account. Business-initiated messages (outside the 24-hour window) **must use a Meta-approved template**:
   - RepairOS maintains a **fixed library** of UTILITY templates submitted to each connected account, in English: `repair_received`, `repair_status_update`, `repair_ready_for_pickup`, `repair_quote_ready` (with a URL button for the approval link), `repair_unrepairable`, `repair_general_update`. Each has numbered parameters mapped from our variables (e.g. `repair_status_update`: {{1}} first name, {{2}} shop name, {{3}} device, {{4}} ticket number, {{5}} status name, {{6}} status link).
   - Each shop **status template** for WhatsApp has (a) the shop's **free text** (used inside the 24-hour window and in Mode A) and (b) a **mapped approved template** chosen from the library (default by system role/name; custom statuses default to `repair_status_update`). The editor shows the approved template's fixed text read-only with the parameters filled in.
   - **Inside the 24-hour customer-service window** (the customer messaged the shop's WhatsApp number in the last 24 h, tracked from inbound webhooks): the free text is sent as a session message; manual Custom messages are allowed.
   - **Outside the window:** automatic messages use the mapped approved template; a manual **Custom message** can't be sent by API — the dialog offers "Send with template 'General update'" (free text not included), switch to another channel, or click-to-chat.
   - Template approval state per shop (Pending / Approved / Rejected / Paused) is synced from the provider daily and on webhook; if the mapped template isn't Approved, the message falls back to the next channel (§6.3) with the reason recorded.
3. WhatsApp messages don't count towards the SMS quota. Usage is counted per month for later pricing (B28).
4. Inbound WhatsApp "STOP" / "UNSUBSCRIBE" (case-insensitive, whole message) sets `serviceOptOutWhatsapp` (§6.7).

### 6.5 Templates
**TM1. As an owner, I want to edit the messages per status and channel, so that they sound like my shop.**
1. Given `notifications.manage`, Settings → Notifications → **Templates** lists every status with `notifyCustomer` on (plus **Quote ready** and **General update**), each with tabs **SMS**, **WhatsApp**, **Email** (subject + body).
2. Seeded defaults for new and existing shops (English), e.g. Received: "Hi {{customer.firstName}}, {{shop.name}} has received your {{device.name}} (ticket {{ticket.number}}). Track it: {{links.status}}". A newly added custom status gets the generic default "Hi {{customer.firstName}}, your {{device.name}} repair ({{ticket.number}}) is now: {{status.name}}. {{links.status}}".
3. **Variables** (inserted from a menu): `customer.firstName` (fallback "there"), `ticket.number`, `ticket.dueDate` (shop format), `device.name` (brand model; fallback device type), `status.name`, `quote.total` (formatted; empty if none), `links.approval`, `links.status`, `shop.name`, `shop.phone` (national format), `shop.hoursToday` ("9:00–18:00" or "closed today"). Unknown variables or unbalanced braces → `400 TEMPLATE_INVALID` with the position. `links.approval` is only allowed in the Quote ready template.
4. **Preview** renders with a sample ticket or a ticket I pick (search by number), in the shop's locale.
5. **SMS counter:** characters, encoding (**GSM-7** or **Unicode/UCS-2**), **segments** (GSM-7: 160 single / 153 per part; UCS-2: 70 / 67; GSM extended chars count 2), using a pure `countSmsSegments()`; the preview counts the **rendered** text (links included). A warning appears above 2 segments; a template rendering above **4 segments** can't be saved; characters that force Unicode (smart quotes, emoji, Urdu) are highlighted with "Replace with plain characters" (for Latin look-alikes).
6. **Reset to default** per template; edits audited `notification_template.updated` (template key, channel; not the body).
7. The status-change menu shows a small "Notifies customer by {channel}" hint when the target status notifies.

### 6.6 Delivery tracking
1. Every message is a **Message** row with status: `PLANNED` (grace delay) → `SCHEDULED` (quiet hours) → `QUEUED` → `SENT` → `DELIVERED` / `READ` (WhatsApp) / `FAILED` / `UNDELIVERED`; or `SKIPPED` / `BLOCKED` / `SENT_MANUALLY` / `TO_SEND` (manual task).
2. The timeline shows one `message_sent` item per message, rendering its **current** status live (the event points at the message; status updates don't add timeline rows): "WhatsApp to 0300 •••4567 · Ready for pickup · Delivered 14:02". Failed messages get a danger tone, the provider's error in plain words ("Number can't receive SMS"), and **Retry** / **Send another way**.
3. A ticket with a failed last message shows a "Message failed" badge in the list.
4. Status webhooks: Twilio status callbacks; Resend webhooks (`delivered`, `bounced`, `complained`). An email bounce marks the email invalid for service messages (shown on the customer: "Email bounced on …"); a spam complaint sets `serviceOptOutEmail`.

### 6.7 Opt-out and inbound replies
**OP1. As the shop, I want STOP honoured automatically, so that we follow TCPA (US) and PECR (UK).**
1. Inbound SMS whose whole text (trimmed, case-insensitive) is **STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT** (and **OPTOUT**, **REVOKE**): every customer of this shop with that mobile number gets `serviceOptOutSms = true` **and** SMS marketing consent withdrawn; a consent event is appended for each (`purpose SERVICE` and `MARKETING`, state WITHDRAWN, source **INBOUND_KEYWORD**, recorded by system). Twilio's own opt-out confirmation is sent by the carrier/provider (we don't send a second one).
2. **START, UNSTOP, YES** (whole message) clears `serviceOptOutSms` (service only; marketing consent is **not** re-granted) with a consent event (GRANTED, source INBOUND_KEYWORD).
3. **HELP / INFO**: auto-reply "{Shop}: repair updates. Call {shop phone}. Reply STOP to opt out." (not counted towards quota).
4. Every SMS template sent by a **US** shop to a customer for the **first time** ends with " Reply STOP to opt out." (added automatically, counted in segments) (B29). UK messages include it in the default Received template only.
5. Email: service emails carry a `List-Unsubscribe` header and a footer link "Stop repair updates by email" (tokenised, one-click POST, RFC 8058) that sets `serviceOptOutEmail`.
6. Staff can also set/clear opt-outs on the customer form (Sprint 2 fields); those changes now append consent events too (`purpose SERVICE`, source CUSTOMER_REQUEST).

**OP2. As front desk, I want customer replies to show on the ticket, so that I don't miss "OK go ahead".**
1. Inbound SMS/WhatsApp to the shop's number is matched by sender number to the shop's customers (any phone). The message is attached to the customer's **most recent non-closed ticket**, else their most recent ticket; timeline `message_received` with the text; the ticket gets a **"New reply"** badge until someone opens it; the dashboard shows "Replies (n)".
2. Several customers share the number: attached to the most recently updated non-closed ticket among them; the item says "Matched by phone; also used by {n} other customers".
3. Unknown sender: stored under Settings → Notifications → **Unmatched messages** (O/M) where it can be linked to a ticket or dismissed; kept 90 days.
4. Replies are **not** interpreted as quote approvals (a "yes" by SMS is shown to staff, who use Record approval).
5. Inbound media (MMS/WhatsApp images) are not downloaded in MVP: the item says "Customer sent a photo – view it in WhatsApp".

### 6.8 Quiet hours
1. Settings → Notifications → **Quiet hours**: on by default, **21:00–08:00** in the shop timezone (TCPA's 8 am–9 pm window; PECR expects reasonable hours) (B27).
2. Automatic messages planned in quiet hours become `SCHEDULED` for the end of quiet hours (next 08:00 local; DST-safe) and pass the §6.2.3 re-check then (so a ticket collected overnight doesn't get a "Ready" message in the morning).
3. Manual sends during quiet hours: the dialog defaults to "Send at 08:00" with "Send now anyway" (logged on the message as `quietHoursOverride`).
4. Click-to-chat tasks aren't affected (staff decide when to tap).
5. Email ignores quiet hours (not intrusive at night) – B27.

### 6.9 SMS quota (B28)
1. Each shop has **300 SMS segments per calendar month** (shop timezone) on the Standard plan; trial shops have **50** (abuse protection). Stored as configuration (`ShopMessagingSettings.smsMonthlyAllowance`), so Sprint 6 billing sets it from the subscription and bundles add to it.
2. Counting: **segments** of each SMS actually handed to the provider (`QUEUED`). Not counted: HELP auto-replies, sends the provider rejected, inbound messages.
3. At **80%**: banner for O/M in Settings → Notifications and on the dashboard; one email to the owner.
4. At **100%**: **automatic SMS stops** → the message falls back to the next channel (email/WhatsApp) per §6.3, recorded "SMS allowance used up"; owner emailed once. **Manual SMS** still sends with a warning "Over this month's 300 SMS – {n} extra used", up to an **overflow of 50 segments**; then manual SMS is blocked too (`409 SMS_QUOTA_EXCEEDED`) until the month resets (or a bundle is bought, Sprint 6).
5. Usage screen: segments used/allowance, by day, top tickets; WhatsApp and email counts shown for information.

### 6.10 Public ticket status page
**PS1. As a customer, I want a link that shows my repair status without logging in.**
1. Each ticket gets a **public link** `{APP_URL}/s/{token}` the first time it's needed (first message, receipt with QR, Copy link).
2. The page shows: shop name, logo, phone (tap to call), address, opening hours; **ticket number**; device (brand model); **current status** with the date it changed and a simple progress line (Received → In progress → Ready → Collected, mapped from status categories); **due date** (open/waiting only); **customer-visible notes** (newest first); **customer-visible photos** (thumbnails, tap to enlarge); **quote** with Approve/Decline (QA2) or the approved/declined state; "Questions? Call {shop phone}" / WhatsApp button for PK.
3. It shows **no** last name, phone, email, address, IMEI/serial, passcode or internal data; the customer is greeted by first name only.
4. Closed ticket: "Collected on {date}" / "Cancelled"; the link works for **30 days after closing**, then shows "This link has expired. Contact {shop}" (B31).
5. Mobile-first, works without JavaScript for reading (server-rendered); approve/decline need JS or a form POST fallback; Astryx components; `en-US`/`en-GB` per shop.

**PS2. As front desk, I want to copy or reset the link.**
1. Given `tickets.view`, **Copy status link** (ticket menu) copies the link and logs `public_link_shared` on the timeline.
2. Given `customers.manage`, **Reset link** revokes the current token (old link → "This link is no longer valid") and creates a new one on next use; timeline `public_link_revoked`; audit `public_link.revoked`. Used when a link was sent to the wrong person.

### 6.11 Edge cases (notifications)
- Status changed twice within a minute (Received → Ready by mistake → back): the grace delay skips the wrong message.
- Customer has two open tickets reaching Ready the same hour: two messages (one per ticket); no batching in MVP.
- Customer erased with scheduled messages: they become `SKIPPED (customer erased)`; bodies redacted.
- Shop changes timezone with scheduled messages: schedule is recomputed at send time against the new zone.
- Template edited after a message was scheduled: the message is **rendered at send time** (current text); the stored body is what was actually sent.
- Phone number changed on the customer after scheduling: sent to the number current at send time.
- Twilio subaccount suspended / number released: sends fail permanently → fallback; owner banner "SMS is not working".
- Provider webhook arrives before our `QUEUED` commit (race): matched by `providerMessageId`, else stored and re-applied (idempotent by provider event id).
- Duplicate webhooks: ignored by (provider, event id) unique key.
- PK customer prefers SMS (SMS off in PK): falls back to WhatsApp/email; the customer form shows "SMS isn't available for this shop yet".
- Customer replies STOP to a number shared by two customers: both opted out (it's the phone's owner speaking).
- Customer opts out of everything and the quote must be sent: Send quote offers "Copy link only" (staff shares it in person / by call).
- WhatsApp click-to-chat on a desktop without WhatsApp installed: opens WhatsApp Web.

### 6.12 Data
- **ShopMessagingSettings** (tenant, 1 row): `autoUpdatesEnabled`, `quietHoursEnabled`, `quietStart` ("21:00"), `quietEnd` ("08:00"), `smsMonthlyAllowance`, `smsOverflowAllowance` (50), `replyToEmail?`, `whatsappMode` `OFF | CLICK_TO_CHAT | API` (PK default CLICK_TO_CHAT, US/UK OFF), `version`.
- **MessagingAccount** (tenant): `id`, `shopId`, `provider` `TWILIO`, `channel` `SMS | WHATSAPP`, `status` `PENDING | ACTIVE | SUSPENDED | DISABLED`, `subaccountSid?`, `authTokenEnc?` (AES-GCM), `fromNumber?` (E.164), `whatsappSenderId?`, `webhookKey` (random 128-bit id used in webhook URLs instead of shopId), `createdAt`, `updatedAt`.
- **NotificationTemplate** (tenant): `id`, `shopId`, `key` (`status:{statusId}` | `quote_ready` | `general_update`), `channel` `SMS | WHATSAPP | EMAIL`, `subject?` (email, ≤ 120), `body` (SMS ≤ 640 rendered max 4 segments; WhatsApp ≤ 1,024; email ≤ 5,000), `whatsappTemplateName?` (library name), `isDefault`, `updatedByUserId?`, `updatedAt`. Unique (shopId, key, channel).
- **WhatsAppTemplateLibrary** (platform table, no shopId): `name`, `language`, `category` UTILITY, `bodyText`, `params` (jsonb mapping to variables), `buttonUrlParam?`. **ShopWhatsAppTemplateStatus** (tenant): `shopId`, `name`, `providerTemplateSid?`, `state` `PENDING | APPROVED | REJECTED | PAUSED`, `checkedAt`.
- **Message** (tenant): `id`, `shopId`, `ticketId?`, `customerId?`, `direction` `OUTBOUND | INBOUND`, `channel` `SMS | WHATSAPP | EMAIL`, `trigger` `STATUS | QUOTE | MANUAL | KEYWORD_REPLY`, `templateKey?`, `statusId?` (the status that triggered it), `to?` / `from?` (E.164 or email; redacted on erase), `body` (rendered text; redacted on erase), `subject?`, `segments?`, `encoding?`, `status` (§6.6), `skipReason?`, `scheduledFor?`, `providerMessageId?` (unique per provider), `errorCode?`, `errorMessage?`, `fallbackOfMessageId?`, `quietHoursOverride`, `overQuota`, `sentByUserId?`, `createdAt`, `sentAt?`, `deliveredAt?`, `failedAt?`. Indexes: (shopId, ticketId, createdAt), (shopId, status, scheduledFor) for the scheduler, (shopId, createdAt) for usage, (shopId, from, createdAt) for inbound matching and the WhatsApp 24-hour window.
- **SmsUsageMonth** (tenant): `shopId`, `month` ("2026-12"), `segments`, `overflowSegments` — incremented in the same transaction that marks a message `QUEUED` (row lock), so the quota can't be overspent by concurrent workers.
- **ProviderWebhookEvent** (platform table): `provider`, `eventId` (unique together), `receivedAt`, `shopId?`, `processedAt?` — idempotency; purged after 30 days.
- **PublicTicketLink** (tenant): `id`, `shopId`, `ticketId`, `tokenHash` (SHA-256, unique), `tokenEnc` (AES-GCM, so the link can be re-sent), `createdAt`, `revokedAt?`, `lastViewedAt?`, `viewCount`. One active per ticket (partial unique where `revokedAt IS NULL`).
- **EmailUnsubscribeToken**: reuse `PublicTicketLink` semantics with a separate `purpose` column (`STATUS | EMAIL_OPT_OUT`).
- **CustomerConsentEvent**: `purpose` adds `SERVICE`; `source` adds `INBOUND_KEYWORD`; `recordedByUserId` nullable (system).
- **Ticket** additions: `notificationsMuted` (bool), `hasUnreadReply` (bool), `lastMessageFailed` (bool, denormalised for the list badge).
- **TicketEvent** types added: `item_changed`, `attachment_deleted`, `attachment_visibility_changed`, `signature_captured`, `printed`, `message_received`, `public_link_shared`, `public_link_revoked`; reserved ones become real: `attachment_added`, `message_sent` (`{ messageId }`), `approval_requested`, `approval_decided`, `item_added`, `item_removed`. (`payment_recorded` stays reserved for Sprint 5.)

### 6.13 API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET/PATCH /api/shop/messaging-settings` | Master switch, quiet hours, reply-to, WhatsApp mode | `notifications.manage` |
| `GET /api/shop/messaging-accounts` · `POST /api/shop/messaging-accounts/request` `{ channel, businessDetails }` | Channel status / assisted setup request | `notifications.manage` |
| `GET /api/notification-templates` · `PUT /api/notification-templates/:key/:channel` · `POST …/reset` · `POST /api/notification-templates/preview` | Templates | `notifications.manage` (preview also `tickets.edit`) |
| `GET /api/tickets/:id/messages` | Messages of a ticket | `tickets.view` |
| `POST /api/tickets/:id/messages` `{ templateKey \| customBody, channel?, sendAt?: 'now' \| 'quiet_end' }` | Send update | `tickets.edit` |
| `POST /api/messages/:id/retry` · `POST /api/messages/:id/mark-sent` (click-to-chat) · `POST /api/messages/:id/dismiss` | Retry / manual task | `tickets.edit` |
| `GET /api/messages/to-send` | Dashboard "Updates to send" | `tickets.view` |
| `GET /api/messages?status&channel&from&to&cursor` · `GET /api/messages/unmatched` · `POST /api/messages/:id/link` `{ ticketId }` | Shop message log, unmatched inbound | `notifications.manage` |
| `GET /api/shop/sms-usage?month` | Usage | `notifications.manage` |
| `POST /api/tickets/:id/public-link/copy` · `POST /api/tickets/:id/public-link/reset` | Copy / revoke | `tickets.view` / `customers.manage` |
| `PATCH /api/tickets/:id/notifications` `{ muted }` | Mute | `tickets.edit` |
| `GET /api/public/s/:token` | Public page data | none (token) |
| `POST /api/public/s/:token/quote/:revisionId/decision` `{ decision, accept, name?, reason? }` | Approve/decline | none (token) |
| `POST /api/public/unsubscribe/:token` | Email opt-out (RFC 8058) | none (token) |
| `POST /api/webhooks/twilio/:webhookKey/status` · `/inbound` | Provider callbacks | Twilio signature |
| `POST /api/webhooks/resend` | Email events | Svix signature |

Worker: new BullMQ queues `messages` (send, with the re-checks of §6.2.3), `message-scheduler` (every minute: due `SCHEDULED`/`PLANNED` messages → `messages`), `whatsapp-template-sync` (daily), maintenance jobs `storage-tmp-purge`, `attachment-file-delete`, `webhook-event-purge`.

Errors: `CHANNEL_NOT_AVAILABLE`, `CUSTOMER_OPTED_OUT`, `NO_CONTACT_ADDRESS`, `OUTSIDE_WHATSAPP_WINDOW`, `SMS_QUOTA_EXCEEDED`, `TEMPLATE_INVALID`, `MESSAGE_TOO_LONG`, `PUBLIC_LINK_NOT_FOUND` (404, also for revoked/expired), `QUOTE_NOT_PENDING`, `RATE_LIMITED`, `WEBHOOK_SIGNATURE_INVALID` (403).

### 6.14 Screens
- **Ticket detail:** "Send update" action (shortcut **U**), Messages shown in the timeline (filter adds **Messages**), "New reply" and "Message failed" badges, "Customer updates: On/Muted", Copy/Reset status link.
- **Send update dialog:** template, channel (with disabled reasons), preview, segments, quiet-hours choice, Send. States: no usable channel ("Copy link" / "Call the customer"), outside WhatsApp window, over quota warning, sending, failed.
- **Dashboard:** "Updates to send" card (click-to-chat tasks: customer, ticket, Open WhatsApp / Open SMS, Dismiss) and "Replies (n)".
- **Settings → Notifications:** tabs **Channels** (SMS/WhatsApp/Email status, request setup, WhatsApp mode, reply-to email), **Templates** (status list × channel editor with variables menu, preview, SMS counter, WhatsApp approved-template mapping and approval state), **Quiet hours**, **Usage** (SMS meter, history), **Message log** (filterable table), **Unmatched messages**.
- **Public status page** `/s/[token]`: header (shop), status card with progress, due date, quote card (approve/decline flow + confirmation), notes, photos, contact footer. States: valid, quote pending/approved/declined/expired/superseded, closed, expired link, revoked/invalid ("This link is no longer valid"), rate-limited ("Too many requests, try again in a minute"), shop logo missing.
- **Customer detail:** service opt-out state per channel with history ("SMS: opted out by replying STOP on 03/12/2026"), "Email bounced" warning.

### 6.15 Out of scope
Marketing campaigns, review requests (Phase 2), unified inbox / two-way chat UI (Phase 2; replies appear on the ticket only), appointment reminders, Urdu WhatsApp templates, self-serve number purchase and WhatsApp embedded signup (Phase 2), local PK SMS gateway (B21), MMS/media download, voice calls, push notifications, batching several tickets into one message, per-customer language, SMS bundles purchase (Sprint 6), delivery-rate reports (Sprint 6).

---

## 7. Security requirements (cross-cutting)

**SEC1. Tokenised public links.**
1. Tokens are **128-bit** values from a CSPRNG, base64url (22 chars); only the **SHA-256 hash** is used for lookup (unique index); the token itself is kept **encrypted** (AES-256-GCM with `FIELD_ENCRYPTION_KEY`) solely to rebuild the link for messages/receipts.
2. Lookup compares hashes (constant-time by construction); invalid, revoked and expired tokens all return the **same 404** page and timing.
3. **Expiry:** valid while the ticket is non-closed and for **30 days after closing**; **revocation** by Reset link and by erase; the email opt-out token has no expiry but only does one thing.
4. **No PII in URLs:** links carry only the token — no ticket number, name or phone; storage keys and webhook URLs carry random ids (`webhookKey`), never `shopId` or customer data.
5. Pages and API responses: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, CSP without inline scripts (nonce), `frame-ancestors 'none'`.
6. Logs: `/s/<token>` and `/api/public/s/<token>` and `/api/public/unsubscribe/<token>` are added to the existing log scrubber (`log-redact.ts`) and the web-host log guidance in ARCHITECTURE.md; a test asserts no token reaches the API log.
7. Approve/decline: POST only, token in the path and **Origin/Sec-Fetch-Site same-origin check** (CSRF), idempotent per revision, decision recorded with IP and user agent.

**SEC2. Rate limits (and backlog "Shared store for rate limits", B32).**
1. Rate limits move to a **Redis store** (`rate-limit-redis`) this sprint for all limiters (auth limits from Sprint 0 included), because public pages and webhooks must be limited across API instances.
2. Public page: **60 requests/min per IP**, **30/min per token**; approve/decline **5/min per token**; **20 invalid tokens per IP per 10 min** → 429 for 15 min (enumeration guard). Unsubscribe: 10/min per IP.
3. Uploads: 60/10 min per user; message sends: manual 30/min per user, the per-ticket/per-shop automatic limits of §6.2.
4. Exceeded → `429 RATE_LIMITED` with `Retry-After`.

**SEC3. Webhook verification.**
1. **Twilio:** validate `X-Twilio-Signature` (HMAC-SHA1 of the full public URL + sorted POST params) with the **subaccount's** auth token resolved from `webhookKey`; the public URL is configured (`PUBLIC_WEBHOOK_BASE_URL`), not taken from `Host` headers. Invalid → 403, nothing stored.
2. **Resend:** verify the Svix signature (`svix-id`, `svix-timestamp`, `svix-signature`) with `RESEND_WEBHOOK_SECRET`; reject timestamps older than 5 minutes (replay).
3. All webhook handlers are **idempotent** (`ProviderWebhookEvent` unique key), respond 2xx quickly and process asynchronously; unknown `webhookKey` → 404 with no detail.
4. Webhook bodies (inbound message text, phone numbers) are never logged.

**SEC4. File uploads:** PH4 rules (magic-byte sniffing, size limits, decode + re-encode, metadata stripping, pixel cap, private bucket, signed URLs, random keys, no SVG).

**SEC5. Secrets:** `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN` (master, for creating subaccounts), `RESEND_WEBHOOK_SECRET`, `R2_*`, `STORAGE_URL_SIGNING_KEY`, `PUBLIC_WEBHOOK_BASE_URL` in `.env.example` with placeholders; production refuses to start when `STORAGE_DRIVER=local` or messaging is enabled with missing secrets. Subaccount tokens encrypted at rest.

**SEC6. Tenant safety:** every new tenant table has an isolation test; signed URLs are issued only after the scoped lookup; public endpoints resolve the shop **from the token** and then use the scoped client for that shop only; webhooks resolve the shop from `webhookKey`.

---

## 8. Backlog items included
- **BK3. Shared store for rate limits** (BACKLOG "Security / platform"): done in SEC2.1 because public pages and webhooks arrive this sprint. Update `docs/BACKLOG.md`.
- **BK4. Stale-tab follow-up** (BACKLOG, remaining part): the "You're now working in {shop}. This page was reloaded." banner and the **two-tab Playwright test** (switch shop in tab 2, create a ticket from tab 1 → 409, nothing written, banner shown). Include it here since Sprint 3 adds many more writes (lines, uploads, sends). Update `docs/BACKLOG.md`.
- **Logo upload** (deferred from Sprint 1 to "Sprint 3 with R2"): PR4.
- **VAT number / NTN / STRN** (Sprint 1 out of scope "with receipts"): PR4, printed on the intake receipt; invoices use them in Sprint 5.
- Not included: "Billing ties extra shops to subscriptions" (Sprint 6, billing).

---

## 9. US / UK / PK specifics
| Topic | US | UK | PK |
|---|---|---|---|
| Price display | Excl. sales tax | Incl. VAT | Excl. tax (configurable); whole rupees, tax rounded to whole rupees |
| Default tax classes | Services → shop services rate (may be 0%), parts → goods rate | Both 20% VAT | Services → services tax (e.g. Punjab 16%), parts → GST 18% |
| Receipt tax IDs | — | VAT number | NTN, STRN |
| Paper | Letter | A4 | A4 |
| Default automatic channel | SMS (toll-free number) → email | SMS (UK mobile number) → email | WhatsApp (click-to-chat, or API) → email |
| SMS | TCPA: STOP keywords, "Reply STOP" on first message, quiet hours 21–08 | PECR: STOP keywords, quiet hours 21–08 | Not in MVP (manual SMS app link) |
| Date in messages | MM/DD/YYYY | DD/MM/YYYY | DD/MM/YYYY |

---

## Cross-cutting contract/data changes (summary)
- **contracts:** services, products, ticket items, quote revisions/decisions, attachments, print settings, terms, messaging settings, templates, messages, public page DTOs; pure helpers `computeLine`, `computeTicketTotals`, `canEditLines`, `quoteSource`, `pickChannels`, `countSmsSegments`, `renderTemplate` + `validateTemplate`, `isQuietHours`/`nextQuietEnd` (shop tz, DST), `parseTicketNumberQuery` (any prefix), `normaliseModelKey`, CSV row schema for services; `SPRINT3_ENFORCED_PERMISSIONS`; new audit actions (below); new timeline types; consent purpose `SERVICE` + source `INBOUND_KEYWORD`.
- **Audit actions added:** `service.created`, `service.updated`, `service.archived`, `service.restored`, `pricelist.imported`, `product.created`, `product.updated`, `product.archived`, `product.restored`, `ticket_item.price_overridden`, `ticket_item.discounted`, `quote.decision_recorded`, `attachment.deleted`, `shop.logo_updated`, `shop.print_settings_updated`, `terms.published`, `notification_template.updated`, `shop.messaging_settings_updated`, `public_link.revoked`. New groups: `pricing` ("Price list & pricing"), `notifications` ("Notifications"). Entity types: `Service`, `Product`, `TicketItem`, `Attachment`, `NotificationTemplate`. No free text and no personal data in payloads (A11-b).
- **db (tenant tables, isolation test each, 17):** Service, ServicePart, Product, TicketItem, QuoteRevision, QuoteDecision, Attachment, ShopPrintSettings, TermsVersion, ShopMessagingSettings, MessagingAccount, NotificationTemplate, ShopWhatsAppTemplateStatus, Message, SmsUsageMonth, PublicTicketLink, (ShopTicketSettings/Ticket/CustomerConsentEvent changes). **Platform tables:** WhatsAppTemplateLibrary, ProviderWebhookEvent. Seeds/migrations: default templates per notifying status for existing shops, sample terms v1 per country, messaging settings per country, `Ticket.pricesIncludeTax` backfill, quote status settings pointing at the shop's seeded Awaiting approval and In repair statuses (found by their seeded rows, not by name, so renamed statuses still match; null if they were hidden).
- **api:** `catalog`, `notifications`, `public` modules; `FileStorage` + image pipeline; `MessagingProvider` adapters; webhook controllers; Redis rate-limit store; erase/export extended (ZIP, files, messages, signatures, IP).
- **worker:** `messages`, `message-scheduler`, `whatsapp-template-sync`, storage maintenance jobs.
- **web:** price list + parts settings, import wizard, Quote panel + check-in Quote section, photos (check-in + detail), signature pad + customer view, print views + scan-anywhere, Receipts & printing settings, Notifications settings, Send update, dashboard cards, public status page.
- **print:** `packages/print` intake receipt (thermal, A4/Letter), device label (2 sizes), barcode/QR helpers.

## Definition of Done for Sprint 3
- [ ] **Tax engine:** `computeLine`/`computeTicketTotals` unit tests with the LI3.8 vectors (US/UK/PK, inclusive/exclusive, discount, exempt, half-up, whole rupees); API stores exactly what the function returns; receipt, ticket and public page show identical totals (one test renders all three for the same ticket).
- [ ] Price list CRUD, ranking (exact model first) and CSV preview/commit/export with per-row errors, CSV-injection escaping, and idempotent re-import (tests); p95 < 150 ms service search on 5,000 services.
- [ ] Lines: add/change/remove with `itemsVersion` concurrency; FD/T get 403 on price override/discount; lock on closed tickets; estimate → line conversion; Sprint 2 tickets with estimates display unchanged (migration test).
- [ ] Quote: send creates an immutable revision; approve/decline on the public page records time, IP, UA, via; superseded/expired/closed refused; status moves per settings only from the quote-sent status; manual decision recorded and audited.
- [ ] Photos: upload from camera (Playwright with a fixture file) and drag-drop; EXIF/GPS absent in stored files (test reads the stored bytes); non-image / polyglot / oversized / 60 MP files rejected; signed URLs expire; delete rules (own ≤ 10 min, O/M later) with audit; local and R2 adapters pass the same contract tests (R2 against MinIO or a mock in CI).
- [ ] Erase deletes signatures, flagged photos, IPs, redacts messages and revokes the link; export ZIP contains JSON + files (tests).
- [ ] Printing: intake receipt (thermal + A4/Letter) and label (both sizes) render with Playwright screenshots; no passcode on any print (test); barcode scans resolve via global search including an old prefix; `printed` events with copy numbers; Print placeholder replaced.
- [ ] Signature: intake (optional/required) and pickup (setting) stored with terms version; shown on receipt.
- [ ] Notifications: automatic message on entering a notifying status (incl. creation), grace-delay skip, quiet hours scheduling (DST test), channel selection matrix (`pickChannels` unit tests for every opt-out/missing-address/country case), fallback on permanent failure, click-to-chat tasks, WhatsApp window rules, template validation and SMS segment counts (GSM-7/UCS-2/extended chars), delivery status updates on the timeline, failed badge + retry.
- [ ] Opt-out: STOP/START/HELP keywords for SMS and STOP for WhatsApp with consent events; email one-click unsubscribe; inbound replies on the ticket; unmatched list.
- [ ] Quota: 300/50 allowance, 80%/100% notices, automatic fallback at limit, manual overflow 50 then 409; concurrency test (parallel workers can't overspend).
- [ ] Security: token entropy/hash/encrypted storage, uniform 404, expiry and revocation tests; no token in logs (test); rate limits on Redis with 429 tests; Twilio and Resend signature verification tests (valid, invalid, replay); CSP/no-store/no-referrer headers on the public page.
- [ ] Backlog: Redis rate-limit store for all limiters; stale-tab banner + two-tab Playwright test; `docs/BACKLOG.md` updated.
- [ ] Tenant isolation tests for every new tenant table; cross-shop 404 for services, products, items, attachments, messages, quote revisions; public token of shop A can't reach shop B data.
- [ ] Permissions: every new route declares a permission; UI hides actions per `/api/me`; API tests for FD (no discount, no price list edit), T (no signature capture at intake/pickup, no price list edit).
- [ ] Check-in median still **< 60 s** for the returning path with the new Quote and Photos sections skipped (hallway test re-run; instrumented `ticket_created.durationMs`).
- [ ] ROADMAP Definition of Done (Astryx only, axe on staff pages **and the public page**, 1024 px and 375 px for the public page, CI green, code review, docs/changelog incl. ARCHITECTURE.md logging section for `/s/<token>`).

## Riskiest items (in order)
1. **External approvals with lead time** – US toll-free verification, Twilio WhatsApp sender registration and Meta template approval can take days to weeks and need the product owner's go-ahead to spend money. Start the paperwork for one pilot shop per market in **week 1**; until approved, the product must work fully with **email + click-to-chat** (that path is the fallback by design).
2. **Money correctness** – inclusive/exclusive tax, per-line half-up rounding, PKR whole rupees, snapshots; a mistake here undermines trust and carries into Sprint 5 invoices. Test vectors first, one shared module.
3. **Notification correctness** – no duplicates, no messages at night, no message after opt-out, no message to the wrong customer, quota not overspent; grace delay, re-check at send, idempotent webhooks.
4. **Public surface security** – token handling, enumeration, CSRF on approve, headers, rate limits; first unauthenticated pages in the product.
5. **File upload safety and privacy** – re-encoding, metadata stripping, signed URLs, erase/export of files.
6. **Check-in speed regression** – Quote, Photos and Signature sections must stay optional/collapsible and keyboard-skippable.
7. **Print fidelity across printers/browsers** (thermal widths, label printers on Safari/iPad).
8. **Scope size** – the largest sprint yet (≈17 tenant tables, 3 new API modules, worker queues, public page).

**Cut order if the sprint slips** (first cut first): (1) pickup signature (SG2) → (2) second label size and copies > 1 → (3) unmatched inbound messages screen (keep storing them) → (4) WhatsApp **API mode** (keep click-to-chat; API mode moves to Sprint 4) → (5) CSV **import** (keep export; owners enter services by hand) → (6) service–issue links and suggestions (keep search) → (7) inbound reply matching to tickets (keep STOP/START/HELP). **Never cut:** tax engine tests, upload safety, token security, opt-out handling, quiet hours, quota enforcement, tenant isolation tests, check-in speed.

## Decisions made by the analyst

The product owner asked the tech lead to decide open questions with the best approach; these are decided, none left open.

| # | Decision | Reason |
|---|---|---|
| B1 | **No new permission keys.** Price list = `pricelist.manage`; parts = `inventory.manage`/`inventory.view`/`inventory.view_cost`; templates/channels = `notifications.manage`; printing = `tickets.view`; photos/sends/quotes = `tickets.edit`; any-time photo deletion = `customers.export_delete`; link reset = `customers.manage`. | The matrix is fixed and snapshot-tested (D3); every need maps onto an existing key. |
| B2 | Price list is readable by everyone with `tickets.view`; only O/M edit it. | Technicians and front desk quote from it; pricing authority stays with O/M. |
| B3 | **Unit price override and line discount both need `pos.discount`** (O/M) with a reason, audited. | Sprint 1 D3: Front desk can't discount; an override below list price is a discount by another name. |
| B4 | **Custom lines** (not in the price list) are allowed to anyone with `tickets.edit`, flagged "Custom" on the line, timeline and quote. | Shops start with an empty/partial price list; Sprint 2 already let FD type a free estimate. Flagging keeps it visible; reports can surface custom lines in Sprint 6. |
| B5 | Linked default parts are added as **separate lines**, "Included" at price 0 by default or "Charged separately". | The customer sees one service price, and Sprint 4 can consume stock per part line. |
| B6 | **PKR: every amount, including per-line tax, rounds half-up to whole rupees.** | PKR is shown without decimals; rounding tax to paise would print totals that don't add up. |
| B7 | Tickets snapshot `pricesIncludeTax` at creation; price list prices are stored as entered and are **not** recalculated when the shop flips the setting (warning shown). | Snapshot rule from Sprint 1; silent re-pricing would change quotes already given. |
| B8 | Lines snapshot description, list price, unit price, tax rate name and rate, warranty days. | Price list and tax changes must never alter past quotes (and later invoices). |
| B9 | **Estimate → quote:** keep `estimateMinor` (no data migration); `quoteSource` = lines / estimate / none; the check-in Estimate field becomes "Or enter a rough estimate"; "Turn estimate into a line" for old tickets; approval needs an itemised quote. | Zero-risk migration; old tickets display unchanged; customers approve concrete items. |
| B10 | Service search = Postgres trigram on a normalised `searchText` + `modelKey`, ranked exact model → brand → type → any. | Same approach as Sprint 2 (A14); no search service. |
| B11 | The minimal part is the final **`Product`** table (kind PART) with `TicketItem.stockState = NOT_TRACKED`; Sprint 4 only adds columns/tables. | No rename or data copy later; Sprint 3 lines stay out of stock history. |
| B12 | Pricing is editable while the ticket is open/waiting/ready and **locked when closed** (Sprint 5 adds "locked once invoiced"); changes after a sent/approved quote mark it **out of date** but never block work. | Repairs change mid-way (extra part found); blocking would push staff to work around the system. |
| B13 | Lines use their own `itemsVersion` and don't bump the ticket `version`. | Like notes (Sprint 2 decision): adding a part must not make an open edit form stale. |
| B14 | Photos: max **20 per ticket**, 15 MB input, re-encoded JPEG ≤ 2560 px + 400 px thumbnail; browser downsizes first. | Enough for intake + repair evidence; keeps storage and shop Wi-Fi uploads small. |
| B15 | Photos are **Internal by default**; visibility can be switched later (logged), unlike notes. | Photos are often reviewed before sharing; switching is a common, harmless action. |
| B16 | Storage soft cap **5 GB per shop** (owner warning, no block); originals never stored. | ~10k photos; protects cost on the $50 plan without surprising users. |
| B17 | **GDPR:** export becomes a ZIP with JSON + photos + signatures; erase deletes all signatures, photos flagged "Shows a person or personal data", decision IPs, message addresses/bodies, and revokes the link; **unflagged device photos are kept** (option to delete all). | Device photos are repair records like notes (A11); signatures, faces and IPs are personal data; staff flag at upload and the erase dialog offers a full purge. |
| B18 | Barcode = **Code 128 of `{prefix}{number}`**; `parseTicketNumberQuery` accepts any 0–5 char prefix; **scan anywhere** opens the ticket. | Matches the printed label; survives prefix changes; fastest pickup. |
| B19 | Full-page paper defaults by country (**Letter US, A4 GB/PK**); thermal is **80 mm** only; labels **57×32 mm** (default) or **2×1 in**. | Common shop hardware; 58 mm and label designers later. |
| B20 | Labels show first name + last initial only; **no passcode is ever printed**, receipts show IMEI/serial last 4. | Devices sit on open shelves; receipts can be lost. |
| B21 | **Pakistan: no SMS provider in MVP.** WhatsApp (click-to-chat or API) + email, plus a manual "Open SMS app" link; choose a local gateway after the PK pilot. Twilio SMS is not offered for PK. | Twilio PK delivery is unreliable/expensive (MARKETS.md); local gateways need sender registration and contracts — not worth it before the pilot proves demand. |
| B22 | **WhatsApp two modes:** Click-to-chat (default, manual, no Meta approval) and API (Twilio WhatsApp on the shop's own number, assisted setup). Twilio for MVP rather than Meta Cloud API directly. | Click-to-chat works on day one for every PK shop; one provider/webhook format with SMS; a direct Meta adapter can be added behind `MessagingProvider` if cost requires. |
| B23 | API-mode business-initiated messages use a **fixed RepairOS library of UTILITY templates** mapped per status; the shop's free text is used only inside the 24-hour window (and in click-to-chat); outside it manual free text isn't sent by API. Seeded English terms/templates are samples for the shop to review. | Meta requires pre-approved templates; a fixed library avoids per-shop approval churn. |
| B24 | **One Twilio subaccount per shop**; US **toll-free number** with verification, UK **mobile long number**; assisted provisioning; buying numbers needs the product owner's go-ahead (launch task). | Isolates opt-outs, credentials and usage per shop; toll-free verification fits a platform better than 10DLC brand/campaign per shop; UK long numbers allow STOP and replies. |
| B25 | Channel order = preferred → country fallback (PK: WhatsApp, Email, SMS; US/UK: SMS, Email, WhatsApp); "Phone call" preference uses the country order; fallback only on permanent send failures, not on SMS "undelivered". | Reaches the customer without double-messaging. |
| B26 | **No international SMS** (only numbers in the shop's country); others fall back. | SMS-pumping fraud and cost; local shops serve local numbers. |
| B27 | **60-second grace delay** for automatic messages; **quiet hours 21:00–08:00** shop time, on by default, automatic messages scheduled and re-checked; manual sends can override; email ignores quiet hours. | Prevents mis-click messages and night-time texts (TCPA window, PECR good practice). |
| B28 | **SMS quota:** 300 segments/month (calendar month, shop tz), 50 in trial; at 100% automatic SMS falls back to other channels, manual SMS allowed with a warning up to **50 overflow segments**, then blocked until reset/bundle (Sprint 6). WhatsApp/email are counted for information, not limited. The trial number and WhatsApp allowance are configuration for the product owner to confirm with pricing. | Customers still get updates by another channel; protects margin; pricing values stay configurable. |
| B29 | US: "Reply STOP to opt out." appended to the **first** SMS a customer receives from the shop; STOP family keywords opt out of service **and** marketing SMS; START re-enables service only. | TCPA/CTIA expectations; re-granting marketing needs explicit consent. |
| B30 | **Editable issue chips/checklist presets deferred to Sprint 6** (polish). | Built-ins work; Sprint 3 is the largest sprint; it doesn't serve the sprint goal. |
| B31 | One **public link per ticket** (status + quote approval), 128-bit token, hash for lookup + encrypted copy for re-sending, valid until 30 days after close, resettable. | One link for the customer to keep; re-sendable without storing plaintext; revocable when misdirected. |
| B32 | Move **all** rate limiters to Redis this sprint (backlog item). | Public pages and webhooks must be limited across API instances; the beta needs it anyway. |
| B33 | Automatic messages are sent only for status changes **after** the feature is enabled; Sprint 2 `notifyPending` history is never replayed. | Avoids messaging customers about old events on deploy. |
| B34 | Quote approval on the public page = checkbox + optional typed name (no drawn signature); in-person approvals may add an on-screen signature. | Fast on a phone; adequate evidence for a repair quote with IP/time/UA. |
| B35 | Intake signature setting default **Optional**, pickup **Off**; printing after check-in default **Nothing** (buttons on the success toast). | Protects the 60-second check-in; shops that want it switch it on. |
| B36 | Photo deletion: uploader within 10 min; afterwards only O/M (`customers.export_delete`) with a reason; files purged after commit, DB tombstone kept; signatures only removed by erase. | Intake photos are dispute evidence; privacy removals still possible and audited. |

---

## Tech lead decisions (binding for Sprint 3)

All analyst decisions B1–B36 are **accepted**, with these clarifications:

| # | Clarification |
|---|---|
| B21–B24 | Build the full Twilio SMS/WhatsApp path behind the `@repairos/messaging` package (integrations engineer, in progress) and run it in **outbox mode** until the product owner approves the spend on numbers and WhatsApp sender registration. No code may require live credentials to pass CI. The Meta Cloud adapter is kept as an alternative, not wired by default. |
| B28 | The trial and plan SMS allowances are configuration (`SMS_SEGMENTS_PLAN=300`, `SMS_SEGMENTS_TRIAL=50`), not constants, so pricing can change without a release. |
| Storage | Photos use `@repairos/storage`: local-disk adapter in dev/CI, S3-compatible (R2) in production. Production refuses to start without storage credentials, like email. |
| Printing | Print HTML is rendered by `@repairos/print`. The web app shows it in a print-preview route and calls `window.print()`; no PDF service in the MVP. |
| Cut order | As in the story. Never cut: tax/totals correctness, photo metadata stripping, webhook signature checks, opt-out handling, or public-link security. |
| Spend | Buying Twilio numbers and registering WhatsApp senders is a **launch task needing product-owner approval**; tracked in `docs/BACKLOG.md`. |
