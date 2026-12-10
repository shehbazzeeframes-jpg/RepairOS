# QA report: Sprint 3 (pricing, photos, printing, notifications), real stack

Tested `main` at `cea3a39` on branch `qa/sprint3`, 2026-12-09. Source of truth: `docs/stories/sprint3-pricing-photos-print-notify.md` (the binding tech lead table at the end wins; B1–B36 accepted), `docs/DECISIONS.md` (incl. the Sprint 3 design-review row R1–R16) and `docs/screens/sprint3.md` (§14 findings, §18 build notes).

Like Sprints 1–2, the suite drives a **production build** of the web app against the real NestJS API, Postgres (RLS, as `repairos_app`), the BullMQ worker on Redis (scheduler, `messages` queue, storage maintenance) and the **outbox** messaging providers (SMS, WhatsApp, email), with the **local** storage adapter, and **no `page.route` mocks**. Specs are `e2e/real/23-…` to `31-…`; helpers in `e2e/real/support/sprint3.ts`; fixtures (JPEG with EXIF GPS + orientation 6, a PDF renamed `.jpg`, PNGs, a signature and a "dot" signature) in `e2e/real/fixtures/`. Almost every test creates its own owner and shop through the API; the UK and PK checks also use the seeded Camden (`owner.uk@demo.test`) and Lahore (`owner.pk@demo.test`) shops.

## Summary

| Area | Spec | Tests | Pass | Expected fail |
| --- | --- | --- | --- | --- |
| Price list: create/edit/archive (UI), duplicates, search/ranking, CSV import with row errors + error CSV, export (BOM, formula injection), per role, parts (§1, §2.2) | `23-price-list` | 8 | 8 | 0 |
| Quote lines: picker + included parts, quantity, override/discount per role, US/UK/PK totals by hand, lock after Collected/reopen, out of date, estimate → line, check-in lines (§2.1–2.2) | `24-quote-lines` | 8 | 8 | 0 |
| Quote approval end to end: SMS → outbox link → phone approve, decline, superseded/idempotent/CSRF, phone approval (§2.3) | `25-quote-approval` | 4 | 4 | 0 |
| Photos: staged + ticket upload, EXIF/GPS stripped on disk and served, type sniffing, 20 limit, visibility on the public page, delete rules, signed URL tamper/expiry (§3) | `26-photos` | 6 | 6 | 0 |
| Signature, receipt/label printing, print log, Print menu, scan anywhere (§4, §5) | `27-signature-print-scan` | 8 | 6 | 2 (BUG-01, BUG-02) |
| Notifications: grace delay, revert, quiet hours, STOP via signed webhook, HELP, manual send + segments, PK click-to-chat, quota, email unsubscribe (§6) | `28-notifications` | 5 | 5 | 0 |
| Public page privacy/headers/rate limits/reset/expiry, export ZIP + erase, role screens, tenant isolation (§6.10, §7, PH6) | `29-public-privacy-isolation` | 6 | 6 | 0 |
| Edge cases: identical totals on ticket/receipt/public page, expired quote, status rules, templates + segment counts, START/replies/unmatched, first-SMS STOP notice, international SMS, PK tax IDs, stale tab, decision rate limit | `30-sprint3-edges` | 8 | 8 | 0 |
| axe on every new page/dialog and the public page at 390; layout 1024/1440 | `31-a11y-layout-s3` | 4 | 4 | 0 |
| **Sprint 3 total** | | **57** | **55** | **2** |

Known bugs are marked `test.fail(true, 'BUG-xx …')`; the suite stays green while they are present and Playwright reports "expected to fail but passed" once fixed (remove the marker then).

**No blockers, no major bugs.** Pricing (all three markets, hand-calculated), the quote approval loop over SMS, photo metadata stripping, the public page's privacy and security headers, webhook signatures, opt-out, quiet hours, quota, export/erase and tenant isolation all hold on the real stack. The bugs are print-content gaps (BUG-01, BUG-02).

## How to run

Prerequisites: local Postgres and Redis, Chromium from `PLAYWRIGHT_BROWSERS_PATH`. Never run `playwright install`.

