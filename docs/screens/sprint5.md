# Sprint 5: POS, payments, invoices, register and warranty screens

Builds on `sprint0-shell.md` and `sprint1.md`–`sprint4.md`. Their shared rules still apply: Astryx only, tokens only, `can(me.permissions, …)` only (never the role), contract copy via `lib/errors.ts`, `STALE_RECORD` keeps the user's input and offers Reload, `selectOption()` for every Astryx `Selector` in e2e. The source of truth for behaviour is `docs/stories/sprint5-pos-and-money.md`. Its **Tech-lead rulings R1–R7** win over the rest of the story. Two of them change what screens show:
- **R4:** invoices and credit notes keep a **bill-to snapshot** (`billToName`, `billToAddress`, `billToEmail`, buyer tax ID). Every invoice screen, print and email reads the snapshot, never the live customer. "Erased customer" only appears where the UI shows the *link* to a customer (§10.2).
- **R5:** the deposit receipt title is **"Deposit receipt — not a tax invoice"** in every market. This replaces the per-market wording in PR2.1 and §11 (§21 G1).

**Contracts:** the Sprint 5 contracts aren't written yet. This spec uses the shapes and paths the story **suggests** (`POST /api/sales/preview`, `PaymentKind`, `InvoiceStatus`, `TicketPaymentState`, …). When the contracts merge, the build parses every response with the real schema and takes every label from its `*_LABELS` constant. Where a name differs, the contract wins and this file gets a build note. Shapes the UI **needs** that the story doesn't spell out are marked **(contract ask)** and collected in §22.

Astryx v0.7.17. Templates and components were checked with `npx astryx template --list | template <id> | component <Name> | search <thing>` from `apps/web`. Each section names what it uses. New to RepairOS in this sprint: the **`checkout-wizard`** / **`payment-form`** template shapes (summary that stays visible next to the work), **`ToggleButtonGroup`** (quick cash amounts) and **`InfoTip`** (blind-count and tax explanations). Astryx `Timer` only counts up, so the void window is plain text updated each minute. There is no Astryx keypad, receipt or cash-drawer component; the composites in §0.1 are built from Astryx parts.

- **Screenshots: none in this commit.** The screens don't exist yet. **Ask:** the frontend build adds `e2e/tests/screenshots-sprint5.ts` on the Sprint 3/4 pattern, writing `docs/screens/sprint5/*-{1440x900,1024x768}.png` for the screens marked 📷 in §1, plus the print previews for US/GB/PK.
- **Findings → decisions:** §20 (D1–D16). **Story gaps and conflicts:** §21. **Contract asks:** §22.

---

## 0. Shared for Sprint 5

### 0.1 Composites to build (apps/web, from Astryx parts, unit-tested)

