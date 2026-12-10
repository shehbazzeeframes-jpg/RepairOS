# @repairos/print

Pure functions that turn typed input into complete, self-contained print HTML: inline CSS, `@page` size, a CSP meta
that blocks every network fetch, inline SVG barcodes (Code 128 via `bwip-js`) and QR codes (`bwip-js` `qrcode`). Nothing external is loaded, all user
text is HTML-escaped, and only raster `data:` URLs are accepted for the logo and signature.

| Template | Sizes |
|---|---|
| `renderIntakeReceipt(input, { paper })` | `thermal-80mm` (80 mm roll), `a4`, `letter` |
| `renderDeviceLabel(input, { size })` | `2x1in` (50.8 × 25.4 mm), `57x32mm` |

Samples (US Letter/USD, UK A4/VAT included, PK 80 mm/PKR, and labels): `docs/screens/sprint3/print-samples/`
(PNG + PDF). Regenerate with `pnpm --filter @repairos/print samples`.

## Public API

```ts
import {
  renderIntakeReceipt, type RenderReceiptOptions,   // { paper, thermalLengthMm? }
  renderDeviceLabel,
  type IntakeReceiptInput, type DeviceLabelInput, type ShopInfo, type Quote, type QuoteLine, type TaxLine,
  type ChecklistItem, type Money, type ReceiptPaper, type LabelSize,
  PAPER_SIZES,                                       // mm sizes and @page values
  code128, QUIET_ZONE_MODULES,                       // inline Code 128 SVG sized by module width
  qrCode, QR_QUIET_ZONE_MODULES, intakeReceiptTitle, // inline QR SVG (4-module quiet zone); title per country
  formatMoney, formatDateTime, formatDate, formatShortDate, escapeHtml, safeImageDataUrl,
  SAMPLE_RECEIPTS, SAMPLE_LABELS,                    // fictional fixtures for previews and tests
} from '@repairos/print';
```

Input notes (the API maps its records to these):

- **Money**: a number is integer minor units in `shop.currency`, formatted with `Intl` in `shop.locale` (PKR shown
  without decimals); a string is printed as given (already formatted by the caller). Tax lines with
  `included: true` print as "Includes VAT 20% £24.83" and are not added.
- **Dates**: `Date` or ISO strings, shown in `shop.timeZone`.
- **Device passcode**: only `'on_file' | 'none' | 'not_provided'`; the passcode itself is never printed.
- **Tax id**: `shop.taxId = { label: 'VAT No.' | 'NTN' | …, value }`, printed only when present.
- **Signature**: `signature.imageDataUrl` (PNG/JPEG/WebP data URL from the signature pad) or a blank line to sign.
- **Receipt title** (PR1.3): from `shop.country` — US "– not an invoice", GB "– not a VAT invoice", PK "– not a sales
  tax invoice", otherwise "– not a tax invoice".
- **Status URL**: printed as text under "Track your repair"; with `ticket.statusQrCode` also as a QR code (header of
  A4/Letter, above the link on 80 mm).
- **Terms version**: `termsVersion` prints "Terms and conditions (version n)".
- **No quote yet**: `quoteToFollow: true` (and no `quote`) prints "Quote to follow".
- **Label**: `priority: 'Urgent'` prints an inverted URGENT marker next to the ticket number.

## Printing

- Browser: load the HTML into a hidden iframe (`srcdoc`) and call `iframe.contentWindow.print()`. The CSS sets
  `@page { size; margin: 0 }`; tell users to pick the matching paper and "Margins: none" once.
- PDF (API or worker): Playwright/Chromium `page.setContent(html)` → `page.pdf({ preferCSSPageSize: true })`.
- **Thermal page length:** CSS cannot size a page to its content, so the 80 mm receipt defaults to `80mm 297mm`.
  For one continuous receipt, measure once and re-render: height of `.roll` in px × 25.4 / 96 →
  `renderIntakeReceipt(input, { paper: 'thermal-80mm', thermalLengthMm })` (the tests and sample script do this).
  Most ESC/POS drivers also have a "paper reduction / trailing blank" setting that skips white space at the end.
- Barcodes are sized from the module count (0.4 mm narrow bar on receipts, 0.45 mm on labels, never below 0.25 mm)
  with a 10-module quiet zone, so 203 dpi printers and handheld scanners read them.

## Tests

`pnpm test` runs snapshot, escaping (`<script>` in every field stays text), barcode (SVG present, encoded value =
ticket number, identical to bwip-js' rendering of that value) and formatting tests, then renders every template in
the preinstalled Playwright Chromium (never `playwright install`): page size from the PDF MediaBox, one page,
no element past the page width (labels: nor height), no network requests (an injected external `<img>` is blocked
by the CSP), and long unbroken text does not widen the page.

## Scripts

`pnpm build` · `pnpm typecheck` · `pnpm lint` · `pnpm test` · `pnpm samples`
