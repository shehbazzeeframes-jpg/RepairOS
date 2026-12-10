# Sprint 3: pricing, photos, printing and notifications screens

Builds on `sprint0-shell.md`, `sprint1.md` and `sprint2.md` (their shared rules still apply: Astryx only, tokens only, `can(me.permissions, …)` only, contract copy via `lib/errors.ts`, `STALE_RECORD` keeps input and offers Reload, `selectOption()` for every Astryx `Selector` in e2e). Source of truth for behaviour: `docs/stories/sprint3-pricing-photos-print-notify.md`; its **"Tech lead decisions (binding for Sprint 3)"** table wins, and B1–B36 are accepted.

**Contracts:** the Sprint 3 contracts are being written in parallel (`feat/sprint3-contracts`). This spec names the story's **suggested** shapes and paths (`TicketDetail.quote`, `computeLine`, `countSmsSegments`, `pickChannels`, …). When the contracts merge, the build parses every response with the real schema and takes every label from its `*_LABELS` constant; where a name differs, the contract wins and this file is updated in the build notes (§16). Shapes the UI **needs** that the story doesn't spell out are marked **(contract ask)** and listed in §15.

Astryx v0.7.17. Templates and components were picked with `pnpm exec astryx build|template|component|search|docs` (named per screen). The two riskiest screens were proven with clickable prototypes first (§3, §12).

- **Prototypes:** `/prototype/quote` and `/prototype/status` were **removed** in `feat/sprint3-web` (the production screens replace them; their mock photos moved to `e2e/tests/support/media/`).
- **Screenshots:** `docs/screens/sprint3/*-{1440x900,1024x768}.png` (ticket quote, edit line, send dialog, locked, photos retry, send update in quiet hours, print preview, price list + import check, printing settings, notifications channels/templates/usage, check-in quote + photos) and `status-*-{390x844,1024x768}.png` for the public page (`pnpm --filter @repairos/e2e screenshots`, `e2e/tests/screenshots-sprint3.ts`).
- **Tests:** mocked e2e `e2e/tests/sprint3-*.spec.ts` (fake API in `e2e/tests/support/sprint3.ts`, every fixture parsed by the contracts); unit `apps/web/src/lib/sprint3-lib.test.ts`.
- **Findings → recommendations:** §14 (R1–R18).

---

## 0. Shared for Sprint 3

### 0.1 Components built in this branch (apps/web, unit-tested)

| Component / hook | File | Use it for | Notes |
|---|---|---|---|
| `UploadDropzone` | `components/ui/UploadDropzone.tsx` + `lib/upload-queue.ts` | Check-in Photos strip, ticket Photos card, logo upload (single-file variant in §7.3) | **Take photo** (`<input type=file accept=image/* capture=environment multiple>` behind an Astryx `Button`; `FileInput` has no `capture`), Astryx `FileInput mode="dropzone"` (drag-drop + browse), **paste** anywhere outside a field. Validates type/size/20-per-ticket (`validatePhotoFiles`), downsizes to 2560 px JPEG in the browser (`preparePhoto`, HEIC passes through), runs two uploads at a time over an `UploadTransport` (presign → PUT with progress → commit; R3), shows one `List` row per unfinished file with `Thumbnail`, `ProgressBar`, Retry (retryable errors only) and Remove; finished files leave the list (R4). `beforeunload` guard while uploads run (PH1.3). `onBusyChange` lets check-in show "Photos still uploading" on Create. |
| `PhotoGrid` | `components/ui/PhotoGrid.tsx` | Ticket Photos card, check-in strip (compact), public page (`isPublic`) | `Grid {minWidth 132, repeat fill}` of `AspectRatio 1` thumbnails that are `useLightbox` triggers (role button, Enter/Space, arrows page, Esc closes, zoom); `SegmentedControl` All / Customer-visible with counts; per tile a visibility `Badge` (eye "Customer" / lock "Internal": icon + text), a warning person `Icon` labelled "Shows a person or personal data", `MoreMenu` "Actions for Photo n": Show to customer / Hide from customer, Shows a person…, Delete…; delete is an `AlertDialog` for own photos ≤ 10 min, a `Dialog` with a required reason `Selector` (PH3.2) for O/M. |
| `SignaturePad` | `components/ui/SignaturePad.tsx` + `lib/signature.ts` | Intake signature (customer view), pickup signature (Collect), in-person quote approval | `<canvas>` (no Astryx equivalent; tokens for border/radius, `touch-action: none`) with pointer events + `setPointerCapture` + coalesced events (finger, stylus, mouse); Clear; `handleRef.toPng()` → PNG ≤ 1200×400, black on white (print data, SG1.6); `isSignatureLongEnough` = ink bounding box ≥ 2% of the pad; `hasError` shows "Sign a little larger, across the box."; `role="img"` named "{label}: empty / signed". |
| `useBarcodeScanner` | `lib/use-barcode-scanner.ts` + `lib/barcode-burst.ts` | Mounted once in `AppFrame` | Scan anywhere (§8). Pure `BarcodeBurstDetector` + window capture listener. |
| `SmsSegmentIndicator` | `components/ui/SmsSegmentIndicator.tsx` | Send update, Send quote, template editor | Counts come **from props** (the contracts' `countSmsSegments()` on the rendered text). Segment count as a `Badge` (a count): neutral ≤ 2, warning 3–4, error > 4 (can't save); "142 characters · GSM-7" with a `Tooltip` explaining 160/153 or 70/67; optional "Uses 2 of 41 left this month"; lists the characters that forced Unicode. |

Still to build (composites from Astryx parts, in apps/web): `QuotePanel` (§3, from the prototype), `ServicePicker` (§3.3), `TotalsBlock` (§3.5), `MessageTimelineItem` (§11.2), `SendUpdateDialog` (§11.1), `PrintMenu` + `PrintPreview` (§7), `CustomerSignatureView` (§6.1), `ImportWizard` (§2.4), `UsageMeter` (§11.4), `OptOutState` (§11.5).