1. Throwaway databases (here `repairos_s3qa` / `repairos_s3qa_test`, already created). Copy the main `.env` into the worktree and change:
   ```
   DATABASE_URL / APP_DATABASE_URL           → …/repairos_s3qa
   DATABASE_URL_TEST / APP_DATABASE_URL_TEST → …/repairos_s3qa_test
   REDIS_URL=redis://localhost:6379/8   PORT=4900   APP_URL=http://localhost:3900   API_URL=http://localhost:4900
   NODE_ENV=development  DEV_OUTBOX=1  TRUST_PROXY=loopback   (keep the real FIELD_ENCRYPTION_KEY)
   MESSAGING_SMS_PROVIDER=outbox  MESSAGING_WHATSAPP_PROVIDER=outbox
   STORAGE_PROVIDER=local  STORAGE_LOCAL_DIR=<worktree>/.storage  STORAGE_SIGNING_SECRET=<any 32+ chars>
   AUTH_RATE_LIMIT_MAX=1000  SHOP_CREATE_PER_HOUR=500  INVITE_PREVIEW_RATE_LIMIT=2000
   PASSWORD_RESET_PER_EMAIL_HOUR=50  UPLOAD_RATE_LIMIT_MAX=1000  RATE_LIMIT_PREFIX=rl-s3qa
   NOTIFICATION_GRACE_SECONDS=5   BILLING_ASSUME_PAID=1
   INTERNAL_SSR_SECRET=<32+ random characters, the same value for the API and the web server>
   ```
   Do NOT set `SHOP_OWNED_LIMIT`: CAP-01 checks the real limit of 3.
   `NOTIFICATION_GRACE_SECONDS=5` (development/test only) shortens the automatic-message grace delay so NT-01 doesn't wait a minute. `BILLING_ASSUME_PAID=1` gives every shop the plan SMS allowance: without it new shops get the 50-segment trial allowance, which breaks the quota tests (NT-04 sets its own lower allowance). `INTERNAL_SSR_SECRET` (review H1) lets the web server's public-page load pass the browser's IP to the API; the web runs `next start` (NODE_ENV=production), where it refuses a missing or short secret and then sends no client IP.
   `STORAGE_SIGNING_SECRET` must be fixed (not random per process): PH-06 signs an expired URL with it to prove the expiry check, and signed URLs must survive an API restart. `TRUST_PROXY=loopback` makes the API take the client IP from `X-Forwarded-For` behind the Next proxy, which PS-02 uses to keep the per-IP limiters apart.
   Then `pnpm install && pnpm turbo run build --filter='./packages/*' && pnpm db:migrate && pnpm db:seed` (the notifications seed needs the built packages).
2. Build: `pnpm --filter @repairos/api build && pnpm --filter @repairos/worker build`, then `API_URL=http://localhost:4900 NEXT_PUBLIC_DEV_OUTBOX=1 pnpm --filter @repairos/web build`.
3. Start: `(cd apps/api && pnpm start)`, `(cd apps/worker && pnpm start)`, `(cd apps/web && API_URL=http://localhost:4900 INTERNAL_SSR_SECRET=<same as the API> pnpm exec next start --port 3900)`.
4. Run everything (Sprints 1–3): `REAL_BASE_URL=http://localhost:3900 REAL_API_LOG=<api log> pnpm e2e:real`. Only Sprint 3: `… pnpm --filter @repairos/e2e test:real -- real/2[3-9] real/3[01]`. `REAL_SKIP_RESET=1` skips the truncate-and-reseed.

**Waiting for messages.** The grace delay is `NOTIFICATION_GRACE_SECONDS` (default 60; the how-to sets 5 in development/test), and the worker plans automatic messages from the `status_changed` event on its next scheduler tick (every 15 s). Tests therefore **poll** (never fixed sleeps) for the grace delay plus two ticks; `graceSeconds()` in `e2e/real/support/sprint3.ts` reads the value. NT-01 runs five scenarios (send, revert, STOP, quiet hours, PK click-to-chat) against one wait. Manual sends (`sendAt: 'now'`) go out within a few seconds.

**SMS without real Twilio.** Assisted setup (B24) has no API to activate an account, so `activateSms()` runs the backend's dev/test activator, `pnpm dev:activate-sms -- --shop <shopId> --from <number>` (or `--owner <email>`): it marks the shop's SMS account ACTIVE with a fake subaccount SID, the from number and an auth token encrypted as the API stores it, and prints `{ webhookKey, accountSid, authToken, … }` as JSON. The test then signs inbound webhooks with `X-Twilio-Signature` = base64 HMAC-SHA1 of `PUBLIC_WEBHOOK_BASE_URL` (dev default `API_URL`) + path + sorted form params, as the API verifies. The SMS quota test lowers the shop's `smsMonthlyAllowance` / `smsOverflowAllowance` in `shop_messaging_settings` (the per-shop override the config describes).

## Bugs (ranked)

### BUG-01: The intake receipt misses four PR1.3 items: "– not a tax invoice", the terms version number, the QR code and "Quote to follow" (minor)

