# Sprint 5: POS & money

**Goal:** the shop **gets paid**. Front desk checks out a repair ticket, retail items, or both in one sale. Discounts and tax are worked out by the shared tax engine. The customer pays with one or more **tenders** (cash with change, card on the shop's own terminal, or another method such as bank transfer or JazzCash). The shop prints or emails an **invoice/receipt**, can **void** a mistake or **refund** a sale (with or without putting items back in stock), and opens and closes the **register** with a cash count and a Z-report. Deposits are taken against tickets, a device can't leave with money owed unless a manager allows it, and **warranty** periods are recorded so a warranty ticket knows what is covered.

**Already done (not repeated here):**
- **Sprint 1:** tax rates in thousandths of a percent (`rateMilliPct`, D2), one default goods rate and one default services rate (D1), the shop's `pricesIncludeTax`, the fixed permission matrix with the money keys **`pos.sell`**, **`pos.discount`**, **`pos.refund`**, **`register.operate`** (and `reports.view` for Sprint 6), the audit log, and the primary `Location`.
- **Sprint 2:** gapless ticket numbers (A4), the idempotency-key pattern (`ticket_idempotency_keys`), the lock order and transaction retry, global search, Collect / Cancel / Reopen (≤ 7 days, A10), **warranty tickets** linked to a Collected ticket of the same device (TK-W), customer erase (A11). The timeline event type `payment_recorded` is reserved.
- **Sprint 3:**
  - The tax engine (`packages/contracts/src/tax-engine.ts`): `computeLine`, `computeTicketTotals`, `discountFromPercent`, `pickLineRate`, per-line half-up rounding, PKR in whole rupees (B6), EXEMPT lines, and the totals display rule M1 (gross − discount + tax = total; inclusive shops show "Includes VAT …").
  - Ticket lines snapshot description, price, tax rate name and rate, and service **`warrantyDays`** (B8). Line discounts and price overrides need `pos.discount` with a reason (B3). Custom lines (B4). `canEditLines()` is the single lock helper and already accepts `hasInvoice`.
  - `@repairos/print`: thermal 80 mm and A4/Letter documents, Code 128 and QR, paper by country (B19), shop tax IDs (`vatNumber`, `ntn`, `strn` on `ShopPrintSettings`), receipt footer, versioned terms, the pickup signature.
  - The email and messaging pipeline (`Message`, outbox, `/dev/outbox`, the staging Redis outbox).
- **Sprint 4:** `applyStockMovements()` with the kinds **`SALE`** and **`SALE_RETURN`** already reserved, the "Prevent selling below zero" setting (`ShopInventorySettings.preventNegativeStock`), the cost snapshot on ticket part lines, product scan lookup (barcode → SKU), the `StockIdempotencyKey` pattern with scopes, cost stripping without `inventory.view_cost`.

**Deferred and why:**
- **Integrated card processing (Stripe Terminal + Connect)** → **Phase 2 #1** (PRODUCT.md §6, ROADMAP). In the MVP the card is charged on the shop's own terminal and RepairOS only **records** it (§4).
- **Store credit, gift cards, loyalty** → **Phase 2 #6**. Refunds go back to a real tender only (§6).
- **FBR POS integration (Pakistan)** → **Phase 2 review** (MARKETS.md). The invoice prints NTN/STRN; FBR's fiscal invoice number and QR code are not sent or printed.
- **Emailing invoices as PDF attachments** → after launch. The email carries the invoice as HTML (§8). Server-side PDF needs a headless browser, which doesn't fit Vercel Functions well. Customers can print the email or the shop can "Save as PDF".
- **Tax-exempt sales** (US resale certificates, schools, charities), **customer accounts with statements and ageing**, **layaway**, **parked/held carts**, **exchanges as one action** (do a refund, then a new sale), **tips**, **manager approval by PIN** on the front-desk screen, **automatic cash drawer opening** and direct printing (needs PrintNode/QZ Tray), **offline sales** → after launch. Each is useful but not needed to "get paid" for a repair. Workarounds are noted where relevant.
- **Sales, tax, payment-method and technician reports and CSV export** → **Sprint 6**. This sprint stores everything those reports need (§12) and shows only the register's Z-report and a small dashboard tile.
- **Serialized/IMEI stock sales** (used phones) → **Phase 2** with trade-in/buyback (Sprint 4 deferral).
- **Multi-currency, foreign tenders** → out of the MVP. Every amount is in the shop's currency.

Roles: **O** = Owner, **M** = Manager, **FD** = Front desk, **T** = Technician.

Conventions (same as Sprints 1–4):
- Timestamps are stored in UTC and shown in the **shop's** timezone and locale. Money records also store the shop-local **`businessDate`** (E33).
- Money is integer minor units plus the shop currency (CLAUDE.md rule 4). **PKR amounts are whole rupees** (B6). Rates are `rateMilliPct`.
- **All money arithmetic is in `packages/contracts`** (pure functions with unit tests): the Sprint 3 engine plus the new helpers `allocateOrderDiscount`, `cashRound`, `computeChange`, `expectedCash`, `refundLineAmounts`, `invoiceBalance`, `warrantyEndsOn`, `warrantyStatus`, `looksLikeCardNumber`, `formatDocumentNumber`. The API stores what they return; the web and print templates display stored values (Sprint 3 R1: the web may call them only for a live preview).
- **Invoices, invoice lines, payments, refunds, refund lines and cash movements are immutable** (CLAUDE.md rule 4). The app role has SELECT and INSERT only on those tables, except a few **cached or set-once columns** named in the data sections, which one helper keeps up to date in the same transaction (like `stock_levels.onHand`). Corrections are new records: a void, a refund, a new sale.
- **Stock** changes only through `applyStockMovements()` (CLAUDE.md rule 5).
- **Every money write requires an `Idempotency-Key`** header (E29). A request without one is `400 IDEMPOTENCY_KEY_REQUIRED`.
- Every new tenant table has `shopId`, goes through the scoped client, has an RLS policy and an isolation test.
- Errors use the existing `ApiError` shape. New `code`s are listed per area.
- Side effects (emails, print logs) run **after commit**.
- Lock order: see the end of this document.

---

## 0. Permissions for this sprint

**One new permission key, `pos.allow_unpaid`** (O, M). All other money keys already exist in the Sprint 1 matrix and get their first enforced meaning here. No other grant changes.

| Key | Sprint 5 meaning | O | M | FD | T |
|---|---|---|---|---|---|
| `pos.sell` | Open **Sales** (POS); build a cart of retail items, services and ready tickets; **check out**; take **payments** and **deposits**; pay a balance due later; see the invoice list and invoice detail; reprint and email invoices and receipts; return an excess deposit at checkout; search invoices; the customer's **Invoices** tab | ✓ | ✓ | ✓ | — |
| `pos.discount` | Line discounts and price overrides **at the POS** (as on tickets, B3), the **order discount**, the EXEMPT tax class on a custom line (review L4), a zero-price warranty line whose warranty has **expired** (§9) | ✓ | ✓ | — | — |
| `pos.refund` | **Refunds** (credit notes) of any invoice; **deposit refunds** outside the Cancel flow; **void** any invoice while its session is open | ✓ | ✓ | — | — |
| `pos.allow_unpaid` (**new**, E25) | Issue an invoice with a **balance due** (part payment or no payment), and **Collect** a ticket that still owes money, with a reason | ✓ | ✓ | — | — |
| `register.operate` | **Open** and **close** a register session (blind cash count), **pay in / pay out**, print the Z-report of a session they close | ✓ | ✓ | ✓ | — |
| `reports.view` | See **expected cash live** during a session, the **session history** and every Z-report, the dashboard **sales today** tile | ✓ | ✓ | — | — |
| `settings.manage` | Settings → **Sales & registers** (§1): numbering, payment methods, cash rounding, float, variance threshold, refund policy text, default warranty; add/rename/archive registers | ✓ | ✓ | — | — |
| `tickets.cancel` | Collect now checks the **balance** (§5.4); Cancel now handles **deposits** and may refund them to their original tenders (§6.3) | ✓ | ✓ | ✓ | — |
| `tickets.edit` | Add a **zero-price warranty line** on a warranty ticket when the original line is still covered (§9) | ✓ | ✓ | ✓ | ✓ |
| `tickets.view` | See a ticket's **payment summary** (quote, deposits, invoice number, paid / balance due) and **warranty status**, without tenders or card details | ✓ | ✓ | ✓ | ✓ |
| `inventory.view_cost` | Cost and margin on invoice lines (stripped otherwise, Sprint 4 C18) | ✓ | ✓ | — | — |

Special rules:
- **Front desk may void their own invoice** within **10 minutes**, while its register session is still open and before any refund (E19). Everything else about voids needs `pos.refund`.
- **Front desk can't issue an invoice with money owed.** At checkout FD must take payment in full; part payments before checkout are **deposits** (E24).
- **Technicians** handle no money. They see "Paid" / "Balance due $40.00" on the ticket and the warranty status, nothing more.

Contracts:
- Add `pos.allow_unpaid` to `PERMISSIONS` (after `pos.refund`), to `MANAGER` (automatically, by the filter) and **not** to `FRONT_DESK`. Add `SPRINT5_ENFORCED_PERMISSIONS` = `pos.sell`, `pos.discount`, `pos.refund`, `pos.allow_unpaid`, `register.operate`, `reports.view` (session history and live expected cash only).
- Update the JSDoc of every key above. Update the permission snapshot test deliberately. The matrix is code, so existing shops get the key with no data migration.

---

## 1. Settings → Sales & registers

### Stories
**ST1. As an owner, I want to set how my shop sells, so that invoices and the register fit my business.**
1. Given `settings.manage`, **Settings → Sales & registers** has:
   - **Invoice numbers:** prefix (0–6 characters `[A-Z0-9-]`, default `INV-`) and **next number** (default 1, shown zero-padded to 5 digits: `INV-00001`). The next number can only be **raised** (for shops moving from another system), never lowered (`400 INVOICE_NUMBER_TOO_LOW`). The same two settings exist for **credit notes** (default `CN-`).
   - **Other payment methods:** up to 8 labels (1–30 characters, unique case-insensitively) with on/off. Market defaults: US "Zelle", "Venmo", "Check"; UK "Bank transfer"; PK "JazzCash", "Easypaisa", "Bank transfer". Cash and Card are built in and can't be removed.
   - **Cash rounding:** None (default in every market) / nearest 0.05 (USD, GBP) / nearest Rs 5 or Rs 10 (PKR) (E7).
   - **Default opening float** (default 0) and **cash variance that needs a note** (default $5 / £5 / Rs 500).
   - **Email the receipt by default** when the customer has an email (default on).
   - **After checkout, print:** Nothing / Receipt (thermal) / Invoice (full page). Default = the Sprint 3 `defaultReceiptFormat`.
   - **Refund policy** text printed on receipts (≤ 500 characters, optional; UK sample: "This does not affect your statutory rights.").
   - **Default warranty for parts and accessories** in days (0–730, default 90; 0 = no warranty printed) (E35).
   - **Registers** list (ST2).
2. Saving writes audit `shop.sales_settings_updated` (changed field names and number values, no free text).

**ST2. As an owner, I want named registers, so that each counter has its own cash drawer.**
1. Every shop has one register, **"Main register"**, created by the migration and on shop creation.
2. Given `settings.manage`, I can add registers (max **3** active per shop), rename them (1–40 characters, unique among active), and archive them. A register with an **open session** can't be archived (`409 REGISTER_HAS_OPEN_SESSION`). Archived registers keep their history. Audit `register.created` / `register.updated` / `register.archived` / `register.restored`.
3. **Which register a computer uses:** each browser remembers its register per shop (local storage). With one active register it is chosen automatically. With several, the POS asks once ("Which register is this computer?") and shows the choice in the POS header, where it can be changed (E9).

### Data
**ShopSalesSettings** (new tenant table, one row per shop, created by the migration and on shop creation): `invoicePrefix`, `nextInvoiceNumber` (int, default 1), `creditNotePrefix`, `nextCreditNoteNumber` (int, default 1), `otherPaymentMethods` (jsonb array `{ id, label, active }`, max 8, ids are stable), `cashRoundingUnitMinor?` (null = none; 5 for USD/GBP; 500 or 1000 for PKR), `defaultOpeningFloatMinor`, `cashVarianceNoteThresholdMinor`, `emailReceiptByDefault`, `afterCheckoutPrint` (`NONE | THERMAL_80 | FULL_PAGE`), `refundPolicyText?`, `defaultProductWarrantyDays` (default 90), `version`, `createdAt`, `updatedAt`.

**Register** (new tenant table): `id`, `shopId`, `locationId` (the primary location), `name`, `archivedAt?`, `createdAt`. Partial unique `(shopId, lower(name)) WHERE archivedAt IS NULL`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/shop/sales-settings` · `PATCH /api/shop/sales-settings` (version) | Settings | `pos.sell` (read: payment methods, rounding, receipt defaults) / `settings.manage` |
| `GET /api/registers` · `POST /api/registers` · `PATCH /api/registers/:id` · `/archive` · `/restore` | Registers, with the open session per register in the list | `pos.sell` (read) / `settings.manage` |

Errors: `INVOICE_NUMBER_TOO_LOW`, `REGISTER_LIMIT`, `REGISTER_NAME_TAKEN`, `REGISTER_HAS_OPEN_SESSION`, `PAYMENT_METHOD_DUPLICATE`, `STALE_RECORD`, `VALIDATION_FAILED`.

---

## 2. Register sessions and the cash count

### Stories
**RG1. As front desk, I want to open the register with a counted float, so that the day's cash starts from a known amount.**
1. Given `register.operate` and a register with **no open session**, When I choose **Open register**, Then I enter the **opening float** (0–100,000 major units; whole rupees for PKR), either as one amount or with the **denomination counter** (notes and coins of the shop currency; the total is what is stored, the counts are kept for the record).
2. The float defaults to what the previous session **left in the drawer** (RG3.5), else the default float. If I enter a different amount, the dialog says "The last close left $150.00 in the drawer. You counted $140.00." The difference is stored as `openingVarianceMinor` and shown on the Z-report. No note is required.
3. On confirm, a **RegisterSession** is created in status OPEN with the user and time. Audit `register_session.opened`.
4. **One open session per register** (partial unique index). A second open attempt gets `409 REGISTER_SESSION_OPEN` "Main register was opened by Sara at 09:02" with a link to it.
5. Any user with `register.operate` can work in an open session; payments record **who** took them. Sessions are per register, not per user (E10).

**RG2. As front desk, I want to record cash put into or taken out of the drawer, so that the count still matches.**
1. Given `register.operate` and an open session, **Pay in** and **Pay out** take an amount (> 0), a **reason** and a note (3–200 characters; required for Other):
   - Pay in: Change from bank, Float top-up, Other.
   - Pay out: Bank deposit, Supplier paid in cash, Shop expense, Owner withdrawal, Other.
2. Each writes an immutable **CashMovement** and audit `cash.paid_in` / `cash.paid_out` (amount, reason code).
3. A pay-out larger than the current expected cash is allowed with a warning ("The drawer should only hold $80.00"), because the count may be wrong. The warning shows only "should only hold" to users with `reports.view`; others see "This is more than the drawer is expected to hold" (blind count, E11).
4. There is **no "no sale" / open drawer** action: browsers can't open a cash drawer (Deferred).

**RG3. As front desk, I want to close the register with a cash count, so that the shop knows if cash is over or short.**
1. Given `register.operate` and an open session, **Close register** asks first for the **counted cash** (one amount or the denomination counter). Users **without** `reports.view` don't see the expected cash before submitting (blind count, E11).
2. Optional: **card terminal total** (the batch total printed by the terminal). If entered, the Z-report shows the difference to the card payments recorded in the session.
3. After the count is entered, the dialog shows **expected cash**, **counted**, and **over/short**:
   - `expected = opening float + cash taken (payments + rounding) − cash refunded + pay-ins − pay-outs` (helper `expectedCash`).
   - Over/short = counted − expected.
   - If |over/short| > the shop's threshold, a **note** (3–300) is required (`400 CASH_VARIANCE_NOTE_REQUIRED`).
   - The count can be changed and re-checked before confirming. Every check is logged in the session's count attempts so a blind count can't be "tried until it matches" unseen (E12).
4. **Leave in drawer for the next session** defaults to the smaller of the counted cash and the default float; the rest is "Cash removed". This is stored as `leftInDrawerMinor` and becomes the next opening default (RG1.2).
5. On confirm, the session becomes CLOSED with `expectedCashMinor`, `countedCashMinor`, `overShortMinor`, the note, the closer and the time. The **Z-report summary** is computed and stored on the session (`zReport` jsonb, E13). Audit `register_session.closed` (expected, counted, over/short). A session opened by one user can be closed by another (shift handover).
6. After closing: **Print Z-report** (thermal or full page) and "Open a new session".

**RG4. Z-report contents** (stored at close; printed and shown on screen):
1. Register, session number (1..n per register), opened by/at, closed by/at, duration.
2. **Sales:** invoices issued (count, total), voids (count, total), refunds (count, total), net sales; discounts given (line + order); tax collected **per rate** (name, rate, net, tax), net of refunds; deposits taken; deposits returned.
3. **Tenders:** per method (Cash, Card, each Other label): taken, refunded, net. Card terminal total and difference if entered.
4. **Cash drawer:** opening float (and opening variance), cash sales, cash refunds, cash rounding total, pay-ins and pay-outs (each listed with reason), expected, counted, over/short, left in drawer, removed.
5. **Owed:** invoices issued in the session with a balance due (count, total).
6. The Z-report covers only money recorded **in this session**. Daily sales reports in Sprint 6 use `businessDate`, not sessions (E33).

**RG5. As an owner, I want to see sessions and live cash, so that I can check the counters.**
1. Given `reports.view`, **Sales → Register** shows each register's current session with live totals (an "X-report": the same blocks as the Z-report so far, including expected cash) and the **session history** (date, register, opened/closed by, expected, counted, over/short with a warning colour beyond the threshold), filterable by register and date. Each closed session opens its Z-report and can be reprinted.
2. Users with only `register.operate` see the current session's status, their own activity and, after they close a session, its Z-report.

### Edge cases
- **No register open when money is taken:** every payment, deposit, refund tender and pay-in/out needs an **open session on this computer's register** (E8). Checkout, Take deposit and Refund show "Open the register to take payment" with an inline **Open register** button; the API answers `409 REGISTER_SESSION_REQUIRED`. Non-cash tenders need a session too, so the Z-report reconciles the card terminal.
- **Session closed while someone is checking out:** the checkout locks the session first (`FOR SHARE`) and close locks it `FOR UPDATE`, so a checkout either commits before the close (and is in the Z-report) or fails with `409 REGISTER_SESSION_CLOSED` "Main register was just closed. Open it again to continue." The cart is kept.
- **Session left open overnight:** allowed. The POS header shows "Open since yesterday 09:02" in a warning colour after 18 hours, and the dashboard tile says so. Nothing is closed automatically (E10).
- **Two computers on one register:** both use the same open session; that's fine (one drawer, two screens).
- **Refund in cash larger than the drawer:** allowed with the same warning as RG2.3.
- **Counted cash is negative or huge:** 0–1,000,000 major units.
- **A closed session can't be edited or reopened.** A miscount is explained in the next session's opening variance, or by a manager's **note** on the closed session (append-only, `reports.view`, audited `register_session.note_added`).
- **Archived register** with history: still selectable in the history filter; can't be opened.

### Data
**RegisterSession** (new tenant table): `id`, `shopId`, `registerId`, `number` (1..n per register), `status` (`OPEN | CLOSED`, text + CHECK), `openedByUserId`, `openedAt`, `openingFloatMinor`, `openingDenominations?` (jsonb), `openingVarianceMinor?`, `closedByUserId?`, `closedAt?`, `expectedCashMinor?`, `countedCashMinor?`, `closingDenominations?`, `overShortMinor?`, `cardTerminalTotalMinor?`, `leftInDrawerMinor?`, `closeNote?`, `countAttempts` (jsonb array of `{ countedMinor, at }`, max 20), `zReport?` (jsonb), `businessDateOpened`, `version`. Partial unique `(shopId, registerId) WHERE status = 'OPEN'`. Close columns are **set once** (OPEN → CLOSED only; a trigger refuses any other update).

**RegisterSessionNote** (new tenant table, append-only): `id`, `shopId`, `sessionId`, `body` (3–300), `createdByUserId`, `createdAt`.

**CashMovement** (new tenant table, append-only): `id`, `shopId`, `sessionId`, `kind` (`PAY_IN | PAY_OUT`), `amountMinor` (> 0), `reason`, `note?`, `createdByUserId`, `createdAt`, `businessDate`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/registers/:id/sessions` `{ openingFloatMinor, denominations? }` (Idempotency-Key) | Open | `register.operate` |
| `GET /api/register-sessions/:id` | Session (expected cash and live totals only with `reports.view`) | `register.operate` |
| `POST /api/register-sessions/:id/cash-movements` `{ kind, amountMinor, reason, note? }` (Idempotency-Key) | Pay in/out | `register.operate` |
| `POST /api/register-sessions/:id/close/check` `{ countedCashMinor }` | Records a count attempt, returns expected and over/short | `register.operate` |
| `POST /api/register-sessions/:id/close` `{ countedCashMinor, denominations?, cardTerminalTotalMinor?, leftInDrawerMinor, note? }` (Idempotency-Key) | Close + Z-report | `register.operate` |
| `GET /api/register-sessions?registerId&from&to&cursor` · `POST /api/register-sessions/:id/notes` | History, notes | `reports.view` |
| `GET /api/register-sessions/:id/print-data` | Z-report print model | `reports.view`, or `register.operate` for a session the caller closed |

Errors: `REGISTER_SESSION_OPEN`, `REGISTER_SESSION_REQUIRED`, `REGISTER_SESSION_CLOSED`, `REGISTER_ARCHIVED`, `CASH_VARIANCE_NOTE_REQUIRED`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`, `VALIDATION_FAILED`.

---

## 3. Checkout: the cart

### Stories
**CO1. As front desk, I want a fast sales screen, so that I can sell an accessory in seconds.**
1. Given `pos.sell`, **Sales → New sale** (sidebar "Sales"; replaces the `ComingSoon` page) shows the cart, a product/service search (Sprint 4 lookup and trigram search), the customer picker, totals and **Take payment**.
2. **Scanning** a product barcode or SKU anywhere on this screen adds it (quantity +1 if it's already in the cart). Scanning a **ticket number** adds that ticket (CO2). An unknown code shows the Sprint 4 toast.
3. A cart line can be:
   - a **product** (part or accessory) at its price, tax class and rate (`pickLineRate`), showing "3 in stock" / "Out" for tracked products;
   - a **service** from the price list (e.g. "Screen protector fitting"), with its warranty days;
   - a **custom line** (description 1–120, price, tax class Goods default; EXEMPT needs `pos.discount`, review L4), flagged "Custom".
4. Quantity 1–999 per line, max **100 lines** per sale. Price override and line discount need `pos.discount` and a reason (Sprint 3 B3 rules and reasons).
5. The cart lives **in the browser** (session storage per shop and register) until the sale completes or I click **Clear**. It survives a page refresh. Nothing is written to the server until payment (E2).
6. Totals are shown live with the shared engine (preview), and confirmed by the server before payment (`POST /api/sales/preview`), which returns the authoritative lines and totals.

**CO2. As front desk, I want to check out a repair ticket, so that the customer pays for what was done.**
1. Given `pos.sell` and a ticket in a **ready** status (category READY, which includes Unrepairable) with **at least one line**, the ticket page shows **Check out**. It opens the POS with the ticket in the cart: a ticket block (T-1042, device, technician) with its lines **as stored on the ticket** (read-only in the cart; change them on the ticket, as Sprint 3 allows while it is open).
2. Checkout is **not offered** for open or waiting tickets ("Take a deposit instead", E23), for closed tickets, for tickets that already have an active invoice (`409 TICKET_ALREADY_INVOICED`, with a link to it), or for tickets with no lines (`409 TICKET_NO_LINES` "Add the work done first. Turn the estimate into a line if needed.").
3. If the current total differs from the last **approved quote**, the ticket block shows "Approved quote Q2: $129.00 · Now: $149.00". It never blocks (Sprint 3 B12).
4. I can add **retail items** to the same sale (a case with the screen repair). I can also add **another ready ticket of the same customer** (max 5 tickets per sale); a ticket of another customer is refused (`409 TICKET_CUSTOMER_MISMATCH`).
5. The cart shows **deposits already paid** on the tickets ("Deposit 12 Mar, cash: −$50.00") and the **amount to pay** = total − deposits.
6. A ticket created before the shop changed its tax mode keeps its own `pricesIncludeTax` (B7). Retail lines can't be mixed with it in one sale (`409 PRICE_MODE_MISMATCH` "This ticket was priced including VAT. Sell the other items separately.") (E5).

**CO3. As a manager, I want to give a discount on the whole sale, so that I can close a deal at the counter.**
1. Given `pos.discount`, **Order discount** takes an amount or a percentage (0.01–100 %) and a reason (the Sprint 3 reason list). Users without `pos.discount` don't see the button; the API refuses with `403 FORBIDDEN`.
2. The discount is **spread across the lines** in proportion to each line's amount after its own discount (`allocateOrderDiscount`, largest-remainder in the currency's rounding unit, ties to the earlier line; zero-price lines get nothing). Each line's tax is then computed by `computeLine` on its new discount, so tax is always on the discounted price (E4).
3. A percentage becomes an amount once (`discountFromPercent` of the cart's after-line-discount gross, whole rupees for PKR). The percentage is kept for display ("Order discount 10 %").
4. The order discount can't exceed the cart's amount after line discounts. A discount over 50 % asks "Are you sure?" (no block).
5. On the invoice, lines show their **own** discount; the totals block shows "Discount" (line + order) as in Sprint 3 M1, with "incl. order discount 10 %" underneath.
6. Every discount is audited once with the invoice: `invoice.discounted` (line count discounted, order discount amount, reasons). Line overrides at the POS also write `ticket_item.*`-style details inside that one audit entry, not one entry per line.
7. There are **no per-role discount caps** in the MVP (E6). Every discount is recorded with user and reason, and Sprint 6 reports show discounts by user.

**CO4. As front desk, I want to attach a customer or sell to a walk-in, so that quick sales stay quick.**
1. A retail-only sale needs **no customer**. The invoice says "Walk-in customer".
2. **Add customer** searches (Sprint 2 search) or creates one inline (`customers.manage`, which FD has). Ticket sales always use the ticket's customer and can't change it.
3. A customer is **required** for a sale with a balance due (`400 CUSTOMER_REQUIRED`) and for emailing to a stored address. A walk-in can still get an emailed receipt by typing an address (E31).
4. Optional **Buyer tax ID** (VAT number / NTN / CNIC / EIN, ≤ 30) and **invoice note** (≤ 300) for business customers, printed on the invoice.

### Edge cases
- **Price changed between adding and paying** (another manager edits the product): the server recomputes at checkout; if the total differs from the `expectedTotalMinor` the client sent, `409 TOTALS_CHANGED` with the new lines. The POS shows "Prices changed. Check the new total." and keeps the tenders entered.
- **Ticket lines changed** (a technician adds a part while front desk is at the till): same `TOTALS_CHANGED` check, plus the ticket's `itemsVersion`.
- **Product archived** while in the cart: the sale still goes through (it's in the customer's hand); new adds can't find it.
- **Product with price 0** (free accessory): allowed; line total 0.
- **Total 0** (fully discounted, warranty work, freebie): the sale completes with no tenders and an invoice of 0 ("No charge").
- **Negative totals** are impossible: discounts can't exceed amounts, and returns are refunds, not negative lines (Deferred: exchanges).
- **Custom line priced in error at 0** by front desk: allowed (B4 precedent), flagged Custom, visible in Sprint 6 reports.
- **Tax rate archived** after a product's rate was picked: the cart takes the class default at preview time, as `pickLineRate` does.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/sales/preview` `{ ticketIds[], lines[], orderDiscount?, customerId? }` | Authoritative lines and totals, deposits, amount to pay, stock warnings; writes nothing | `pos.sell` |
| `POST /api/sales/checkout` (Idempotency-Key) — see §4 | Complete the sale | `pos.sell` (+ `pos.discount`, `pos.allow_unpaid` as needed) |

Errors: `TICKET_NOT_READY`, `TICKET_NO_LINES`, `TICKET_ALREADY_INVOICED`, `TICKET_CUSTOMER_MISMATCH`, `PRICE_MODE_MISMATCH`, `TOTALS_CHANGED`, `STALE_RECORD`, `CUSTOMER_REQUIRED`, `SALE_LINE_LIMIT`, `FORBIDDEN`, `VALIDATION_FAILED`.

---

## 4. Payments and tenders

### Stories
**PY1. As front desk, I want to take payment with one or more tenders, so that customers can split between cash and card.**
1. **Take payment** shows the amount to pay and buttons **Cash**, **Card**, and each active **Other** method. Each tender added shows in a list with Remove until the sale completes. "Remaining $24.00" updates as tenders are added.
2. **Cash:** I enter the **amount tendered** (quick buttons: exact, next whole note, common notes). If the cash settles the rest of the sale, the screen shows **Change: $6.00** in large type. Change is given only from cash (`computeChange`).
3. **Card:** amount (defaults to the remaining amount; can't be more, `400 PAYMENT_EXCEEDS_BALANCE`), optional **last 4 digits** (exactly 4 digits) and optional **reference / approval code** (≤ 40). The screen reminds "Charge the card on your terminal first". A reference that looks like a card number (12 or more digits in a row) is refused (`400 CARD_NUMBER_NOT_ALLOWED` "Don't enter the full card number") (E15).
4. **Other methods:** amount (can't exceed the remaining amount) and optional reference (≤ 40, same card-number check), e.g. a JazzCash transaction ID.
5. **Complete sale** sends the whole sale in **one request** with an `Idempotency-Key`. In one transaction the API:
   - re-validates the session (open, this register), tickets (ready, not invoiced, lines unchanged), totals and permissions;
   - issues the **invoice** with the next gapless number (§5);
   - writes one immutable **Payment** per tender, plus the application of existing deposits (§4 PY4);
   - writes **SALE** stock movements for retail product lines (§7);
   - updates the tickets' payment state and, if chosen, **collects** them (§5.4);
   - writes audit `invoice.issued` and timeline `payment_recorded` on each ticket;
   - after commit: queues the receipt email (if chosen) and opens the print dialog (if set).
6. A repeat of the same request with the same key returns the **same invoice** (no second sale). The same key with a different body is `422 IDEMPOTENCY_KEY_REUSED`.

**PY2. Cash rounding (when the shop turns it on, E7).**
1. When the **cash** tender settles the whole remaining amount, the amount due in cash is rounded half-up to the shop's cash rounding unit (`cashRound`): $24.98 → $25.00 ("Cash rounding +$0.02"); $24.97 → $24.95 ("−$0.02").
2. The **invoice total does not change** and tax is not recomputed. The rounding is stored on the cash payment (`roundingMinor`, signed), counts in the drawer's expected cash, and prints under the payments.
3. Card and other tenders are never rounded. A cash tender that pays only part of the sale is not rounded.

**PY3. As a manager, I want to let a trusted customer pay later, so that business customers can settle their account.**
1. Given `pos.allow_unpaid`, the payment screen offers **Leave balance due** when the tenders are less than the amount to pay. A reason is required (Business account, Pay on next visit, Payment link sent, Other + note).
2. The invoice is issued **UNPAID** or **PARTIALLY_PAID** with its balance due. A customer is required. Audit `invoice.issued_unpaid` (balance, reason).
3. Without `pos.allow_unpaid`, **Complete sale** stays disabled until the tenders cover the amount ("$24.00 still to pay"); the API answers `409 BALANCE_DUE_NOT_ALLOWED`.

**PY4. As front desk, I want to take a deposit on a repair, so that the customer commits before we order parts.**
1. Given `pos.sell`, an open session and a **non-closed** ticket, **Take deposit** on the ticket (and from the check-in success toast) records a payment of kind **DEPOSIT** with any tender (cash with change, card, other).
2. The amount is 1 minor unit up to the **current quote total** minus deposits already taken (lines total, else the estimate). With no quote and no estimate, up to 10,000 major units (`400 DEPOSIT_EXCEEDS_QUOTE` "The quote is $129.00 and $50.00 is already paid").
3. A **deposit receipt** can be printed or emailed (§8). Deposits carry no tax and are not an invoice (E23).
4. The ticket shows "Deposits: $50.00" in its payment summary, the ticket list gets a **Deposit** badge, and the timeline records `payment_recorded` ("Deposit $50.00, cash").
5. At checkout, the ticket's deposits are **applied automatically** to the invoice (no new payment row; the invoice balance counts them, E22). If deposits are **more** than the final total (the repair cost less), the screen shows "Return $20.00 to the customer" and records a **deposit return** tender at checkout (any method; cash comes out of the drawer). This needs only `pos.sell`: it's the customer's own money (E24).
6. Several deposits on one ticket are allowed.

**PY5. As front desk, I want to take payment of a balance due later, so that the invoice is settled.**
1. Given `pos.sell` and an open session, an invoice with a balance due shows **Take payment** (on the invoice, the ticket and the customer's Invoices tab). The same tender rules apply; cash may exceed the balance (change), others can't.
2. The payment updates the invoice status (PAID when the balance reaches 0), writes audit `payment.recorded` and the ticket timeline, and offers a **payment receipt** (§8).
3. Sales → **Invoices** has a filter **Balance due** with the total owed.

### Edge cases
- **Card declined after it was recorded:** the card was not actually paid. Void the sale (§6.1) or, after the session closed, refund with a note ("Card declined") as a manager. The screen reminds staff to record the card only after the terminal approves.
- **Two tenders of the same method** (two cards): allowed, each its own payment row.
- **Cash tendered less than the cash amount:** `400 TENDER_INSUFFICIENT`.
- **Payment on a voided or fully refunded invoice:** `409 INVOICE_VOID` / `409 PAYMENT_EXCEEDS_BALANCE`.
- **Two staff paying the same balance at once:** the invoice row is locked; the second gets `409 PAYMENT_EXCEEDS_BALANCE` with the new balance.
- **Double-click / Wi-Fi retry on Complete sale:** the idempotency key returns the first result; a second invoice is never issued (test: 10 parallel identical requests → one invoice).
- **Deposit on a ticket that is then cancelled:** see §6.3. **Deposit on a ticket that is reopened:** the deposit stays on the ticket.
- **Other payment method switched off** later: old payments keep their label snapshot; the method no longer appears on the payment screen.
- **Max amounts:** one tender ≤ 10,000,000 major units (the ticket total limit); cash tendered ≤ total + 100,000 major units.

### Data
**Payment** (new tenant table, append-only): `id`, `shopId`, `kind` (`SALE | DEPOSIT | DEPOSIT_RETURN | REFUND`, text + CHECK), `invoiceId?` (SALE, and DEPOSIT_RETURN/REFUND linked to an invoice), `ticketId?` (DEPOSIT and DEPOSIT_RETURN), `refundId?` (REFUND), `customerId?`, `method` (`CASH | CARD | OTHER`), `otherMethodId?`, `methodLabel` (snapshot: "Cash", "Card", "JazzCash"), **`amountMinor`** (signed: + money in, − money out; what counts against the balance), `tenderedMinor?` (cash in), `changeMinor?` (cash out as change), `roundingMinor` (signed, default 0), `cardLast4?`, `reference?`, `sessionId`, `registerId`, `businessDate`, `createdByUserId`, `createdAt`.
- CHECKs: SALE/DEPOSIT `amountMinor > 0`; DEPOSIT_RETURN/REFUND `< 0`; `changeMinor` and `tenderedMinor` only for CASH; `cardLast4 ~ '^[0-9]{4}$'`; exactly the right reference column per kind.
- Drawer effect of a cash row = `amountMinor + roundingMinor` (`tendered − change` for money in).
- Indexes: `(shopId, invoiceId)`, `(shopId, ticketId)`, `(shopId, sessionId)`, `(shopId, businessDate, method)`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/sales/checkout` `{ sessionId, ticketIds[], lines[], orderDiscount?, customerId?, buyerTaxId?, note?, expectedTotalMinor, ticketItemsVersions{}, tenders[], leaveBalance?: { reason }, collect?: { ticketIds[], pickupSignature?: { stagedId, termsVersionId, signerName } }, emailTo? }` (Idempotency-Key) | Complete a sale | `pos.sell` (+ others as needed) |
| `POST /api/tickets/:id/deposits` `{ sessionId, tender }` (Idempotency-Key) | Take deposit | `pos.sell` |
| `POST /api/invoices/:id/payments` `{ sessionId, tenders[] }` (Idempotency-Key) | Pay a balance | `pos.sell` |

Errors: `REGISTER_SESSION_REQUIRED`, `REGISTER_SESSION_CLOSED`, `PAYMENT_EXCEEDS_BALANCE`, `TENDER_INSUFFICIENT`, `CARD_NUMBER_NOT_ALLOWED`, `PAYMENT_METHOD_UNKNOWN`, `BALANCE_DUE_NOT_ALLOWED`, `CUSTOMER_REQUIRED`, `DEPOSIT_EXCEEDS_QUOTE`, `TICKET_CLOSED`, `INVOICE_VOID`, `INSUFFICIENT_STOCK`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`.

---

## 5. Invoices

### 5.1 Numbering
1. An invoice gets its number when the sale completes: `{invoicePrefix}{number}`, number zero-padded to 5 (`INV-00042`; beyond 99,999 it simply grows). The counter is `ShopSalesSettings.nextInvoiceNumber`, taken **last** in the checkout transaction, like ticket and PO numbers, so a failed sale never uses a number (E1).
2. Invoices are **never deleted**. A voided invoice keeps its number and prints "VOID", so the sequence stays gapless.
3. Credit notes (refunds) have their own gapless sequence `CN-00001` (E17).
4. The prefix is snapshotted on the invoice (`numberDisplay`), so changing the prefix never changes old invoices. Lookups accept the number with any prefix (like `parseTicketNumberQuery`).

### 5.2 What an invoice is
1. One invoice per completed sale. It holds **lines** (from tickets and retail), totals, the customer (optional), tickets, the session and register, the user, the time and the `businessDate`.
2. **Status** (cached, recomputed by `recomputeInvoiceBalance` in every money transaction, E21):
   - `PAID` — balance 0 and nothing refunded;
   - `PARTIALLY_PAID` / `UNPAID` — balance due > 0 (only with `pos.allow_unpaid`);
   - `PARTIALLY_REFUNDED` / `REFUNDED` — some or all of the lines' value credited;
   - `VOID` — voided (§6.1).
   - Balance due = total − credited − (Σ payment amounts on the invoice + applied deposits). It is never negative (helper `invoiceBalance`).
3. **Applied deposits** = the net deposits (DEPOSIT − DEPOSIT_RETURN) of the invoice's tickets at the time of issue, stored on the invoice as `depositsAppliedMinor` (E22). If the invoice is voided, the deposits are "on the ticket" again for the next checkout.

### 5.3 Invoice list and detail
**IN1. As front desk, I want to find a past sale, so that I can reprint it or help with a return.**
1. Given `pos.sell`, **Sales → Invoices** lists number, date/time, customer ("Walk-in"), tickets, total, paid, balance due, status badge, register, user. Filters: date range, status (incl. **Balance due**), method, register, user, customer; search by number, customer name/phone (Sprint 2 search), ticket number. Cursor paging; p95 < 200 ms at 50,000 invoices.
2. The **invoice page** shows the lines, totals (M1 rules), payments (method, amount, last 4, reference, change, rounding, who, when), deposits applied, refunds and credit notes, warranty per line (§9), stock effects, emails sent, and the actions: **Print** (receipt / full page), **Email**, **Take payment** (balance due), **Refund** (`pos.refund`), **Void** (§6.1).
3. The **customer page** gets an **Invoices** tab (with `pos.sell`): invoices and deposits, with the total owed.
4. Cost and margin per line show only with `inventory.view_cost` (stripped from the DTO otherwise, C18).

### 5.4 Tickets, invoices and statuses
1. **Lines lock** once a ticket has an active (not void) invoice: `canEditLines` returns `TICKET_INVOICED` ("This ticket is invoiced (INV-00042). Refund or void to change it."). Notes, photos and status still work.
2. **Collect at checkout:** the payment screen has **Mark as collected** (ticked by default for tickets in the cart). On Complete, those tickets move to the COLLECTED system status in the same transaction (Sprint 2 collect rules: accessories confirmation; pickup signature when the shop requires it, captured in the payment dialog before Complete; passcode deleted on close). Unticked, the ticket stays in its ready status with the badge **Paid**.
3. **The balance guard on Collect** (Sprint 2 A7 "Sprint 5 adds"): Collect from the ticket page is allowed when:
   - the ticket has an invoice with balance 0; or
   - the ticket's line total is **0** (warranty or no-charge work; no invoice needed); or
   - the user has **`pos.allow_unpaid`** and gives a reason. If the ticket has no invoice yet, an invoice is issued **UNPAID** in the same transaction so the debt is recorded (E26). Audit `ticket.collected_unpaid`.
   - Otherwise `409 BALANCE_DUE` "T-1042 has $129.00 to pay. Check out first." with a **Check out** button.
4. **Cancel** a ticket with an active invoice is blocked (`409 TICKET_INVOICED`): void or refund it first. Cancel with **deposits** follows §6.3.
5. **Reopen** a Collected ticket (≤ 7 days) that has an invoice is allowed; the invoice stays and the lines stay locked. Extra work goes on a warranty ticket or a new ticket, or the manager voids/refunds and re-invoices (E27).
6. **Ticket payment state** (denormalised on the ticket in the same transaction, without bumping `version`, like Sprint 2's customer counters): `NONE | DEPOSIT | PAID | BALANCE_DUE | REFUNDED`, plus `depositMinor` and `balanceDueMinor`. Shown as a ticket list column/filter ("Payment") and on the ticket header.

### Edge cases
- **Invoice for an erased customer:** the invoice keeps its amounts and `customerId`; name and address are read live, so it shows "Erased customer" (Sprint 2 promise, E32). The buyer tax ID typed for a business stays.
- **Invoice for a ticket whose status was renamed:** no effect; invoices don't store status labels.
- **Ticket checkout while a technician edits the ticket:** the checkout locks the ticket and compares `itemsVersion` (`409 TOTALS_CHANGED`).
- **The invoice counter is raised in settings during a sale:** the counter is read under its lock at the end of the checkout; the sale gets the raised number.
- **Concurrent checkouts:** gapless and unique under 20 parallel sales (test).

### Data
**Invoice** (new tenant table): `id`, `shopId`, `number` (int, unique per shop), `numberDisplay`, `customerId?`, `buyerTaxId?`, `note?`, `currency`, `pricesIncludeTax` (snapshot), `grossSubtotalMinor`, `lineDiscountMinor`, `orderDiscountMinor`, `orderDiscountPercentBp?`, `orderDiscountReason?`, `orderDiscountNote?`, `subtotalMinor`, `taxTotalMinor`, `exemptNetMinor`, `totalMinor`, `depositsAppliedMinor`, `sessionId`, `registerId`, `businessDate`, `issuedAt`, `createdByUserId`, `termsVersionId?`, `unpaidReason?`, `unpaidNote?`.
- **Cached columns** (updated only by `recomputeInvoiceBalance`): `paidMinor`, `creditedMinor`, `refundedMinor`, `balanceDueMinor`, `status`.
- **Set-once columns** (void): `voidedAt?`, `voidedByUserId?`, `voidReason?`, `voidNote?`.
- A trigger refuses updates to any other column. Indexes: `(shopId, issuedAt DESC)`, `(shopId, customerId, issuedAt DESC)`, `(shopId, status) WHERE balanceDueMinor > 0`, `(shopId, businessDate)`.

**InvoiceLine** (new tenant table, append-only): `id`, `shopId`, `invoiceId`, `position`, `kind` (`SERVICE | PART | ACCESSORY | CUSTOM`), `ticketId?`, `ticketItemId?` (plain id, as Sprint 4), `productId?`, `serviceId?`, `parentLineId?` (included parts), `chargeMode?`, `description`, `sku?`, `quantity`, `listUnitPriceMinor?`, `unitPriceMinor`, `priceOverrideReason?`, `lineDiscountMinor`, `lineDiscountPercentBp?`, `lineDiscountReason?`, `orderDiscountShareMinor`, `discountMinor` (= line + share), `taxClass`, `taxRateId?`, `taxRateName?`, `rateMilliPct`, `grossMinor`, `netMinor`, `taxMinor`, `totalMinor`, `unitCostMinor?`, `warrantyDays?`, `warrantyEndsOn?` (date), `warrantyClaim` (bool), `warrantyOfInvoiceLineId?`, `technicianUserId?` (ticket assignee at checkout), `categoryId?` (product category at sale). Index `(shopId, invoiceId, position)`, `(shopId, productId)`, `(shopId, ticketId)`.

**Ticket** additions: `paymentState` (text + CHECK, default `NONE`), `depositMinor` (default 0), `balanceDueMinor?`, `invoiceId?` (the active invoice; cleared on void).

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/invoices?from&to&status&method&registerId&userId&customerId&q&cursor` | List | `pos.sell` |
| `GET /api/invoices/:id` | Detail (costs with `inventory.view_cost`) | `pos.sell` |
| `GET /api/invoices/lookup?number=` | By number (scan, search) | `pos.sell` |
| `POST /api/tickets/:id/collect` | Sprint 2 route, now with the balance guard and `unpaid: { reason, note? }` | `tickets.cancel` (+ `pos.allow_unpaid` for unpaid) |
| `GET /api/customers/:id/invoices` | Customer tab | `pos.sell` |

Errors: `BALANCE_DUE`, `TICKET_INVOICED`, `INVOICE_NOT_FOUND`, `INVOICE_VOID`.

---

## 6. Voids and refunds

### 6.1 Void (a mistake, fixed straight away)
**VR1. As front desk, I want to void a sale I just rang up wrongly, so that I can ring it up again.**
1. **Void** is offered when **all** of these hold (E19):
   - the invoice's session is **still open**;
   - the invoice has **no refunds** and no later payments;
   - the user has `pos.refund`, **or** created the invoice and it is less than **10 minutes** old.
2. A reason is required: Wrong items, Wrong price, Wrong customer, Card declined, Customer changed their mind, Other (+ note).
3. On confirm, in one transaction:
   - the invoice gets `voidedAt`/`voidReason` and status VOID; it keeps its number;
   - each tender is reversed: cash leaves the expected drawer (the payments stay; the void is counted separately in the Z-report), and the screen says "Give back $25.00 cash" / "Void the card payment on your terminal (…4242)";
   - retail product lines get **SALE_RETURN** movements (all of them, no choice: the goods never left);
   - tickets go back to "not invoiced": lines unlock, the ticket's `invoiceId` clears, deposits are back on the ticket, and a ticket collected by this sale goes back to the ready status it came from (a system move recorded on the timeline as "Collection undone: sale voided");
   - audit `invoice.voided`; timeline `payment_recorded` ("Sale INV-00042 voided").
4. A voided invoice prints with a "VOID" watermark. It is left out of Sprint 6 sales and tax totals, but listed in the Z-report and a voids report.
5. After the session closes, a mistake is corrected only with a **refund** (E18).

### 6.2 Refund (credit note)
**RF1. As a manager, I want to refund part or all of a sale, so that returns and complaints are handled properly.**
1. Given `pos.refund` and an invoice that is not VOID, **Refund** opens a sheet with each line: quantity sold, already refunded, **refund quantity** (0..remaining) or, for one line, a **refund amount** (part of the line's value, e.g. $20 back on a $129 repair) (E16).
2. Each refunded line has **Return to stock** (only for tracked products): default **on** for retail lines, **off** for ticket part lines (the part was fitted into the device). Ticked lines get **SALE_RETURN** movements (§7).
3. The refund's amounts per line come from `refundLineAmounts`: a quantity refund takes the line's own net, tax and total **in proportion** (largest remainder over the line's quantity, so refunding all units returns exactly the line total); an amount refund splits the amount into net and tax with the line's rate and the invoice's price mode via `computeLine`. Tax is credited at the **original** rate (snapshot), never today's.
4. A reason is required: Faulty, Changed mind, Not as described, Repair not satisfactory, Price adjustment, Other (+ note).
5. **Tenders out:** the sheet proposes the money back to the **original tenders, most recent first** (card to card, cash to cash). I can change the methods (e.g. cash back for a card sale, with the warning "Original payment was by card") and split them. Money out can't be more than the money paid in net of earlier refunds; if the invoice still has a balance due, the credit first reduces the balance and only the rest is paid out (E20). Cash out needs the open session; card out reminds "Refund the card on your terminal".
6. On confirm, one transaction: a **Refund** (credit note `CN-00007`, gapless) with its **RefundLines**, the REFUND **Payments** (negative), the SALE_RETURN movements, the invoice's cached status and balance, the tickets' payment state, audit `refund.issued` (credit note, amount, lines, restocked units, methods), ticket timeline. Idempotency-Key required.
7. After it: **Print refund receipt** (credit note) and **Email**.
8. **No time limit** is enforced; the sheet shows "Sold 45 days ago" when > 30 days. `pos.refund` is O/M only.
9. A refund **never** changes the original invoice's lines or totals.

**RF2. Refunds and tickets.**
1. Refunding ticket lines doesn't reopen or change the ticket. The ticket shows "Refunded $20.00 (CN-00007)" and its payment state becomes REFUNDED when everything is credited.
2. The ticket's lines **stay locked** even after a full refund: the invoice still exists and must match the ticket's history. New work goes on a new or warranty ticket (E27).
3. Refunding a line with an active warranty ends that line's warranty (the warranty lookup shows "Refunded").

### 6.3 Deposit refunds
**RF3. As front desk, I want to give back a deposit when a repair is cancelled, so that the customer gets their money.**
1. **Cancel** (Sprint 2 TK-C, `tickets.cancel`) on a ticket with net deposits > 0 adds a step: **"Deposits paid: $50.00 (cash)"** with the choices:
   - **Refund the deposit** to its original tenders (default; method changeable with `pos.refund` only). Needs an open session. This is allowed for front desk **inside the Cancel flow** (E24).
   - **Keep the deposit as a fee**: not done here. The dialog says "To charge a fee, add a 'Diagnostic fee' line, check out and collect instead of cancelling." (E28)
2. The cancel and the DEPOSIT_RETURN payments are one transaction (Idempotency-Key). Audit `deposit.refunded`.
3. Cancelling with deposits and no open session: `409 REGISTER_SESSION_REQUIRED` with Open register.
4. Outside Cancel, **Refund deposit** on an open ticket (customer asks for it back but leaves the device) needs `pos.refund`.

### Edge cases
- **Refund quantity more than remaining:** `400 REFUND_EXCEEDS`.
- **Two managers refunding the same invoice at once:** the invoice row lock serialises them; the second sees what's left (`409 STALE_RECORD` if its sheet was built on an older version).
- **Refund of a 0 line** (included part): allowed for restocking only (amount 0).
- **Refund of a product that is now archived or untracked:** restock is allowed (Sprint 4 `allowUntracked` rule).
- **Card refund to a card that no longer exists:** record as cash or other with a note.
- **PKR:** refund amounts are whole rupees; proportional splits round to whole rupees with the largest-remainder rule.
- **Refund in a later session** (most refunds): the money out is in the session open at the time of the refund, which may differ from the sale's.
- **Refund after the customer was erased:** allowed; prints "Erased customer".

### Data
**Refund** (new tenant table, append-only): `id`, `shopId`, `kind` (`INVOICE | DEPOSIT`), `number?` (unique per shop; null for DEPOSIT), `numberDisplay?`, `invoiceId?` (null for a deposit refund), `ticketId?` (deposit refunds), `customerId?`, `reason`, `note?`, `netMinor`, `taxMinor`, `totalMinor` (credit, ≥ 0), `paidOutMinor` (≥ 0), `balanceReducedMinor` (≥ 0), `sessionId`, `registerId`, `businessDate`, `createdByUserId`, `createdAt`.

Deposit refunds get no credit-note number (they aren't a credit against an invoice): they are DEPOSIT_RETURN payments with a `Refund` row of kind DEPOSIT and no lines. An excess deposit returned at checkout (PY4.5) is a DEPOSIT_RETURN payment linked to the new invoice, with no `Refund` row.

**RefundLine** (new tenant table, append-only): `id`, `shopId`, `refundId`, `invoiceLineId`, `quantity` (0 for an amount-only refund), `netMinor`, `taxMinor`, `totalMinor`, `taxRateName?`, `rateMilliPct`, `restockedQuantity`. Index `(shopId, invoiceLineId)`.

**StockMovement** additions: `invoiceId?`, `invoiceLineId?` (plain id), `refundId?`.

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `POST /api/invoices/:id/void` `{ reason, note? }` (Idempotency-Key) | Void | `pos.refund`, or creator within 10 min |
| `GET /api/invoices/:id/refundable` | Remaining quantities/amounts and original tenders | `pos.refund` |
| `POST /api/invoices/:id/refunds` `{ sessionId, lines[{ invoiceLineId, quantity? , amountMinor?, restock }], reason, note?, tenders[] }` (Idempotency-Key) | Refund | `pos.refund` |
| `POST /api/tickets/:id/cancel` | Sprint 2 route, now with `depositRefund: { sessionId, tenders[] }` | `tickets.cancel` |
| `POST /api/tickets/:id/deposits/refund` `{ sessionId, tenders[] }` (Idempotency-Key) | Deposit refund outside Cancel | `pos.refund` |
| `GET /api/refunds/:id` · `GET /api/refunds?…` | Detail / list | `pos.sell` |

Errors: `VOID_NOT_ALLOWED` (with `reason`: `session_closed | has_refunds | too_late | not_creator`), `INVOICE_VOID`, `REFUND_EXCEEDS`, `REFUND_TENDER_MISMATCH`, `TICKET_HAS_DEPOSIT` (cancel without deciding), `REGISTER_SESSION_REQUIRED`, `STALE_RECORD`.

---

## 7. Stock on sales

### Stories
**SA1. As an owner, I want retail sales to take items out of stock, so that stock stays right.**
1. On checkout, every **retail** line for a **tracked** product writes a **`SALE`** movement of −quantity through `applyStockMovements()` in the checkout transaction (refs `invoiceId`, `invoiceLineId`). Untracked products, services and custom lines move no stock.
2. **Ticket lines never move stock at checkout**: their parts were taken out when added to the ticket (Sprint 4 TP1). Invoice part lines copy the ticket line's `unitCostMinor`.
3. Retail lines snapshot `unitCostMinor` = the product's average cost at sale (the movement's cost), for Sprint 6 margins.
4. **Prevent selling below zero** (Sprint 4 setting):
   - **Off** (default): the sale goes through; the preview warns "Phone case: stock will be −1" and the line shows "Not in stock".
   - **On**: `409 INSUFFICIENT_STOCK` `{ productId, available }`, nothing is written; the cart marks the line "Only 0 in stock". (Sprint 4 C23: the setting applies to sales.)
5. **Void** returns every retail line (SALE_RETURN). **Refund** returns the lines ticked "Return to stock" (SALE_RETURN, refs `refundId`, `invoiceLineId`). Returns are never blocked by the setting.
6. `SALE_RETURN` does **not** change the average cost; its unit cost is the original sale line's cost (Sprint 4 §2.3 rule for issues/returns). Untracked/archived products accept returns (`allowUntracked`).
7. The product's **Movements** tab links SALE/SALE_RETURN to the invoice / credit note. The Sprint 4 invariant (Σ movements = on-hand) is asserted after every sales test.

### Edge cases
- The same product twice in a cart: two lines, one combined check against stock.
- A part that is both on a ticket (already consumed) and sold retail in the same sale: separate movements; only the retail line moves now.
- Sale retried by the transaction retry: the movements roll back with the attempt (Sprint 4 rule).

---

## 8. Printing and email

### Stories
**PR1. As front desk, I want to print a receipt or an invoice, so that the customer has proof of payment.**
1. After a sale, and from the invoice page, **Print** offers **Receipt (80 mm)** and **Invoice (A4/Letter)** (paper by country, B19). The shop setting "After checkout, print" picks the default.
2. Rendered by `@repairos/print` `renderInvoice(input, { paper })` at the web route `/print/invoices/[id]`. Contents in order:
   - Shop logo, name, address, phone, **tax ID** (VAT number / NTN and STRN), as the intake receipt.
   - **Title** by market and registration (E14):
     | | Thermal | Full page |
     |---|---|---|
     | US | "Receipt" | "Invoice" |
     | GB with VAT number | "VAT receipt" (simplified VAT invoice) | "VAT invoice" |
     | GB without VAT number | "Receipt" | "Invoice" |
     | PK with STRN | "Sales tax invoice" | "Sales tax invoice" |
     | PK without STRN | "Receipt" | "Invoice" |
   - Invoice number large + **Code 128 barcode** of it (scan to open it for a refund, §10), date and time, cashier first name, register.
   - Customer name or "Walk-in customer", customer address on full page when known, **buyer tax ID** when given. Ticket numbers with device (brand, model, IMEI/serial last 4, B20).
   - **Lines:** description, quantity, unit price, discount, line total. Each line has a **tax code** letter linked to a tax summary (e.g. A = VAT 20 %, B = Exempt; US: T = taxed, N = not taxed). **GB full page** also shows per line the **net (excl. VAT)** and **VAT rate** columns, because a full VAT invoice needs them (net per unit = line net ÷ quantity, display-rounded).
   - **Totals** by the M1 rules (exclusive: Subtotal / Discount / Tax per rate / Total; inclusive: Subtotal / Discount / Total then "Includes VAT 20 % £21.50"), PK showing GST and services tax as separate rows.
   - **Payments:** each tender (method, amount, "Card …4242", reference), cash tendered and **change**, cash rounding, deposits applied, **balance due** (bold when > 0), "PAID" when settled.
   - **Warranty** per line ("Warranty 90 days, until 12/03/2027") when > 0.
   - Invoice note, refund policy text, receipt footer, the QR code to the ticket status page when `showQrCode` and the sale has a ticket.
   - A **reprint** prints "COPY" under the title (E30); a void prints a "VOID" watermark.
3. Thermal uses the Sprint 3 single 72 mm column and measured length; amounts never wrap across lines.
4. Printing a ticket invoice writes the ticket timeline `printed` event (document `invoice`). The Sprint 3 ticket Print menu's disabled **Invoice** item becomes active when the ticket has an invoice.

**PR2. Other documents.**
1. **Deposit receipt** (`renderDepositReceipt`): "Deposit receipt – not a VAT invoice" (GB) / "– not a sales tax invoice" (PK) / "– not an invoice" (US) (same wording rule as the intake receipt), ticket, amount, tender, change, deposits to date, quote total.
2. **Payment receipt** for a later payment on an invoice: invoice number, amount, tender, balance left.
3. **Refund receipt / credit note** (`renderCreditNote`): "Credit note CN-00007" (full page) / "Refund receipt" (thermal), "for invoice INV-00042 of 12/03/2027", refunded lines with net/tax/total at the original rates, tax summary, money returned per tender, reason.
4. **Z-report** (`renderZReport`, thermal and full page): §2 RG4.

**PR3. As front desk, I want to email the receipt, so that customers who don't want paper still get one.**
1. At checkout, **Email receipt** is ticked by default when the customer has an email and the shop setting is on. For a walk-in, I can type an address (not saved to any customer).
2. From the invoice page, **Email** sends again to the customer's email or a typed address.
3. The email (`invoiceEmail` in `@repairos/email`) has the subject "{Shop}: receipt INV-00042" and an HTML body with the same content as the full-page invoice (escaped like the existing templates). No PDF, no tracking pixels, no login link. Credit notes and deposit receipts have matching templates.
4. It is sent through the Sprint 3 messaging pipeline as a **`Message`** (channel EMAIL, kind `INVOICE`/`CREDIT_NOTE`/`DEPOSIT_RECEIPT`, `invoiceId`/`refundId`/`paymentId`). `Message.ticketId` and `customerId` become optional for these kinds. Retries, delivery status, the dev file outbox and the staging Redis outbox work as for ticket messages; erase clears its address and body as today (E31).
5. Receipts are **transactional**: no marketing consent needed, quiet hours don't apply (email). A customer opted out of service email still gets a receipt they ask for at the counter (the checkbox is a direct request).
6. The invoice page lists sent emails (address masked: `a•••@gmail.com`, time, status).

### Edge cases
- **Printer offline / dialog cancelled:** the sale is already complete; Reprint from the invoice page. No print log is needed for retail-only invoices.
- **Very long cart on thermal:** prints all lines; totals never split from the last line.
- **Logo missing:** prints without it (Sprint 3 rule).
- **Email bounces:** the Sprint 3 bounce handling marks the customer's email; the invoice page shows "Bounced".
- **Customer erased before reprint:** prints "Erased customer" (E32).

### API (suggested)
| Method + path | Purpose | Permission |
|---|---|---|
| `GET /api/invoices/:id/print-data` · `GET /api/refunds/:id/print-data` · `GET /api/payments/:id/print-data` | Print models (reprints set `copy: true` after the first print) | `pos.sell` |
| `POST /api/invoices/:id/email` `{ to? }` · `POST /api/refunds/:id/email` · `POST /api/payments/:id/email` | Send / resend | `pos.sell` |

Errors: `EMAIL_REQUIRED` (no customer email and none typed), `VALIDATION_FAILED`.

---

## 9. Warranty

### Stories
**WA1. As an owner, I want each service and product to carry a warranty period, so that customers and staff know what is covered.**
1. **Services** already have `warrantyDays` (0–730, default 90; Sprint 3). **Products** gain `warrantyDays?` (0–730; empty = the shop's default for parts and accessories, §1). Shown in the product form and the price list.
2. Ticket **part** lines now snapshot `warrantyDays` too (product value or the shop default). **Included** parts take their service's period. **Custom** lines default to no warranty; the line editor has an optional warranty field.
3. On the invoice, each line stores `warrantyDays` and **`warrantyEndsOn`** = the invoice's `businessDate` + days (helper `warrantyEndsOn`, shop-local dates) (E34). The warranty starts when the customer pays and takes the work, not at check-in.

**WA2. As front desk, I want to see at a glance whether a repair is still under warranty, so that I answer the customer correctly.**
1. Helper `warrantyStatus(endsOn, today)` → `ACTIVE` ("Under warranty until 12 Mar 2027 · 41 days left"), `EXPIRED` ("Warranty ended 3 Jan 2027"), `NONE`, `REFUNDED`.
2. Shown on: the **ticket** page (a Warranty card per covered line), the **device** history on the customer page ("Screen replacement · T-1042 · warranty until …"), the **invoice** lines, and a shield badge on ticket results in global search for devices with an active warranty.
3. Tickets collected **before Sprint 5** have no invoice: the status uses the ticket lines' `warrantyDays` from the collection date ("based on collection date") (E36).

**WA3. As front desk, I want to open a warranty ticket that knows what is covered, so that covered work is free and the rest is charged.**
1. **Create warranty ticket** (Sprint 2 TK-W) now shows the original's lines with their warranty status. An expired warranty shows a warning ("Warranty ended 3 Jan 2027. You can still create it.") and doesn't block (shop goodwill).
2. On the warranty ticket, **Add warranty repair** lists the original's lines. Choosing one adds a copy at **price 0** with the reason **Warranty** (new `PriceChangeReason` `WARRANTY`), `warrantyClaim = true` and `warrantyOfInvoiceLineId` (or the original ticket item id for pre-Sprint-5 tickets).
   - If the original line is **ACTIVE**: `tickets.edit` is enough (no `pos.discount`) (E37).
   - If **EXPIRED** or **NONE**: needs `pos.discount` (it is a free repair by the shop's choice); otherwise `409 WARRANTY_LINE_NOT_COVERED`.
3. Parts on warranty lines **consume stock** as normal and snapshot cost (Sprint 4), so Sprint 6 can report warranty cost.
4. Other lines on the warranty ticket are charged normally. A warranty ticket with total 0 can be **collected without an invoice** (§5.4); **Check out** is still offered and issues a "No charge" invoice if the shop wants a receipt.
5. A warranty line's own warranty: it carries `warrantyDays` 0 by default (the original period isn't extended). The manager can set a period on the line.

### Edge cases
- Retail accessory faulty within warranty: handled as a **refund** (with restock off and an ADJUSTMENT "Returned to supplier" later) or a refund + new sale (exchange is Deferred).
- The original invoice was **voided**: its lines have no warranty; the next (re-issued) invoice carries it.
- The original line was **refunded**: status REFUNDED; adding it as a warranty line needs `pos.discount`.
- The shop changes a service's warranty days later: existing invoice lines keep their snapshot.
- Timezone changes: `warrantyEndsOn` is a stored date; it doesn't move.

### Data
- `Product.warrantyDays?` (0–730).
- `TicketItem` additions: `warrantyClaim` (bool, default false), `warrantyOfInvoiceLineId?`, `warrantyOfTicketItemId?` (plain ids). `warrantyDays` now also filled for PART lines.
- `PriceChangeReason` gains `WARRANTY` (label "Warranty"), usable only on warranty tickets.

API: `GET /api/devices/:id/warranty` (covered lines with status; `tickets.view`); `TicketDetail.warranty` (lines and status); `POST /api/tickets/:id/items/warranty` `{ fromInvoiceLineId | fromTicketItemId }` (`tickets.edit`). Errors: `WARRANTY_LINE_NOT_COVERED`, `WARRANTY_NOT_ALLOWED` (Sprint 2).

---

## 10. Dashboard, search and other touchpoints

1. **Dashboard** (Sprint 2 summary gains a `sales` block):
   - With `pos.sell`: **Register** tile ("Main register open since 09:02 · Sara", warning colour after 18 h; "Closed — Open register" button with `register.operate`), and **Balance due** ("3 invoices · $412.00 owed" → Invoices filtered).
   - With `reports.view`: **Sales today** (net sales and count for today's `businessDate`, refunds shown separately). Sprint 6 builds the full dashboard; this tile uses the same definition.
   - **Ready for pickup** tile (Sprint 2) gains "4 paid · 2 to pay".
2. **Global search** (`pos.sell`): an **Invoices** group matches invoice and credit-note numbers (any prefix) and shows number, customer, total, status. Enter opens it.
3. **Scan anywhere** order (Sprint 4 C25) becomes: ticket number → **invoice/credit-note number** → product barcode → SKU → search (E38). On the POS screen, a scanned invoice number opens it (for a return).
4. **Ticket list:** a **Payment** column and filter (Paid / Balance due / Deposit / Not invoiced). Ticket header: payment summary card (quote, deposits, invoice, paid, balance) with Take deposit / Check out / Take payment.
5. **Customer page:** Invoices tab (§5.3) and "Owes $129.00" badge in the header when a balance is due.
6. **GDPR export** (Sprint 2/3): includes the customer's invoices, payments (method, amount, last 4), refunds and receipt emails. **Erase** keeps them as financial records without personal data (E32); typed walk-in email addresses in messages are cleared as today.
7. **Ticket timeline:** `payment_recorded` events for deposits, checkout ("Paid $129.00 · INV-00042"), later payments, refunds, voids, and `invoice_emailed`.

---

## 11. US / UK / PK specifics
| Topic | US | UK | PK |
|---|---|---|---|
| Prices | Exclusive; sales tax added at checkout | Inclusive (VAT in price) | Exclusive by default; whole rupees |
| Tax on labour | Often none: set the services default to a 0 % rate (e.g. "No tax on labour") or EXEMPT, Sprint 1 D1 | Same VAT rate on parts and labour | Goods GST (e.g. 18 %) vs provincial sales tax on services (e.g. Punjab 16 %, Sindh 15 %), two default rates; both rows printed |
| Rounding | Per line, half-up to the cent | Per line, half-up to the penny | Per line, half-up to the whole rupee (B6) |
| Cash rounding (E7) | Off by default; optional nearest 5¢ (penny production ended in 2025; some shops round cash) | Off (1p coins circulate) | Off by default; optional Rs 5 / Rs 10 |
| Invoice title | Receipt / Invoice | VAT receipt (simplified) / VAT invoice when a VAT number is set | Sales tax invoice when an STRN is set |
| Tax IDs printed | (EIN not required) | Shop VAT number; buyer VAT number when given | Shop NTN + STRN; buyer NTN/CNIC when given |
| Full-page invoice extras | — | Net and VAT rate per line; VAT total; date | GST and services tax separately |
| Deposit receipt | "– not an invoice" | "– not a VAT invoice" | "– not a sales tax invoice" |
| Common other methods | Zelle, Venmo, Check | Bank transfer | JazzCash, Easypaisa, Bank transfer |
| Card | External terminal (Square, Clover, etc.); record last 4 | External terminal (SumUp, Dojo, etc.) | External terminal / bank POS |
| Not in MVP | Tax-exempt sales (resale certificates) | — | FBR POS integration (fiscal invoice number + QR) |
| Paper | Letter | A4 | A4 |

---

## 12. What Sprint 6 reports need (stored now)
Sprint 6 builds "sales by day/payment method, technician performance, inventory value, tax summary, CSV export" (PRODUCT.md §5.9). Stored in this sprint so the reports never recompute history:
1. **`businessDate`** (shop-local date) on invoices, payments, refunds, cash movements and sessions, so "sales by day" doesn't shift if the shop changes its timezone (E33).
2. **Per-line tax snapshot** on invoice and refund lines: rate name, `rateMilliPct`, net, tax, class. The tax summary = Σ invoice lines − Σ refund lines by (name, rate), excluding VOID invoices.
3. **Tender per payment** with the method label snapshot, signed amounts, and kind (SALE / DEPOSIT / DEPOSIT_RETURN / REFUND), so sales by method and deposits are exact.
4. **Cost per line** (`unitCostMinor`, ticket snapshot or average cost at sale) for margin by sale, product, category and technician.
5. **Technician** on ticket invoice lines (`technicianUserId` = the assignee at checkout) and the **salesperson** (`createdByUserId`) on invoices.
6. **Product category** and **line kind** (service / part / accessory / custom) on invoice lines.
7. **Discounts** split into line and order discount with reason codes, and the user.
8. **Voids** with reason, kept out of sales totals; **refunds** with reason and restocked units.
9. **Register sessions** with expected, counted, over/short and the stored Z-report.
10. **Warranty claims** (`warrantyClaim`, links to the original line) on ticket items and invoice lines, with cost.
11. **Ticket turnaround** already has `createdAt` / `closedAt`; the invoice adds `issuedAt` for "time to pay".

---

## Cross-cutting contract/data changes (summary)
- **contracts:**
  - Schemas and DTOs for sales settings, registers, sessions, cash movements, the cart/preview, checkout, tenders, payments, invoices and lines, refunds and lines, deposits, warranty status, Z-report, print models, the dashboard `sales` block, `GlobalSearchResponse.invoices`.
  - Pure helpers with unit tests: `allocateOrderDiscount`, `cashRound`, `computeChange`, `expectedCash`, `refundLineAmounts`, `invoiceBalance`, `warrantyEndsOn`, `warrantyStatus`, `looksLikeCardNumber`, `formatDocumentNumber` / `parseDocumentNumberQuery`, `zReportSummary`, `invoiceTitle(country, taxIds, paper)`.
  - Enums: `PaymentKind`, `PaymentMethod`, `InvoiceStatus`, `TicketPaymentState`, `CashMovementReason`, `RefundReason`, `VoidReason`, `UnpaidReason`; `PriceChangeReason.WARRANTY`; `canEditLines` returns `TICKET_INVOICED`.
  - The new key `pos.allow_unpaid` and `SPRINT5_ENFORCED_PERMISSIONS`; new error codes; audit actions; timeline payloads.
- **Audit actions added** (new group `sales`, "Sales & payments"; entity types `Invoice`, `Refund`, `Payment`, `Register`, `RegisterSession`): `shop.sales_settings_updated`, `register.created/updated/archived/restored`, `register_session.opened/closed/note_added`, `cash.paid_in`, `cash.paid_out`, `invoice.issued`, `invoice.issued_unpaid`, `invoice.discounted`, `invoice.voided`, `payment.recorded`, `deposit.recorded`, `deposit.refunded`, `refund.issued`, `ticket.collected_unpaid`. Payloads hold ids, amounts, counts and reason codes; **no** free text, card details or personal data.
- **db (new tenant tables, isolation test each, 10):** ShopSalesSettings, Register, RegisterSession, RegisterSessionNote, CashMovement, Invoice, InvoiceLine, Payment, Refund, RefundLine; plus **SalesIdempotencyKey** (or new scopes on the Sprint 4 `StockIdempotencyKey`, tech lead's choice; it also needs a `requestHash`) = 11.
  - Grants: SELECT/INSERT only on invoice_lines, payments, refunds, refund_lines, cash_movements, register_session_notes; invoices and register_sessions UPDATE only on the cached/set-once columns (column grants + trigger).
  - Changes: Ticket (`paymentState`, `depositMinor`, `balanceDueMinor`, `invoiceId`), TicketItem (`warrantyClaim`, `warrantyOf…`), Product (`warrantyDays`), StockMovement (`invoiceId`, `invoiceLineId`, `refundId`), Message (`invoiceId`, `refundId`, `paymentId`, kinds; `ticketId`/`customerId` optional for receipt kinds).
  - Migration: one "Main register" and one `ShopSalesSettings` row per shop with market defaults; existing tickets `paymentState = NONE`.
- **api:** a `sales` module (settings, registers, sessions, cash movements, preview, checkout, payments, deposits, invoices, voids, refunds, print data, emails), the balance guard in Collect, deposits in Cancel, `canEditLines` with invoices, warranty lines, search and dashboard additions, `recomputeInvoiceBalance` and ticket payment state helpers.
- **web:** Sales section (New sale / POS, Invoices, Register), payment dialog, register open/close/pay-in/out, invoice and credit-note pages, refund sheet, ticket payment card and actions, Collect/Cancel dialog changes, warranty card and "Add warranty repair", customer Invoices tab, Settings → Sales & registers, dashboard tiles, search group, scan routing.
- **print:** `renderInvoice` (thermal, A4, Letter), `renderDepositReceipt`, `renderPaymentReceipt`, `renderCreditNote`, `renderZReport`.
- **email:** `invoiceEmail`, `creditNoteEmail`, `depositReceiptEmail`.

## Lock order (extends `packages/db/README.md`)
New levels are added **at the start** (idempotency key, register and session), **between ticket items (4b) and suppliers (4c)** (invoices), and **after 6b** (sales settings counters). Rows of one level are locked in one statement sorted by id.

| # | Rows | Mode | Taken by |
|---|---|---|---|
| 0 | `sales_idempotency_keys` row | insert (unique index), first statement | every money write |
| 1c | `registers` | `FOR UPDATE` | register archive/rename |
| 1d | `register_sessions` | `FOR SHARE` when money is recorded in it; `FOR UPDATE` on open (insert), close, note | checkout, deposit, payment, refund, void, cash movement, close |
| 2–4 | statuses, customers, tickets | as Sprint 2 (tickets sorted by id when a sale has several) | checkout (and collect), deposit, refund/void of a ticket invoice, cancel with deposits |
| 4b | `ticket_items` | as Sprint 3 (`itemsVersion` check) | checkout, warranty line |
| 4b-1 | `invoices` | `FOR NO KEY UPDATE` | payment, refund, void, recompute balance |
| 4b-2 | `refunds` / `payments` / `invoice_lines` / `refund_lines` / `cash_movements` | insert only (no lock) | as above |
| 4f / 4g | `products` / `stock_levels` | Sprint 4 (`applyStockMovements`) | SALE / SALE_RETURN |
| 5 | `devices` | as Sprint 2 | collect at checkout (passcode delete) |
| 6c | `shop_sales_settings` row | `UPDATE` (last) | invoice and credit-note numbers, settings |

Per path:

| Path | Locks |
|---|---|
| Checkout (with collect) | key → session (share) → statuses (share) → customer → tickets (sorted) → ticket items → (new invoice: insert) → products → stock levels → devices → sales settings (number) |
| Deposit | key → session (share) → ticket |
| Payment on an invoice | key → session (share) → the invoice's tickets (sorted) → invoice |
| Refund / void | key → session (share) → statuses (void with un-collect) → customer → tickets (sorted) → ticket items (void) → invoice → products → stock levels → sales settings (credit-note number) |
| Collect unpaid (ticket page) | statuses → customer → ticket → ticket items → (invoice insert) → device → sales settings |
| Cancel with deposit refund | key → session (share) → statuses → customer → ticket → ticket items → stock levels (Sprint 4 returns) → device |
| Close session | key → session (update); reads payments and cash movements without locks (writers hold the session `FOR SHARE`, so none can commit during the close) |
| Register archive | register → its sessions (check none open) |

A payment always locks the invoice's **tickets before the invoice**, so a payment and a checkout/collect on the same ticket can't form a cycle. No sales path locks a session after a ticket.

## Definition of Done for Sprint 5
- [ ] **Money math:** unit tests for every new helper with US/UK/PK vectors (exclusive and inclusive, 0 % and EXEMPT rows, PKR whole rupees, order-discount allocation remainders, cash rounding both ways, proportional refunds that sum back to the line, change). Every printed totals block adds up (Sprint 3 M1 test extended to invoices and credit notes).
- [ ] **Immutability:** no UPDATE/DELETE grants on the append-only tables (test); invoice/session triggers refuse changes to non-cached columns (test); corrections only as voids/refunds.
- [ ] **Numbers:** gapless invoice and credit-note numbers under 20 parallel checkouts/refunds; a failed checkout consumes no number.
- [ ] **Idempotency:** every money route rejects a missing key; the same key twice returns one result; a different body is 422; 10 parallel identical checkouts → one invoice.
- [ ] **Register:** one open session per register; payments without a session refused; blind count for FD (no expected cash in the FD response before submit); Z-report totals equal the sum of the session's records; close racing a checkout (test).
- [ ] **Checkout:** ticket + retail + deposits + split tenders + change + collect in one transaction; `TOTALS_CHANGED` on a stale cart; balance-due only with `pos.allow_unpaid`; ticket lines lock once invoiced.
- [ ] **Collect guard:** BALANCE_DUE for FD, unpaid collect with `pos.allow_unpaid` issues an UNPAID invoice; zero-total tickets collect freely.
- [ ] **Voids/refunds:** void rules (session open, no refunds, FD own ≤ 10 min); partial quantity and amount refunds; tenders proposed in reverse; restock choices write SALE_RETURN; deposit refund inside Cancel.
- [ ] **Stock:** SALE/SALE_RETURN through the one helper; `preventNegativeStock` blocks a sale atomically; Σ movements = on-hand after every sales test.
- [ ] **Print/email:** invoice thermal + A4 + Letter for US/GB/PK titles and tax rows (Playwright screenshots), deposit receipt, credit note, Z-report; receipt email in the dev and staging outbox.
- [ ] **Warranty:** end dates on invoice lines, status lookup on ticket/device/search, free warranty lines with and without `pos.discount`.
- [ ] **Permissions:** every new route declares its key; API tests for FD (sells, no discount, no refund except deposit-on-cancel and own void, no unpaid), T (no money routes, sees payment state), M/O.
- [ ] Tenant isolation tests for the 11 new tables; cross-shop 404 for invoices, refunds, payments, sessions, registers.
- [ ] No card number in any log, audit row or DB column (test with a 16-digit reference).
- [ ] ROADMAP Definition of Done (Astryx only, axe, 1024 px, CI green, code review, docs incl. `packages/db/README.md` lock order).

## Riskiest items (in order)
1. **Money correctness:** discount allocation, tax per line, refunds that add back up, PKR rounding, cash rounding. Mitigation: pure helpers with test vectors first, the API stores only helper output.
2. **One big checkout transaction** (invoice, payments, stock, tickets, collect, number) on Neon: lock duration and retries. Mitigation: the lock order above; measure p95 early (target < 400 ms for a 10-line sale).
3. **Idempotency and double charging** on shop Wi-Fi.
4. **Register reconciliation:** the Z-report must equal the sum of records; blind count must not leak expected cash.
5. **Ticket integration:** collect guard, lines lock, void un-collect, cancel with deposits — many Sprint 2/3 paths change.
6. **Scope:** 11 tables, a new module, five print documents. Watch the cut order.

**Cut order if the sprint slips** (first cut first):
1. Several tickets in one sale (keep one ticket + retail).
2. Denomination counter (keep one amount).
3. Card terminal total on close.
4. Payment receipt for later payments (the invoice reprint shows the payment).
5. Amount-only refunds (keep quantity refunds).
6. Cash rounding (setting hidden; all shops "None").
7. Deposit and credit-note **emails** (keep invoice email; print the others).
8. Warranty badge in global search and the device-page warranty list (keep the ticket card and invoice lines).

**Never cut:** immutable records, gapless numbers, idempotency, register sessions with expected/counted/over-short and the Z-report, split tenders with change, refunds with restock choice, void, the collect guard, deposits, SALE/SALE_RETURN through the ledger, invoice print (thermal + full page), tenant isolation tests.

---

## Decisions (analyst, E1–E38)
Sprint 1 used D1–D10, Sprint 2 A, Sprint 3 B and Sprint 4 C, so this sprint uses **E**.

| # | Decision | Reason |
|---|---|---|
| E1 | **Invoice numbers are gapless per shop**, assigned when the sale completes, taken last in the transaction from `ShopSalesSettings.nextInvoiceNumber`; prefix configurable (default `INV-`, 0–6 chars), 5-digit padding, start number can only be raised; prefix snapshotted on the invoice. | UK VAT and PK sales tax require unique sequential numbers; the ticket/PO pattern is proven. Shops moving from another tool continue their sequence. |
| E2 | **The cart lives in the browser**; nothing is written until **Complete sale**, which sends the whole sale (lines, discounts, tenders, collect) in **one request and one transaction**. There are no draft invoices. | An invoice is immutable once it exists, so drafts would either be mutable invoices or throw-away rows. One request makes idempotency and gapless numbering simple. |
| E3 | Ticket **checkout only from a ready status** with at least one line; money before that is a **deposit**. One active invoice per ticket. | Price is final when the work is done; keeps "invoice = what was charged" and avoids re-invoicing after extra parts are found. |
| E4 | **Order discount is spread across lines** by `allocateOrderDiscount` (proportional to the after-line-discount amount, largest remainder in the rounding unit, ties to the earlier line); tax is then computed per line on the discounted price. | Per-line tax (MARKETS.md) needs a per-line discount; US/UK/PK tax a discounted price on the amount actually charged; refunds of one line then have a clear value. |
| E5 | An invoice has **one price mode**. A ticket priced in the other mode (created before the shop flipped `pricesIncludeTax`) can't share a sale with retail lines (`PRICE_MODE_MISMATCH`). | Mixing inclusive and exclusive lines in one totals block can't satisfy the M1 display rule. The case is rare and the fix (two sales) is easy. |
| E6 | **No per-role discount caps.** Discounts need `pos.discount` (O/M), are audited and reported by user; > 50 % asks for confirmation. Manager approval by PIN for front desk is deferred. | D3 already keeps front desk from discounting; managers set prices anyway. Caps add an owner-only setting and edge cases for little protection. |
| E7 | **Cash rounding is a shop setting, off by default** in every market (optional 0.05 for USD/GBP, Rs 5/10 for PKR). It applies only when cash settles the whole remaining amount, is stored on the cash payment (`roundingMinor`), and never changes the invoice total or tax. | The US stopped making pennies in 2025 and some shops round cash; the UK still uses 1p; PKR is already whole rupees. Keeping the invoice untouched keeps tax correct and reports simple. |
| E8 | **Every tender (cash, card, other) needs an open session on the computer's register**, including deposits and refund tenders. | The Z-report reconciles the card terminal as well as the drawer; one rule is easier to teach and test; opening a register takes seconds. |
| E9 | Registers are **per shop, max 3**, one "Main register" by default; each browser remembers its register in local storage. No register hardware binding. | Most shops have one counter; a second for a back office. A browser setting needs no device registry. |
| E10 | Sessions belong to the **register, not a user**; anyone with `register.operate` works in and may close it; no automatic close; warning after 18 h. | Small shops hand over the counter during the day; auto-closing would produce a Z-report with no count. |
| E11 | **Blind close for users without `reports.view`**: front desk enters the count before seeing expected cash; O/M see expected cash live. | The standard control against "counting to the expected number"; owners still see everything. |
| E12 | The close dialog shows over/short after the count and allows re-counting, but **every count attempt is stored** on the session; a note is required beyond the shop's threshold. | Recounting a miscount is normal; storing attempts keeps the blind count honest. |
| E13 | The **Z-report is computed at close and stored** (jsonb) on the session, and can always be reprinted; X-report = the same computation live. | A stored snapshot is what was printed and signed off; immutable source records make it reproducible. |
| E14 | **Invoice titles by market and registration**: US Receipt/Invoice; GB "VAT receipt" (simplified, thermal) / "VAT invoice" (full page) when a VAT number is set; PK "Sales tax invoice" when an STRN is set; otherwise Receipt/Invoice. GB full page adds net and VAT rate per line. | Matches HMRC full vs simplified VAT invoices and PK sales tax invoices without asking shops to choose a template; legal wording goes to the open question. |
| E15 | **Card payments are recorded, not processed**: optional last 4 (exactly 4 digits) and reference; any 12+ digit run is refused so a full card number can never be stored. | Stripe Terminal is Phase 2; storing a PAN would put the shop and us in PCI scope. |
| E16 | Refunds are **by line**: a quantity of a line, or an amount of one line. No order-level amount refund. Tax is credited at the original line rate via `refundLineAmounts`. | A credit note must show tax per rate; line-based refunds give an exact tax split and a clear restock link. |
| E17 | Each invoice refund is a **credit note with its own gapless sequence** (`CN-`). Deposit refunds outside an invoice are refunds of kind DEPOSIT with no credit-note number. | UK/PK expect credit notes to be numbered documents; a deposit was never invoiced, so there is nothing to credit. |
| E18 | **Void vs refund:** void is the whole invoice, only while its session is open and before any refund or later payment; it keeps the number (printed VOID), reverses tenders, restocks all retail lines and un-invoices (and un-collects) tickets. Everything later is a refund. | Fixes counter mistakes cleanly the same day without polluting refund reports; after the drawer is counted, a correction must be a visible new record. |
| E19 | **Front desk may void their own invoice within 10 minutes** (session open, no refunds); other voids need `pos.refund`. | Typos at the till are common and the customer is still there; a time limit keeps voids from becoming a hidden refund path. |
| E20 | **Refund tenders default to the original tenders, newest first**, changeable (with a warning); money out ≤ net paid; a credit on an invoice with a balance due first reduces the balance. | Card-to-card protects against chargebacks and fraud; shops sometimes have to refund cash; the balance rule keeps paid + owed = total − credited. |
| E21 | Invoice `status`, `paidMinor`, `creditedMinor`, `refundedMinor` and `balanceDueMinor` are **cached columns** recomputed by one helper in the same transaction; the source of truth is the immutable rows. Void columns are set once. | Lists and filters need these quickly; the ledger-plus-cache pattern is the Sprint 4 stock approach. |
| E22 | **Deposits are payments on the ticket** (kind DEPOSIT); at checkout they are **applied automatically** to the invoice (stored as `depositsAppliedMinor`), with no new payment row. A void puts them back on the ticket. | No allocation table and no mutation of payment rows; the money was taken once, in the session where it was taken. |
| E23 | **Deposits carry no tax and are not invoices**; the deposit receipt says "not a VAT/sales tax invoice"; tax is on the invoice at checkout. | Simple and consistent with the intake receipt wording. Whether a UK deposit creates an earlier tax point is listed for legal sign-off (Q1). |
| E24 | Returning the customer's **own money** needs no refund permission in two cases: an **excess deposit at checkout** and **deposit refunds inside Cancel** (to the original tenders). Other deposit refunds need `pos.refund`. | Front desk cancels tickets (A3) and must be able to finish the job; both cases are tied to an audited cancel/checkout and go back to the original method. |
| E25 | **New key `pos.allow_unpaid` (O, M)** for invoices with a balance due and for collecting a ticket that still owes money. Front desk must take payment in full at checkout. | Letting a device or goods leave unpaid is extending credit; it isn't a discount or a refund, so it gets its own key. |
| E26 | **Collecting unpaid issues an UNPAID invoice** in the same transaction (with the reason), so the debt is on record. Zero-total tickets collect with no invoice. | Without an invoice the money owed would only exist as a note; warranty/no-charge work shouldn't need paperwork. |
| E27 | **Lines stay locked while any non-void invoice exists**, even after a full refund; reopen keeps the invoice. New work → warranty ticket or new ticket, or void/refund and re-invoice. | The ticket must keep matching the invoice that was issued for it; editing after invoicing is what immutability forbids. |
| E28 | **Keeping a deposit as a fee** is done by adding a fee line, checking out and collecting, not by a special cancel option. Cancel with deposits must either refund them or stop (`TICKET_HAS_DEPOSIT`). | Reuses checkout (invoice, tax, receipt) instead of a second, untaxed path. |
| E29 | **Every money write requires an `Idempotency-Key`** (not optional), stored with a request hash; same key + same body → same result; different body → `422 IDEMPOTENCY_KEY_REUSED`; purged by the existing daily job. | Double charging is the worst money bug; Sprint 2/4 keys were optional because their writes were less harmful. |
| E30 | The first print of an invoice is the original; **reprints say "COPY"**. Voids print "VOID". | Prevents a reprint being used as a second proof of purchase; common retail practice. |
| E31 | **Receipt emails are transactional**, go through the Sprint 3 `Message` pipeline (kinds INVOICE / CREDIT_NOTE / DEPOSIT_RECEIPT, ticket/customer optional), HTML body only; a typed walk-in address isn't saved to a customer. | One delivery path with retries, outbox and erase handling; PDFs are deferred. |
| E32 | **Invoices store `customerId`, not a copy of the customer's name or address**; print reads them live (erased → "Erased customer"). A business's buyer tax ID typed at checkout is stored. | Keeps the Sprint 2 promise that erase leaves no personal data while financial records survive. Legal retention vs erasure is Q2. |
| E33 | Money records store the shop-local **`businessDate`**; Sprint 6 day reports use it, not sessions. | Sessions can span midnight; reports must not move when a timezone changes. |
| E34 | **Warranty starts at the invoice's business date**; `warrantyEndsOn` is stored per invoice line. | The customer pays and takes the work at checkout; a stored date never shifts. |
| E35 | **Products gain `warrantyDays`** (null = shop default, 90 days); part lines snapshot it; included parts follow their service; custom lines default to none. | PRODUCT.md asks for warranty per service and part; one default keeps setup light. |
| E36 | Tickets collected **before Sprint 5** get a warranty status from their lines' `warrantyDays` and the collection date. | Existing shops have no invoices yet but do have collected tickets with warranty days. |
| E37 | On a warranty ticket, a **covered** original line can be added at price 0 with `tickets.edit` (reason WARRANTY); an expired or uncovered one needs `pos.discount`. Parts still consume stock and snapshot cost. | Covered work is the shop's obligation, not a discount; free work beyond it is a pricing decision for O/M. Cost tracking feeds warranty reports. |
| E38 | Scan resolution adds **invoice/credit-note numbers after ticket numbers** (before product barcode/SKU), and receipts print a Code 128 of the invoice number. | Returns start by scanning the receipt; ticket scanning stays first (Sprint 4 C25). |

## Open questions (product owner / legal)
Everything else above is decided. These need a person with authority or advice:
1. **UK deposits and tax point (accountant):** E23 treats a deposit as a payment on account, with VAT on the invoice at checkout. HMRC rules say a payment received before the invoice can create an earlier tax point for that amount. Is this acceptable for VAT-registered pilot shops, or must the deposit receipt be a VAT document? (Changing it later means a VAT row on deposit receipts, not a redesign.) Same question for PK sales tax.
2. **Erasure vs invoice retention (legal):** E32 keeps no customer name on invoices so erase stays complete. UK VAT records must be kept for 6 years and a full VAT invoice names the customer. Should invoices instead keep a name/address snapshot for the retention period (lawful basis: legal obligation), with erase skipping invoices?
3. **Invoice wording sign-off (legal, before the pilot):** the market titles in E14, the GB full/simplified split, the PK "Sales tax invoice" content, and the sample refund policy text ("does not affect your statutory rights"). Same review as the Sprint 3 sample terms.
4. **FBR POS integration (product owner):** do any Pakistan pilot shops fall under FBR's Tier-1 retailer rules? If yes, FBR integration moves from Phase 2 into the beta plan.

## Tech-lead rulings (2026-12-24)
- **R1 Idempotency storage:** a new tenant table `sales_idempotency_keys` (`shopId`, `scope`, `key`, `requestHash`, `responseJson`, `createdAt`, unique `shopId+scope+key`, cleaned up after 7 days by the daily job). Sprint 4's `stock_idempotency_keys` stays as it is. Same key with a different request hash → `422 IDEMPOTENCY_KEY_REUSED` (E29).
- **R2 Messages without a ticket:** `Message.ticketId` and `Message.customerId` become optional; a receipt email links `invoiceId` or `creditNoteId` instead. Accepted as proposed (E31).
- **R3 Lock levels:** accepted as proposed (1c registers, 1d register sessions, 4b-1 invoices, 6c sales settings; payments lock the invoice's tickets before the invoice). The foundation agent updates `packages/db/README.md`.
- **R4 (answers Q2) Invoices keep a billing snapshot. Amends E32.** At issue, the invoice and credit note store `billToName`, `billToAddress` (when known), `billToEmail` (only if a receipt was emailed) and the buyer tax ID. Erase removes the `customerId` link and all other personal data as before, but **keeps the snapshot on invoices and credit notes** (UK GDPR Art. 17(3)(b) legal obligation: 6-year VAT / tax record keeping in the UK, comparable rules in the US and PK). Print reads the snapshot, not the live customer. The GDPR export includes it. Reason: a full UK VAT invoice must name the customer, and a reprint must match the original.
- **R5 (answers Q1) Deposits and tax point:** keep E23 for the MVP (no tax on deposits; the tax is on the checkout invoice). The deposit receipt says "Deposit receipt — not a tax invoice". Accountant review of the UK advance-payment tax point and PK sales tax is added to docs/BACKLOG.md as a pre-launch item.
- **R6 (answers Q3) Wording:** E14 titles and the sample refund policy text are accepted for staging; legal review before paid launch is on the pre-launch list in docs/BACKLOG.md.
- **R7 (answers Q4) FBR:** stays Phase 2. Pilot onboarding asks Pakistani shops whether they are FBR Tier-1 retailers; if any are, FBR integration is reconsidered before the PK beta (docs/BACKLOG.md).
- **R8 Screen-spec gaps and contract asks:** `docs/screens/sprint5.md` gaps G1–G29 and contract asks 1–16 are accepted with the designer's proposed resolutions and are part of this story. In particular: R4/R5 override the older story text on bill-to and deposit receipt titles (G1, G2); the order-discount share lives only on invoice lines, ticket items are unchanged (G6); the no-quote deposit cap is a per-currency constant in contracts (USD $100, GBP £100, PKR Rs 25,000) (G8); a void moves money in the invoice's own session, which must still be open (E18, G28); front desk never receives expected cash, only an `exceedsExpectedCash` boolean (G5); the route is `/sales` with `/pos` redirecting (G3).