| Component / hook | File (suggested) | Built from | Used by |
|---|---|---|---|
| `MoneyInput` | `components/ui/MoneyInput.tsx` | `InputGroup` (currency prefix) + `TextInput inputMode decimal` + `parseMajorAmount` | every amount: float, pay in/out, counted cash, tenders, discounts, refunds, deposits. PKR rejects decimals as you leave the field ("Whole rupees only") |
| `DenominationCounter` | `components/sales/DenominationCounter.tsx` | `Collapsible` + `Table density compact` + `NumberInput size sm isIntegerOnly` | open register, close register (story cut order #2: if cut, only `MoneyInput` remains) |
| `RegisterBar` | `components/sales/RegisterBar.tsx` | `HStack` + `StatusDot` + `Selector size sm` + `MoreMenu` | top of every `/sales/*` page (§3.2) |
| `useRegister()` | `lib/register.ts` | local storage `repairos.register.{shopId}` + `GET /api/registers` | POS, deposit, refund, take payment, cancel with deposit: "which register is this computer" (E9) |
| `RequireSession` | `components/sales/RequireSession.tsx` | `Banner` + `Button` | inline "Open the register to take payment" + **Open register** wherever money moves (§4.6) |
| `TenderPanel` | `components/sales/TenderPanel.tsx` | `SegmentedControl` + `MoneyInput` + `ToggleButtonGroup` + `TextInput` + `List` | checkout payment (§6), take deposit (§8.2), pay a balance (§10.4), refund money back (§11.3), deposit refund (§8.6) |
| `ChangeDue` | same folder | `Text type display-2` + `VisuallyHidden` live region | payment and success screens |
| `InvoiceStatusBadge` | `components/sales/InvoiceStatusBadge.tsx` | `Badge` + `Icon` (icon **and** text) | invoice list, invoice page, customer tab, search, ticket payment card |
| `PaymentStateBadge` | same file | `Badge` + `Icon` | ticket list column, ticket header, Ready for pickup queue |
| `WarrantyBadge` + `WarrantyText` | `components/sales/Warranty.tsx` | `Badge` + `ShieldCheckIcon` / `Text` | ticket Warranty card, invoice lines, device history, global search, warranty ticket dialogs |
| `TotalsBlock` (extended) | `components/quote/QuoteParts.tsx` | existing | cart, payment dialog, invoice, credit note: adds rows **Deposits paid**, **Amount to pay**, **Paid**, **Balance due**, and the "incl. order discount 10 %" line under Discount (CO3.5) |
| `DocumentPrintMenu` | `components/print/DocumentPrintMenu.tsx` | `DropdownMenu` (Sprint 3 `PrintMenu` pattern) | invoice, credit note, deposit receipt, payment receipt, Z-report |
| `EmailReceiptDialog` | `components/sales/EmailReceiptDialog.tsx` | `Dialog width 440` + `TextInput type email` | invoice / credit note / deposit / payment receipt resend |

### 0.2 Data rules (additions to Sprint 4 §0.2)
- **Query keys** (`lib/sales-queries.ts`, shop-scoped): `salesSettings`, `registers`, `registerSession(id)`, `registerSessions(query)`, `salesPreview(cartHash)`, `invoices(query)`, `invoice(id)`, `invoiceRefundable(id)`, `refund(id)`, `customerInvoices(customerId)`, `deviceWarranty(deviceId)`, `salesDashboard`.
- **Every money write invalidates** `invoice(id)`, `invoices(*)`, `registerSession(current)`, `salesDashboard`, and for tickets `ticket(id)`, `tickets(*)`, `ticketItems(id)`, `timeline(id)`; for retail lines also `product(id)`, `products(*)`, `inventorySummary`. Money writes are **never optimistic**.
- **Idempotency (E29, required here):** each money dialog makes **one `Idempotency-Key` when it opens** (`crypto.randomUUID()`) and sends it on every submit attempt from that dialog: open register, pay in/out, close, complete sale, take deposit, take payment, void, refund, deposit refund, cancel with deposit. A double click, a Wi-Fi retry or the user pressing Complete again after a timeout sends the **same key**. A new key is made only after a success, after the user **changes the request** (any cart, tender or field change after a failed attempt), or when the dialog is reopened. `422 IDEMPOTENCY_KEY_REUSED` therefore means a bug, and shows the generic error with "Start the payment again" (closes and reopens the dialog with a new key).
- **Network failure on Complete sale** (no response): the dialog stays in a "Checking the sale…" state and retries the same request with the same key up to 3 times (1 s, 3 s, 6 s). If it still fails: error `Banner` "We couldn't confirm the sale. Don't take the money again. Press Try again: the sale can't be charged twice." + **Try again** (same key). This copy is the main guard against double charging (riskiest item 3).
- **The cart** (E2) lives in `sessionStorage` under `repairos.cart.{shopId}.{registerId}`: `{ ticketIds[], lines[], orderDiscount?, customerId?, buyerTaxId?, note?, updatedAt }`. It survives a refresh in the same tab; a new tab starts empty (§21 G16). It is cleared on success and by **Clear**.
- **Previews the web may compute** (Sprint 3 R1, display only): live cart totals with `computeTicketTotals` + `allocateOrderDiscount` while typing; `computeChange` and `cashRound` in the cash form; `expectedCash` is **never** computed on the web (the API decides who may see it). The **authoritative** totals come from `POST /api/sales/preview`, called (debounced 300 ms) after every cart change and again when **Take payment** is pressed. The payment dialog shows only preview numbers.
- **Money display:** `MoneyText` with tabular figures. Negative amounts and money out use U+2212 ("−$20.00"), never colour alone. PKR shows whole rupees ("Rs 1,250").
- **Dates/times:** shop timezone and locale (Sprint 3). `businessDate` is shown as a date only.

### 0.3 Badges

| `InvoiceStatus` | `InvoiceStatusBadge` |
|---|---|
| `PAID` | success, `CheckCircleIcon`, "Paid" (total 0: neutral "No charge") |
| `PARTIALLY_PAID` | warning, `ClockIcon`, "Part paid" |
| `UNPAID` | warning, `ExclamationCircleIcon`, "Unpaid" |
| `PARTIALLY_REFUNDED` | info, `ArrowUturnLeftIcon`, "Part refunded" |
| `REFUNDED` | neutral, `ArrowUturnLeftIcon`, "Refunded" |
| `VOID` | error, `NoSymbolIcon`, "Void" |

| `TicketPaymentState` | `PaymentStateBadge` | Shown |
|---|---|---|
| `NONE` | none | — (the ticket list column shows "—") |
| `DEPOSIT` | info, `BanknotesIcon`, "Deposit $50.00" | list, header |
| `PAID` | success, `CheckCircleIcon`, "Paid" | list, header, Ready queue |
| `BALANCE_DUE` | warning, `ExclamationCircleIcon`, "To pay $40.00" | list, header, Ready queue |
| `REFUNDED` | neutral, `ArrowUturnLeftIcon`, "Refunded" | list, header |

| `warrantyStatus` | `WarrantyBadge` | `WarrantyText` |
|---|---|---|
| `ACTIVE` | success, `ShieldCheckIcon`, "Under warranty" | "Under warranty until 12 Mar 2027 · 41 days left" |
| `EXPIRED` | neutral, `ShieldExclamationIcon`, "Warranty ended" | "Warranty ended 3 Jan 2027" |
| `REFUNDED` | neutral, `ArrowUturnLeftIcon`, "Refunded" | "Refunded 4 Feb 2027 (CN-00007)" |
| `NONE` | none | "No warranty" |
Pre-Sprint-5 tickets add supporting "based on collection date" (E36).

Register session state (in `RegisterBar` and the dashboard tile): `StatusDot success` "Open since 09:02 · Sara"; `StatusDot warning` "Open since yesterday 09:02" (> 18 h); `StatusDot neutral` "Closed".

### 0.4 Keyboard map (additions to Sprint 4 §0.4)

| Key | Where | Does |
|---|---|---|
| `/` | POS, invoice list, session history | Focus the page search (Sprint 3 pattern) |
| `C` | POS, not typing | Add or change customer |
| `L` | POS, not typing | Custom line |
| `D` | POS, not typing | Order discount (`pos.discount`) |
| `mod+↵` | POS | **Take payment** |
| `↵` | payment dialog, cash amount field | Adds the cash tender; an **empty** field adds the exact remaining amount. When the tenders cover the sale, the next `↵` presses **Complete sale** |
| `←` `→` | payment dialog, "Pay with" control | Switch tender method (Cash / Card / each Other) |
| `N` | success screen | **New sale** (overrides the global New ticket only on that screen; New ticket stays available as a button) |
| `R` / `I` / `E` | success screen and invoice page, not typing | Print receipt (80 mm) / Print invoice (full page) / Email |
| `K` | ticket detail, not typing | **Check out** (ready tickets, `pos.sell`) |
| `D` | ticket detail, not typing | **Take deposit** (`pos.sell`, not closed, not invoiced) |
| scanner burst | POS (even with the search box focused) | product → +1 line; ticket number → add ticket; invoice/credit-note number → open it (§17) |
| `Esc` | dialogs | close (asks first if an amount was typed). **Disabled** while Complete sale / Refund / Void / Close is in flight |

Each key is registered with `useHotkeys`, goes through the scan detector at most 60 ms late (Sprint 3 §8), and has a visible control with `ShortcutHint`. Ticket keys already used: S, A, M, U, P, G, I, N, / (no clash with K, D).

**Keyboard-only cash sale (4 keys after the scan):** scan the item → `mod+↵` → `↵` (exact cash) → `↵` (Complete) → `N`. A card sale: scan → `mod+↵` → `→` (Card) → `↵` (amount defaults to the rest) → `↵`.

---

## 1. Screen inventory

| Screen | Route | Template (`astryx template …`) | Permission | 📷 |
|---|---|---|---|---|
| Sales frame (tabs) | `/sales` → New sale | `table-page` frame + `TabList` of links (Sprint 4 `InventoryFrame` pattern) + `RegisterBar` | `pos.sell` or `register.operate` | |
| Register picker | `Dialog` on first visit to `/sales/*` when > 1 active register | `DialogConfirmationDialog` shape with `RadioList` | `pos.sell` or `register.operate` | 📷 |
| Open register | `Dialog` | `DialogFormDialog` | `register.operate` | 📷 |
| Pay in / Pay out | `Dialog` | `DialogFormDialog` | `register.operate` | |
| Close register (blind / owner) | `Dialog` with steps | `form-wizard-dialog` | `register.operate` (expected shown live with `reports.view`) | 📷 blind count, result |
| Register page (X-report + history) | `/sales/register?registerId=&from=&to=` | `detail-page` header + `table-filter` history | `register.operate` (own view) / `reports.view` (full) | 📷 owner, FD |
| Session / Z-report page | `/sales/register/sessions/[id]` | `detail-page` | `reports.view`, or `register.operate` for a session the user closed | 📷 |
| POS: New sale (cart) | `/sales?ticket=` | `payment-form` (work column + pinned summary rail) | `pos.sell` | 📷 retail, ticket + retail, mismatch |
| Payment | `Dialog` over the cart | `checkout-wizard` summary column inside a `Dialog` | `pos.sell` (+ `pos.allow_unpaid`) | 📷 split, cash change, balance due |
| Sale complete | the payment dialog's done state | `EmptyState` success | `pos.sell` | 📷 |
| Ticket payment card + actions | `/tickets/[id]` | Sprint 3 card in `work-item-detail` | `tickets.view` (card), `pos.sell` (actions) | 📷 deposit, ready, paid |
| Take deposit | `Dialog` | `DialogFormDialog` + `TenderPanel` | `pos.sell` | 📷 |
| Collect with balance (guard / unpaid) | Sprint 3 `CollectDialog` | | `tickets.cancel` (+ `pos.allow_unpaid`) | 📷 |
| Cancel with deposit | Sprint 2/4 `CancelDialog` | | `tickets.cancel` | 📷 |
| Invoices list | `/sales/invoices?status=&from=&to=&method=&registerId=&userId=&customerId=&q=` | `table-filter` | `pos.sell` | 📷 list, balance-due filter |
| Invoice page | `/sales/invoices/[id]` | `detail-page` | `pos.sell` | 📷 paid, void, refunded |
| Void | `Dialog` | `DialogConfirmationDialog` + reason | `pos.refund`, or creator ≤ 10 min | 📷 |
| Take payment (balance) | `Dialog` | `DialogFormDialog` + `TenderPanel` | `pos.sell` | |
| Refund wizard | `Dialog` with steps | `form-wizard-dialog` | `pos.refund` | 📷 lines, money back |
| Credit note page | `/sales/credit-notes/[id]` | `detail-page` | `pos.sell` | |
| Customer → Invoices tab | `/customers/[id]?tab=invoices` | Sprint 2 customer `detail-page` tab | `pos.sell` | |
| Print previews | `/print/invoices/[id]`, `/print/credit-notes/[id]`, `/print/payments/[id]`, `/print/register-sessions/[id]` | Sprint 3 `PrintPreview` (`AppShellContentOnly` + `iframe`) | as the API's print-data | 📷 US/GB/PK × 80 mm/full page |
| Warranty card (ticket), device warranty (customer) | `/tickets/[id]`, `/customers/[id]?tab=devices` | cards in existing pages | `tickets.view` | 📷 |
| Create warranty ticket + Add warranty repair | `/tickets/new?warrantyOf=`; `Dialog` on the warranty ticket | Sprint 2 check-in; `DialogScrollingContent` | `tickets.create` / `tickets.edit` (+ `pos.discount`) | 📷 |
| Settings → Sales & registers | `/settings/sales` | `settings-sidebar` frame + `settings` form | `settings.view` (read) / `settings.manage` | 📷 |
| Dashboard tiles | `/` | Sprint 2 `Tile` (`ClickableCard`) | `pos.sell` / `reports.view` | 📷 |
| Global search Invoices group | palette | Sprint 2 `CommandSearch` | `pos.sell` | |

### 1.1 Navigation changes
- **Side nav:** the "POS" item (`/pos`, `ComingSoon`) becomes **"Sales"** (`/sales`, `ShoppingCartIcon`, still in the *Front desk* group after Customers). `NAV_ITEMS` entry: `{ href: '/sales', label: 'Sales', description: 'Check out repairs and retail items, take payments, invoices and the register.' }` with no `sprint` (it's live). Shown with `pos.sell` **or** `register.operate`; hidden for technicians (`hiddenMainNav` gains the rule). `/pos` redirects to `/sales` (`lib/redirects.ts`, permanent) so bookmarks keep working.
- **Sales tabs** (`TabList hasDivider`, each `Tab` a link): **New sale** (`/sales`, `pos.sell`) · **Invoices** (`/sales/invoices`, `pos.sell`; `TabListTabsWithBadge` count of invoices with a balance due, only when > 0) · **Register** (`/sales/register`, `register.operate` or `reports.view`; `StatusDot warning` when this computer's register is closed or open > 18 h). Tabs the user lacks are not rendered.
- **Settings:** `SETTINGS_NAV` gains `{ href: '/settings/sales', label: 'Sales & registers', permission: 'settings.view' }` after "Inventory" and before "Receipts & printing".
- **Ticket print menu:** the disabled "Invoice · Coming with checkout" item becomes live when the ticket has an invoice (§8.8).
- **Reports** stays `ComingSoon` (Sprint 6). Its description is unchanged.
- **TopNav:** no change. The register status lives on the Sales pages and the dashboard, not in the top bar (D3).

---

## 2. Settings → Sales & registers (`/settings/sales`, ST1–ST2)

**Purpose:** how the shop sells. **User:** O/M (`settings.manage`); everyone with `settings.view` reads it. **Entry:** Settings nav; links from the POS ("Payment methods are set in Settings → Sales & registers") and the register picker ("Add registers in Settings").

`settings-sidebar` frame, `settings` single column (640), `FormLayout` with `Section`s (h2 each). Read-only (`isReadOnly`) without `settings.manage`, with the Sprint 1 info `Banner` "Only owners and managers can change these settings." One footer **Save changes** for the form sections (enabled only when changed, `version` for `STALE_RECORD`); the Registers section saves per action.

| Section | Fields (Astryx) | Copy and rules |
|---|---|---|
| **Invoice numbers** | `HStack`: `TextInput` **Invoice prefix** (width 120, uppercased as you type) + `NumberInput` **Next invoice number** (min = current, `isIntegerOnly`) · same pair for **Credit note prefix** / **Next credit note number** | live description "Next invoice: INV-00042" / "Next credit note: CN-00007". Prefix error "Use up to 6 letters, numbers or dashes". Next number: description "You can raise it if you're moving from another system. It can't be lowered." `INVOICE_NUMBER_TOO_LOW` → "The next number can't be lower than 42". Changing the prefix: info status "Old invoices keep their prefix" |
| **Payment methods** | read-only rows "Cash" and "Card" (`Text` + `Badge` "Built in"); `List hasDividers` of Other methods: `Switch` (on/off) + `TextInput size sm` label (1–30) + `IconButton` "Remove {label}" (only for methods never used: contract ask `usedCount`; used ones can only be switched off) · ghost **Add method** (disabled at 8: "Up to 8 other methods") | intro `Text secondary` "Card payments are taken on your own terminal. RepairOS records them." `PAYMENT_METHOD_DUPLICATE` → "You already have a method called Zelle". Off description "Hidden at checkout. Past payments keep their label." |
| **Cash** | `Selector` **Cash rounding**: None / Nearest 0.05 (USD, GBP) or None / Nearest Rs 5 / Nearest Rs 10 (PKR) · `MoneyInput` **Default opening float** · `MoneyInput` **Variance that needs a note** | rounding description "Only when cash pays the whole rest of a sale. The invoice total doesn't change." Float description "Suggested when a register is opened and no amount was left in the drawer." Variance description "Closing a register over or short by more than this needs a note." |
| **Receipts** | `Switch` **Email the receipt by default** · `RadioList` **After checkout, print**: Nothing / Receipt (80 mm) / Invoice (A4 or Letter by country) · `TextArea` **Refund policy** (≤ 500, counter, optional) | email description "Ticked at checkout when the customer has an email address." Refund policy description "Printed at the bottom of receipts and invoices." with placeholder = market sample (UK: "This does not affect your statutory rights.") |
| **Warranty** | `NumberInput` **Default warranty for parts and accessories** (0–730, suffix "days") | description "Used when a product has no warranty of its own. 0 = no warranty printed. Services have their own warranty in the price list." `Link` "Price list" |
| **Registers** | `Table density compact` (Name, Status, Last session, menu) + ghost **Add register** | §2.1 |

### 2.1 Registers section
- Rows: **Name** (`Text medium`; "Archived" badge), **Status** (`StatusDot` "Open since 09:02 · Sara" / "Closed"), **Last session** ("Closed 23/12 18:04 · #41"), row `MoreMenu` "Actions for {name}": Rename…, Archive / Restore.
- **Add register** opens an inline add row (`TextInput` "Register name" 1–40 + Add). Disabled at 3 active: `disabledMessage` "Up to 3 registers per shop". `REGISTER_NAME_TAKEN` → "You already have a register called Back office". `REGISTER_LIMIT` → same copy as the disabled message.
- **Rename** → small `Dialog width 400`, `TextInput`, "Save".
- **Archive** → `AlertDialog` "Archive Back office?" / "It can't be opened any more. Its sessions and Z-reports are kept." A register with an open session: the item is disabled with `disabledMessage` "Close its session first" (`REGISTER_HAS_OPEN_SESSION` copy if it opened meanwhile: "Back office is open. Close it before archiving."). The last active register can't be archived ("A shop needs one register").
- Toasts: "Register added", "Register renamed", "Back office archived", "Back office restored". Settings save: "Sales settings saved".

States: loading skeleton; `LoadError`; `NoAccess` (no `settings.view`); `STALE_RECORD` banner with Reload. **1024:** unchanged (640 column); the number pairs wrap to one field per line below 560.

Accessibility: each section is a `Section` with an h2; the Other-method rows are a `List` with each Switch labelled "Show {label} at checkout" and each input labelled "Name of payment method {n}".

---

## 3. Sales frame, register bar and register picker

### 3.1 Frame (`/sales/*`, `components/sales/SalesFrame.tsx`)
| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between wrap` | `Heading` h1 "Sales" · `RegisterBar` (end) |
| Tabs | `TabList hasDivider` (links) | §1.1 |
| Content | the tab's page | |

A direct URL to a hidden tab shows `NoAccess`. Technicians opening `/sales` get `NoAccess` "Sales is for the front desk and managers." **1024:** the `RegisterBar` wraps under the h1.

### 3.2 `RegisterBar`
`HStack gap 3 vAlign center`, `role="group" aria-label="Register"`:
- **Register name**: with one active register, plain `Text medium` "Main register". With several, `Selector size sm` label "Register" (`isLabelHidden`) listing active registers, each with its status as option description ("Open · Sara" / "Closed"). Changing it writes local storage and asks first if the cart isn't empty: `AlertDialog` "Switch to Back office?" / "This cart stays with Main register." (each register has its own cart key).
- **Status**: `StatusDot` + text (§0.3). Open > 18 h: warning dot + "Open since yesterday 09:02" + `InfoTip` "Registers aren't closed automatically. Close it to print the Z-report." (E10).
- **Actions** (`register.operate`): closed → primary small **Open register**; open → `MoreMenu` "Register actions": **Pay in…**, **Pay out…**, divider, **Close register…**, `Link`-item **Register page**.
- Without `register.operate` (none today: every `pos.sell` role has it) the bar shows status only.

### 3.3 Register picker ("Which register is this computer?", E9)
`Dialog width 440 purpose required` (can't be dismissed without a choice) when the shop has > 1 active register and local storage has no valid choice (never set, or the stored register was archived: then the intro says "Main register was archived. Choose another one.").
- `RadioList` label "Register": each active register with description = status ("Open since 09:02 · Sara" / "Closed").
- `Text secondary` "This is saved in this browser. You can change it in the Sales header."
- Primary **Use this register**. With one active register, no dialog: it's chosen automatically.
- Settings link for `settings.manage`: `Link` "Add or rename registers" → `/settings/sales#registers`.

---

## 4. Register sessions (RG1–RG5)

### 4.1 Open register (`Dialog purpose form width 480`, "Open Main register")
| Region | Astryx | Content |
|---|---|---|
| Float | `MoneyInput` **Opening float** (autofocus, prefilled) | 0–100,000 major units. Description = where the default came from: "Left in the drawer at the last close: $150.00" / "Your default float: $100.00" / none when 0 |
| Counter | `DenominationCounter` (§4.5) in a `Collapsible` "Count by notes and coins" (closed by default) | filling it writes the total into the float field (the field becomes read-only with "From the count" and a "Type an amount instead" link) |
| Variance note | info `Banner isCompact` | when the entered amount differs from the last close's `leftInDrawer`: "The last close left $150.00 in the drawer. You counted $140.00." (no note needed, RG1.2) |
| Actions | | Cancel · primary **Open register** (`mod+↵`) |

- Success: toast "Main register is open · float $140.00"; the `RegisterBar` updates; focus returns to where the user was (the POS search, or the button that opened it via `RequireSession`, whose pending action then continues, §4.6).
- `409 REGISTER_SESSION_OPEN`: the dialog closes, the bar refetches, toast "Main register was opened by Sara at 09:02" (no second open needed).
- `REGISTER_ARCHIVED`: error `Banner` "This register was archived. Choose another one." + opens the picker.

### 4.2 Pay in / Pay out (`Dialog purpose form width 440`)
Title "Pay in to Main register" / "Pay out of Main register". Fields: `MoneyInput` **Amount** (> 0, autofocus) · `RadioList` **Reason** (Pay in: Change from bank, Float top-up, Other. Pay out: Bank deposit, Supplier paid in cash, Shop expense, Owner withdrawal, Other) from `CASH_MOVEMENT_REASON_LABELS` · `TextInput` **Note** (3–200; required for Other: "Add a short note"; otherwise optional, placeholder "e.g. receipt number").
- Pay-out warning (RG2.3), after the amount is entered, from the session DTO (contract ask: `drawerWarningThresholdMinor` or a boolean check): with `reports.view` warning status "The drawer should only hold $80.00"; without, "This is more than the drawer is expected to hold". Never blocks.
- Primary "Pay in $20.00" / "Pay out $50.00". Toast "Paid out $50.00 · Shop expense". No print.

### 4.3 Close register (`Dialog purpose form width 560`, `form-wizard-dialog` with `Stepper density compact`: **Count → Check → Done**)
`purpose required` while submitting. One Idempotency-Key for the final close (the check calls are not money writes but still send the dialog key in a header for tracing, contract note).

**Step 1 · Count**
| Region | Content |
|---|---|
| Intro | Front desk (no `reports.view`): `Text` "Count the cash in the drawer, then check it." + `InfoTip` label "Why can't I see the expected amount?" content "You'll see it after you enter your count. Counting first keeps the count honest." Owner/manager: `MetadataList horizontal` **Expected cash $412.50** (from `GET /api/register-sessions/:id`) with `InfoTip` "Opening float + cash sales − cash refunds + pay-ins − pay-outs" |
| Counted cash | `MoneyInput` **Counted cash** (0–1,000,000, autofocus) + `DenominationCounter` (`Collapsible` "Count by notes and coins") |
| Card terminal | `MoneyInput` **Card terminal total** (optional; story cut order #3) description "The batch total printed by your card terminal. Leave empty to skip." |
| Actions | Cancel · primary **Check count** → `POST …/close/check` |

**Step 2 · Check** (after the API answers)
| Region | Content |
|---|---|
| Result | `MetadataList` (labels start, width 160): **Expected** $412.50 · **Counted** $410.00 · **Over / short** `Text weight semibold` "−$2.50 short" / "+$1.00 over" / "Matches" (icon + text: `MinusCircleIcon` short, `PlusCircleIcon` over, `CheckCircleIcon` matches; colour from the Badge variants, never alone) · Card: **Card recorded** $820.00 · **Terminal** $830.00 · **Difference** "+$10.00" (only when entered) |
| Over threshold | warning `Banner isCompact` "That's more than $5.00 out. Add a note to close." + `TextArea` **Note** (3–300, required) "What happened?" · within the threshold the note is optional |
| Recount | ghost **Recount** → back to step 1 with the fields kept. Supporting text under it: "Every count is saved with the session." (E12) and, from the 2nd attempt, "Counted 2 times" |
| Leave in drawer | `MoneyInput` **Leave in the drawer for next time** (default = min(counted, default float)) + `Text` "Cash to remove: $310.00" (preview counted − left) |
| Actions | Back · primary **Close register** (`mod+↵`) |

- `CASH_VARIANCE_NOTE_REQUIRED` (race) → the note field gets the error "Add a note to close".
- `REGISTER_SESSION_CLOSED` (someone else closed it) → warning `Banner` "Sara closed Main register at 18:04." + **View Z-report** (if allowed).

**Step 3 · Done**
`EmptyState` success "Main register closed" / "Session #41 · −$2.50 short · $100.00 left in the drawer" · primary **Print Z-report** (`DocumentPrintMenu`-style split: default format from the shop's receipt setting; menu "80 mm receipt" / "Full page") · secondary **Open a new session** (opens §4.1 with the float prefilled from "left in drawer") · ghost **Done**. The Z-report is printable by the closer even without `reports.view` (RG3.6).

**Blind count proof (DoD):** the FD variant must not render the expected amount before step 2; e2e asserts the step-1 DOM has no money text other than what the user typed.

### 4.4 Register page (`/sales/register`, RG5)
**Two audiences.**

**Owner / manager (`reports.view`):**
| Region | Astryx | Content |
|---|---|---|
| Current sessions | one `Card padding 5` per active register (`Grid` 2 columns ≥ 1280, 1 column below) | header: register name + `StatusDot` + "Session #42 · opened by Sara at 09:02" + actions (Pay in / Pay out / Close, `register.operate`) · body: the **X-report** blocks (§4.7) collapsed into `Collapsible`s, with **Expected cash** shown open at the top as `Text type large` · footer ghost **Print X-report** (prints the same layout titled "X-report (not closed)") |
| History | `section` h2 "Sessions" + `table-filter` | filters: `Selector` **Register** (includes archived, "Back office (archived)"), `DateRangeFilter` (opened date) · `Table`: **Session** ("#41", link → §4.8), **Register**, **Opened** ("23/12 09:02 · Sara"), **Closed** ("23/12 18:04 · Tom"), **Expected**, **Counted**, **Over / short** (beyond threshold: warning `Badge` with icon "−$12.00 short"; within: plain text), **Note** (`Icon` `ChatBubbleLeftIcon` with `Tooltip` = close note, plus "+1 note" when manager notes exist) |
| Footer | `Pagination` cursor 25/50 | |

**Front desk (`register.operate` only):** the current session card for *this computer's register* shows status, opened by/at, **My activity** (`MetadataList`: "Payments I took: 12 · Cash $240.00 · Card $380.00", contract ask), and the actions. No expected cash, no history table. Below: `List` "Sessions I closed" (last 10) linking to their Z-reports. Empty: "You haven't closed a register yet."

States: loading (card + table skeletons); no sessions ever: `EmptyState` "No register sessions yet" / "Open the register to start taking payments." + **Open register**; error `LoadError`. **1024:** history columns Expected and Counted merge into "Counted $410.00 · expected $412.50" under Over/short; Note icon stays.

### 4.5 `DenominationCounter`
`Table density compact aria-label "Notes and coins"`: **Value** ("$20", "25¢", "Rs 1,000"), **Count** `NumberInput size sm min 0 max 9999 isIntegerOnly` labelled "Number of $20 notes", **Amount** (count × value, tabular). Footer row **Total** $410.00 (`aria-live polite`). Denominations per currency come from contracts (contract ask `CASH_DENOMINATIONS`): USD $100 $50 $20 $10 $5 $2 $1, 25¢ 10¢ 5¢ 1¢; GBP £50 £20 £10 £5, £2 £1 50p 20p 10p 5p 2p 1p; PKR Rs 5,000 1,000 500 100 50 20 10, coins Rs 10 5 2 1. Enter moves to the next row's Count (spreadsheet feel, as the Sprint 4 count sheet). The counts are sent as `denominations` and kept on the session.

### 4.6 `RequireSession` (no open session when money is taken, E8)
Every money action first checks the session of **this computer's register**:
- **Closed:** the action's dialog or panel shows warning `Banner` "Open the register to take payment" / "Main register is closed." + primary **Open register** (`register.operate`). Opening it (§4.1) returns to the same dialog with the user's input kept, and the action continues.
- **API `409 REGISTER_SESSION_REQUIRED`** (closed in another tab): same banner inside the open dialog.
- **API `409 REGISTER_SESSION_CLOSED`** mid-checkout: error `Banner` "Main register was just closed. Open it again to continue." + **Open register**. The cart and tenders are kept; the next Complete uses a **new** key (the request changed: new session id).

### 4.7 X-report / Z-report blocks (screen)
The same `ZReportView` renders the live X-report (§4.4) and the stored Z-report (§4.8). `VStack gap 5` of `Section`s, each an h3 + `MetadataList` or `Table density compact`:
1. **Session:** register, "Session #41", opened by/at, closed by/at, duration ("9 h 2 min").
2. **Sales:** Invoices issued (12 · $1,240.00) · Voids (1 · $25.00) · Refunds (2 · $60.00) · **Net sales** $1,155.00 · Discounts given $35.00 · Deposits taken $150.00 · Deposits returned $20.00 · **Tax** table: Rate, Net, Tax ("VAT 20 % · £950.00 · £190.00"; PK two rows "GST 18 %" and "Punjab sales tax 16 %").
3. **Tenders:** `Table`: Method, Taken, Refunded, **Net** (Cash, Card, each Other label). Card terminal: "Terminal $830.00 · recorded $820.00 · difference +$10.00".
4. **Cash drawer:** Opening float $140.00 (opening variance "−$10.00 vs last close") · Cash sales · Cash refunds · Cash rounding · Pay-ins / Pay-outs (each listed: "Pay out · Shop expense · $12.00 · Sara 14:20 · milk") · **Expected** · **Counted** · **Over / short** · Left in drawer · Removed.
5. **Owed:** "Invoices with a balance due: 1 · $40.00" (`Link` to the invoice list filtered to this session, contract ask `sessionId` filter).

### 4.8 Session page (`/sales/register/sessions/[id]`)
`detail-page`: `Breadcrumbs` Sales / Register / Session #41 · h1 "Main register · Session #41" + "Closed" badge · actions: **Print Z-report** (`DocumentPrintMenu`: 80 mm / full page) · body `ZReportView` · `section` h2 "Notes": the close note (`Text`, "Tom, 23/12 18:04") + manager notes (`List`), and for `reports.view` a `TextArea` "Add a note" (3–300) + "Add note" (append-only, E-edge "A closed session can't be edited": copy under the field "Notes can't be edited or removed."). Toast "Note added". Not found / other shop: `NotFoundView` "This session doesn't exist".

---

## 5. POS: New sale (`/sales`, CO1–CO4)

**Purpose:** sell retail items, services and ready tickets in one sale, fast. **Primary user:** front desk. **Entry points:** side nav, ticket **Check out** (`/sales?ticket={id}`), dashboard Ready queue "Check out", a scan of a ticket number on the POS.

### 5.1 Layout (`payment-form`: work column + pinned summary)
≥ 1180 (side nav expanded): content ≈ 1150 px → cart column + summary rail 400. 1024 (side nav collapsed by `NARROW_QUERY`): content ≈ 910 px → cart ≈ 520 + rail 360. Below 900: one column, summary after the cart with a sticky footer "Total $149.00 · Take payment".

**Cart column**
| Region | Astryx | Content |
|---|---|---|
| Add bar | `HStack gap 2 wrap` | **`ProductPicker`-style `Typeahead`** label "Scan or search products and services" (autofocus, `startIcon ViewfinderCircleIcon`, width fill; results grouped **Products** (stock in the description: "3 in stock · SKU P-00042 · $12.99", "Out of stock", "Not tracked") and **Services** ("Screen protector fitting · $10.00 · 30 days warranty"); scan behaviour §5.6) · secondary **Custom line** (`PlusIcon`, `L`) · `ShortcutHint` `/` |
| Notices | `Banner` stack | price-mode mismatch (§5.5), `TOTALS_CHANGED` (§6.6), `INSUFFICIENT_STOCK` |
| Ticket blocks | one `Card padding 4` per ticket (max 5) | header: `Link` "T-1042" + `StatusBadge` + device ("Apple iPhone 13 · IMEI …4821") + technician `Avatar`+name · `IconButton` "Remove T-1042 from this sale" · quote note when it differs (CO2.3): `Text supporting` "Approved quote Q2: $129.00 · Now: $149.00" · lines `Table density compact` **read-only** (Item, Qty, Price, Total; included parts indented with "Included") + supporting "Change these lines on the ticket." (`Link` "Open T-1042") · deposits `List density compact`: "Deposit 12 Mar, cash · −$50.00" |
| Retail lines | `Table density compact aria-label "Items in this sale"` | **Item** (description `Text medium maxLines 2`; supporting "SKU P-00042 · 3 in stock" / "Not in stock" warning `Badge` / "Custom" neutral `Badge` / "Service · 30 days warranty"; discount note "−$2.00 · Price match") · **Qty** `NumberInput size sm min 1 max 999 width 88` · **Price** (`MoneyText`; struck list price + override when overridden) · **Total** · row `MoreMenu` "Actions for {item}": Edit price or discount… (`pos.discount`), Remove |
| Other tickets | `Text supporting` + `Link`s | after a ticket is added: "Jane Smith has another ready ticket: T-1050 · Add" (contract ask §22.6). Max 5: "Up to 5 tickets per sale" |
| Footer | `HStack between` | `Text secondary` "4 items · 2 lines" · ghost **Clear** (`AlertDialog` "Clear this sale?" / "Removes 3 items and T-1042 from the cart. Nothing is saved yet.") |

**Summary rail** (`Card padding 5`, sticky top, `section aria-label "Sale summary"`)
| Region | Astryx | Content |
|---|---|---|
| Customer | `Section` | none: `Text` "Walk-in customer" + secondary **Add customer** (`C`). Set: name `Link` + phone + email (or "No email"); `IconButton` "Remove customer" (not for ticket sales: "The ticket's customer" supporting text, CO4.2). Owes badge "Owes $129.00" when they have a balance (§12) |
| Business details | `Collapsible` "Business details" (closed; opens automatically for `kind BUSINESS` customers) | `TextInput` **Buyer tax ID** (≤ 30) label by market: US "Buyer tax ID (EIN)", GB "Buyer VAT number", PK "Buyer NTN or CNIC" · `TextArea` **Invoice note** (≤ 300) "Printed on the invoice" |
| Discount | | `pos.discount`: ghost **Order discount** (`D`) or, when set, `Token` "Order discount 10 % · Goodwill" with remove. Without: nothing (CO3.1) |
| Totals | extended `TotalsBlock` (M1 rules) | Subtotal / Discount ("incl. order discount 10 %") / Tax per rate (exclusive) / **Total** / "Includes VAT 20 % £21.50" (inclusive) / **Deposits paid** "−$50.00" / **Amount to pay** `Text type large semibold`. While the preview is loading the numbers keep their last value with a `Spinner size sm` "Updating…" (no layout jump) |
| Stock warning | warning `Text supporting` | "Phone case: stock will be −1" (from preview `stockWarnings`) |
| Action | primary **Take payment** full width (`mod+↵`) | label with amount: "Take payment · $99.00". Total 0: "Complete · No charge". Disabled: empty cart ("Add an item or a ticket"), mismatch ("Sell these separately"), preview error ("Check the problems above") |

### 5.2 Adding things
- **Product:** one result click/Enter adds qty 1, or +1 on an existing **non-overridden** line of the same product (two lines when one has a price override, edge "same product twice"). Toast-free (the line flashes `isSelected` for 1 s and the live region says "Phone case added, 1"). Archived products can't be found (but stay in a cart already holding them).
- **Service:** added as a line at its price list price and warranty days.
- **Custom line** (`L`) → `CustomLineDialog` (Sprint 3, reused with `context="pos"`): Description (1–120), Price, Tax class (`SegmentedControl` Goods / Services / Exempt; **Exempt** disabled without `pos.discount`, `disabledMessage` "Only owners and managers can sell tax-exempt items"), Quantity, **Warranty days** (`NumberInput` optional, "No warranty" when empty, WA1.2). Price 0 by FD allowed (B4).
- **Ticket:** `?ticket=` on load, a scanned/typed ticket number, or "Add" from the other-tickets hint. Refusals as error toasts with contract copy: `TICKET_NOT_READY` "T-1042 isn't ready. Take a deposit instead." (+ action "Take deposit"), `TICKET_NO_LINES` "Add the work done first. Turn the estimate into a line if needed." (+ "Open T-1042"), `TICKET_ALREADY_INVOICED` "T-1042 is already invoiced (INV-00042)." (+ "Open INV-00042"), `TICKET_CUSTOMER_MISMATCH` "T-1050 belongs to another customer. Sell it separately." Adding a ticket to a cart with a different customer (or a walk-in with retail): the ticket's customer replaces it, with info toast "Customer set to Jane Smith (from T-1042)".
- **Max 100 lines:** the add bar disables with "Up to 100 lines per sale" (`SALE_LINE_LIMIT`).

### 5.3 Line edit (`CartLineDialog`, `Dialog width 480`, retail lines only)
Sprint 3 `EditLineDialog` fields minus ticket specifics: **Quantity**, **Price** (override; `pos.discount`), **Discount** (`SegmentedControl` Amount / % + `MoneyInput`/`NumberInput`; `pos.discount`), **Reason** (`Selector` from `PRICE_CHANGE_REASON_LABELS`, required when price or discount changed; `WARRANTY` not offered at the POS), **Note** (Other). Preview "Line total $22.00". Without `pos.discount` the dialog has only Quantity and the menu item reads "Change quantity…". Ticket lines have no edit (D5).

### 5.4 Order discount (`Dialog width 440`, "Order discount", CO3)
`SegmentedControl` **Amount** / **Percent** · `MoneyInput` or `NumberInput` (0.01–100 %, two decimals) · `Selector` **Reason** (Sprint 3 list) + Note (Other) · preview `Text` "−$14.90 off $149.00 · new total $134.10" · over 50 %: on Apply, `AlertDialog` "Give 60 % off?" / "That's $89.40 off this sale." → "Give discount". Over the cart amount: inline error "Can't be more than $149.00". Applied as a `Token` in the rail. It spreads over **ticket lines too** (they stay unchanged on the ticket; the invoice lines carry the share; §21 G6). Lines show their share only on the invoice, not in the cart (keeps the cart readable): the totals show "incl. order discount 10 %".

### 5.5 Price-mode mismatch (CO2.6, E5)
When a ticket priced in the other tax mode shares the cart with retail lines or another ticket, the preview returns `PRICE_MODE_MISMATCH`. Error `Banner` above the lines: title "Sell these separately" / "T-1042 was priced including VAT. Your shop now prices excluding VAT, so it can't share a sale with other items." + actions **Move retail items to a new sale** (keeps the ticket here; the retail lines are put in a second cart key and a toast offers "Open the other sale" after this one completes) and ghost **Remove T-1042**. The offending ticket block gets an error `Icon` + "Priced including VAT". **Take payment** is disabled. The check also runs client-side on add (ticket DTO `pricesIncludeTax`, contract ask) so the banner appears before the preview call.

### 5.6 Scanning on the POS
The page mounts `useScanCapture` (Sprint 4 D6): bursts are captured even when the search box or a Qty input has focus, and scan-anywhere navigation is suspended. Resolution (E38, §17): **ticket number** → add ticket · **invoice / credit-note number** → `AlertDialog` "Open INV-00042?" / "Your cart is kept." → navigates to the invoice (for a return) · **product barcode / SKU** → +1 line · nothing → toast "No product with barcode {code}" (+ "Create product" for `inventory.manage`, which opens the Sprint 4 Drawer and adds the product after save). A "Last scan" line next to the search shows "Phone case +1 · 10:42:07" (Sprint 4 §10.3). Scans are **ignored while a dialog is open** (payment, discount, line edit) so a stray scan can't add to a cart being paid.

### 5.7 States
| State | Shows |
|---|---|
| Empty cart | in the cart column `EmptyState isCompact` icon `ShoppingCartIcon` "Scan an item or search to start a sale" / "Add a ready ticket by scanning its label or typing its number." The rail shows totals 0 and a disabled Take payment |
| Register closed | `RequireSession` banner at the top of the rail; building the cart still works, Take payment opens the Open register dialog first |
| Loading a ticket from `?ticket=` | the ticket block as `Skeleton` |
| Preview error | error `Banner` with contract copy + "Try again"; Take payment disabled |
| Out of stock with `preventNegativeStock` | the line shows error `Badge` "Only 0 in stock"; Take payment disabled with "Remove or reduce Phone case" |
| No permission | `NoAccess` (no `pos.sell`) |
| Long data | 100 lines: the cart column scrolls, the rail stays sticky; item names `maxLines 2` |
| **1024** | the retail table drops the Price column (unit price shows as supporting "2 × $12.99"); ticket blocks show device on a second line; rail 360 |

### 5.8 Accessibility
- Landmarks: cart column `section` "Cart", rail `section` "Sale summary". The totals `section` "Totals" has `aria-live polite` on **Amount to pay** only (not every row).
- Focus: after any add, focus returns to the search box. After removing a line, focus goes to the next line's Qty, or the search if none.
- Each Qty input is labelled "Quantity of {item}". Row menus "Actions for {item}". The ticket block's remove button names the ticket.

---

## 6. Payment (`Dialog purpose form width 760`, "Take payment", PY1–PY4)

Opened by **Take payment** after a fresh preview. The dialog carries the preview's lines and totals; if the cart changes underneath (another tab), Complete gets `TOTALS_CHANGED` (§6.6).

### 6.1 Layout (two columns inside the dialog; one column below 720)
| Column | Astryx | Content |
|---|---|---|
| Start (tenders) | `VStack gap 4` | **Amount to pay** `Text type large` "$149.00" (+ "after $50.00 deposit") · `TenderPanel` (§6.2) · **Tenders** `List hasDividers aria-label "Payments added"`: "Cash · $100.00 · tendered $120.00" / "Card …4242 · $49.00 · ref 0391" each with `IconButton` "Remove cash $100.00" |
| End (summary) | `Card variant muted padding 4` | **Total** $149.00 · Deposits paid −$50.00 · **Paid now** $99.00 · **Remaining** $0.00 (`aria-live polite`) · `ChangeDue` when cash settles: "Change $20.00" in `Text type display-2` · cash rounding row "Cash rounding +$0.02" |
| Footer options | `VStack gap 3` full width | §6.4 |
| Actions | `HStack end` | Cancel · primary **Complete sale** (`↵` when covered, `mod+↵` always). Label "Complete sale · change $20.00" when change is due |

### 6.2 `TenderPanel`
- **Pay with:** `SegmentedControl` label "Pay with" (`←` `→`): **Cash** (default) · **Card** · each active Other method (by label). More than 4 Others: the 4th becomes "Other…" (`Selector` of the rest).
- **Cash:** `MoneyInput` **Cash received** (autofocus) + `ToggleButtonGroup size sm label "Quick amounts"`: **Exact** ($99.00), next whole note ($100), common notes larger than the rest (USD $20/$50/$100, GBP £10/£20/£50, PKR Rs 500/1,000/5,000; contract ask `QUICK_CASH_AMOUNTS`). Quick buttons add the tender immediately. Live preview "Change $1.00" (`computeChange`), or "Pays $40.00 of $99.00" for a part payment. `↵` adds; empty `↵` = Exact. `TENDER_INSUFFICIENT` copy for cash < its own amount can't occur in the UI (the amount *is* what's received), kept for the API.
- **Cash rounding** (PY2): when the shop rounds and the cash settles the rest, the panel shows "Due in cash $24.95 (rounded −$0.02)" and Exact uses the rounded amount. A part-payment cash tender shows no rounding.
- **Card:** info `Text` with `CreditCardIcon` "Charge the card on your terminal first, then record it here." · `MoneyInput` **Amount** (defaults to the rest; max = rest: "Can't be more than $99.00", `PAYMENT_EXCEEDS_BALANCE`) · `TextInput` **Last 4 digits** (optional, `inputMode numeric maxLength 4`, error "Enter exactly 4 digits") · `TextInput` **Reference or approval code** (optional, ≤ 40). A run of 12+ digits in Reference → inline error before submit "Don't enter the full card number" (`looksLikeCardNumber`, `CARD_NUMBER_NOT_ALLOWED`); the value is **cleared** from the field, not just flagged (E15). Primary small **Add card payment**.
- **Other:** `MoneyInput` **Amount** (max = rest) · `TextInput` **Reference** (optional, ≤ 40, placeholder "e.g. JazzCash transaction ID"; same card-number check) · **Add {label} payment**.
- Two tenders of the same method are fine (two cards). Remove returns the amount to Remaining.

### 6.3 Remaining, change and complete
- Remaining > 0 and no `pos.allow_unpaid`: **Complete sale** disabled with `disabledMessage` "$24.00 still to pay" (PY3.3).
- Remaining = 0: Complete enabled; focus moves to it after the last tender (so `↵` completes).
- **Deposits more than the total** (PY4.5): the summary shows "Return $20.00 to the customer" instead of Remaining, and the TenderPanel switches to **Give back** mode (title "Return the deposit difference", methods as above, amount fixed at $20.00; cash shows "Take $20.00 from the drawer"). It needs only `pos.sell` (E24). Complete stays disabled until the return is recorded.
- **Total 0** ("No charge"): the dialog skips TenderPanel and shows `Text` "Nothing to pay. Complete to issue a no-charge invoice." + options (§6.4).

### 6.4 Footer options
| Option | Astryx | Shown when | Copy |
|---|---|---|---|
| **Mark as collected** | `CheckboxList` label "Hand back" — one `CheckboxListItem` per cart ticket, ticked | the cart has tickets | "T-1042 · Apple iPhone 13 · collected now". Description from the ticket: accessories "Returned with: charger, case" (Sprint 2 accessories confirmation as the item description, ticking = confirming). Pickup signature REQUIRED (Sprint 3 / Sprint 4 BK5): under the item, `SignaturePad` area "Customer signature" — Complete disabled with "Get the customer's signature first" until signed; OPTIONAL: `Collapsible` "Add signature (optional)". Unticked: "Stays in Ready for pickup with the badge Paid" |
| **Email receipt** | `CheckboxInput` + `TextInput type email` | always | ticked by default when the customer has an email and the shop setting is on: "Email receipt to j•••@gmail.com" (masked). Walk-in or no email: unticked; ticking reveals `TextInput` "Email address" (description "Only used for this receipt. It isn't saved." E31). Opted-out customers are still ticked (PR3.5: the checkbox is a direct request) |
| **Leave balance due** | `CheckboxInput` + `Selector` Reason + `TextArea` Note | `pos.allow_unpaid` **and** Remaining > 0 | "Leave $24.00 to pay later" · reasons Business account / Pay on next visit / Payment link sent / Other (note required). No customer: error status "Add a customer to leave a balance" + `Link` "Add customer" (opens the picker inside the dialog; `CUSTOMER_REQUIRED`). Ticking enables Complete; its label becomes "Complete · $24.00 due" |

### 6.5 Busy and done
- **Completing:** primary `isLoading` "Completing…", every control disabled, `Esc` disabled, `purpose required`. After 3 s: `Text` "Still working. Don't take the payment again." Retries per §0.2.
- **Done:** the dialog body swaps to §7 (same dialog, focus to the heading).

### 6.6 Errors inside the dialog (contract copy)
| Code | Shows | Keeps |
|---|---|---|
| `TOTALS_CHANGED` | warning `Banner` "Prices changed. Check the new total." + the summary updates from the error's new lines; changed lines listed ("Phone case $12.99 → $14.99", "T-1042: a part was added") | tenders (Remaining recomputes; if tenders now exceed the total, a card/other tender over the rest is marked "More than the new total" and Complete stays disabled until fixed) |
| `INSUFFICIENT_STOCK` | error `Banner` "Only 0 Phone case in stock. Remove it to continue." + **Back to cart** | tenders |
| `REGISTER_SESSION_CLOSED` / `_REQUIRED` | §4.6 | cart, tenders |
| `BALANCE_DUE_NOT_ALLOWED` | error `Banner` "$24.00 still to pay. Take the rest or ask a manager." | |
| `CUSTOMER_REQUIRED` | under Leave balance due | |
| `CARD_NUMBER_NOT_ALLOWED` | on the tender's Reference (should be caught client-side) | |
| `TICKET_ALREADY_INVOICED` (someone else checked it out) | error `Banner` "T-1042 was just checked out by Sara (INV-00043)." + **Open INV-00043** · **Remove T-1042** | the rest of the cart |
| `SIGNATURE_REQUIRED` | the signature area error | |
| network / 5xx | §0.2 retry copy | everything |

### 6.7 Accessibility
Focus starts in **Cash received**. Tab order: Pay with → amount → quick amounts → (card fields) → Add → tenders list → options → Complete. The change amount is announced once when it appears ("Change 20 dollars"); Remaining announces politely. The signature pad has the Sprint 3 keyboard alternative ("Type the customer's name instead" is **not** offered for pickup: same rule as Sprint 3).

---

## 7. Sale complete (payment dialog done state)

| Region | Astryx | Content |
|---|---|---|
| Heading | `EmptyState` success icon | title "Sale complete" · description "INV-00042 · $149.00 · Card …4242 + Cash" |
| Change | `ChangeDue` (only when change > 0) | "Give change: $20.00" in `display-2`, first thing under the title |
| Return | (excess deposit) | "Give back $20.00 cash" / "Refund $20.00 on your terminal (…4242)" |
| Collected | `Text` | "T-1042 marked as collected" (one line per ticket) |
| Email | `Text supporting` | "Receipt emailed to j•••@gmail.com" (queued; delivery shows on the invoice page) |
| Print | `HStack gap 2` | secondary **Print receipt** (`R`, 80 mm) · secondary **Print invoice** (`I`, A4/Letter) · secondary **Email** (`E`, opens `EmailReceiptDialog` when no email was sent) · ghost `Link` "Open INV-00042" |
| Next | primary **New sale** (`N`, autofocus) | clears the cart and closes the dialog with focus in the POS search |

- **After-checkout print** (shop setting): the chosen document prints **inside this dialog** through a hidden `iframe` + `print()` (D8), so popup blockers can't stop it; the button for that format shows "Printing…" then "Print again".
- If the sale held retail lines from a mismatch split (§5.5), a `Banner info` "You have another sale waiting: 2 items" + **Open it**.
- `Esc` = New sale. Closing never reopens the paid cart.

---

## 8. Ticket touchpoints (`/tickets/[id]`, ticket list, Collect, Cancel)

### 8.1 Payment card (new, `CardSection "Payment"`, after the Quote panel)
Visible with `tickets.view`. Content from `TicketDetail.payment` (contract ask §22.3):
| State | Content | Actions (`pos.sell`) |
|---|---|---|
| Nothing yet | `MetadataList`: **Quote** $129.00 (or "Estimate $120.00" / "No quote yet") · **Deposits** "None" | **Take deposit** (`D`) — not for closed tickets |
| Deposit(s) | **Deposits** $50.00 + `List density compact` "12 Mar · Cash · $50.00 · Sara" (tender details hidden for T, who sees "Deposit $50.00") · **To pay at checkout** $79.00 | **Take deposit** · **Print deposit receipt** (`DocumentPrintMenu`, per deposit) · `MoreMenu`: Refund deposit… (`pos.refund`, §8.6) |
| Ready, not invoiced | as above + `Text` "Ready to check out" | primary **Check out** (`K`) |
| Invoiced | **Invoice** `Link` "INV-00042" + `InvoiceStatusBadge` · **Total** $129.00 · **Paid** $129.00 or **Balance due** $40.00 (warning) · refunds "Refunded $20.00 (CN-00007)" | balance → primary **Take payment** (§10.4) · **Print invoice** · ghost **Open invoice** |
| Technician | amounts only: "Paid" / "Balance due $40.00" / "Deposit $50.00"; no tenders, no actions, no links to invoices | — |

**Header:** `PaymentStateBadge` after the status badge. The header action row gains, before Print: primary **Check out** (ready, has lines, not invoiced, `pos.sell`) or **Take payment** (balance due); for open/waiting tickets with `pos.sell`, secondary **Take deposit**. `ShortcutHint` `K` / `D` join the ticket shortcut group. For a ready ticket **without lines**, Check out is shown disabled with `disabledMessage` "Add the work done first" (CO2.2).

**Check out** navigates to `/sales?ticket={id}` (the POS keeps any existing cart for this register and adds the ticket; if the cart holds another customer's items: `AlertDialog` "Start a new sale for T-1042?" / "The current cart (2 items) is kept for later." → "Start new sale" puts the old cart aside under a second key, D7).

### 8.2 Take deposit (`Dialog purpose form width 560`, "Take deposit · T-1042", PY4)
`RequireSession` first. Body: `MetadataList horizontal` Quote $129.00 · Already paid $50.00 · **Up to $79.00** · `TenderPanel` (cash with change, card, other; one tender only: "Take deposit" adds and completes in one step) · `CheckboxInput` **Email deposit receipt** (as §6.4) · primary **Take deposit $40.00**. `DEPOSIT_EXCEEDS_QUOTE` → inline on the amount: "The quote is $129.00 and $50.00 is already paid" (no quote: "Up to $10,000.00 without a quote"). Done state: success "Deposit taken · $40.00 cash" + `ChangeDue` + **Print deposit receipt** (80 mm / full page) + **Done**. The check-in success toast (Sprint 2) gains the action **Take deposit** (`pos.sell`), opening this dialog on the new ticket. Ticket list gets the Deposit badge; timeline "Sara took a deposit · $40.00 cash".

### 8.3 Lines lock (§5.4.1, E27)
Once invoiced, the Quote panel shows the Sprint 3 locked state with info `Banner isCompact` "This ticket is invoiced (INV-00042). Refund or void to change it." + `Link` "Open INV-00042". Add bar, quantity inputs and row menus are hidden; notes, photos and status still work. A reopened, invoiced ticket shows the same banner plus "New work goes on a warranty ticket or a new ticket."

### 8.4 Collect with a balance (§5.4.3)
The Collect action (status menu → Collected, or Ready queue) checks `TicketDetail.payment`:
- **Paid / total 0:** the Sprint 3 `CollectDialog` as today.
- **Balance due, no `pos.allow_unpaid`:** the status change is not offered as a plain move. `AlertDialog` "T-1042 has $129.00 to pay" / "Check out first. The customer can pay and you can mark it collected in one step." → primary **Check out** (`pos.sell`) · Cancel. (`409 BALANCE_DUE` gives the same dialog if the state changed.)
- **Balance due, with `pos.allow_unpaid`:** `CollectDialog` gains a warning section at the top: `Banner warning` "$129.00 hasn't been paid" + `RadioList` **"Check out now"** (default, navigates) / **"Let the customer pay later"** → reveals `Selector` **Reason** (Business account / Pay on next visit / Payment link sent / Other) + `TextArea` Note (Other: required) + `Text supporting` "An unpaid invoice is issued so the debt is on record." (E26; "…is kept on INV-00042" when already invoiced). Primary label becomes "Mark collected · $129.00 unpaid". Idempotency-Key per open.

### 8.5 Cancel with deposits (§6.3, RF3)
`CancelDialog` (Sprint 2/4) adds a **Deposits** section after the parts-from-stock section, only when net deposits > 0:
- `Heading` h3 "Deposits paid: $50.00" + `List density compact` "12 Mar · Cash $30.00 · Card …4242 $20.00".
- `Text` "The deposit is refunded to how it was paid." Each tender gets a line in a read-only `TenderPanel` summary ("Give back $30.00 cash", "Refund $20.00 on your terminal (…4242)"). With `pos.refund`: ghost **Change how it's refunded** opens the editable `TenderPanel` (warning "Original payment was by card" when switching card → cash).
- Info `Text supporting` (E28): "To keep the deposit as a fee, don't cancel: add a 'Diagnostic fee' line, check out and mark it collected." + `Link` "Add a fee line" (closes the dialog, focuses the Quote add bar with "Diagnostic fee" typed).
- `RequireSession` inline when the register is closed (`409 REGISTER_SESSION_REQUIRED`).
- Primary becomes "Cancel ticket and refund $50.00". Toast "T-1042 cancelled · $50.00 refunded". An active invoice: Cancel is disabled in the More menu with `disabledMessage` "Void or refund INV-00042 first" (`TICKET_INVOICED`).

### 8.6 Refund deposit (outside Cancel, `pos.refund`, RF3.4)
`Dialog width 560` "Refund deposit · T-1042": `Text` "The customer keeps the device here and wants the deposit back." · amount (default = net deposits, max the same) · `TenderPanel` give-back mode defaulting to original tenders · Reason `Selector` (RefundReason list) · primary "Refund $50.00". The ticket stays open; payment state returns to NONE.

### 8.7 Ticket list (§10.4)
`TicketTable` gains a **Payment** column (`pixel(132)`, `PaymentStateBadge`; "—" for NONE) after Status, and a `Selector` filter **Payment**: Any / Not invoiced / Deposit / Paid / Balance due / Refunded (`?payment=`). **1024:** the column replaces Assignee's avatar text with the avatar only (Sprint 2 rule: ≤ 7 visible columns). Technicians see the column (amount-only badges, §0 special rules).

### 8.8 Print menu and timeline
- **Print menu:** "Invoice" is live when the ticket has an invoice: submenu "Receipt (80 mm)" / "Invoice (A4)"; printing writes the ticket timeline `printed` event. With deposits: "Deposit receipt" item per deposit (latest first, "Deposit receipt · 12 Mar $50.00").
- **Timeline** (`timeline-text.ts`): `payment_recorded` renders "Sara took a deposit · $50.00 cash", "Paid $129.00 · INV-00042 (Card …4242)", "Paid $40.00 on INV-00042 · balance $0.00", "Refunded $20.00 · CN-00007", "Sale INV-00042 voided · collection undone", "Deposit $50.00 refunded"; `invoice_emailed` "Receipt INV-00042 emailed to j•••@gmail.com". For technicians the tender part is dropped ("Paid · INV-00042"). Icon `BanknotesIcon`.

### 8.9 Ready for pickup (dashboard queue, Sprint 2)
Rows gain the `PaymentStateBadge` and a row action **Check out** (balance or not invoiced, `pos.sell`) next to "Mark collected".

---

## 9. Invoices list (`/sales/invoices`, IN1)

`table-filter` under the Sales frame.
| Region | Astryx | Content |
|---|---|---|
| Summary | `Text secondary` | Balance due filter active: "3 invoices · $412.00 owed" (from the list response, contract ask `owedTotalMinor`) |
| Status chips | `SegmentedControl size sm` "Status" | **All** · **Balance due** · **Paid** · **Refunded** (both refund states) · **Void** (`?status=`) |
| Filter row | `HStack wrap gap 3` | `TextInput type search` "Search number, customer, phone or ticket" (`/`; scan = exact lookup) · `DateRangeFilter` (default **Today**) · `Selector` **Method** (Any, Cash, Card, each Other incl. switched-off ones) · `Selector` **Register** (incl. archived) · `Selector hasSearch` **Sold by** · result count |
| Table | `Table idKey id density balanced hasHover` | **Invoice** (`Link` "INV-00042"; supporting time "10:42") · **Date** (`Timestamp` "23/12") · **Customer** (bill-to name or "Walk-in"; erased link: name from the snapshot + nothing else) · **Tickets** ("T-1042", "+1") · **Total** (end) · **Paid** (end) · **Balance** (end, warning text when > 0; "—" at 0) · **Status** (`InvoiceStatusBadge`) · **Register** · **By** (first name) · menu: Print receipt, Print invoice, Email…, Take payment (balance), Refund… (`pos.refund`) |
| Footer | `Pagination variant count` (cursor) | |

States: loading 8 `RowsSkeleton`; no invoices ever `EmptyState` "No sales yet" / "Invoices show here when you complete a sale." + **New sale**; no results "No invoices match these filters" + Clear filters; scan-shaped query with no match "No invoice or credit note {q}"; error `LoadError`. **1024:** Register and By hide (on the invoice page); Paid merges into Balance as supporting text "Paid $109.00". A credit-note number in the search shows the credit note as the first row with a "Credit note" badge linking to §11.5.

Accessibility: table labelled "Invoices"; money columns right-aligned with tabular figures; status badges are text.

---

## 10. Invoice page (`/sales/invoices/[id]`)

### 10.1 Layout (`detail-page`; ≥ 1280 main + end rail 360; below, one column: summary → lines → payments → rail cards)
| Region | Astryx | Content |
|---|---|---|
| Breadcrumb | `Breadcrumbs` | Sales / Invoices / INV-00042 |
| Header | `HStack between wrap` | h1 "INV-00042" + `InvoiceStatusBadge`; supporting "23/12/2026 10:42 · Main register · Sara" · actions: primary **Take payment** (balance > 0) · secondary **Print** (`DocumentPrintMenu`: Receipt (80 mm) `R` / Invoice (A4) `I`) · secondary **Email** (`E`) · secondary **Refund** (`pos.refund`, not VOID, something refundable) · `MoreMenu`: **Void…** (§10.3), Copy invoice number |
| Void banner | error `Banner` | "Voided by Sara at 10:51 · Wrong items" + note. The page stays readable; actions shrink to Print |
| Bill to | `Card` "Bill to" | snapshot name, address (when stored), buyer tax ID ("VAT number GB123456789"), invoice note · customer link (`Link` "Open Jane Smith") only while `customerId` exists; erased: `Text secondary` "Customer erased. These details are kept for tax records." (R4) · Walk-in: "Walk-in customer" (+ emailed address masked when a receipt was sent) |
| Tickets | `List density compact` | "T-1042 · Apple iPhone 13 · Collected 23/12" (links) |
| Lines | `Table density compact aria-label "Invoice lines"` | **Item** (description; supporting SKU / "Custom" / "From T-1042"; warranty `WarrantyText` short "Warranty until 12/03/2027"; refunded qty "1 refunded (CN-00007)") · **Qty** · **Unit price** · **Discount** ("−$2.00", supporting reason; order share shown as "incl. $1.20 order discount") · **Tax** ("A · 20 %") · **Total** · **Cost** / **Margin** (`inventory.view_cost` only, field present) |
| Totals | `TotalsBlock` | M1 rows + Deposits applied + Paid + Credited + **Balance due** (bold when > 0) / "PAID" |
| Payments | `section` h2 "Payments" + `Table compact` | When, Method ("Card …4242", "Cash", "JazzCash"), Amount, Details ("tendered $120.00 · change $20.00", "rounding +$0.02", "ref 0391"), Register/session ("Main · #41"), By · deposit rows "Deposit applied (12 Mar, cash)" · refund rows negative "Refund CN-00007 · −$20.00" · each payment row menu: Print payment receipt (later payments only) |
| Rail: Refunds | `Card` "Refunds" | `List`: "CN-00007 · −$20.00 · Faulty · 24/12 · Tom" (links to §11.5). Empty: hidden |
| Rail: Stock | `Card` "Stock" (only when retail lines exist) | "Phone case −1 (sold)", "Phone case +1 (refund CN-00007)" from movements, linking to the product |
| Rail: Emails | `Card` "Receipts sent" | `List`: "j•••@gmail.com · 23/12 10:43 · Delivered" / "Bounced" (error badge) / "Sending" |

### 10.2 Bill-to and erased customers (R4)
Print, email and this page read **only** the snapshot fields. When the customer is later edited, the invoice doesn't change (no "updated" hint: the invoice is a record of what was issued). When the customer has been erased, the customer link disappears and the snapshot stays. The customer-picker on the POS is the only place the live customer is used.

### 10.3 Void (`Dialog width 520`, "Void INV-00042?", VR1)
Offered per `invoice.actions.void` (contract ask §22.4: `{ allowed, reason?, until? }`):
- Allowed for FD via the 10-minute window: the menu item description shows "Available for 6 more minutes" (from `until`, recomputed every 30 s; not `Timer`, which only counts elapsed time). After it runs out, the item disables with "Ask a manager to void or refund".
- Not allowed: item disabled with `disabledMessage` by reason — `session_closed` "The register session has closed. Refund instead." · `has_refunds` "This invoice has a refund. Refund the rest instead." · `too_late` "More than 10 minutes old. Ask a manager." · `not_creator` "Only Sara or a manager can void this."
- Body: `RadioList` **Reason** (Wrong items, Wrong price, Wrong customer, Card declined, Customer changed their mind, Other) + Note (Other: required). `Section` "What happens" `List`: "Give back $25.00 cash" / "Void the card payment on your terminal (…4242)" · "2 items go back in stock" · "T-1042 goes back to Ready for pickup and its lines unlock" · "The $50.00 deposit stays on T-1042" · `Text supporting` "The invoice keeps its number and prints VOID."
- Destructive primary **Void invoice**. Done toast "INV-00042 voided". The page reloads into the void state; the success banner repeats the give-back instructions until dismissed.
- `VOID_NOT_ALLOWED` (race) → error `Banner` with the reason copy above.

### 10.4 Take payment on a balance (`Dialog width 560`, "Take payment · INV-00042", PY5)
`RequireSession` → `MetadataList horizontal` Total · Paid · **Balance due $40.00** → `TenderPanel` (several tenders allowed; cash may exceed the balance with change; others can't: "Can't be more than $40.00") → **Email payment receipt** checkbox → primary "Take $40.00". `PAYMENT_EXCEEDS_BALANCE` (two staff at once) → warning `Banner` "Someone just took a payment. Balance due is now $0.00." and the form refreshes. Done: "Payment taken · balance $0.00" + `ChangeDue` + **Print payment receipt** (cut order #4: if cut, "Print invoice" instead).

### 10.5 States
Loading header + table skeletons; `NotFoundView` "This invoice doesn't exist" (cross-shop identical); read-only for FD beyond Print/Email/Take payment; **1024:** one column; lines table drops Tax (shown as supporting "VAT 20 %" under Item) and Cost/Margin collapse into one "Margin" column.

---

## 11. Refunds and credit notes (RF1–RF2)

### 11.1 Refund wizard (`Dialog purpose form width 840`, `form-wizard-dialog`, `Stepper`: **Items → Money back → Done**)
Opened from the invoice page (or a scanned receipt). Loads `GET /api/invoices/:id/refundable` (version for `STALE_RECORD`). Header supporting: "INV-00042 · sold 23/12/2026" and, when > 30 days, warning `Badge` "Sold 45 days ago" (RF1.8).

**Step 1 · Items**
| Region | Content |
|---|---|
| Mode | `SegmentedControl` label "What are you refunding?": **Items** (default) / **Part of a price** (E16 amount refund: exactly one line) |
| Items mode table | `Table density compact` with `useTableSelection`: **Item** (+ "From T-1042") · **Sold** · **Already refunded** · **Refund qty** `NumberInput size sm min 0 max remaining` (selecting a row sets it to the remaining; 0 unselects) · **Return to stock** `CheckboxInput` (tracked products only; default **on** for retail, **off** for ticket parts with description "Fitted in the device"; a 0-price included part can be refunded for restock only) · **Refund** (preview from `refundLineAmounts`, display only) |
| Part-of-a-price mode | `RadioList` of lines ("Screen replacement · $129.00 · $0.00 refunded so far") + `MoneyInput` **Amount to refund** (max = the line's remaining value) + `Text supporting` "Tax is credited at the original 20 % rate." No restock |
| Reason | `Selector` **Reason** (Faulty, Changed mind, Not as described, Repair not satisfactory, Price adjustment, Other) + Note (Other required) |
| Summary | `Text` "Refund $34.00 incl. $5.67 VAT · 2 items back in stock" |
| Actions | Cancel · primary **Next: money back** (disabled at 0: "Choose what to refund") |

**Step 2 · Money back**
| Region | Content |
|---|---|
| Balance first | when the invoice has a balance due (E20): `Text` "$20.00 reduces the balance due. $14.00 goes back to the customer." |
| Tenders | `TenderPanel` give-back mode, **prefilled with the original tenders, newest first** ("Card …4242 · $14.00"); each row editable/removable; **Add another method**. Switching a card amount to cash: warning status "Original payment was by card". Money out can't exceed what was paid in net (`REFUND_TENDER_MISMATCH` copy "You can give back up to $129.00"). Card rows remind "Refund the card on your terminal". Cash rows need the session (`RequireSession`) and show the drawer warning (RG2.3 wording rules) |
| Email | `CheckboxInput` **Email the credit note** (as §6.4) |
| Actions | Back · primary **Refund $34.00** (`mod+↵`) |

**Step 3 · Done** — `EmptyState` success "Refund issued · CN-00007" / "$14.00 back on card …4242 · $20.00 off the balance · 2 items back in stock" · **Print refund receipt** (80 mm) / **Print credit note** (full page) · **Email** · primary **Done**.

Errors: `REFUND_EXCEEDS` / `STALE_RECORD` ("Someone refunded part of this invoice. The quantities are updated.": the sheet reloads, keeping choices that still fit); `INVOICE_VOID`; `REGISTER_SESSION_*` per §4.6. **1024:** the dialog is 840; Already refunded merges into Sold ("Sold 2 · 1 refunded"). Keyboard: Space toggles rows; Tab moves through qty inputs; `mod+↵` advances.

### 11.2 Refunds on tickets (RF2)
The ticket payment card shows "Refunded $20.00 (CN-00007)"; the lines stay locked (§8.3); the Warranty card shows the line as REFUNDED (§15.1).

### 11.3 Credit note page (`/sales/credit-notes/[id]`, `detail-page`)
h1 "CN-00007" + supporting "Credit note for `INV-00042` of 23/12/2026" (link) · actions Print (`DocumentPrintMenu`: Refund receipt (80 mm) / Credit note (full page)), Email · `Card` Bill to (snapshot) · lines table (Item, Qty, Net, Tax rate, Tax, Total, Restocked) · totals (Net / Tax per rate / Total credited) · Money back `Table` (method, amount, reference) · Balance reduced · Reason + note · "Issued by Tom · 24/12/2026 11:05 · Main register #42". Deposit refunds (no number) have no page: they show on the ticket and in the Z-report.

---

## 12. Customer page: Invoices tab and owes badge (§5.3.3, §10.5)

- **Header:** warning `Badge` with `ExclamationCircleIcon` "Owes $129.00" next to the name when `balanceDueMinor > 0` (`pos.sell`), linking to the tab filtered to balance due.
- **Tab** `Tab value="invoices" label="Invoices"` after Devices (with `pos.sell`), badge = count of invoices. Content: `MetadataList horizontal` **Owed $129.00** · **Paid this year $1,240.00** (contract ask) · `Table compact`: Date, Document ("INV-00042" / "Deposit · T-1042" / "CN-00007"), Tickets, Total, Balance, Status · row actions Take payment / Print. Empty: "No invoices yet" / "Sales to this customer show here."
- Devices tab rows gain `WarrantyText` for covered work (§15.2).

---

## 13. Print layouts (`@repairos/print`, PR1–PR2)

### 13.1 Print routes
Sprint 3 `PrintPreview` pattern: toolbar (hidden in print) with the document name, `SegmentedControl` **80 mm / A4** (or Letter by country, B19), **Print again**, **Close**; an `iframe` with the rendered HTML; `print()` once on load. Routes: `/print/invoices/[id]?format=`, `/print/credit-notes/[id]?format=`, `/print/payments/[id]?format=` (deposit and payment receipts), `/print/register-sessions/[id]?format=&live=1` (X-/Z-report). Permissions follow the API's print-data. Reprints: the API sets `copy: true` after the first print (E30); the toolbar shows info `Badge` "Reprint: prints COPY".

### 13.2 Invoice / receipt contents (in order)
1. **Header:** logo (skipped when missing), shop name, address, phone, tax IDs (GB "VAT No. GB123 4567 89"; PK "NTN 1234567-8 · STRN 32-77-8761-234-56").
2. **Title** by market (E14, `invoiceTitle(country, taxIds, paper)`):

   | Shop | 80 mm | Full page |
   |---|---|---|
   | US | Receipt | Invoice |
   | GB with VAT number | VAT receipt | VAT invoice |
   | GB without | Receipt | Invoice |
   | PK with STRN | Sales tax invoice | Sales tax invoice |
   | PK without | Receipt | Invoice |

   Under the title: "COPY" (reprints) · "VOID" watermark across the page (voids).
3. **Number** large "INV-00042" + Code 128 of it · date and time · "Served by Sara" · "Main register".
4. **Bill to** (snapshot, R4): name or "Walk-in customer"; address (full page only); buyer tax ID with market label. Tickets: "T-1042 · Apple iPhone 13 · IMEI …4821".
5. **Lines** (§13.3 differences).
6. **Tax summary** keyed by code letter: "A VAT 20 % · net £107.50 · VAT £21.50"; "B Exempt"; US "T Taxed 8.875 %", "N Not taxed"; PK "A GST 18 %", "B Punjab sales tax 16 %".
7. **Totals** (M1): exclusive Subtotal / Discount / Tax per rate / **Total**; inclusive Subtotal / Discount / **Total** / "Includes VAT 20 % £21.50"; PK shows GST and services tax as separate rows. "incl. order discount 10 %" under Discount.
8. **Payments:** each tender ("Card …4242 £99.00 · ref 0391", "Cash £50.00", "Tendered £60.00 · Change £10.00"), "Cash rounding −£0.02", "Deposit 12/03 −£50.00", **Balance due £40.00** (bold) or **PAID**.
9. **Warranty** per line: "Warranty 90 days, until 12/03/2027" (none when 0).
10. Invoice note · refund policy text · receipt footer · QR to the ticket status page (`showQrCode` and the sale has a ticket).

### 13.3 Where the 80 mm receipt differs from A4/Letter

| Element | 80 mm thermal (single 72 mm column, measured length) | A4 / Letter |
|---|---|---|
| Title | short titles ("VAT receipt", "Receipt") | full titles ("VAT invoice", "Invoice") |
| Shop block | centred, logo max 40 mm wide | logo start, shop block end, two columns |
| Bill to | name + buyer tax ID only; **no address** | name, **address**, buyer tax ID in a "Bill to" box |
| Lines | two rows per line: description (wraps) / "2 × £12.99 ··· −£2.00 ··· £23.98 A" (amounts never wrap, right-aligned) | a table: Description, Qty, Unit price, Discount, (GB: **Net excl. VAT** per unit and **VAT rate**), Tax code, Line total |
| GB VAT columns | not printed (simplified VAT receipt) | **net per unit and VAT rate per line** (full VAT invoice) |
| Tax summary | compact rows "A 20 % £21.50" | table: code, rate, net, tax |
| Device | "T-1042 iPhone 13 …4821" one line | ticket, device, IMEI/serial last 4 in a block |
| Barcode | Code 128 of the invoice number, full column width | Code 128 at the top end, beside the number |
| QR code | after the footer, 30 mm | in the footer, beside the terms |
| Warranty | under each line, small text | a "Warranty" column or line note |
| Long carts | prints every line; totals never split from the last line | page breaks repeat the table header; totals stay with the last line (`break-inside: avoid`) |
| Signature | — | — (pickup signature stays on the intake/collection documents) |

### 13.4 Other documents
| Document | 80 mm | Full page | Contents |
|---|---|---|---|
| **Deposit receipt** | "Deposit receipt — not a tax invoice" | same | ticket number + device, amount, tender (method, last 4, reference), tendered/change, deposits to date, quote total, "The deposit is taken off the final bill." (R5: same title in US/GB/PK) |
| **Payment receipt** | "Payment receipt" | same | invoice number + barcode, amount, tender, change, balance left ("Balance due £0.00 · PAID") |
| **Refund receipt / credit note** | "Refund receipt" + "CN-00007" | "Credit note CN-00007" | "for invoice INV-00042 of 23/12/2026", bill-to snapshot, refunded lines with net / tax / total at the original rates, tax summary, money back per tender, balance reduced, reason |
| **Z-report / X-report** | "Z-report" / "X-report (not closed)" | same | §4.7 blocks; full page adds a sign-off line "Counted by ____ Checked by ____" |

All documents share the header (step 1), reprint "COPY", and the receipt footer. The print package owns the markup (`renderInvoice`, `renderDepositReceipt`, `renderPaymentReceipt`, `renderCreditNote`, `renderZReport`); this spec owns the content and order.

### 13.5 Emails (PR3)
`invoiceEmail`, `creditNoteEmail`, `depositReceiptEmail` reuse the full-page content in the existing email `layout()` (560 wide, escaped). Subjects: "{Shop}: receipt INV-00042", "{Shop}: credit note CN-00007", "{Shop}: deposit receipt for T-1042". No PDF, no tracking, no login link. `EmailReceiptDialog`: `TextInput type email` prefilled with the customer's email (or the snapshot `billToEmail`), "Send"; `EMAIL_REQUIRED` → "Enter an email address". Toast "Receipt sent to j•••@gmail.com".

---

## 14. Products and services: warranty fields (WA1)
- **Product form** (Sprint 4 Drawer): after Tax class, `NumberInput` **Warranty** (0–730, `hasClear`, suffix "days") with description "Leave empty to use your shop default (90 days)." (default from sales settings).
- **Price list** (services): unchanged field; the Parts view is gone (Sprint 4).
- **Quote panel part lines:** supporting "Warranty 90 days" when > 0. **Custom line dialog:** optional Warranty days (§5.2).

---

## 15. Warranty (WA2–WA3)

### 15.1 Ticket Warranty card (`CardSection "Warranty"`, after Payment)
Shown on Collected tickets with covered lines (and on warranty tickets for the original's lines). `List hasDividers`: each line "Screen replacement · INV-00042" + `WarrantyBadge` + `WarrantyText`. Pre-Sprint-5: supporting "based on collection date". Empty (all 0 days): hidden. Header action (`tickets.create`, collected): **Create warranty ticket**.

### 15.2 Device history (customer Devices tab)
Each device row lists covered work: "Screen replacement · T-1042 · warranty until 12/03/2027" with `WarrantyBadge`; expired lines collapse into "2 earlier repairs out of warranty" (`Collapsible`). Data `GET /api/devices/:id/warranty`.

### 15.3 Create warranty ticket (`/tickets/new?warrantyOf=`)
The Sprint 2 check-in prefilled from the original gains, above the issues, a `Card variant muted` "Covered by T-1042": `List` of the original's lines with status. All expired/none: warning `Banner isCompact` "Warranty ended 3 Jan 2027. You can still create it." (never blocks). The 60-second check-in path gains no fields.

### 15.4 Add warranty repair (on a warranty ticket, `Dialog width 560`)
Quote panel add bar gains secondary **Add warranty repair** (`ShieldCheckIcon`) on warranty tickets (`tickets.edit`). Dialog: `RadioList` of the original's lines: label "Screen replacement · $129.00", description `WarrantyText`. Choosing an **ACTIVE** line → primary "Add free repair". **EXPIRED / NONE / REFUNDED** lines: with `pos.discount`, enabled with warning description "Not covered: adding it free is your choice"; without, disabled with `disabledMessage` "Not covered. Ask a manager to add it free." (`WARRANTY_LINE_NOT_COVERED`). The new line shows price $0.00 with `Badge` success "Warranty" and supporting "Covers INV-00042 · Screen replacement"; parts on it say "From stock" as usual. Its own warranty is 0 by default (managers can set it in the line editor). The ticket's totals stay normal for other lines. A warranty ticket with total 0: the payment card says "No charge: you can mark it collected without checking out." and Check out stays available ("Issues a no-charge receipt").

### 15.5 Global search
Ticket and device results with an active warranty show a `ShieldCheckIcon` (label "Under warranty") at the end (story cut order #8).

---

## 16. Dashboard (§10.1)
New tiles in the Sprint 2 tile row (`Tile` = `ClickableCard`):
| Tile | Who | Value / hint | Link / action |
|---|---|---|---|
| **Register** | `pos.sell` | value "Open" / "Closed"; hint "Main register · since 09:02 · Sara" (warning dot after 18 h: "Open since yesterday 09:02"). Several registers: "2 of 3 open" | → `/sales/register`. Closed with `register.operate`: nested ghost button **Open register** (`ClickableCardWithNestedButton`) |
| **Balance due** | `pos.sell` | value "$412.00"; hint "3 invoices" | → `/sales/invoices?status=balance_due`. Hidden at 0 |
| **Sales today** | `reports.view` | value net sales "$1,155.00"; hint "14 sales · refunds $60.00" | → `/sales/invoices?from=today` |
| **Ready for pickup** (existing) | | hint gains "4 paid · 2 to pay" | unchanged |
Loading `Skeleton`; error = the Sprint 2 tile error with Retry. Accessible names: "Register: open since 9:02 by Sara", "Sales today: 1,155 dollars, 14 sales". At 1024 the tile row wraps to two rows (Sprint 2 `Grid` auto-fit).

---

## 17. Global search and scan (§10.2–10.3, E38)
- **CommandSearch** gains an **Invoices** group (`pos.sell`) after Tickets: items "INV-00042" with description "Jane Smith · $149.00 · Paid" (status as text) and credit notes "CN-00007 · credit note · −$20.00". An exact number match (any prefix, `parseDocumentNumberQuery`) is the first item of the palette ("Exact match"). Enter opens it. Footer "See all invoices matching “{q}”" → `/sales/invoices?q=`.
- **Scan anywhere** (`AppFrame` `useBarcodeScanner`): resolver order ticket → **invoice / credit note** → product → palette. Enabled also with `pos.sell`. Toast "Opened INV-00042 (scanned)". The invoice step is skipped without `pos.sell`.
- **POS** scan routing: §5.6. **Invoice list search**: a scan is an exact lookup that opens the match.

---

## 18. Other touchpoints
- **GDPR export** includes invoices (with snapshot), payments (method, amount, last 4), refunds, receipt emails. The erase dialog's "Kept" list (Sprint 2) gains "Invoices and credit notes with the billing name and address (kept for tax records)" (R4); its "Removed" list loses nothing.
- **Audit log** (Settings → Audit log): new group "Sales & payments" with the story's actions; entries link to the invoice / credit note / session.
- **Product page → Movements:** SALE / SALE_RETURN rows link "INV-00042" / "CN-00007" (Sprint 4 `MovementTable` reference column).

---

## 19. Copy reference (error codes → UI copy, for `lib/errors.ts`)
| Code | Copy |
|---|---|
| `IDEMPOTENCY_KEY_REQUIRED` | "Something went wrong sending this. Try again." (bug; logged) |
| `IDEMPOTENCY_KEY_REUSED` | "This payment was already sent with different details. Start the payment again." |
| `REGISTER_SESSION_REQUIRED` | "Open the register to take payment." |
| `REGISTER_SESSION_CLOSED` | "{Register} was just closed. Open it again to continue." |
| `REGISTER_SESSION_OPEN` | "{Register} was opened by {name} at {time}." |
| `REGISTER_ARCHIVED` | "This register was archived. Choose another one." |
| `REGISTER_LIMIT` / `REGISTER_NAME_TAKEN` / `REGISTER_HAS_OPEN_SESSION` | §2.1 |
| `CASH_VARIANCE_NOTE_REQUIRED` | "Add a note to close." |
| `INVOICE_NUMBER_TOO_LOW` | "The next number can't be lower than {n}." |
| `PAYMENT_METHOD_DUPLICATE` | "You already have a method called {label}." |
| `TICKET_NOT_READY` | "{T} isn't ready. Take a deposit instead." |
| `TICKET_NO_LINES` | "Add the work done first. Turn the estimate into a line if needed." |
| `TICKET_ALREADY_INVOICED` | "{T} is already invoiced ({INV})." |
| `TICKET_CUSTOMER_MISMATCH` | "{T} belongs to another customer. Sell it separately." |
| `PRICE_MODE_MISMATCH` | "This ticket was priced including VAT. Sell the other items separately." (inclusive/exclusive and tax name by shop) |
| `TOTALS_CHANGED` | "Prices changed. Check the new total." |
| `CUSTOMER_REQUIRED` | "Add a customer to leave a balance." |
| `SALE_LINE_LIMIT` | "Up to 100 lines per sale." |
| `PAYMENT_EXCEEDS_BALANCE` | "Can't be more than {balance}." |
| `TENDER_INSUFFICIENT` | "Cash received is less than the cash amount." |
| `CARD_NUMBER_NOT_ALLOWED` | "Don't enter the full card number." |
| `PAYMENT_METHOD_UNKNOWN` | "{label} was switched off. Choose another method." |
| `BALANCE_DUE_NOT_ALLOWED` | "{amount} still to pay. Take the rest or ask a manager." |
| `DEPOSIT_EXCEEDS_QUOTE` | "The quote is {quote} and {paid} is already paid." |
| `TICKET_CLOSED` | "{T} is closed. Reopen it to take a deposit." |
| `INVOICE_VOID` | "This invoice is void." |
| `INSUFFICIENT_STOCK` | "Only {n} {product} in stock." |
| `BALANCE_DUE` | "{T} has {amount} to pay. Check out first." |
| `TICKET_INVOICED` | "This ticket is invoiced ({INV}). Refund or void to change it." |
| `VOID_NOT_ALLOWED` | by reason, §10.3 |
| `REFUND_EXCEEDS` | "That's more than is left to refund." |
| `REFUND_TENDER_MISMATCH` | "You can give back up to {amount}." |
| `TICKET_HAS_DEPOSIT` | "Decide what happens to the {amount} deposit first." |
| `WARRANTY_LINE_NOT_COVERED` | "Not covered. Ask a manager to add it free." |
| `EMAIL_REQUIRED` | "Enter an email address." |

---

## 20. Decisions and recommendations (D1–D16)

| # | Finding | Decision / recommendation |
|---|---|---|
| **D1** | The story says "Sales → New sale" but the nav item is "POS" at `/pos`. | Rename to **Sales** at `/sales` with tabs New sale / Invoices / Register; `/pos` redirects. One home for all money screens, like Inventory in Sprint 4. |
| **D2** | Payment could be a page step, a drawer or a dialog. | A **dialog over the cart** (`checkout-wizard` summary inside it). The cart stays visible behind for context, `Esc` returns to it unchanged, and the done state lives in the same dialog so "New sale" is one key. |
| **D3** | Register status could go in the TopNav. | Only on Sales pages (`RegisterBar`) and the dashboard tile. The TopNav is already full at 1024 (shop, search, clock, New ticket, user menu). |
| **D4** | Keyboard speed at the till. | Focus in **Cash received** on open; empty `↵` = exact cash; `↵` after cover = Complete; `N` = New sale. A retail cash sale is scan + 4 keys. No single-letter tender keys (they'd type into the amount field). |
| **D5** | Ticket lines in the cart are snapshots of the ticket. | Read-only in the cart, with "Change these lines on the ticket". Retail lines are editable. |
| **D6** | The ticket's Collect and the POS "Mark as collected" both collect. | The POS checkbox list does the Sprint 2/3 collect checks (accessories, pickup signature) inside the payment dialog, so the customer signs before paying completes. |
| **D7** | Checking out a ticket while the register's cart has someone else's items. | Offer "Start new sale" and keep the old cart under a second key (one level only), instead of building parked carts (deferred). |
| **D8** | `window.open` after an async Complete is blocked by popup blockers, so "After checkout, print" would fail silently. | Print from a hidden `iframe` inside the success dialog (`print()` on load). Manual prints keep the Sprint 3 new-tab preview. |
| **D9** | Idempotency (E29) must survive retries and double clicks. | One key per dialog open, reused on every attempt, renewed only on success, reopen or a changed request (§0.2). Plus the "Don't take the money again" copy. |
| **D10** | Blind count must not leak expected cash. | FD step 1 has no expected amount in the DOM or in the response (the API's job; the UI never asks for it before check). e2e asserts it. |
| **D11** | "Refund amount for one line" (E16) vs a per-line amount field. | A mode switch at the top: **Items** (quantities, restock) or **Part of a price** (one line, an amount, no restock). Clearer than mixed rows. |
| **D12** | Cart amounts update on every keystroke. | Live engine preview while typing, authoritative preview debounced 300 ms; numbers don't blank while loading. |
| **D13** | Thermal receipts at the counter vs full VAT invoices for businesses. | Default per shop setting; the success screen offers both with `R` / `I`; the business-details collapsible opens automatically for business customers, nudging a full-page invoice. |
| **D14** | Voids within 10 minutes for FD need visible timing. | "Available for 6 more minutes" in the menu item description; after it ends, the copy points to a manager. |
| **D15** | The deposit receipt wording changed with R5. | One title everywhere: "Deposit receipt — not a tax invoice". |
| **D16** | Invoice customer after edit/erase (R4). | Every invoice view reads the snapshot; the live customer appears only as a link while it exists. |

---

## 21. Gaps (stories leave unclear or conflicting)

| # | Where | Gap | Proposed resolution |
|---|---|---|---|
| G1 | PR2.1, §11 table vs R5 | PR2.1 and §11 still give per-market deposit receipt titles; R5 sets one title. | Follow R5 ("Deposit receipt — not a tax invoice" everywhere); analyst updates the story text. |
| G2 | E32, §5.4 edge, PR1.2 step, PR1 edge "Customer erased before reprint" vs R4 | The story still says print reads the live customer and shows "Erased customer". R4 says print reads the snapshot. | Follow R4 (§10.2, §13.2); "Erased customer" only replaces the customer **link**. Story text to update. |
| G3 | CO1.1 vs nav | "Sales → New sale" vs the existing `/pos` route. | D1 (`/sales`, `/pos` redirect). |
| G4 | RG5.2 | "Their own activity" for FD is undefined. | Count and per-method totals of payments they took in the current session, no expected cash (contract ask 9). |
| G5 | RG2.3 | The pay-out/refund drawer warning needs expected cash, which FD must not see. | The API returns a boolean `exceedsExpectedCash` (or the threshold only for `reports.view`) on a check, or the session DTO carries `drawerWarningThresholdMinor` only for `reports.view` and a separate boolean for others. |
| G6 | CO3 / E4 vs CO2.1 | The order discount spreads over ticket lines, but ticket lines are "as stored on the ticket". Does the order share change anything on the ticket? | No: the share lives on the invoice line only; ticket items are unchanged. Tech lead to confirm. |
| G7 | §5.4.2 / PY1.5 | Collect at checkout needs each ticket's accessories summary and pickup-signature mode in the preview. | Contract ask 2. |
| G8 | PY4.2 | The no-quote deposit cap of 10,000 major units is tiny in PKR (Rs 10,000). | Per-currency cap (e.g. USD/GBP 10,000; PKR 1,000,000) or tie it to the ticket total limit. Tech lead. |
| G9 | E5 | Two tickets with different price modes in one cart, or a ticket in the other mode **alone**, isn't spelled out. | Any mix of modes is a mismatch; a ticket alone in its own mode is fine (invoice takes the ticket's mode). |
| G10 | VR1.1 | The UI needs to know if void is allowed, why not, and until when (10-minute window). | `invoice.actions.void { allowed, reason?, until? }` (contract ask 4). |
| G11 | RF1.5 / E22 | "Original tenders" for an invoice paid partly by applied deposits: are the deposit tenders proposed for the refund? | Yes: `refundable.originalTenders` includes deposit payments (marked "Deposit 12 Mar"), newest first. |
| G12 | PY4.1 "from the check-in success toast" | The check-in toast is short-lived; a dialog from a toast action may be missed. | Toast action "Take deposit" opens §8.2 on the new ticket page; the ticket header also has the button. |
| G13 | PR3.1 | A **customer without an email**: is a typed address saved to the customer? | No (same as walk-in, E31); a later improvement can offer "Save to customer". |
| G14 | §10.1 "Sales today" | Is net sales = invoices − refunds − voids for today's `businessDate`, with refunds made today on older invoices? | Net = invoices issued today (non-void) − refunds issued today; hint shows refunds separately. Same as Sprint 6. |
| G15 | ST2.3 | What happens when the remembered register is archived. | Ask again with "{name} was archived" (§3.3). |
| G16 | CO1.5 | `sessionStorage` is per tab: a cart doesn't follow to a second tab, and two tabs of one register can hold two carts. | Accept (documented); the register picker header shows the cart count per tab only. |
| G17 | RG3 / E12 | Does the check endpoint require the Idempotency-Key? It's not a money write but it appends a count attempt. | No key required; one attempt per call. The UI sends it only on the final close. |
| G18 | PY5 / cut order #4 | If payment receipts are cut, what does the take-payment done state print? | The invoice reprint (shows the payment and new balance). |
| G19 | §5.3.3 | The customer Invoices tab lists "invoices and deposits": one list or two? | One date-sorted list with a Document column (§12); contract ask 7. |
| G20 | CO2.4 | "Add another ready ticket of the same customer": the POS needs those tickets. | Contract ask 6 (or reuse `GET /api/tickets?customerId&category=READY&payment=NONE`). |
| G21 | WA3.2 | "Add warranty repair" on the warranty ticket needs the **original's** lines with status. | `TicketDetail.warrantyOf.coveredLines[]` (contract ask 8). |
| G22 | PR1.2 lines | Tax code letters aren't defined per market beyond examples. | `@repairos/print` assigns letters A, B, C… by rate order on the document; US uses T/N. Print package decides; UI shows the same letter on the invoice page. |
| G23 | PR1.2 "cashier first name" | Print and the invoice list need `createdByName`. | Contract ask 5. |
| G24 | §5.4.3 unpaid collect | Collect unpaid with pickup signature/accessories: same dialog? | Yes, `CollectDialog` with the unpaid section (§8.4). |
| G25 | §6.3 RF3.1 | Deposit refund to original tenders when the deposit was taken in a **closed** session by card: fine, but cash ones need cash in today's drawer. | Show the drawer warning (RG2.3 rules); not blocked. |
| G26 | PY1.2 quick notes | "Next whole note, common notes" per currency aren't defined. | Contract constant `QUICK_CASH_AMOUNTS` (§6.2), and `CASH_DENOMINATIONS` (§4.5). |
| G27 | ST1.1 payment methods | Can a used Other method be removed, or only switched off? | Only switched off once used (ids are stable, old payments keep labels); remove only never-used ones. Needs `usedCount`. |
| G28 | E19 / FD void | Does FD's own-void also need `register.operate` to give cash back? FD has it, so fine; but a manager voiding from another computer's session? | Void moves money in the **invoice's** session (must be open), not this computer's. UI shows "Give back from Main register". Tech lead to confirm. |
| G29 | RG4 | The X-report print isn't in the story (only Z). | Offer "Print X-report" for `reports.view` from the register page; same renderer with `live: true`. |

## 22. Contract asks (summary)
1. `GET /api/registers` items with `openSession { id, number, openedAt, openedByName }`, `lastClosedSession`; `ShopSalesSettings.otherPaymentMethods[].usedCount` (G27).
2. `POST /api/sales/preview` response: lines, totals (incl. `depositsAppliedMinor`, `amountToPayMinor`, `depositReturnMinor`), `stockWarnings[]`, per ticket `{ pricesIncludeTax, itemsVersion, accessoriesSummary, pickupSignatureMode, statusName, deviceLabel, technicianName }`, and problems (`PRICE_MODE_MISMATCH`, …) as data, not only errors (G7, G9).
3. `TicketDetail.payment { state, quoteTotalMinor?, deposits[] { at, method, label, last4?, amountMinor, byName } (tender fields stripped for users without pos.sell), depositNetMinor, invoice? { id, numberDisplay, status, totalMinor, paidMinor, balanceDueMinor }, refunds[] }` and `TicketDetail.pricesIncludeTax`.
4. `InvoiceDetail.actions { void { allowed, reason?, until? }, refund, takePayment }` (G10); `billTo` snapshot fields; `payments[]` with `createdByName`, session number; `emails[]` (masked, status); `stockEffects[]`.
5. `createdByName` (first name) on invoices, payments, refunds, sessions, cash movements (G23).
6. `GET /api/tickets?customerId=&category=READY&payment=NONE` or `GET /api/sales/ready-tickets?customerId=` (G20).
7. `GET /api/customers/:id/invoices` → mixed list `{ kind: INVOICE | DEPOSIT | CREDIT_NOTE, … }` + `owedMinor`, `paidThisYearMinor`; customer DTO `balanceDueMinor` for the header badge (G19).
8. `TicketDetail.warranty[]` and `TicketDetail.warrantyOf.coveredLines[] { invoiceLineId? | ticketItemId?, description, status, endsOn?, basedOnCollection }` (G21); `GET /api/devices/:id/warranty`.
9. `RegisterSessionDto` variants: full (with `expectedCashMinor`, X-report) for `reports.view`; operator view `{ status, openedBy, myActivity { count, byMethod[] } }` without expected cash; `exceedsExpectedCash` check for pay-outs/cash refunds (G4, G5).
10. `GET /api/invoices` response `owedTotalMinor` when filtered to balance due; `sessionId` filter for the Z-report "Owed" link; `numberQuery` accepting credit notes (returns `kind`).
11. Constants: `CASH_DENOMINATIONS[currency]`, `QUICK_CASH_AMOUNTS[currency]`, `CASH_MOVEMENT_REASON_LABELS`, `REFUND_REASON_LABELS`, `VOID_REASON_LABELS`, `UNPAID_REASON_LABELS`, `INVOICE_STATUS_LABELS`, `TICKET_PAYMENT_STATE_LABELS`, `PAYMENT_KIND_LABELS`, buyer tax ID label per country (G26).
12. `GET /api/invoices/:id/refundable` with `version`, per line `{ remainingQty, remainingAmountMinor, isTracked, isTicketPart, restockDefault }`, `originalTenders[]` incl. applied deposits newest first, `maxPayOutMinor`, `balanceDueMinor` (G11).
13. Print-data for invoices/credit notes/payments/sessions with `copy`, `title` (from `invoiceTitle`), tax code letters, `live` for X-reports (G22, G29); `GET /api/register-sessions/:id/print-data?live=1`.
14. Dashboard `sales` block `{ registers[] { name, status, openedAt, openedByName, isStale }, balanceDue { count, totalMinor }, salesToday? { netMinor, count, refundsMinor }, ready { paid, toPay } }`.
15. `GlobalSearchResponse.invoices[] { id, kind, numberDisplay, billToName, totalMinor, status, isExactMatch }`.
16. Deposit cap per currency (G8).

## 23. Build checklist (per screen → contracts)
| Screen | Read | Write | Helpers / constants |
|---|---|---|---|
| Settings → Sales & registers | sales settings, registers | settings patch, register create/patch/archive/restore | `formatDocumentNumber` |
| Register bar / picker / open / pay in-out / close | registers, session | open, cash movement, close/check, close, notes (Idempotency-Key) | `CASH_DENOMINATIONS`, `CASH_MOVEMENT_REASON_LABELS` |
| Register page / session | sessions, session, print-data | note | `zReportSummary` (display of stored data only) |
| POS cart | products/services search, lookup, ticket, preview | — | `computeTicketTotals`, `allocateOrderDiscount`, `discountFromPercent` (preview only) |
| Payment / success | preview | checkout (Idempotency-Key), invoice email | `computeChange`, `cashRound`, `looksLikeCardNumber`, `QUICK_CASH_AMOUNTS` |
| Ticket card / deposit / collect / cancel | ticket payment, warranty | deposits, collect (unpaid), cancel (deposit refund), deposit refund | `TICKET_PAYMENT_STATE_LABELS`, `UNPAID_REASON_LABELS` |
| Invoices / invoice / void / take payment | invoices, invoice | void, payments, email | `INVOICE_STATUS_LABELS`, `VOID_REASON_LABELS` |
| Refund / credit note | refundable, refund | refund (Idempotency-Key), email | `refundLineAmounts` (preview), `REFUND_REASON_LABELS` |
| Print | print-data | — | `invoiceTitle`, `renderInvoice`, `renderDepositReceipt`, `renderPaymentReceipt`, `renderCreditNote`, `renderZReport` |
| Warranty | ticket warranty, device warranty | warranty line | `warrantyStatus` (display of stored dates) |
| Dashboard / search / scan | dashboard sales block, search | — | `parseDocumentNumberQuery` |

Definition of Done reminders for the web: axe on every new route and dialog; Playwright at 1024×768 and 1440×900; `selectOption()` for every `Selector`; simulated wedge-scanner tests on the POS (product, ticket, invoice), scan-anywhere and the invoice search; the keyboard-only cash sale (scan + `mod+↵`, `↵`, `↵`, `N`) and card sale as e2e; a FD run asserting no expected cash before the close check and no cost text on invoices; a T run asserting no tender details or money actions on tickets; double-click and offline-retry tests on Complete sale producing one invoice.