> **Fixed** on `fix/sprint3-web` (2026-12-10): title per market (US "– not an invoice", UK "– not a VAT invoice", PK "– not a sales tax invoice"), "Terms and conditions (version n)", QR code next to "Track your repair" when `showQrCode` is on, "Quote to follow". `PR-01b`'s `test.fail` marker removed; its title check expects the US wording.

PR1.3 lists the receipt content in order: title "Repair intake receipt – not a tax invoice"; … **quote** (lines + totals, or "Estimate (approximate) $X", or **"Quote to follow"**); **terms & conditions (current version, version number printed)**; …; **QR code** to the public status page with "Track your repair" (if the public page is on; `showQrCode` default on).

- **Steps:** fresh US shop, check in a ticket with no lines and no estimate → Print → Intake receipt (Letter or Thermal).
- **Expected:** title says "not a tax invoice"; the terms heading shows "version 1"; a QR code next to "Track your repair"; a "Quote to follow" line.
- **Actual:** title "REPAIR INTAKE RECEIPT"; terms heading "TERMS AND CONDITIONS" with no version (the version is only shown in the customer signing view); no QR code (`packages/print/src/types.ts` documents `statusUrl` as "printed as text (no QR code yet)" and only the barcode SVG is rendered); no quote block at all when the ticket has no quote (`apps/web/src/lib/print-mapping.ts` `quoteFor`: "none → no quote block"). The `showQrCode` setting therefore has no effect. With lines or an estimate the quote block is printed correctly.
- **Why it matters:** the "not a tax invoice" wording keeps the receipt from being mistaken for a VAT/sales-tax invoice (UK/PK), and the version number ties the customer's signature to the exact terms (SG1.3); the QR code is the main way a walk-in customer finds the status page.
- **Evidence:** `PR-01b` in `e2e/real/27-signature-print-scan.real.ts` (expected fail; annotation lists the four problems). Screenshot `docs/qa/sprint3/bug-01-receipt-letter.png`; thermal `pr-01-receipt-thermal.png`.
- **Fix area:** `@repairos/print` receipt template (title, terms version, QR via `bwip-js` as ARCHITECTURE.md says) and `print-mapping.ts` (`quoteFor` none → "Quote to follow", pass `terms.number` and `showQrCode`).

### BUG-02: The device label has no "Urgent" marker for urgent tickets (minor)

> **Fixed** on `fix/sprint3-web` (2026-12-10): an inverted URGENT tag next to the ticket number. `PR-02b`'s `test.fail` marker removed (screenshot now `pr-02b-label-urgent.png`).

PR2.1: the label prints ticket number, barcode, first name + last initial, device, due date, **"Urgent marker if urgent"**.

- **Steps:** check in with priority Urgent → Print → Device label.
- **Expected:** an "Urgent" mark on the label (technicians pick urgent devices from the shelf).
- **Actual:** no marker. `print-data` carries `ticket.priority: "URGENT"`, but `labelInput()` in `apps/web/src/lib/print-mapping.ts` doesn't pass it and `DeviceLabelInput` in `packages/print` has no priority field.
- **Evidence:** `PR-02b` (expected fail). Screenshot `docs/qa/sprint3/bug-02-label-urgent-ticket-no-marker.png`.

## Observations (not filed)

- **Automatic messages are planned by the worker, not in the request.** A status change writes `status_changed` with `notifyPending`; the worker's scheduler tick (15 s) creates the PLANNED message with `createdAt`/`scheduledFor` back-dated to the event. So a message can be invisible in `GET /tickets/:id/messages` for up to 15 s after the change. Sends still respect the 60 s grace delay measured from the change (NT-01 asserts ≥ 59 s). Fine, but the staff UI can't show "Notifies customer at …" until the tick.
- **Reverted status message is skipped at send time**, not immediately: B's Ready message stays PLANNED until its due time, then becomes SKIPPED (STATUS_CHANGED). Outcome as specified.
- **"Send updated quote" after an approval with no change.** Once Q1 is approved and nothing changed, the Quote panel header button reads "Send updated quote" (QAP-01 screenshot `qap-01-ticket-after-approval.png`). R15 says the label changes when the quote is out of date; here it isn't. Cosmetic, not filed.
- **Receipt default format.** US full page is Letter as B19 says, but the shop default receipt format is Thermal 80 mm, so Print → Intake receipt opens the thermal layout until the browser remembers Letter. Matches the seeded `defaultReceiptFormat: THERMAL_80` (contracts), noted because PR-01 first assumed full page.
- **Export file paths** in the ZIP use the ticket number (`files/T-1001/<id>.jpg`); stored object keys don't (PH4.5), which is the rule that matters.
- **Truncation:** at 1024 the Notifications → Channels page ellipsises "Not connected yet" (tooltip present). Nothing at 1440. No horizontal page scroll anywhere; axe: no violations on any Sprint 3 page or dialog, nor on the public page at 390.
- **Quota UI:** after the allowance is used, compose reports `ALLOWANCE_USED_UP` with `overflowRemaining`; the manual 409 SMS_QUOTA_EXCEEDED comes once the overflow is used (NT-04).