### 0.2 Data rules (additions to Sprint 2 §0.2)
- **Query keys** (`lib/queries.ts`, shop-scoped): `services(query)`, `service(id)`, `products(query)`, `ticketItems(ticketId)` (lines + totals + quote state), `quoteRevisions(ticketId)`, `attachments(ticketId)`, `ticketMessages(ticketId)`, `printSettings`, `terms`, `termsVersions`, `messagingSettings`, `messagingAccounts`, `templates`, `smsUsage(month)`, `messagesToSend`, `unmatchedMessages`, `messageLog(query)`.
- **Totals are never computed by the web for saving or display of saved data (LI3.1).** The quote panel renders `TicketDetail.quote.totals` and each line's `netMinor/taxMinor/totalMinor` from the API. While someone edits a price or discount in the Edit line dialog, the **preview** of that one line uses the contracts' `computeLine` (same code as the API; R1); the saved value comes back from the API.
- **Lines use `itemsVersion`** (B13), not the ticket `version`: every line write sends it; `STALE_RECORD` on lines → refetch `ticketItems`, toast "The quote changed. Reloaded." and reopen the dialog with the user's input if one was open.
- **Optimistic updates:** quantity changes and photo visibility toggles are optimistic (roll back with an error toast). Adding/removing lines and sending quotes wait for the server (totals must be the server's).
- **Live refresh:** the ticket detail refetches `ticketItems`, `ticketMessages` and the timeline on window focus and every 30 s while visible (QA2.5: an approval by link shows up).
- **Money input:** `parseMajorAmount(text, currency)` (Sprint 1); PKR rounds to whole rupees as you leave the field. Price fields are labelled with the shop's mode: "incl. VAT" / "excl. sales tax" / "excl. tax" (PL4.1).
- **Dates/times** in the shop's timezone and locale (US `MM/DD/YYYY`, UK/PK `DD/MM/YYYY`).
- **Permissions** (story §0): every action below names its key; hidden actions are never the only guard.

### 0.3 Keyboard map (additions to Sprint 2 §0.3)

| Key | Where | Does |
|---|---|---|
| `I` | ticket detail, not typing | Focus "Add a service or part" in the Quote panel (R12) |
| `P` | ticket detail, not typing | Open the Print menu (PR1.1) |
| `U` | ticket detail, not typing | Send update (§11.1) |
| `G` | ticket detail, not typing | Get signature (only when no intake signature and `tickets.edit`) |
| scanner burst + `Enter` | anywhere outside fields and dialogs | Open the scanned ticket (§8) |
| `mod+V` | ticket detail / check-in, focus not in a field | Paste a photo into the Photos area |
| `←` `→` `Esc` | lightbox | Previous / next / close (Astryx `Lightbox`) |

`S`, `A`, `M` (Sprint 2) are unchanged; none of the new keys collide. All single-letter keys reach their handlers through the scan detector at most 60 ms late (§8).

---

## 1. Screen inventory

| Screen | Route | Template (`astryx template …`) | Permission |
|---|---|---|---|
| Price list: Services / Parts | `/settings/price-list?tab=services|parts` | Sprint 1 `settings-sidebar` frame; content from `table-page` (search + scope toggle + table) with `ToolbarTableFilter` block | `pricelist.manage` (Services), `inventory.manage` (Parts); read-only list for `tickets.view` is not a settings page (they search from the ticket) |
| Service editor | side sheet on the price list | `Dialog` sized as a side sheet is not in Astryx: use `Layout` `LayoutPanel end` (resizable detail pane, as in `table-filter`) at ≥ 1180, full `Dialog purpose form width 640` below | `pricelist.manage` |
| CSV import wizard | dialog on the price list | `form-wizard-dialog` (Upload → Preview → Done) | `pricelist.manage` |
| Quote panel | card on `/tickets/[id]` | `detail-page` line items + totals block, inside the Sprint 2 `work-item-detail` frame | `tickets.view` (read), `tickets.edit` (lines), `pos.discount` (price/discount) |
| Check-in → Quote, Photos, Signature | sections on `/tickets/new` | Sprint 2 `form-wizard-inline` sections | `tickets.create` |
| Photos card | card on `/tickets/[id]` | `LightboxHookUsage` block + `FileInput` dropzone | `tickets.view` / `tickets.edit` |
| Customer signature view | full-screen `Dialog` | `AppShellContentOnly`-like: `Dialog width "100%"` with `Layout` header/content/footer | `tickets.create` / `tickets.edit` / `tickets.cancel` (pickup) |
| Print menu + print preview | header menu; `/print/tickets/[id]/[document]?format=` | `DropdownMenu`; preview = `AppShellContentOnly` + `iframe` | `tickets.view` |
| Receipts & printing | `/settings/printing` | Sprint 1 `settings` single-column form (640) | `settings.view` / `settings.manage` |
| Notifications settings | `/settings/notifications?tab=channels|templates|quiet-hours|usage|log|unmatched` | `settings-sidebar` frame + `TabList`; Templates tab from `editor` (list beside an editing pane with preview) | `notifications.manage` |
| Send update dialog | dialog on `/tickets/[id]` | `Dialog purpose form width 600` | `tickets.edit` |
| Dashboard cards | `/` | Sprint 2 `dashboard` + `ItemWithMetadata` rows | `tickets.view` |
| Public status page | `/s/[token]` | `detail-page` content stack (summary → line items → totals → activity) in a single 560 column; **no app shell** | none (token) |

Add to `SETTINGS_NAV` after "Tickets": "Price list" (`pricelist.manage` **or** `inventory.manage`; the page shows the tabs the user can manage), "Receipts & printing" (`settings.view`), "Notifications" (`notifications.manage`). The side-nav "Inventory" item keeps its `ComingSoon` (Sprint 4).

---

## 2. Settings → Price list (`/settings/price-list`)

**Purpose:** owners and managers keep one list of repair prices so everyone quotes the same; set it up by hand or from a spreadsheet. **Primary user:** O/M. **Entry points:** Settings nav; Quote panel empty state "Your price list is empty · Set it up" (O/M only); service picker footer "Not in the list? Add it to your price list" (O/M only).

### 2.1 Layout
`settings-sidebar` frame (Sprint 1). Content column takes the full width of the settings pane (a data view, not a form).
| Region | Astryx | Content |
|---|---|---|
| Header | `HStack between`: `Heading` h1 "Price list" + actions `HStack`: secondary "Import" (`DocumentArrowUpIcon`), secondary "Export" (`DownloadAnchor`, Sprint 1 pattern), primary "New service" / "New part" (per tab) | Intro `Text` secondary: "Prices are {incl. VAT / excl. sales tax / excl. tax}. Changing a price never changes quotes already given." |
| Tabs | `TabList hasDivider` (`?tab=` in the URL) | **Services** (count) · **Parts** (count) |
| Toolbar | `HStack wrap gap 3` (from `ToolbarTableFilter`) | `TextInput type search` "Search name, model or code" (autofocus, `/` focuses, debounce `LIST_SEARCH_DEBOUNCE_MS`); `Selector` Type (Any + `DEVICE_TYPE_LABELS`); `Selector hasSearch` Brand; `Switch` "Show archived"; result count `Text` "128 services" |
| Table | `Table idKey "id" density balanced`, `proportional` floors to fit 1024 | Services: **Name** (`Link`-like button opening the editor; `code` as supporting text; "Archived" neutral badge; warning `Icon` + "Tax rate archived – uses the default" when the override rate is archived), **Applies to** ("Apple iPhone 13" / "Any Apple phone" / "Any device"), **Price** (`MoneyText`, "Free" for 0), **Tax** (class label + rate "Services · 20%"), **Time** ("1 h 30 min"), **Warranty** ("90 days"), **Parts** (count), row `MoreMenu` "Actions for {name}": Edit, Duplicate, Archive / Restore. Parts: **Name**, **SKU**, **Price**, **Cost** (only `inventory.view_cost`), **Tax**, **Fits** (compatible device), menu. |
| Footer | `Pagination variant count` | 25/50/100, cursor |

### 2.2 States and copy
| State | Shows |
|---|---|
| Loading | 8 `Skeleton` rows; tab counts `Skeleton` |
| Empty (no services) | `EmptyState` icon tag, title "Add your first service or import a spreadsheet", description "Shops usually start with their top 10 repairs. The import template has examples.", actions primary "New service" + secondary "Import from CSV" |
| Empty (no parts) | "No parts yet" / "Parts you add here can be put on quotes. Stock tracking arrives with Inventory." + "New part" |
| No results | "No services match “{q}”" + ghost "Clear filters" |
| Error | `LoadError` (Sprint 1) "Couldn't load the price list." + Try again |
| No permission | `NoAccess` (Sprint 1). FD/T never see the nav item. |
| Long data | Name `maxLines 2`; Applies to `maxLines 2`; 5,000 rows paged |
| 1024 | Time and Warranty columns hide (they show in the editor); Tax shows the rate only |
| Shop flipped `pricesIncludeTax` (PL4.4) | warning `Banner` above the table: "Prices in your price list are not recalculated. {n} services were entered including tax." + `Link` "Tax settings" |

### 2.3 Service editor (`ServiceEditor`)
At ≥ 1180 a resizable `LayoutPanel end` (360–520) beside the table (the row stays selected, `isSelected`); below 1180 a `Dialog purpose form width 640`. `FormLayout`, validated with the contracts' service input schema (`version` on edit).
- **Name** `TextInput` (1–80) — "e.g. Screen replacement".
- **Applies to:** `Selector` Type ("Any type" + `DEVICE_TYPE_LABELS`) · `Selector hasSearch` Brand ("Any brand" + `DEVICE_BRANDS_BY_TYPE`) · `Typeahead` Model ("Any model"; suggestions from `ModelSuggestionsResponse`, one-box as Sprint 2 R1). Rule message under Model when Type/Brand are "Any": "Choose a type and brand to pick a model." (PL edge case).
- **Price** `InputGroup` (£/$/Rs prefix) with description "incl. VAT" etc.; "Enter 0 for a free service (shown as Free)".
- **Tax** `SegmentedControl` Services (default) / Goods / Exempt; `Collapsible` "Use a different rate" → `Selector` of active rates ("Default: VAT 20%").
- **Time** `Selector` (15 min … 3 days, or "Not set"); **Warranty** `NumberInput` days (0–730, default 90, description "0 = no warranty").
- **Code** `TextInput` optional (`[A-Za-z0-9-_.]`, 1–20) — "Used for CSV matching".
- **Linked issue** `Selector` optional (`ISSUE_LABELS`) — "Suggested when this issue is picked at check-in".
- **Parts** repeater (max 10): `Typeahead` part picker (name, SKU, price; cost as description only with `inventory.view_cost`), quantity `NumberInput` (1–99), `SegmentedControl size sm` "Included in price" / "Charged separately", remove `IconButton`. "Add part" disabled at 10 ("Up to 10 parts per service").
- **Internal notes** `TextArea` (500).
- Footer: "Save service" + Cancel; in edit, `MoreMenu` Archive/Restore. Errors: `SERVICE_DUPLICATE` → error `Banner` "This service already exists for iPhone 13" + `Link` "Open it"; `STALE_RECORD` → Sprint 2 rule. Toasts "Service added" / "Service saved" / "Service archived".
- Tab order: Name → Type → Brand → Model → Price → Tax → (rate) → Time → Warranty → Code → Issue → Parts rows → Add part → Notes → Save. `mod+↵` saves; `Esc` asks before discarding typed input (Sprint 1).

### 2.4 CSV import wizard (`ImportWizard`) — template `form-wizard-dialog`
`Dialog purpose form width 840` (full-height `BottomSheet height "tall"` below 900), `Stepper` across the top: **Upload → Check → Done** (`activeStep`; earlier steps clickable only from Check back to Upload).
1. **Upload:** `FileInput mode dropzone accept ".csv,text/csv" maxSize 2 MB` label "CSV file", description "UTF-8, comma or semicolon separated, up to 5,000 rows."; secondary `Link`/download "Download the template (with examples)" (`/api/services/import-template.csv`). On choose → `POST …/import/preview` (multipart); `ProgressBar isIndeterminate` "Checking {file name}…". File-level errors (`CSV_INVALID`) in an error `Banner`: "This file is missing the columns: name, price." / "This file is larger than 2 MB." / "More than 5,000 rows. Split it into smaller files."
2. **Check:** headline `HStack` of four counts as `Badge`s (counts): Create 112 (success) · Update 9 (info) · Unchanged 4 (neutral) · Errors 3 (error); `Banner info` "Unknown columns ignored: colour, notes" when reported; `SegmentedControl` "Show" All / Errors only (default Errors only when > 0); `Table density compact`: Row #, Outcome badge, Name, Applies to, Price, **Changes** ("price 129.00 → 139.00") or **Problems** (per-cell messages as a `List` inside the cell: "price 'abc' is not a number"). Footer: secondary "Choose another file", primary **"Import {n} valid rows"** (disabled at 0: "Nothing to import"), supporting "Rows with errors are skipped. You can download them after importing."
3. **Committing:** primary `isLoading` "Importing…"; the dialog can't be dismissed (`purpose required` while committing).
4. **Done:** success `EmptyState` "Price list updated" / "{c} created · {u} updated · {s} skipped"; secondary "Download {s} rows with errors" (error CSV) when s > 0; primary "Close".
- States: `IMPORT_PREVIEW_EXPIRED` → warning `Banner` "This check is more than 30 minutes old. Upload the file again." + back to Upload; `STALE_RECORD` (another import committed) → warning `Banner` "Someone changed the price list while you were checking. Upload the file again to see the changes." Re-import of an export → Check shows "Nothing to change: 0 created, 0 updated" and the import button disabled.
- Keyboard: dropzone is focusable (`Enter`/`Space` browse); `mod+↵` = primary action on each step; `Esc` closes (asks on Check: "Discard this import?").

### 2.5 Export
"Export" downloads `/api/services/export.csv` (UTF-8 BOM; CSV-injection escaping is the API's) via `DownloadAnchor`; file name `price-list-{shop}-{yyyy-mm-dd}.csv`; toast "Price list exported"; error toast with contract copy.

---

## 3. Ticket line items, totals and the quote (Quote panel) — **prototyped**

**Purpose:** price the repair from the price list and get the customer's approval. **Users:** FD and T add lines at list price and custom lines; O/M also override prices and discount. **Entry points:** ticket detail (card under Issues & intake), `I` shortcut, check-in Quote section (§4.1), dashboard "Quote declined" rows.

Prototype: `/prototype/quote` (screens `quote-*.png`). Template: `detail-page` (line-item list + totals block) inside the Sprint 2 `work-item-detail` main column.

### 3.1 Layout
`Card padding 5`, `VStack as="section" aria-labelledby="quote-heading" gap 4`:
| Region | Astryx | Content |
|---|---|---|
| Header row | `HStack between wrap` | `Heading` h2 "Quote" + **status strip** (§3.6) · actions: primary **Send quote** (or "Send updated quote" when out of date, secondary "Resend quote" when pending and unchanged), secondary **Record approval**, `MoreMenu` "More quote actions": Revisions (Q1–Qn), Copy approval link |
| Banners | `Banner` | out of date (warning), pricing locked (info, lock icon), quote declined (error, see §3.6), approved while in another status (info, QA2.4) |
| Estimate card | `Card variant muted` | only when `quote.source = estimate` (§3.7) |
| Add bar | `HStack wrap vAlign end` | `ServicePicker` (`Typeahead`, width 420) · secondary "Custom line" (`PlusIcon`) · `ShortcutHint` `I` "Add item" |
| Lines | `Table density compact aria-label "Quote items"` | §3.4 |
| Totals | `HStack hAlign end` > `VStack width 360 as="section" aria-label "Totals"` | §3.5 |

### 3.2 Data
| When | Call | Contract (story names) |
|---|---|---|
| Panel load / refetch | `GET /api/tickets/:id/items` | lines + `totals` + `itemsVersion` + quote state (`TicketDetail.quote = { source, lines, totals, revision?, approval? }`) |
| Picker | `GET /api/services?q&deviceId&limit=8` and `GET /api/products?q&deviceId&limit=8` (one box queries both, R2 in §14) | ranked results (PL2.2) |
| Suggestions | `GET /api/services?issueCodes=…&deviceId=` (bootstrap) | services linked to the ticket's issue chips |
| Add | `POST /api/tickets/:id/items { itemsVersion, serviceId \| productId \| custom }` | returns lines + totals; toast "Added {name}" ("… with 1 included part") |
| Change | `PATCH /api/tickets/:id/items/:itemId { itemsVersion, quantity?, description?, unitPriceMinor?, discount?, reason? }` | price/discount only with `pos.discount` |
| Remove | `DELETE …/items/:itemId?withIncluded=` | |
| Estimate → line | `POST …/items/from-estimate` | |
| Send / record / revisions | `POST …/quote/send`, `POST …/quote/decision`, `GET …/quote/revisions` | |

### 3.3 Service picker (one-box search, PL2)
`Typeahead<{id,label,auxiliaryData}>` label "Add a service or part" (visible label; the box is the panel's main input), placeholder `Search “{model} screen”, a part or SKU` (model from the ticket device, e.g. "S23 screen"), `startIcon search`, `hasEntriesOnFocus` (suggestions before typing), `minQueryLength 2`, `debounceMs 150`, `maxMenuItems 8`.
- **Suggestions (on focus, empty box):** services linked to the ticket's issues for this device; each `TypeaheadItem` description "Suggested for this device · £129.99 · 1 h · 90-day warranty".
- **Results:** services and parts in one list, ranked exact model → same brand → same type → any; within a group name match first. Description: "{applies to} · {price or Free} · {duration} · {warranty | 'Part'}". **Other models** only when the query names that model (e.g. "iphone 14"), description starts "Other model".
- **Empty:** "Not in your price list. Add a custom line instead." (+ for O/M a last item "Add “{q}” to your price list" opening the service editor in a dialog, then adding it).
- **Price list empty** (no services at all): the panel shows `EmptyState` "Your price list is empty" with "Set up your price list" (`pricelist.manage`) or "Add a custom line" (others).
- `↵` adds the highlighted item and keeps focus in the box (next item can be typed straight away); the toast confirms. Archived linked parts are skipped with a toast "Part 'X' is archived and was not added" (PL edge case).
- At 50 lines the box is disabled with placeholder "50 items per ticket" (`ITEM_LIMIT_REACHED`).

### 3.4 Lines table
Columns (floors fit 1024 with the side nav collapsed; measured in the prototype):
| Column | Width | Cell |
|---|---|---|
| Item | `proportional(220)` | description (`Text medium`; included/separate child parts prefixed "↳" in secondary colour, R2); badges: **Custom** (orange, B4), **Included** (neutral), **Price changed · was £129.99** (warning, when `unitPriceMinor ≠ listUnitPriceMinor`); supporting "90-day warranty" for services |
| Qty | `pixel(96)` | `NumberInput size sm min 1 max 999` labelled "Quantity of {description}" (hidden label); commits on blur/Enter (optimistic); read-only text when locked |
| Unit | `pixel(104)`, end | `MoneyText`; "Free" for 0; "—" for an included part |
| Discount | `pixel(104)`, end | "−£3.00" + supporting "−10%" when a percentage was used; "—" |
| Tax | `pixel(72)` | rate only: "20%", "Exempt" (R17); the full name ("Punjab sales tax on services") is in the totals block |
| Total | `pixel(112)`, end | line `totalMinor` (from the API) |
| Actions | `pixel(48)` | `MoreMenu` "Actions for {description}": **Edit…** ("Description, price, discount"), divider, **Remove** (destructive) |

**Edit line** (`Dialog purpose form width 520`, "Edit item"): Description `TextInput` (1–120); **with `pos.discount`:** Unit price `InputGroup` (description "List price £129.99 · incl. VAT"), Discount `SegmentedControl` (£ / %) + `TextInput`, **Reason** `Selector` (Price match, Goodwill, Repeat customer, Bundle, Mistake, Other) required when price or discount changed ("Choose a reason"), "Why?" `TextInput` (≤ 100) for Other; live preview line "New line total £116.99" (computed with contracts `computeLine`, R1). **Without `pos.discount`:** info `Banner` "Only owners and managers can change prices" / "List price £129.99. Ask a manager, or add a custom line." and no discount fields at all (R6); description stays editable. Errors: "Discount can't be more than the line amount" (`VALIDATION_FAILED`), `FORBIDDEN` → the banner copy. Save → "Save item".

**Remove a service with included parts** (`Dialog width 480`, "Remove {service}?"): `CheckboxInput` checked by default "Also remove the 2 parts added with it" with their names as description; destructive "Remove". Other lines remove immediately with an undo-less toast "Removed {name}" (the timeline records it).

**Custom line** (`Dialog width 480`, "Custom line"): intro "For work that isn't in your price list. It's marked “Custom” on the quote."; Description, Price (`InputGroup`, mode label), Tax `SegmentedControl` Service / Goods / Exempt; "Add line".

### 3.5 Totals block
Right-aligned 360 column, tabular figures, rows from `quote.totals`:
- **Exclusive (US, PK):** "Subtotal" · "Discounts −$3.00" (only if any) · one row per tax line, highest rate first ("GST 18%  Rs 3,411", "Punjab sales tax on services 16%  Rs 800") · `Divider` · **Total** (large, semibold).
- **Inclusive (UK):** "Subtotal (excl. tax)" · "Includes VAT 20%  £24.16" · **Total**.
- Exempt lines are in no tax row. Footer `Text supporting`: "Prices incl. VAT. Tax rounded per line."
- The same component renders on the receipt preview data and the public page (one source of numbers, LI3.1 DoD).

### 3.6 Quote status strip and states
`HStack`: state `Badge` (icon + text, never colour only) + supporting text:
| State | Badge | Text |
|---|---|---|
| Not sent | — | "Not sent" (secondary) |
| Pending | info clock "Pending" | "Q2 sent by WhatsApp 10:42 · £144.99" |
| Approved | success check "Approved" | "Q2 approved by link 11:05" / "(by phone)" / "(in person)" |
| Declined | error "Declined" | "Q2 declined 11:05" + error `Banner` "Quote declined" with the reason, actions "Send updated quote" / "Cancel ticket" (reason preset "Customer declined estimate") |
| Out of date | adds warning "Out of date" badge | warning `Banner` "Changed since Q2 was sent" / "£144.99 → £159.99. Work can carry on; send the updated quote or record the customer's OK." (no button in the banner; the header's primary button becomes "Send updated quote", R15) |
| Expired | neutral "Expired" | "Q1 expired 23/12/2026" |

Panel states:
| State | Shows |
|---|---|
| Loading | header + 3 `Skeleton` rows + totals skeleton |
| Empty | `EmptyState isCompact` "No items yet" / "Add a service from your price list, or a custom line." |
| Saving a line | the row's cells keep the old values with the Qty input `isLoading`; other rows stay usable |
| Stale (`STALE_RECORD`) | refetch, toast "The quote changed. Reloaded." |
| Locked (closed ticket, `TICKET_CLOSED`) | info `Banner` lock "Pricing is locked" / "This ticket is collected. Reopen it (within 7 days) to change the quote."; no add bar, no row menus, quantities as text (`quote-locked-*.png`) |
| Read-only (no `tickets.edit`) | as locked, without the banner |
| Error | `LoadError` inside the card |
| Long data | 50 lines: the table grows (the page scrolls); descriptions wrap (no truncation: it's what the customer approves) |
| 1024 | same columns (floors sum ≈ 700 of ≈ 900); header actions wrap under the title |

### 3.7 Estimate → quote (LI5, B9)
Ticket with `quote.source = estimate`: `Card variant muted`: "Estimate (approximate): $180.00" + supporting "Customers approve an itemised quote. Turn this estimate into a line, or add services from your price list." + secondary **"Turn estimate into a line"** (`tickets.edit`) → custom line "Repair estimate" (services tax), toast "Estimate turned into a line. Original estimate $180.00 kept in the history." The add bar stays available. Once lines exist the intake card shows "Original estimate $180.00" (read-only).

### 3.8 Send quote (`Dialog purpose form width 600`, "Send quote Q{n}")
- Summary row: "{n} items · Total £144.99" and "Valid until 23/12/2026 (14 days)".
- **Send by** `RadioList` from `pickChannels(customer, shop, country, 'QUOTE')`: allowed channels enabled with "{address} · customer's preferred channel"; excluded ones **disabled with their reason** ("Opted out of SMS", "No email", "SMS isn't available in Pakistan yet", "WhatsApp isn't set up for this shop"); always last **"Copy link only"** ("Share it yourself, by phone or in person"). WhatsApp in click-to-chat mode is labelled "WhatsApp (opens WhatsApp on this device)".
- **Message preview** `Card variant muted` (rendered "Quote ready" template via `POST /api/notification-templates/preview`); for SMS `SmsSegmentIndicator` with the allowance; quiet-hours notice as in §11.1.
- Supporting: "The ticket moves to Awaiting approval. Changing items later marks this quote out of date." (only when the setting moves it).
- Primary label follows the channel: "Send by SMS" / "Send by email" / "Open WhatsApp" / "Copy link". Nothing to approve (`QUOTE_EMPTY`, total 0): Send quote is disabled with tooltip "Nothing to approve: the total is 0".
- Estimate-only ticket: the dialog opens on a step "Customers approve an itemised quote" with primary "Turn estimate into a line and continue" (LI5.6).

### 3.9 Record approval (`Dialog width 480`, "Record the customer's answer")
`SegmentedControl` Decision "Approved £144.99" / "Declined"; `SegmentedControl size sm` "By phone" / "In person"; Note `TextArea` (3–200, required: "Add a short note", description "Who you spoke to and what they said"); **In person** shows `SignaturePad` "Customer signature (optional)" with "Customer signs to approve. Linked to repair terms version 3." (`quote-record-approval-signature-*.png`); "Record". If lines changed since the last revision, a revision is created first (copy: "This records approval of the current items, {total}.").

### 3.10 Revisions (`Dialog width 640`, "Quote revisions")
`List hasDividers`: Q3 · Pending · £159.99 · sent by SMS 9 Dec 10:42 (newest first); selecting one shows its frozen lines and totals (read-only `LinesTable` + `TotalsBlock`) and the decision (channel, via, name, time; IP only to O/M).

### 3.11 Keyboard
`I` focuses the picker → type → `↓`/`↵` adds (focus stays) → `Tab` to the Custom line button → `Tab` into the table: Qty inputs and row menus in row order → Send quote is reachable from the header (`Shift+Tab` back). In dialogs: `mod+↵` submits, `Esc` closes (asks if typed). Proven in `e2e/tests/prototype-sprint3.spec.ts` ("I" + type + pick).

### 3.12 Accessibility
Badges carry icon + text; the totals `section` is labelled "Totals"; the table is labelled "Quote items"; quantity inputs have names that include the item; price changes are announced by the toast live region; the out-of-date banner is not a live region (it appears after the user's own edit).

---

## 4. Check-in additions (`/tickets/new`)

The 60-second goal (TK1, DoD) is protected: **all three new sections are optional, collapsed to one line, and skippable without visiting them** (`mod+↵` still creates from anywhere). Order: … 4 Condition · 5 Accessories · **6 Quote** (replaces Estimate) · **7 Photos** · **8 Signature** · Due/priority/technician stays in section 6's grid.

### 4.1 Quote section (replaces "Estimate")
- Collapsed summary: "Quote · optional" / when filled "Screen replacement – iPhone 13 + 1 more · $205.98".
- Body: `ServicePicker` (suggestions from the issues picked in section 3, before typing; `hasEntriesOnFocus`), compact lines `List density compact` (description, qty `NumberInput size sm`, line total, remove `IconButton`), compact totals ("Total $224.26 incl. tax"), then `Link` "Or enter a rough estimate" revealing the Sprint 2 estimate `InputGroup` (hidden once a line exists; hidden link once a line exists).
- Check-in sends lines with the create request (contract ask: `CreateTicketInput.items[]`, §15) so the ticket and its lines commit together; price overrides are not offered at check-in (do it on the ticket).
- Keyboard: from Accessories `Tab` → picker (the suggestion list opens on focus; `↵` adds the first suggestion: **one key** for the common case) → `Tab` → Photos.

### 4.2 Photos section
Collapsed: "Photos · optional · Take photo" — the collapsed row itself has the **Take photo** button so a tablet user never has to expand the section. Body: `UploadDropzone` (description "Photos upload in the background and attach when you create the ticket.") + `PhotoGrid` compact (no filter). Photos taken before the ticket exists are uploaded to `tmp/` (R3) and committed with the ticket; "Create ticket" never waits for uploads: if some are still running the footer says "2 photos still uploading – they'll attach when done" and the success toast repeats it; a failed one shows on the ticket's Photos card with Retry (the file is still in the page's memory only while the tab stays open: copy "Keep this tab open until photos finish").
- **Tablet/phone (≤ 1024 and touch):** Take photo opens the rear camera; several in a row (each capture returns to the page; the button stays focused for the next). The dropzone is hidden on touch-only devices (`(pointer: coarse)`), leaving Take photo + "Choose from library" (same input without `capture`). Phone-width layout: thumbnails `Grid {minWidth 96}`, upload rows full width.
- **Desktop:** drag-drop anywhere on the section, browse, or paste (`mod+V` with focus outside fields).

### 4.3 Signature section
Hidden when `intakeSignature = OFF`. Collapsed: "Signature · optional" or "Signature · required" (REQUIRED: the footer's missing-items list includes "get the customer's signature"). Body: primary **"Hand to customer"** → customer view (§6.1); after signing: thumbnail of the signature, "Signed by Ali Khan · Terms v3 · 10:42", ghost "Sign again", ghost "Remove". OPTIONAL shows ghost "Skip signature" (collapses the section).

### 4.4 Updates line (NT3)
Under the footer summary: `Text supporting` "Updates will go by WhatsApp to 0300 1234567 · Don't send updates" (`Link` mutes the ticket: "Updates muted for this ticket · Undo"). Copy from `pickChannels` for STATUS.

### 4.5 After create (PR5.2)
Success toast "Ticket T-1042 created" with actions **Print receipt** and **Print label** (and the Sprint 2 "Check in another device"); `afterCheckIn = RECEIPT|LABEL` opens that preview automatically (default Nothing, B35).

---

## 5. Photos (ticket detail)

### 5.1 Photos card
`Card padding 5`, `section` "Photos" with count in the heading ("Photos (4)"), under the Quote card. `PhotoGrid` (filter, lightbox, per-photo menu) then `UploadDropzone` (`tickets.edit`; also on closed tickets, PH2.2). Screens: `photos-upload-retry-*.png`.
| State | Shows |
|---|---|
| Empty | `EmptyState isCompact` photo icon "No photos yet" / "Photos are internal until you choose “Show to customer”." + the dropzone |
| Uploading | upload rows with `Thumbnail isLoading` + `ProgressBar` with value label; summary "Uploading 2 of 5 · 1 added" (`aria-live polite`) |
| Processing | row text "Processing…" (server re-encode) |
| Failed (retryable: network, `STORAGE_UNAVAILABLE`, `RATE_LIMITED`) | error icon + "Upload interrupted. Check the Wi-Fi and try again." + **Retry** + Remove |
| Failed (final: `UNSUPPORTED_FILE_TYPE`, `IMAGE_UNREADABLE`, `FILE_TOO_LARGE`) | message ("This photo can't be read. Take it again.") + Remove only |
| Rejected before upload | warning `Banner` "2 files weren't added" with "{name}: Only photos (JPEG, PNG, WebP or HEIC) · {name}: Larger than 15 MB"; a wrong type dropped on the dropzone shows Astryx's own field status instead (R5) |
| Limit reached | Take photo and the dropzone disabled with "20 photos per ticket"; count text "0 of 20 left" |
| Deleted | tile gone; timeline "Photo deleted by Sam (Shows personal data)" |
| No `tickets.edit` | grid + lightbox only (no menus, no dropzone) |
| 1024 | grid 5–6 across; 390: 2–3 across, upload rows full width |

### 5.2 Per-photo actions
"Show to customer" / "Hide from customer" (optimistic, timeline `attachment_visibility_changed`, toast "Shown on the status page" / "Hidden from the customer"); "Shows a person or personal data" toggle (description "Deleted if the customer asks to be erased", B17); "Edit caption…" (`Dialog` with `TextInput` ≤ 120); "Delete photo…" (own ≤ 10 min: `AlertDialog` "Delete this photo?" / "It's removed for everyone. You can delete your own photos for 10 minutes after adding them."; O/M later: `Dialog` with required Reason `Selector` — Wrong ticket, Shows personal data, Customer request, Other — copy "It's removed for everyone and can't be brought back. The timeline keeps a record that it was deleted, by whom and why."). `ATTACHMENT_DELETE_WINDOW_PASSED` → "You can delete your own photos for 10 minutes. Ask a manager."

### 5.3 Lightbox
Astryx `Lightbox` via `useLightbox({ media, hasZoom: true })`: caption "{caption} · {uploader}, {time}", badges not repeated; `←`/`→`/swipe, pinch/double-tap zoom, `Esc`/tap outside closes and focus returns to the tile. Signed URLs (5 min) are refetched when the lightbox opens after expiry (query `staleTime 4 min`).

### 5.4 Timeline
`attachment_added` "Sam added 4 photos" with up to 4 `Thumbnail`s (click opens the lightbox at that photo) and "+2"; `attachment_deleted`; `attachment_visibility_changed` "Sam showed a photo to the customer".

---

## 6. Signature

### 6.1 Customer view (`CustomerSignatureView`)
Opened by "Hand to customer" (check-in), "Get signature" (ticket `MoreMenu`, `G`), or Collect (pickup). A full-screen `Dialog purpose required` (can't be dismissed by tapping outside; there is a visible "Back to staff" ghost button) with `Layout`:
- **Header:** shop name (+ logo), "Please check and sign".
- **Content** (scrolls): device "Apple iPhone 13 · Ticket T-1042", issues, quote total or "Estimate (approximate) $180" or "Quote to follow"; **terms** in a `Card variant muted` with its own scroll ("Repair terms · version 3"); signer name `TextInput` (prefilled with the customer's display name, editable).
- **Footer (pinned):** `SignaturePad` label "Signature", height 200 (tablet) / 160 (phone), description "By signing you accept the repair terms (version 3)."; actions "Clear" (in the pad) and primary **Done**. Done with too little ink → `hasError` "Sign a little larger, across the box." (SG1.6, 2% rule).
- Large type (`Text type large`) and 44 px+ touch targets; works in portrait and landscape. The terms version shown is the one sent as `termsVersionId` (edge case: terms changed while open).
- After Done: "Thank you. Please hand the device back to staff." with "Continue" (staff), returning to check-in with the signature summary.

### 6.2 Signatures card (ticket detail)
Under Photos: `List` of signatures (INTAKE / PICKUP / QUOTE): image (`Thumbnail` → lightbox), "Signed by Ali Khan · 9 Dec 10:42 · Terms v3", context label. Empty with `tickets.edit`: "No intake signature · Get signature". Signatures have no delete action (PH3.4).

### 6.3 Pickup (Collect dialog)
`pickupSignature` OPTIONAL/REQUIRED adds a section "Customer signature on pickup" to the Sprint 2 Collect `AlertDialog` (becomes a `Dialog` then): inline `SignaturePad` + Done; REQUIRED disables "Mark collected" with `disabledMessage` "Get the customer's signature first".

---

## 7. Printing

### 7.1 Print menu (replaces the Sprint 2 placeholder, PR5)
Ticket header `DropdownMenu` button "Print" (ghost, `PrinterIcon`, shortcut `P`), items:
- **Intake receipt** → submenu-free: opens the preview in the default format (last format used on this browser, else the shop default); description "{80 mm | A4 | Letter}"; a second item **"Intake receipt (choose format)…"** opens a small `Dialog` with `RadioList` Thermal 80 mm / Full page (A4 or Letter per settings).
- **Device label** → `Dialog width 400` "Print device label": `NumberInput` Copies 1–5 (default 1), size shown "57 × 32 mm" (from settings), "Print".
- divider; **Invoice** disabled with description "Coming with checkout".
- divider; **Copy status link** (`tickets.view`, logs `public_link_shared`, toast "Status link copied"); **Reset status link…** (`customers.manage`, `AlertDialog` "Reset the status link?" / "The old link stops working. A new one is made the next time you send an update or print a receipt.").

### 7.2 Print preview route (`/print/tickets/[id]/[document]?format=&copies=`)
Opened in a new tab (`window.open`); if blocked, the same tab with a Back button (edge case). **No app shell** (`AppShellContentOnly`): 
- **Toolbar** (hidden in print via `@media print`, `HStack between padding 3`): `Heading` h1 "Intake receipt T-1042" (visually small), `SegmentedControl` format (Thermal 80 mm / A4) for receipts, primary "Print again", secondary "Close" (`window.close()`; falls back to history back).
- **Preview:** `<iframe srcDoc={html} title="Receipt preview">` sized to the paper (80 mm column / A4 page / 57×32 label, scaled to fit with tokens for border and radius, like DevOutbox). The HTML comes from `@repairos/print` (integrations engineer) rendered with `GET /api/tickets/:id/print-data?document=` (contract: print-data DTO). The route: fetch print-data → render HTML string → set `srcDoc` → on the iframe's `load` call `iframe.contentWindow.print()` once (and `POST /api/tickets/:id/print-log { document, format, copies }` **once per open**, PR1.5; "print requested").
- States: loading `Spinner` "Preparing receipt…"; error `LoadError` "Couldn't prepare the receipt." + Try again; no permission `NoAccess`; erased customer (receipt shows "Erased customer"); no logo (shop name only).
- Why an iframe: the print document gets its own `@page` CSS and fonts without the app's Astryx CSS; the browser prints only the iframe content (`contentWindow.print()`), so the toolbar never appears on paper.

### 7.3 Settings → Receipts & printing (`/settings/printing`) — template `settings` (640 column)
`FormLayout` sections; read-only without `settings.manage`.
- **Logo:** current logo `AspectRatio 1` 96 + "Replace" / "Remove"; empty: `UploadDropzone` single-file variant (`accept PNG/JPEG/WebP`, ≤ 2 MB, description "Square or wide, at least 300 px. Shown in grey on thermal receipts."). Errors from PH4 copy; SVG refused "SVG isn't accepted. Use PNG or JPEG.".
- **Repair terms:** `TextArea` (rows 12, `maxLength 5000`, counter) label "Repair terms & conditions"; above it info `Banner` for seeded terms "These are sample terms. Review them with your adviser." (B23); "Publish new version" primary (only enabled when changed) → `AlertDialog` "Publish version 4?" / "New signatures and quotes will use version 4. Earlier signatures keep the version they were shown."; `Collapsible` "Version history" → `List` (v3 · Alex · 2 Dec 2026 · "View").
- **Receipt footer** `TextArea` (300).
- **Paper:** `SegmentedControl` Full-page paper A4 / Letter; `SegmentedControl` Default receipt Thermal 80 mm / Full page; `SegmentedControl` Label size 57 × 32 mm / 2 × 1 in; `Selector` After check-in, open: Nothing / Intake receipt / Device label (description "Nothing keeps check-in fastest. The buttons are always on the success message.").
- **Tax numbers** (per country): GB "VAT number" (`GB` + 9 or 12 digits); PK "NTN" and "STRN"; US none. Inline errors "Enter a VAT number like GB123456789".
- **QR code:** `Switch` "Show a QR code to the status page on receipts" (default on).
- **Preview:** secondary "Preview receipt" / "Preview label" → the print preview route with the seed ticket (`?sample=1`).
- Footer "Save changes"; toast "Printing settings saved"; `STALE_RECORD` rule.

### 7.4 Keyboard
`P` opens the Print menu; `↓ ↵` picks; the preview auto-opens the print dialog; `Esc` closes it (browser); `mod+P` on the preview page prints again.

---

## 8. Barcode scanning (scan anywhere, PR3)

**Behaviour** (`useBarcodeScanner`, mounted in `AppFrame`; unit-tested in `lib/barcode-burst.test.ts`):
1. **Keys aimed at a field are never looked at** (input, textarea, contenteditable, combobox — the Sprint 2 `isTypingTarget`). A scan into the global search or a list search box types the label there and the Sprint 2 exact-match jump handles Enter (unchanged).
2. **Off while a dialog, alert dialog or menu is open** (`[role=dialog]`, `[aria-modal=true]`, `[role=menu]`).
3. Outside fields, printable label characters (`[0-9A-Za-z-_./]`) are **held** — `preventDefault` + `stopImmediatePropagation` in the window **capture** phase — for at most **60 ms** per key. If the next key arrives within 60 ms it joins the burst; if not, the held keys are **replayed** as synthetic `keydown`s on the original target, so `N`, `S`, `A`, `M`, `P`, `U`, `I`, `/` still work, at most 60 ms late (imperceptible).
4. **Enter** within 60 ms of the last key with **≥ 4** held characters = a scan: `onScan("T-1042")`. Fewer characters, a late Enter, a modifier chord (Ctrl/Cmd/Alt), auto-repeat, IME composition or any non-label key flushes (replays) the held keys and lets the event through. Bursts over 32 characters are treated as typing.
5. **On scan:** `parseTicketNumberQuery(value)` (any 0–5 letter/dash prefix + digits, B18) → `GET GLOBAL_SEARCH_PATH?q=` → `exactMatch` ticket → `router.push('/tickets/{id}')` with toast "Opened T-1042 (scanned)"; no exact match → open the command palette with the value typed ("No ticket T-1042. Search results:"). A scan on the ticket that is already open shows toast "T-1042 is already open".

Why per-key gaps (R11): the story says "≥ 4 characters within 100 ms"; a 10-character label from a Bluetooth scanner at 20–30 ms per key takes 200–300 ms, so a total budget would miss real scans, while a person can't type two keys 60 ms apart repeatedly.

---

## 9. Receipts and labels (`packages/print`, integrations engineer)
Content and layout of the intake receipt (thermal / A4 / Letter) and device label (57×32 / 2×1 in) follow story PR1.3–PR2.2. The web only shows them (§7.2). Web asks for the print package: render function `(printData, { document, format }) → string` (a full HTML document with its own CSS), no external network fetches (logo/signature/QR inlined as data URIs or signed URLs already in `printData`).

---

## 10. Erase dialog update (PH6, B17)
The Sprint 2 erase `Dialog` gains counts in its **Removed** list: "3 signatures", "2 photos marked as showing a person", "IP addresses on 1 quote approval", "Text and addresses of 14 messages", "The status link"; and a `CheckboxInput` (unticked) "Also delete all 6 other photos" with description "Device photos are kept as repair records unless you tick this." The **Kept** list adds "Device photos not marked as showing a person". Export becomes a ZIP: the download name `customer-{id}-{date}.zip`, toast "Export downloaded".

---

## 11. Notifications

### 11.1 Send update dialog (`SendUpdateDialog`, NT2) — `Dialog purpose form width 600`
Opened by "Send update" (ticket header secondary button, `U`), and "Send another way" on a failed message.
| Region | Astryx | Content |
|---|---|---|
| Template | `Selector` "Message" | current status template ("Ready for pickup (current status)"), "Quote ready" (only with a pending revision), "Ready for pickup", **"Custom message"** |
| Custom text | `TextArea` (≤ 640, counter) | only for Custom message; placeholder "Write your message…" |
| Channel | `RadioList` "Send by" | from `pickChannels(…,'MANUAL')`: allowed channels with "{masked address} · preferred"; **disabled with the reason** ("Opted out of SMS", "No email", "Outside WhatsApp 24-hour window – use a template"); WhatsApp click-to-chat labelled "WhatsApp (opens WhatsApp on this device)"; PK + SMS: "Open SMS app" (manual, `sms:` link) |
| Why this channel | `Text supporting` | "WhatsApp is Ali's preferred channel." / "Ali prefers a call, so we use the usual order for the UK: SMS, then email." |
| Preview | `Card variant muted` | rendered text (`POST /api/notification-templates/preview`, debounced 300 ms); email shows Subject + body |
| Count | `SmsSegmentIndicator` | for SMS: segments, encoding, "Uses 2 of 41 left this month"; over quota: warning `Banner` "Over this month's 300 SMS – 12 extra used. Manual SMS stop after 50 extra." / at overflow end the SMS radio is disabled "SMS allowance used up until 1 January" (`SMS_QUOTA_EXCEEDED`) |
| Quiet hours | warning `Banner` | inside 21:00–08:00: "It's 22:15 – quiet hours. We'll send it at 08:00." with `RadioList` "Send at 08:00" (default) / "Send now anyway" (logged as override); email and click-to-chat skip this |
| WhatsApp window | info `Banner` | outside 24 h + Custom message on API mode: "Ali hasn't messaged you in the last 24 hours, so WhatsApp only allows an approved template." with choices "Send the 'General update' template (your text isn't included)" / "Switch to SMS" / "Open WhatsApp instead" |
| Actions | `HStack end` | Cancel · primary label by channel: "Send SMS" / "Send email" / "Schedule for 08:00" / **"Open WhatsApp"** |

- **Click-to-chat (Mode A):** "Open WhatsApp" opens `https://wa.me/{e164 without +}?text={rendered}` in a new tab and records `SENT_MANUALLY`; toast "Marked as sent from WhatsApp".
- States: no usable channel → the radio list is replaced by a warning `Banner` "No way to reach Ali: opted out of SMS, no email." with actions "Copy status link" and "Call {phone}"; sending → primary `isLoading`; failed → error `Banner` with the provider copy and Retry; `RATE_LIMITED` copy.
- Keyboard: focus starts on Message; `mod+↵` sends; `Esc` closes (asks if a custom text was typed).

### 11.2 Messages in the timeline (`MessageTimelineItem`)
Timeline filter `SegmentedControl` gains **Messages**. One row per message (current status, no extra rows for status changes):
- Outbound: channel `Icon` (chat bubble SMS / WhatsApp / envelope) + "WhatsApp to 0300 •••4567 · Ready for pickup" + status chip: "Scheduled 08:00" (neutral clock), "Sending" (spinner), "Sent 14:01", "Delivered 14:02" (success check), "Read 14:05" (WhatsApp, success double check), "Sent from WhatsApp (delivery unknown)" (`SENT_MANUALLY`), "To send" (warning, with **Open WhatsApp** / Dismiss), "Not sent: status changed" / "Not sent: quiet hours ended after pickup" (`SKIPPED`, neutral), "Blocked: opted out of SMS, no email" (`BLOCKED`, error), **"Failed: Number can't receive SMS"** (an error `Icon` + text, with **Retry** and **Send another way**). `Collapsible` "Show message" reveals the body.
- Inbound (`message_received`): "Ali replied by SMS" + the text in a `Card variant muted`, "Matched by phone; also used by 1 other customer" when shared; media: "Customer sent a photo – view it in WhatsApp".
- Ticket list/header badges: **"New reply"** (info) until opened, **"Message failed"** (error) when the last message failed; header shows "Customer updates: On" `Switch` (`tickets.edit`; off = "Muted").
- Status menu hint (TM1.7): status items that notify show supporting "Notifies customer by SMS".

### 11.3 Settings → Notifications → Templates (`/settings/notifications?tab=templates`) — template `editor`
Two panes (`Layout` with `LayoutPanel start` 280, resizable; one column below 1024 with a back link):
- **Start pane:** `List` of template keys: every status with `notifyCustomer` (`StatusBadge`), then "Quote ready", "General update"; each row's description lists channels with a dot for "edited" ("SMS · WhatsApp · Email · edited").
- **Editor pane:** `Heading` h2 = template name; `TabList` **SMS** · **WhatsApp** · **Email**.
  - Body `TextArea` (SMS ≤ 640, WhatsApp ≤ 1,024, email ≤ 5,000; email adds Subject `TextInput` ≤ 120) with an **Insert variable** `DropdownMenu` (customer first name, ticket number, due date, device, status, quote total, status link, approval link (Quote ready only), shop name, shop phone, hours today) inserting `{{…}}` at the caret.
  - Validation from `validateTemplate()` on change: "Unknown variable {{customer.name}} at character 14" / "Missing a closing }}" / "The approval link only works in Quote ready".
  - **Preview** `Card variant muted`: rendered with the sample ticket, or `Typeahead` "Preview with ticket" (search by number); SMS: `SmsSegmentIndicator` on the rendered text; > 2 parts warning; > 4 parts **save disabled** ("Too long: 5 parts. Keep SMS to 4 parts or fewer."); Unicode characters listed with **"Replace with plain characters"** ghost button (smart quotes → straight, dashes → hyphen) (TM1.5). US: shows the auto-added " Reply STOP to opt out." in the preview for first messages (B29) with supporting "Added to a customer's first SMS".
  - **WhatsApp (API mode):** a second block "Outside the 24-hour window" with `Selector` "Approved template" (library names) and its fixed text read-only with parameters filled, plus the approval state `Badge` (Approved success / Pending info / Rejected error / Paused warning) and "If it isn't approved, messages go by the next channel."
  - Footer: "Save template", ghost "Reset to default" (`AlertDialog`).
- States: loading list skeleton; error; no permission; unsaved changes guard when switching template (Sprint 1 guard).

### 11.4 SMS usage meter (`/settings/notifications?tab=usage`, and the dashboard banner)
- `Card`: `Heading` "SMS this month" + `ProgressBar` label "SMS segments used" `value used` `max allowance` `hasValueLabel` `formatValueLabel` "212 of 300" with `marks` [{240, "80%"}]; variant accent < 80%, warning ≥ 80%, error at 100%; below: "Resets on 1 January. Trial shops get 50." and overflow line "Extra manual SMS: 12 of 50".
- Banners (O/M, also on the dashboard): 80% warning "You've used 80% of this month's SMS. Updates switch to email or WhatsApp when it runs out."; 100% error "SMS allowance used up. Automatic updates now go by email or WhatsApp until 1 January."
- `Table compact` "By day" (date, segments) and "Top tickets" (ticket link, segments); `MetadataList` "WhatsApp messages: 41 · Emails: 18 (not limited)".
- States: loading, error, SMS not enabled ("SMS isn't set up for this shop." + "Request an SMS number"), PK ("SMS isn't available in Pakistan yet.").

### 11.5 Opt-out indicators on the customer (OP1, OP2)
Customer detail header consent line gains **service** state per channel: `HStack` of three `Token`s/labels "SMS updates: On" / **"SMS updates: Off – replied STOP on 03/12/2026"** (warning `Icon` + text) / "Email: bounced on 02/12/2026" (error icon + text). Details tab → Consent card adds the history rows (`purpose SERVICE`, source "Replied STOP" / "Customer asked"). Customer form: the three Sprint 2 "Don't send repair updates by …" switches stay; changing one now shows "This is recorded in the consent history." PK customer preferring SMS: supporting "SMS isn't available for this shop yet". Check-in customer summary shows "Opted out of SMS" in the updates line (§4.4).

### 11.6 Unmatched inbound messages (`?tab=unmatched`, O/M)
`table-inbox` pattern simplified: `Table` (From — masked `+44 7700 •••123`, Channel, Received, Message (2 lines)), row actions **Link to ticket…** (`Dialog` with ticket `Typeahead` "Find ticket by number or customer" → `POST /api/messages/:id/link`; toast "Linked to T-1042") and **Dismiss** (`AlertDialog`). Empty: "No unmatched messages" / "Replies from numbers we don't recognise show here for 90 days." Kept 90 days (supporting text).

### 11.7 Other Notifications tabs (brief)
- **Channels:** three `Card`s (SMS, WhatsApp, Email) each with state `Badge` (Active / Pending / Not set up / Not available in Pakistan), number/sender, and actions "Request an SMS number" / "Connect WhatsApp" (assisted form `Dialog`), WhatsApp mode `RadioList` (Off / Click-to-chat / WhatsApp API — API disabled with "Pending setup" until active), reply-to email `TextInput`, master `Switch` "Send automatic updates". Outbox mode (until spend is approved) shows an info `Banner` "Test mode: messages are written to the outbox, not sent." (tech lead B21–B24).
- **Quiet hours:** `Switch` + two `TimeInput`s (default 21:00–08:00) + "Email isn't affected".
- **Message log:** `table-filter` with Status, Channel, date range filters; row → ticket.

### 11.8 Dashboard cards
- **"Updates to send (3)"** (click-to-chat tasks): `List` of `ItemWithMetadata` rows: customer first name + ticket, template name, age; actions **Open WhatsApp** / **Open SMS** (primary small) and Dismiss; empty → card hidden.
- **"Replies (2)"**: rows with the reply's first line and the ticket link.

---

## 12. Public status page (`/s/[token]`) — **prototyped**

**Purpose:** the customer sees their repair without logging in and approves or declines the quote. **User:** the customer on a phone (390 px design width), sometimes desktop. **Entry points:** links in SMS/WhatsApp/email, the receipt QR code, "Copy status link". Prototype: `/prototype/status?state=…&market=GB|US|PK` (screens `status-*.png`).

### 12.1 Rules
- **No app shell**, no sign-in, no Astryx navigation; server-rendered (works without JavaScript for reading; Approve/Decline use a `<form method=post>` fallback), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `noindex`, CSP with nonce (SEC1.5). Plain language, `en-US`/`en-GB` per shop, PKR without decimals.
- Shows **only**: shop name/logo/phone/address/hours today, first name, ticket number, device brand + model, current status with date and the 4-step progress, due date (open/waiting), customer-visible notes (newest first), customer-visible photos, the quote. **Never** last name, phone, email, address, IMEI/serial, passcode, internal notes, staff names (PS1.3).
- Ticket numbers use a non-breaking hyphen so "FIX-2207" never wraps (R9).

### 12.2 Layout (single column, `Layout height auto contentWidth 592` + `VStack padding 4 gap 5`; template `detail-page` content order)
| Region | Astryx | Content |
|---|---|---|
| Shop header | `HStack gap 3` | logo (`img`, 40 px token size, rounded; hidden when no logo) + `Text large semibold` shop name + supporting "Repair status" |
| Greeting | `VStack gap 1` | "Hi Ali," · `Heading` h1 "Your Samsung Galaxy S23 repair" · supporting "Ticket FIX‑2207" |
| Status card | `Card padding 4`, `section` "Status" | state `Badge` (icon + words) + "since 9 Dec, 10:42"; one plain sentence ("We've checked your device. Please look at the quote below."); `Stepper` "Repair progress" Received → In repair → Ready → Collected (`horizontalOptions.minimumStepWidth 112`: on a phone it collapses to the current step's label, R7); clock `Icon` + "Ready by Fri 11 Dec"; closed: "Collected on 12 Dec 2026" |
| Quote card `#quote` | `Card padding 4`, `section` "Your quote" | header "Your quote" + "Valid until 23/12/2026"; banner slot; `List density compact hasDividers` of lines (description × qty, supporting "Included" / "Includes £3.00 off" / "90-day warranty", end amount or "Free" or "—"); totals (exclusive: Subtotal + tax rows; inclusive: only "Includes VAT (20%)" in secondary, R13) + **Total**; `Collapsible` "Repair terms (version 3)" (closed); actions (§12.3) |
| Updates | `section` h2 "Updates from {shop}" | `List hasDividers` text + time |
| Photos | `section` h2 "Photos" | `PhotoGrid isPublic` (`minWidth 96`), lightbox |
| Contact | `Card variant muted` h2 "Questions?" | "Call {shop}… Have your ticket number ready: FIX‑2207."; full-width **Call {phone}** (`tel:`); PK **WhatsApp us** (`wa.me` with "About my repair HMC‑0318"); address + "Open today 9:00–18:00" |
| Footer | `Text supporting` | "This page is private to you. Don't share the link." |

### 12.3 Approve / decline (QA2, B34) — inline, not a dialog (R14)
- Idle: full-width primary **Approve quote** (`size lg`), secondary **Decline**, supporting "Not sure? Call us before you decide. Nothing is charged until you collect your device."
- **Approve** expands in place (`form aria-label "Approve quote"`): `CheckboxInput` "I approve this repair for £144.99 and accept the repair terms" (required; error "Tick the box to approve"), `TextInput` "Your name · Optional" prefilled with the first name, primary **Confirm approval** (`isLoading` while posting), ghost **Back**.
- **Decline** expands: `TextArea` "Why are you declining? · Optional" (500, "Optional. {shop} will see this."), destructive **Decline quote**, ghost Back.
- Done: success `Banner` "Thanks – Fix It Phones has been told." + "We'll start the repair and let you know when it's ready." / "They'll contact you about what happens next."; the status badge updates; buttons gone; the page scrolls the quote card into view. Repeating the request is idempotent.
- After the decision, revisiting shows the decided state: success `Banner` "You approved this quote on 9 Dec at 11:05." / info "You declined…".

### 12.4 States
| State | Shows |
|---|---|
| Quote pending | as above (`status-quote-pending-{uk,us,pk}-*.png`) |
| Approved / declined | decided banner, no buttons; status "Approved – repair starting" |
| Superseded link (an older revision was linked) | the **latest** revision, still approvable, with info `Banner` "{shop} updated your quote" / "This is quote 2, the latest. The earlier one can no longer be approved." (R8; `status-superseded-*.png`) |
| Expired quote | warning `Banner` "This quote expired on 23 Dec 2026." / "Contact {shop} for an updated price."; no buttons |
| No quote yet | quote card hidden; status card says "We're checking your device. We'll send you a price before we start." |
| Estimate only | quote card shows "Estimate (approximate): £120" and "We'll send an itemised quote to approve." |
| In repair / ready / collected | badge + sentence + progress; ready: "Your device is ready. Bring your receipt or this page when you collect it." (`status-ready`, `status-collected`) |
| Link expired (30 days after close) | shop header + `EmptyState` h1 "This link has expired" / "Contact {shop} for an update on your repair." + contact card |
| Invalid / revoked / unknown token | **same page and timing** for all (SEC1.2), no shop data: `EmptyState` h1 "This link is no longer valid" / "Ask the shop for a new link." |
| Rate-limited | `EmptyState` "Too many requests" / "Please wait a minute, then refresh this page." |
| Decision failed (`QUOTE_NOT_PENDING`) | the page reloads to the current revision with info `Banner` "This quote was updated – see the latest below." |
| Network error on POST | error `Banner` "Couldn't send your answer. Check your connection and try again." (input kept) |
| No logo | shop name only |
| 1024 / desktop | same single column, centred at 592 (`status-*-1024x768.png`) |

### 12.5 Accessibility
One h1 per page; sections labelled by their h2; status is words + icon (never colour only); buttons ≥ 44 px tall on phones (`size lg`, full width); checkbox error announced (Astryx live region); `Stepper` is an ordered list with the current step announced; colour contrast via Astryx tokens; works at 200% zoom (single column); `lang` from the shop locale; axe on the page in the DoD.

---

## 13. Keystrokes and the 60-second check-in

The new sections add **zero** keystrokes to the Sprint 2 returning path (7 keys after the search term): Quote, Photos and Signature are collapsed and `mod+↵` creates from anywhere. When the shop wants a priced ticket, the common case is **one extra key**: `Tab` into the Quote picker opens the issue-linked suggestions and `↵` adds the first (≈ +1.5 s). A photo on a tablet is one tap on "Take photo" in the collapsed Photos row + the camera shutter (≈ 4–6 s); uploads never block Create. A signature with REQUIRED adds the customer's time (≈ 15–20 s: read, sign, Done) — that's why the default is OPTIONAL (B35). The hallway test in the DoD re-measures.

---

## 14. Prototype findings → recommendations

| # | Finding (prototype) | Recommendation |
|---|---|---|
| **R1** | The Edit line dialog needs the new line total while the manager types a discount; LI3.1 forbids the web computing totals. | Allow the web to call the contracts' `computeLine` **for the live preview only** (same code as the API, so no drift); the saved line and all totals still come from the API. Tech lead to confirm. |
| **R2** | Service + linked parts read best as a parent row with "↳" child rows; the story's "Included in {service}" in the description made rows two lines long at 1440 and three at 390. | Snapshot the part's own name as the description; show "Included" as a badge (staff) / supporting text (public, receipt); group by `parentItemId`. One picker box queries services **and** parts (two requests merged; or a combined endpoint — contract ask). |
| **R3** | The dropzone needs a transport. The story suggests multipart through the API; the task asked for presigned URLs. Both fit the `UploadTransport` interface. | Pick one in contracts: (a) presigned PUT to `tmp/` + `POST …/attachments/uploads/:uploadId/commit {visibility, caption, containsPersonalData}` (the API then fetches, sniffs, re-encodes: PH4 still holds; needs R2 CORS), or (b) plain multipart `POST …/attachments` (simpler; 15 MB at the proxy). Recommend **(b) for MVP**, keeping the interface so (a) is a drop-in later. Check-in uploads before the ticket exists need a ticket-less upload (`tmp/` + commit with the create) either way. |
| **R4** | Finished uploads listed under the grid duplicated the new thumbnail. | Finished files leave the upload list; failed ones stay with Retry/Remove (done in `UploadDropzone`). |
| **R5** | Astryx `FileInput accept` rejects a wrong type itself ("“invoice.pdf” is not an accepted file type") and never passes it to `onChange`, so our friendlier copy only appears for camera/paste. | Accept the Astryx message (consistent across the app); keep `validatePhotoFiles` for camera, paste and size/limit. |
| **R6** | A read-only discount field for front desk looked editable-but-broken. | Without `pos.discount` hide price/discount controls entirely; show list price + the "Only owners and managers can change prices" banner. |
| **R7** | The 4-step `Stepper` truncated labels ("Recei…") at 390. | `minimumStepWidth 112` so it collapses to the current step's label on phones; full labels from ~500 px. |
| **R8** | A customer opening an old quote link should still be able to approve the latest. | `GET /api/public/s/:token` always returns the latest revision plus `linkedRevisionSuperseded: true` when the message pointed at an older one (contract ask); 409 only on POSTing a decision for a superseded revision. |
| **R9** | "FIX-2207" wrapped at the hyphen on the phone contact card. | Display ticket numbers with a non-breaking hyphen (U+2011) on the public page and receipts; barcodes/search keep ASCII. |
| **R10** | The send dialogs need counts for the rendered text, not the template. | `POST /api/notification-templates/preview` returns `{ text, subject?, sms?: { characters, segments, encoding, unicodeCharacters } }` (props of `SmsSegmentIndicator`) — contract ask. |
| **R11** | "≥ 4 characters within 100 ms" misses slower Bluetooth scanners. | Per-key gap ≤ 60 ms, ≥ 4 chars, Enter within 60 ms; hold-and-replay so shortcuts still fire (implemented and tested). |
| **R12** | The quote panel needed a fast way in from the keyboard. | `I` = focus "Add a service or part" (no clash with S/A/M/P/U/N). |
| **R13** | Inclusive totals with "Subtotal (excl. tax)" confused on the phone (the customer pays the total). | Public page/receipt for inclusive shops: no subtotal row, "Includes VAT (20%) £24.16" in secondary text, then Total. Staff panel keeps the subtotal. |
| **R14** | A modal on a phone for approving hid the quote being approved. | Approve/Decline expand inline under the totals; full-width `lg` buttons. |
| **R15** | The out-of-date banner's own "Send updated quote" duplicated the header button. | Banner without an action; the header primary button changes label. |
| **R16** | Percentage discounts on PKR produced paisa amounts. | Store the discount as an amount rounded to whole rupees for PKR (B6); keep the percent for display. Engine should round discount the same way (contract test). |
| **R17** | The Tax column with full rate names ("Punjab sales tax on services 16%") squeezed the Item column at 1024. | Lines show the rate only ("16%"); the totals block shows names. |
| **R18** | Upload rows need the uploader to know Create won't wait. | Check-in footer line "2 photos still uploading – they'll attach when done"; keep the tab open copy (PH1.3). |

---

## 15. Contract asks (for the backend engineer)
1. `TicketDetail.quote` shape incl. `itemsVersion`, `totals` (`subtotalMinor`, `discountTotalMinor`, `taxLines[{name, rateMilliPct, amountMinor}]`, `totalMinor`), per-line `netMinor/taxMinor/totalMinor`, `listUnitPriceMinor`, `parentItemId`, `chargeMode`, `discountPercentBp`; revision `{ number, state, sentVia, sentAt, totalMinor, expiresAt }`, `isOutOfDate` + `outOfDateFromTotalMinor` (so the banner doesn't diff on the client).
2. Picker: services + products in one ranked response or the same ranking fields on both (`rankGroup: 'EXACT_MODEL'|'BRAND'|'TYPE'|'ANY'|'OTHER_MODEL'`, `isSuggested`).
3. `CreateTicketInput.items[]` (service/product/custom, quantity) and `photoUploadIds[]` / `signature { uploadId, termsVersionId, signerName }` for check-in.
4. Upload contract per R3.
5. Template preview response per R10; `pickChannels` result with `{ channel, address (masked), isPreferred, excluded: [{ channel, reasonCode, reasonText }] }`.
6. Public page DTO with `linkedRevisionSuperseded` (R8) and `progressStep` (0–3).
7. Print-data DTO for `@repairos/print` and `POST …/print-log`.
8. SMS usage `{ month, used, allowance, overflowUsed, overflowAllowance, byDay[], topTickets[], whatsappCount, emailCount }`.

## 16. Build checklist (per screen → contracts)
| Screen | Read | Write | Helpers / constants |
|---|---|---|---|
| Price list | services/products list + detail, import preview | service/product inputs, import commit | `normaliseModelKey`, `parseMajorAmount`, `DEVICE_TYPE_LABELS`, `ISSUE_LABELS`, tax rates |
| Quote panel | `TicketDetail.quote`, revisions | item add/patch/delete, from-estimate, quote send/decision | `computeLine` (preview, R1), `canEditLines`, `quoteSource`, `pickChannels`, discount reasons constant |
| Photos | attachments list | upload (R3), patch, delete | `PHOTO_ACCEPT`, `PHOTOS_PER_TICKET`, delete reasons constant |
| Signature | terms current | signature upload | `SIGNATURE_EXPORT`, `SIGNATURE_MIN_COVERAGE` |
| Print | print-data, print settings, terms versions | print-log, print settings, logo, terms publish | `@repairos/print` render |
| Notifications | messages, templates, usage, accounts, unmatched | send, retry, mark-sent, dismiss, link, template put/reset, settings | `countSmsSegments`, `renderTemplate`, `validateTemplate`, `isQuietHours`, `nextQuietEnd` |
| Public page | public DTO | decision | `computeTicketTotals` output only (from the API) |
| Scan anywhere | global search | — | `parseTicketNumberQuery`, `useBarcodeScanner` |

## 17. Build notes (feat/sprint3-web-design)
- Shared UI and the burst detector are in `apps/web/src/components/ui` and `apps/web/src/lib` with tests (`sprint3-ui.test.tsx`, `upload-queue.test.ts`, `signature.test.ts`, `barcode-burst.test.ts`). `useBarcodeScanner` is **not yet mounted** in `AppFrame` (it needs `parseTicketNumberQuery` with the any-prefix change from contracts); mounting it is one line plus the `onScan` handler in §8 step 5.
- Vitest here renders to static markup (no DOM), so pointer drawing, paste and the upload loop are covered by the pure modules' tests and by `e2e/tests/prototype-sprint3.spec.ts` (drawing a signature with the mouse, choosing files, the retry path is in the screenshots run).
- Mock photos and logos for the prototypes are in `apps/web/public/prototype/` and go with the prototypes.

## 18. Build notes (feat/sprint3-web, production screens)

Decisions made while building (tech lead may revisit):
- **Ticket detail is one column below 1280 px** (was 1000): with the 380 rail the quote table (floors ≈ 700) scrolled sideways at 1024.
- **Service / part editors are a `Dialog` at every width** (640 / 560), not a `LayoutPanel` at ≥ 1180: one behaviour, keyboard-trapped, works at 1024.
- **Check-in Quote** sits inside section 6 ("Quote, due date and technician"); the rough estimate is behind "Or enter a rough estimate". Check-in shows list prices only ("Total at list price … Tax and the final total are worked out on the ticket"): the web does not compute tax (LI3.1).
- **+1 key for a priced ticket (§13):** ↵ on the *empty* "Find an issue" box adds the top suggested service for the picked issues (hint shown under the box). Measured: returning path 7 keys after the search term (unchanged), priced ticket 8.
- **Photos section** is always open (Take photo + dropzone); files still uploading at Create are handed to a tab-level background queue (`lib/background-uploads.ts`) and posted to `/api/tickets/:id/attachments`; the ticket's Photos card shows them with Retry.
- **HEIC** is refused in the browser ("HEIC can’t be used: take it with the camera button"), matching the decision log; `accept` is JPEG/PNG/WebP.
- **Scan anywhere:** `defaultIsModalOpen` counts only *visible* dialogs/menus (Astryx keeps closed ones mounted). An unknown label toasts "No ticket T-xxxx. Search for it here." and opens the palette (the palette can't be pre-filled).
- **Print:** label copies are set in the browser's print dialog ("Set Copies to n"); the copies number is logged. Logo and signature are fetched and inlined as data URLs (the print HTML blocks network fetches).
- **Public page** is server-rendered when the web server can reach `API_URL`, else loaded in the browser; headers (no-store, no-referrer, noindex, nosniff, DENY) come from `next.config.ts`. No-JS approve/decline forms (`<noscript>`) post to the API's form path; a per-request nonce CSP is set by `proxy.ts`.
- **Built in the fix round (2026-12-10):** pickup signature in the Collect dialog (§6.3; mode from the quote settings, or learnt from 400 SIGNATURE_REQUIRED for roles without `settings.view`), "Add “q” to your price list" in the picker (O/M), the price-list "prices not recalculated" banner (remembered per shop in the browser; the API doesn't record the change), the "Preview with ticket" typeahead, `<html lang>` per shop locale (public page is its own root layout), the no-JS approve/decline form and the nonce CSP on `/s/*` and `/u/*`.