## Known gaps (scheduled; not re-reported)

Pickup signature in the Collect dialog; "Add '…' to your price list" in the picker; the tax-inclusive change banner; template "Preview with ticket"; the no-JS approve form and nonce CSP; page `lang` from the shop locale; the trial SMS allowance; WhatsApp template sync; 80/100% SMS usage emails; the flaky `e2e/tests/fix-history.spec.ts` Back test (mocked suite, not run here).

## Test cases by acceptance criterion

Legend: ✅ pass · ❌ bug (test marked `test.fail`) · ➖ not tested here (reason in "What wasn't tested").

### §0 Permissions
| AC | Test case | Spec | Result |
|---|---|---|---|
| §0 table, B1–B3 | FD/T read the price list and parts (pickers) but get 403 on service create/edit/archive, import, export, template, part create; part cost omitted without `inventory.view_cost` | PL-06 | ✅ |
| §0 `pos.discount` | FD and T get 403 on price override, discount (patch and add); quantity edits allowed; custom line allowed (B4) | QL-02 | ✅ |
| §0 `customers.manage` | FD resets the public link; T gets 403 | PS-03 | ✅ |
| §0 settings | O/M see Price list, Receipts & printing, Notifications in Settings nav and by URL; FD/T don't (nav hidden, URL shows no access, API 403); FD 403 on print settings and terms; T 403 on templates and check-in | ROLE-01 | ✅ |
| §0 `tickets.view` | Technician sees the Print menu, can fetch print data and log a print | PR-03 | ✅ |

### §1 Price list
| AC | Test case | Spec | Result |
|---|---|---|---|
| PL1.1–3, PL1.6 | Owner creates a service in the New service dialog (price label "excl. sales tax"), edits the price, archives (hidden from list and search), shows archived, restores; audit `service.created/updated/archived/restored` | PL-01 | ✅ |
| PL1 edge | Price 0 shown as "Free"; empty state "Add your first service or import a spreadsheet" | PL-01 | ✅ |
| PL1.4, edge | Duplicate name + type/brand/model (model typed "iphone13 ") → 409 SERVICE_DUPLICATE "already exists for …"; model without type/brand → 400 | PL-02 | ✅ |
| PL1.2, B6 | PKR price with paisa → 400 | PL-02 | ✅ |
| PL1.5, B8 | Editing a price never changes an existing ticket line; audit has before/after | PL-02 | ✅ |
| PL2.1 | "13 screen iphone" finds the iPhone 13 service; another model hidden unless searched; accent/case-insensitive ("ECRAN" finds "Écran") | PL-03 | ✅ |
| PL2.2 | With the ticket's device, exact model ranks first, then same brand any model | PL-03 | ✅ |
| PL3.1 | Template CSV header matches the story's columns | PL-04 | ✅ |
| PL3.2–6 | `;` separator + BOM detected; unknown column reported once; per-row errors ("price 'abc' is not a number", device_type 'Mobile', unknown SKU), duplicate rows both errors; quoted separator OK; trailing empty rows ignored | PL-04 | ✅ |
| PL3.5 | Commit applies valid rows (2 created, 5 skipped); error CSV downloadable (header + `errors` column + 5 rows); linked part imported as INCLUDED; audit `pricelist.imported` | PL-04, PL-04b (UI wizard + download) | ✅ |
| PL3.8 | Re-importing the shop's own export → 0 create, 0 update, 0 error | PL-04 | ✅ |
| PL3 edge | Missing `name`/`price` columns → 400 CSV_INVALID; second preview after another commit → 409 STALE_RECORD | PL-04 | ✅ |
| PL3.7 | Export: UTF-8 BOM, `attachment; filename="price-list-YYYY-MM-DD.csv"`, archived rows with `active=false`, cells starting `=`, `+`, `-`, `@` prefixed with `'` | PL-05 | ✅ |
| PA1 | Parts: create/edit/archive/restore, SKU unique case-insensitive (409 PRODUCT_SKU_TAKEN), audits | PL-07 | ✅ |

### §2 Lines, totals and the quote
| AC | Test case | Spec | Result |
|---|---|---|---|
| LI1.1–2, B5 | Front desk types "13 screen" in the Quote panel picker and picks the service: the service line plus its INCLUDED part (price 0, `parentItemId`) and SEPARATE part are added | QL-01 | ✅ |
| LI1.3–5 | Quantity 3 recomputes the line; removing the service removes its included part, keeps the separate one; timeline `item_added/changed/removed` | QL-01 | ✅ |
| LI2 | Manager override 89.99 → 79.99 (Price match) then 10% discount (Goodwill) at qty 2: gross 15998, discount 1600, net 14398, tax 1278, total 15676; reason required; discount > line → 400 "Discount can't be more than the line amount"; audits; FD sees "was $89.99" and "−10%" | QL-02 | ✅ |
| LI3 US | 8.875% exclusive: 129.99 → tax 11.54; 19.95 × 3 → 5.31; 10.00 − 10% → 0.80; totals subtotal 198.84, discount 1.00, tax 17.65, total 216.49; ticket detail `quote.total` equal | QL-03 | ✅ |
| LI3 UK | Camden 20% inclusive: £129.99 → net 108.33 / VAT 21.66; £24 × 2 → 40.00 / 8.00; total £177.99, VAT £29.66; panel shows "includes VAT" | QL-04 | ✅ |
| LI3 PK, B6, R16 | Lahore: services 16% Rs 4,999 → tax Rs 800; GST 18% Rs 1,250 → 225; Rs 999 − 7% (69.93 → 70) → net 929, tax 149; every amount whole rupees; tax rows by rate descending | QL-05 | ✅ |
| DoD | Ticket, receipt print-data and public page show the same totals (UK: 175.49, VAT 29.24); public page for an inclusive shop shows Subtotal / Total then "Includes VAT" (decision M1 replaced R13's "no subtotal") | EDGE-01 | ✅ |
| LI4 | Ready still editable; Collected → 409 TICKET_CLOSED, `canEdit` false, picker hidden; reopen unlocks | QL-06 | ✅ |
| LI5, B9 | Estimate ticket shows "Estimate (approximate)"; Send quote → 409 QUOTE_EMPTY; "Turn estimate into a line" creates "Repair estimate" (SERVICES), shows "Original estimate $120", estimate becomes read-only (409) | QL-07 | ✅ |
| QA4 | After a sent quote, adding a line → `isOutOfDate`, banner "Changed since Q1 was sent", "Send updated quote" | QL-07 | ✅ |
| §2.4 edge | Stale `itemsVersion` → 409 STALE_RECORD | QL-07 | ✅ |
| §2.1 check-in | Service added at check-in arrives as a line; lines + rough estimate together → 400 | QL-08 | ✅ |
| QA1 | Send quote dialog shows total and "Valid until"; Send by SMS → SMS in the dev outbox with the `/s/{token}…#quote` link and "Reply STOP to opt out." (first US SMS, B29); ticket moves to Awaiting approval | QAP-01 | ✅ |
| QA2 | Anonymous iPhone-sized browser: "Hi Rosa" (no last name), $141.53, tick "I approve this repair for $141.53", name, confirm → "has been told"; ticket → In repair; revision APPROVED via SMS with IP and mobile UA; timeline `approval_requested`, `approval_decided`, `message_sent`, `status_changed`; staff panel "approved by link" | QAP-01 | ✅ |
| QA2.4 | Decline with reason: status unchanged, `declinedAt`, `quoteDeclined` and the `quote=declined` filter returns exactly that ticket | QAP-02 | ✅ |
| R8, QA2.6 | Q1 link after Q2: page shows the latest (Q2, $87.11) with the "updated" note; `linkedRevisionSuperseded`; deciding Q1 → 409; cross-origin decision → 403 (CSRF); approve without the tick → 400; approve twice → idempotent `alreadyDecided`, one decision | QAP-03 | ✅ |
| QA3 | Record approval by phone: note < 3 chars → 400; revision created with `sentVia NONE`, no IP, audit `quote.decision_recorded`; status not moved when the ticket isn't in the quote-sent status | QAP-04 | ✅ |
| QA1.4 / QA2.4 | Quote sent while Ready: not moved; approval then leaves Ready alone; closed ticket → 409 TICKET_CLOSED | EDGE-03 | ✅ |
| QA2.6 | Expired revision: public state EXPIRED, "expired on …", no Approve button, decision → 409 QUOTE_NOT_PENDING; declined badge cleared by a new revision | EDGE-02 | ✅ |

### §3 Photos
| AC | Test case | Spec | Result |
|---|---|---|---|
| PH1, R3 | Photo staged before the ticket exists is claimed by the create; second photo uploaded through the Photos card file input; "Photos (2)", "18 of 20 left"; timeline `attachment_added` | PH-01 | ✅ |
| PH4.2, DoD | Fixture JPEG with EXIF GPS, Make/Software and orientation 6: the served file (signed URL) **and the bytes on disk** have no APP1 Exif/XMP segment and none of the EXIF strings; rotated to 400×800; thumbnail ≤ 400 px; `nosniff`, `inline`, `image/jpeg`; storage keys contain no ticket number or file name | PH-01 | ✅ |
| PH4.1, PH4.6 | PDF renamed `.jpg` → 415 UNSUPPORTED_FILE_TYPE; SVG → 415; JPEG magic + PHP polyglot → 415/422; nothing stored | PH-02 | ✅ |
| B14 | 20 uploads OK, 21st → 409 ATTACHMENT_LIMIT_REACHED; Take photo / Add photos disabled with "20 photos per ticket" | PH-03 | ✅ |
| PH1.4, B15 | Only the "Show to customer" photo appears on the public page (and its signed URL serves); internal caption/id absent; `attachment_visibility_changed` | PH-04 | ✅ |
| PH3, B36 | T can't delete FD's photo (403); FD deletes own within 10 min (204); T's own photo aged 11 min → 409 ATTACHMENT_DELETE_WINDOW_PASSED; owner without reason → 400, with reason → 204; files purged by the worker (URL stops serving); tombstone with reason; audit + timeline | PH-05 | ✅ |
| PH4.5 | Signed URL valid ≤ 5 min; tampered signature → 403; extended `exp` → 403; correctly signed but expired → 403; same construction with a future expiry → 200 | PH-06 | ✅ |
| PH6 | Export ZIP: `customer.json` (messages with bodies, decision IP, attachments) + `files/` with 2 photos and 1 signature | EX-01 | ✅ |
| PH6, B17 | Erase: signature and flagged photo tombstoned, unflagged device photo kept, outbound message bodies/addresses `[erased]`, decision IP/UA blanked, public link 404 | EX-01 | ✅ |

### §4 Printing, §5 Signature
| AC | Test case | Spec | Result |
|---|---|---|---|
| SG1.3–4, SG1.6 | Staged signature claimed at check-in with terms v1 and signer name; a "dot" (< 2% ink) → 400; signature not deletable (409); timeline `signature_captured`; Signatures card "Terms v1"; receipt embeds the PNG and the name | SG-01 | ✅ |
| SG1.2 | `intakeSignature = REQUIRED` → check-in 400 SIGNATURE_REQUIRED | SG-02 | ✅ |
| SG1.5 | "Get signature" on the ticket: customer view, drawing with the mouse on the pad, Done → stored, "Terms v1" | SG-02 | ✅ |
| PR1.2, B19 | Defaults: Letter (US), A4 (UK/PK), thermal receipt, 57×32 label, after check-in Nothing; `@page{size:letter}`, `A4`, `80mm <n>mm` | PR-01, EDGE-07 | ✅ |
| PR1.3, B20 | Receipt: shop name, Code 128 barcode (`data-barcode-value="T-…"`), customer, IMEI last 4 only, "Passcode: On file", **never the PIN** (receipt HTML and print-data), quote total; UK VAT number; PK NTN + STRN | PR-01, EDGE-07 | ✅ |
| PR1.3 | Title "… – not a tax invoice", terms version number printed, QR code to the status page | PR-01b | ❌ BUG-01 |
| PR1.5 | Each open logs `printed` with copy 1, 2 … | PR-01 | ✅ |
| PR2.1–3 | Label: "Ali K." (no surname, phone or PIN), barcode, 57×32; 2×1 in after the setting; copies note | PR-02 | ✅ |
| PR2.1 | Urgent marker on the label | PR-02b | ❌ BUG-02 |
| PR5.1 | Print menu: Intake receipt, Device label enabled, Invoice disabled | PR-03 | ✅ |
| PR3.3, R11 | Burst of `T-<n>` + Enter with focus outside inputs opens the ticket; the same burst in a search box only types | PR-04 | ✅ |
| PR3.1, B18 | Search with another prefix (`FIX-<n>`) resolves the ticket | PR-04 | ✅ |

### §6 Notifications
| AC | Test case | Spec | Result |
|---|---|---|---|
| NT1.1–2, B27 | Ready for pickup → message PLANNED, sent by SMS (preferred) ≥ 60 s later, link in the outbox text | NT-01 | ✅ |
| NT1.2 | Ready then back to Received inside the delay → SKIPPED (STATUS_CHANGED), nothing in the outbox | NT-01 | ✅ |
| §6.8 | Quiet hours covering now → SCHEDULED for the quiet-hours end (shop time); not sent | NT-01 | ✅ |
| OP1.1, SEC3 | Unsigned webhook → 403; wrong signature → 403; unknown `webhookKey` → 404; signed " stop " → `serviceOptOutSms`, SERVICE and MARKETING WITHDRAWN events (INBOUND_KEYWORD); replay idempotent; the next update goes by email, never SMS | NT-01 | ✅ |
| OP1.3 | HELP → auto-reply "… repair updates … Reply STOP to opt out." | NT-01 | ✅ |
| OP1.2 | START clears the SMS opt-out (SERVICE GRANTED), marketing not re-granted | EDGE-05 | ✅ |
| OP2 | Inbound reply on the ticket (`message_received`, INBOUND message); "yes" doesn't approve the quote; unknown sender → Unmatched | EDGE-05 | ✅ |
| B29 | "Reply STOP to opt out." appended to the first SMS only | EDGE-06 | ✅ |
| B26 | UK mobile on a US shop: SMS excluded with a reason | EDGE-06 | ✅ |
| NT2 | Compose: default SMS, preview with segments; custom 188-char message → 2 segments, sent now, in the outbox, `message_sent`; 641 chars → 400; dialog shows "1 SMS · 136 characters · GSM-7" | NT-02 | ✅ |
| B21, §6.4 | PK: SMS request → 409 CHANNEL_NOT_AVAILABLE, `smsOffered` false, WhatsApp mode CLICK_TO_CHAT; compose = WhatsApp (MANUAL) then email, no SMS; manual SMS → 409; WhatsApp custom → TO_SEND with `https://wa.me/92…?text=` | NT-03 | ✅ |
| §6.4.1 | PK automatic Ready → WhatsApp TO_SEND with a wa.me link, listed in "Updates to send"; Mark sent → SENT_MANUALLY | NT-01 | ✅ |
| §6.9, B28 | Allowance 3 / overflow 2: two 2-segment manual SMS go (usage counts segments; quota level not OK), the third → 409 SMS_QUOTA_EXCEEDED | NT-04 | ✅ |
| OP1.5 | Email has the `/u/{token}` link and "Stop repair updates by email"; the page needs a button press (GET never opts out); POST sets `serviceOptOutEmail`; RFC 8058 one-click POST accepted; further email → 409 | NT-05 | ✅ |
| TM1.3, TM1.5 | Unknown variable / unbalanced braces / `links.approval` outside Quote ready → 400 TEMPLATE_INVALID; > 4 segments → 400 MESSAGE_TOO_LONG; preview counts GSM-7 161 → 2, smart quotes/emoji → UCS2, € counts 2; reset; audit | EDGE-04 | ✅ |

### §6.10 Public page, §7 Security, isolation
| AC | Test case | Spec | Result |
|---|---|---|---|
| PS1.2–3 | First name greeting and the customer-visible note; API JSON and the rendered page contain no last name, phone, email, IMEI, PIN, internal note, internal photo caption, other customers, shop/customer ids | PS-01 | ✅ |
| SEC1.5 | `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` on `/s/<token>` and `/api/public/s/<token>`; robots meta noindex | PS-01 | ✅ |
| SEC1.6 | The token never appears in the API log (`REAL_API_LOG`) | PS-01 | ✅ (when `REAL_API_LOG` is set) |
| SEC2.2 | 30 requests per token per minute then 429 with `Retry-After`; 20 invalid tokens from one IP then 429 | PS-02 | ✅ |
| PS2.2 | Reset → old link 404 PUBLIC_LINK_NOT_FOUND and "no longer valid"; timeline `public_link_revoked`; Copy link gives a new token | PS-03 | ✅ |
| PS1.4, B31 | Collected → "COLLECTED" + `linkExpiresAt`; `closedAt` aged 31 days → 404 and "expired / no longer valid" page | PS-03 | ✅ |
| SEC6, DoD | PK owner with US ids on 25+ new endpoints (services, products, items add/patch/delete, from-estimate, quote send/decision/revisions/preview, attachments list/patch/delete, print-data/log, messages list/compose/send, mute, link copy/reset, message retry/dismiss/link) → all 404, nothing changed; US staged upload can't be claimed by PK | ISO-S3 | ✅ |

### Accessibility and layout (DoD)
| Check | Spec | Result |
|---|---|---|
| axe WCAG 2.1 A/AA on Price list (services, parts, New service, Import), Receipts & printing, Notifications (6 tabs), ticket detail with Quote/Photos/Signatures, Send quote, Send update, Record approval, Print menu, receipt and label preview, check-in | A11Y-S3 | ✅ no violations |
| axe on the public page at 390 px (pending quote, approve form open, invalid link); no horizontal scroll at 390 and 1024 | A11Y-S3-public | ✅ no violations |
| 1024 and 1440: no horizontal page scroll on the pages and dialogs above; ellipsised text listed | LAYOUT-S3-1024/1440 | ✅ no horizontal scroll; 1024: "Not connected yet" ellipsised on Notifications → Channels (tooltip) |

## Full real suite (Sprints 1–3)

Final run (fresh reset, `REAL_API_LOG` set): **182 tests, all as expected** (180 pass, 2 expected failures BUG-01/BUG-02) in 12.0 min: 125 Sprint 1–2 tests + 57 Sprint 3 tests.

The first full run had 6 Sprint 1–2 failures (+2 not run after CAP-01 in its serial block). **None is a product regression**; five were test assumptions that Sprint 3 legitimately changed, one was my environment. Test-only updates, as in Sprint 2:

| Test | Cause | Change |
|---|---|---|
| `PC-05`, `CU-07`, `CU-07b` | Export is now a ZIP (PH6, B17) with `customer.json` (pretty-printed) and `files/`; the tests read the response as JSON text / expected `.json` | Read `customer.json` from the ZIP (`customerJsonFromExport` in `support/sprint3.ts`); expect `customer-<id>-<date>.zip`. `CU-07b` (internal notes in the export, A11-c) passes. |
| `TZ-01` | Hard-coded due dates Sun/Mon 6–7 Dec 2026 are now in the past (400 "Due date can't be in the past") | Use the next Sunday/Monday |
| `LAYOUT-S2-1024` | Expected the activity rail to the right at 1024; Sprint 3 moved the two-column breakpoint to 1280 (screens §18) | Check the right-hand rail only at ≥ 1280 |
| `CAP-01` | My `.env` had `SHOP_OWNED_LIMIT=50`; the test expects the default 3 | Removed the override (not needed by Sprint 3 specs); passes |

## What wasn't tested, and why

- **Twilio / Resend / R2 for real**: outbox providers and local storage only (tech lead: no live credentials). Resend Svix webhooks, Twilio status callbacks (delivery → DELIVERED/FAILED, fallback on permanent failure, "Send another way"), and the S3 adapter were not exercised.
- **WhatsApp API mode** (24-hour window, approved templates): needs an ACTIVE WhatsApp account and template sync (known gap).
- **Automatic SMS fallback at 100% quota** and the 80% banner: only the manual overflow/409 path was run (the automatic path needs another 60 s+ wait per case; 80/100% emails are a known gap).
- **5 automatic messages per ticket per day / 500 per shop per hour** guards, **DST** quiet-hours scheduling: unit-tested by the team; not driven here.
- **HEIC, > 50 MP and 15 MB+ uploads**: no fixtures of that size kept in the repo; the browser refuses HEIC by design (§18).
- **Logo upload** and **terms publishing UI** (API terms read only); **pickup signature** (known gap).
- **Check-in UI with Photos and Signature sections** (the API paths are covered; the 60-second hallway test needs people; Sprint 2's CI-01/CI-02 keyboard timings re-ran in the full suite).
- **Stale-tab banner for Sprint 3 writes** (BK4): Sprint 2's SS-02 two-tab test re-ran; uploads/sends from a stale tab were not.
- **Real printers / Safari / iPad**: print HTML and `@page` sizes checked in Chromium only.

## Retest after the fix round (2026-12-10, main 1290887 + this commit)

Full real-stack suite (Sprints 1–3), fresh reset, settings as in "How to run": **182 tests, 181 passed** on the clean run. The one failure, A11Y-S3, was investigated and fixed:

| Finding | Cause | Fix |
|---|---|---|
| CAP-01 failed on the first run | The how-to still listed `SHOP_OWNED_LIMIT=50`, which disables the cap the test checks | Removed from the how-to; passes |
| A11Y-S3 timed out after 5 minutes | The print preview iframe is now sandboxed without scripts (review L9). @axe-core/playwright injects into every frame regardless of axe's `iframes` option, and a script-less sandboxed frame never answers | The test removes the printout iframe before checking the two print pages (the printed document is checked by `@repairos/print`'s own tests) |
| A11Y-S3 then found `landmark-one-main` and `region` on the two print pages | The print layout has no app shell, so the page had no `main` landmark (a real, minor product bug hidden by the timeout) | `app/(main)/print/layout.tsx` wraps the page in `LayoutContent role="main"`; A11Y-S3 and the printing spec (27) pass, 12/12 |

| Bug | Status |
|---|---|
| BUG-01 receipt missing title wording, terms version, QR, "Quote to follow" | **Fixed** (PR-01b passes) |
| BUG-02 label missing the Urgent marker | **Fixed** (PR-02b passes; screenshot `pr-02b-label-urgent.png`) |
