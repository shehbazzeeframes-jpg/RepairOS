# Sprint 7 import API notes (for the web wizard)

Story: `docs/stories/sprint7-beta-and-launch.md` §3 (IM3–IM5, G13–G18). Screens: `docs/screens/sprint7.md` §8
(contract asks 14–17). Every shape lives in `packages/contracts/src/imports.ts` (exported from `@repairos/contracts`);
import the schemas, don't copy them. The Sprint 4 product import already uses the names `ImportPreviewResponse`,
`ImportPreviewRow`, `ImportCommitResponse` and `ImportRowOutcome`, so the Sprint 7 versions are prefixed
`DataImport…`.

## Access

- Every route needs **`data.import`** (Owner, Manager). Front desk and technicians get 403. The UI can check
  `me.permissions.includes('data.import')`.
- **Read-only shops:** every POST (upload, check again, commit, resume, undo) is `402 SHOP_READ_ONLY` (global guard).
  The GET routes (history, detail, templates, rows, CSVs) keep working. Detail `undo.blockers` includes `READ_ONLY`.
- **Open-ticket import flag:** `kind = tickets` follows the `import.openTickets` feature flag of the caller's shop
  (`me.flags['import.openTickets']`; `pnpm flags:set`). When it is off, every ticket route is a **404**, including the
  template, the preview and its rows/check/CSV/commit, and the detail, errors CSV, resume and undo of a ticket batch.
  Env `IMPORT_OPEN_TICKETS` (`1`/`0`) is a development/test override ORed with the flag (default on there; production
  builds ignore it), and `FLAGS_FORCE_OFF=import.openTickets` wins over both. Note: in development/test the API may
  allow ticket imports while `me.flags` says off (the override is not reflected in `me.flags`).

## Endpoints

`:kind` is `customers` or `tickets`. Paths are in `IMPORT_PATHS`.

| Method + path | Body / query | Response |
|---|---|---|
| `GET /api/imports/:kind/template.csv` | n/a | CSV, UTF-8 BOM, `repairos-customers-template.csv` / `repairos-tickets-template.csv`, example rows for the shop's country |
| `POST /api/imports/:kind/preview` | multipart: `file` (≤ 4 MB) + optional text fields `mapping` (JSON `ImportMapping`), `existingMode` (`SKIP` default, or `FILL_EMPTY`), `statusMapping` (JSON `ImportStatusMapping`, tickets only) | 200 `DataImportPreviewResponse` |
| `POST /api/imports/previews/:previewId/check` | JSON `ImportRecheckInput` `{ mapping?, existingMode?, statusMapping? }` | 200 `DataImportPreviewResponse` with a **new** `previewId` ("Check again" without re-uploading) |
| `GET /api/imports/previews/:previewId/rows` | `?show=problems\|errors\|warnings\|all` (default `problems`), `q`, `cursor`, `limit` (≤ 100) | 200 `DataImportPreviewRowsResponse` `{ rows, nextCursor, total }` |
| `GET /api/imports/previews/:previewId/result.csv` | n/a | CSV (streamed): `row, outcome, messages,` then the file's own columns (passcode columns blanked), formula-escaped. Name `repairos-customers-dry-run-2026-12-26.csv` |
| `POST /api/imports/previews/:previewId/commit` | header `Idempotency-Key` (UUID, optional) | **202** `DataImportCommitResponse` `{ batchId, status: 'QUEUED' }` |
| `GET /api/imports` | `?kind=&cursor=&limit=` (≤ 100, default 25) | 200 `ImportBatchListResponse` `{ items: ImportBatchSummary[], nextCursor }`, newest first, last 12 months |
| `GET /api/imports/:batchId` | n/a | 200 `ImportBatchDetail` (poll every 2 s while `QUEUED`, `RUNNING` or `UNDOING`) |
| `GET /api/imports/:batchId/errors.csv` | n/a | CSV (streamed): `row, outcome, field, problem`. Value-free: no file data is kept after commit. Name `repairos-customers-import-errors-2026-12-26.csv`. **410 `IMPORT_ERRORS_PURGED`** once the batch's rows were purged (7 days after it finished) |
| `POST /api/imports/:batchId/resume` | n/a | **202** `ImportBatchDetail` (status `QUEUED`). Only a `FAILED` batch |
| `POST /api/imports/:batchId/undo` | JSON `{ version? }` (the detail's `version`; recommended) | **202** `ImportBatchDetail` (status `UNDOING`) |
| `POST /api/imports/:batchId/retry` | n/a | **202** `ImportBatchDetail`. Only a **stuck** batch (detail `canRetry`): its job is sent again (run, or undo where it stopped). Audited `import.retried` |
| `POST /api/imports/:batchId/cancel` | n/a | **202** `ImportBatchDetail`. Only a **stuck** batch (detail `canCancel`), see "Stuck batches". Audited `import.cancelled` |

### Errors

| Code | Status | When |
|---|---|---|
| `CSV_INVALID` `{ reason }` | 400 | not text, no header, no data rows, unclosed quote, > 200 columns |
| `FILE_TOO_LARGE` | 413 | > 4 MB (checked before the body is read) |
| `IMPORT_TOO_LARGE` `{ rowCount, maxRows }` | 413 | > 20,000 customer rows / > 2,000 ticket rows. The message reads "This file has 34,000 rows. Split it into files of up to 20,000." |
| `IMPORT_MAPPING_INVALID` | 400 | `mapping` / `statusMapping` isn't valid JSON or names an unknown field or column; commit of a preview with `canCommit: false` |
| `IMPORT_PREVIEW_EXPIRED` | 410 | preview older than 30 minutes, or another shop's preview id |
| `IDEMPOTENCY_KEY_REUSED` | 422 | the same key was used to commit another preview |
| `IMPORT_IN_PROGRESS` `{ batchId? }` | 409 | another import or undo is `QUEUED`, `RUNNING` or `UNDOING` in this shop (commit, resume, undo) |
| `IMPORT_RESUME_NOT_ALLOWED` | 409 | resume of a batch that isn't `FAILED`, or whose rows were purged (7 days after it stopped) |
| `IMPORT_NOT_STUCK` `{ batchId, stuckAfterMinutes }` | 409 | retry / cancel of a batch that isn't active, or changed less than `stuckAfterMinutes` ago (10; undo 15) |
| `IMPORT_ERRORS_PURGED` `{ purgedAt }` | 410 | errors.csv after the 7-day purge. The message says the details are no longer available |
| `PAID_BEFORE_NOT_ALLOWED` `{ maxMinor }` | 409 | a "Paid before RepairOS" tender (deposit, checkout, invoice payment) on tickets without an imported deposit (`maxMinor: 0`) or above what is left of it |
| `IMPORT_UNDO_BLOCKED` `{ blockers: ImportUndoBlocker[] }` | 409 | something blocks undo (same list as `detail.undo.blockers`) |
| `IMPORT_UNDO_EXPIRED` `{ until }` | 409 | more than 7 days after completion |
| `STALE_RECORD` | 409 | undo `version` doesn't match (reload the detail) |
| `SHOP_READ_ONLY` | 402 | any POST in a read-only shop |

## Preview (`DataImportPreviewResponse`)

- `previewId`, `expiresAt` (30 min), `fileName`, `separator`, `rowCount`, `dateOrder` (`MDY` US, `DMY` GB/PK).
- `encodingConverted: true` means the file wasn't UTF-8 and was read as Windows-1252. Show the "check accents" banner.
  A notice `ENCODING_CONVERTED` is also added.
- `columns[]`: `{ index, header, samples (≤ 3), field (current; null = Ignore), suggestedField, autoMatched, neverImported }`.
  `neverImported` marks passcode-like headers (passcode, PIN, pattern, password, unlock code…): lock the Selector on
  Ignore with `PASSCODE_COLUMN_MESSAGE`. The API forces those columns to Ignore even when a mapping says otherwise.
- `mapping`: the mapping used (send it back, edited, to `/check`).
- `mappingProblems[]`: sentences that block the commit, such as "Match a name or a phone column to continue.", a field
  used twice, or a status value without a mapping. When this list has mapping problems, rows are not evaluated
  (counts are 0).
- `notices[]` `{ code, level: info|warning, text }`: `PASSCODE_IGNORED`, `FULL_NAME_SPLIT`, `CONSENT_PROOF` (UK, when
  consent is mapped), `DATE_ORDER`, `ESTIMATE_TAX`, `DEPOSIT_NOTE`, `NO_NOTIFICATIONS`, `ENCODING_CONVERTED`.
- `statusValues[]` (tickets only): `{ value, key, rowCount, suggestedStatusId, mappedTo, closedOnly }`.
  - Send the choices back as `statusMapping: { [key]: statusId | 'SKIP' }`.
  - `key` is `statusValueKey(value)`; empty cells have `key: ''` (show "(empty)"). Empty cells default to the shop's
    first visible Open status.
  - `closedOnly` values (`CLOSED_STATUS_SYNONYMS`: Completed, Picked up, Collected, Cancelled, Closed, Refunded…) can
    only map to `SKIP`.
  - Only statuses in the OPEN, WAITING or READY categories are allowed.
  - A value with `mappedTo: null` blocks the commit.
- `counts`: `{ create, addDevice, fill, skip, merge, error, warning, createWithCustomer, devices, importable }`.
  - Customers use `create`, `addDevice`, `fill`, `skip`, `merge` and `error`; `devices` is the number of devices that
    will be created.
  - Tickets use `create` (existing customer), `createWithCustomer`, `skip` and `error`.
  - `warning` counts rows with at least one warning.
  - `importable` counts rows that will write something; the "Import {n} rows" button uses it.
- `ticketNumberPreview` (tickets): `{ from, to, fromLabel, toLabel }` ("T-1043 to T-1210") if committed now. Check-ins
  in between can shift it.
- `canCommit`: true when there are no mapping problems and at least one importable row.

### Rows (`DataImportPreviewRow`)

`{ rowNumber (the file's line number; header = 1), outcome, skipReason, mergeWithRow, existingCustomer {id,name,phone},
existingTicket {id,numberLabel}, addsDevice, display { name, phone, email, device, externalRef, statusName }, messages[]
{ field, level: error|warning, code, text } }`.

- `outcome` values: `CREATE`, `ADD_DEVICE`, `FILL`, `SKIP`, `MERGE`, `ERROR` (customers); `CREATE`,
  `CREATE_WITH_CUSTOMER`, `SKIP`, `ERROR` (tickets).
- `skipReason` values: `EXISTS` (customer already in the shop), `CLOSED_STATUS`, `ALREADY_IMPORTED` (with
  `existingTicket` → "Already imported (T-1042)").
- `field` in messages is the import field (e.g. `phone`, `imei`). Labels: `CUSTOMER_IMPORT_FIELD_LABELS` /
  `TICKET_IMPORT_FIELD_LABELS`.
- Selected message codes: `PHONE_INVALID`, `EMAIL_INVALID`, `IMEI_EXCEL`, `IMEI_LENGTH`, `IMEI_CHECK_DIGIT`,
  `IMEI_OTHER_CUSTOMER`, `SERIAL_INVALID`, `DEVICE_SKIPPED`, `DEVICE_TYPE_UNKNOWN`, `DEVICE_UNKNOWN`, `DEVICE_EXISTS`,
  `POSSIBLE_DUPLICATE`, `NAME_CONFLICT`, `TOO_LONG`, `REQUIRED`, `NO_CUSTOMER`, `DATE_INVALID`, `DATE_ORDER`,
  `DATE_FUTURE`, `DUE_PAST`, `REF_DUPLICATE`, `ALREADY_IMPORTED`, `STATUS_SKIPPED`, `STATUS_UNMAPPED`,
  `ASSIGNEE_UNKNOWN`, `AMOUNT_INVALID`, `AMOUNT_ROUNDED`. Codes added at commit time: `EXTERNAL_ID_TAKEN`,
  `HEAD_FAILED`, `STATUS_UNAVAILABLE`, `ASSIGNEE_INACTIVE`.
- `q` matches name, phone digits, email, old ticket number, device and row number.

## Batch (`ImportBatchSummary` / `ImportBatchDetail`)

Summary fields:

- `id`, `kind`, `status` (`QUEUED | RUNNING | COMPLETED | COMPLETED_WITH_ERRORS | FAILED | UNDOING | UNDONE`),
  `fileName`, `existingMode`, `version`.
- Counts: `rowCount`, `progressRows` (for "4,000 of 12,400"), `createdCount`, `updatedCount` (filled), `skippedCount`,
  `errorCount`, `warningCount`, `mergedCount`, `devicesCreatedCount`, `customersCreatedCount`.
- `ticketNumbers { from, to, fromLabel, toLabel } | null`.
- People and times: `createdBy { userId, name }`, `createdByName`, `createdAt`, `startedAt`, `completedAt`,
  `undoneAt`, `undoneBy`.
- `undoUntil`: completion + 7 days, for the list's "Until 2 Jan".
- `errorCsvUrl`: null when there are no errors, and once the rows were purged.
- `errorsPurged`: true once the 7-day purge deleted the batch's rows (errors.csv is then 410).

Detail adds:

- `mapping[] { index, header, field (label) | null }` ("Columns used").
- `statusMapping[] { value, statusId, statusName } | null`.
- `canResume` (FAILED, rows not purged).
- `errorsNote`: "Error details are no longer available: they were deleted on 2 Jan, 7 days after the import finished."
  (only when there were errors and they were purged), else null. Show it instead of the download link.
- `lastError`: the last problem, ready to show ("Undo was blocked: …", "Undo did not start. Nothing was deleted; you
  can try again.", "Undone, except 3 customers used while the undo ran: they were kept."), or null.
- `stuck`, `canRetry`, `canCancel` (see "Stuck batches"). `canRetry` / `canCancel` are false in a read-only shop.
- `undo`:
  - `{ allowed, until, blockers[], deletes { customers, devices, tickets } }`.
  - Each blocker is `{ code, count, text, examples[≤3] { id, label, href } }`. `code` values: `CUSTOMERS_USED`,
    `DEVICES_USED`, `TICKETS_CHANGED`, `LATER_TICKET`, `READ_ONLY`, `EXPIRED`, `NOT_COMPLETED`. `text` is ready to show.
  - The dialog must say that "Fill empty fields" updates are not undone. `deletes` counts only records the batch
    created.

`me.runningImport` (contract ask 17) is `{ batchId, kind, status, startedByMe }`. It is present only while the shop
has a `QUEUED`, `RUNNING` or `UNDOING` batch, and only for users with `data.import`. Use it for the frame toast and to
send a second tab to the running batch.

When a batch finishes, the person who started it gets an email: "Your import is done: 12,400 customers". It has
counts only and a link to `/settings/imports/:batchId`.

## Record fields elsewhere (contract ask 14)

- **Ticket detail** (`TicketDetail`): `externalRef` ("Previous system: #4512"), `importBatchId`,
  `originalCheckedInAt`, `importedDeposit { amountMinor, currency }` (badge "Deposit paid in previous system: $20.00"),
  `intakeRecorded` (false for imported tickets: "Intake checklist and signature: not recorded (imported)"). All
  optional in the schema.
- **Timeline:** a new item type `imported` `{ externalRef, originalCheckedInAt, importBatchId }` ("Imported from
  previous system (#4512)"). It is the first event of an imported ticket; there is no `created` event and no customer
  message. It is in the `status` filter.
- **Customer detail:** `externalId`, `importBatchId`. Imported consent events have `source: 'IMPORT'` (the screens'
  "IMPORTED"). `CONSENT_SOURCE_LABELS.IMPORT` is now "Imported from previous system", and the event date is the
  file's `marketing_consent_date` (or the import time).
- **Lists:** `GET /api/tickets?importBatchId=` (use with `view=all`) and `GET /api/customers?importBatchId=` ("View
  imported repairs / customers").
- **Search / scan:** `GET /api/search?q=4512` or `?q=%234512` matches `externalRef` exactly (case-insensitive). The
  ticket result has `externalRef` set. `exactMatch` points at that ticket; with a leading `#`, the old number wins
  over a RepairOS number. The ticket list `q` matches it too.
- **Payment method:** `OtherPaymentMethod.systemKey: 'PAID_BEFORE_REPAIROS'` (id `paid_before_repairos`, label "Paid
  before RepairOS").
  - The first ticket batch with deposits creates it, switched on. An owner-made method with the same name is adopted
    instead.
  - It can be switched off (PATCH with `active: false`) but not renamed or removed (400).
  - If the shop already has 8 methods, it isn't created; deposits are still noted on the tickets.
- **Reports:** imported tickets are left out of "Checked in" counts, turnaround medians and technician medians. The
  `tickets` and `technicians` definitions now say "Imported repairs aren't counted in check-ins or turnaround."

## What an import writes

**Customers.**

- `importBatchId` is set; `externalId` is set when the file has one and no other customer uses it.
- Phones are stored as E.164.
- Each granted marketing channel gets a consent event with source `IMPORT` (SMS + EMAIL by contact; PK also
  WhatsApp).
- Existing customers are matched by `external_id`, then phone, then email; a name alone never matches. They are
  never overwritten: Skip mode leaves them alone, and Fill mode sets empty fields only (and bumps `version`). A
  device the customer already has (same IMEI or serial) is not added twice.

**Tickets.**

- Each ticket gets a new gapless number, keeps `externalRef` and `originalCheckedInAt`, and `createdAt` is the import
  time.
- Due: the file's due date (date only → closing time), or else the shop's default turnaround.
- Status: the mapped status; `statusChangedAt` is the import time.
- No checklist, signature or photos are created.
- `accessories` → "Other" accessory + text.
- `estimate` → one CUSTOM line "Estimate from previous system", default services tax, no stock.
- `deposit_paid` → internal note + `importedDepositMinor`. It is never recorded as a payment.
- `internal_note` → internal note.
- Assignee: an active member by email, else unassigned with a warning.
- Customers are matched like the customer import; when there is no match, one is created from the row. Devices
  reuse a matching device of that customer (IMEI, serial, or brand + model), else a new one is created.
- **Rows naming the same new customer** (same customer ID, phone or email, also through a third row) get one
  customer (review S3). The first of them is `CREATE_WITH_CUSTOMER`; the others are `CREATE` with `mergeWithRow` = that
  row (show "Same customer as row 2"), so `counts.createWithCustomer` is the number of customers that will be created.
  A different name on a later row adds the warning `NAME_CONFLICT`. If one of the rows matches an existing customer,
  the others use it too. This holds across 500-row chunks.
- No passcodes are ever imported.

## Limits and file rules

- Upload ≤ 4 MB. Customers ≤ 20,000 rows, tickets ≤ 2,000 rows, ≤ 200 columns, cells ≤ 5,000 characters.
- Encoding: UTF-8 with or without BOM; anything else is read as Windows-1252. Separator: `,` or `;`. RFC 4180 quoting.
- Cells are trimmed. An exported `'=…` guard is undone on input. Every CSV the API produces escapes formula
  characters.
- Dates: `YYYY-MM-DD[ HH:mm]` or the market order (`MM/DD/YYYY` US, `DD/MM/YYYY` GB/PK), shop-local. A value that only
  works the other way round is an error.
- Money: symbols and thousands separators are allowed, and the value must be ≤ 1,000,000. PKR is rounded half-up to
  whole rupees with a warning.
- The preview is stored in Redis in 500-row chunks (30 min).
- The commit runs as a background job:
  - In 500-row chunks, one transaction each.
  - Resumable: a `FAILED` batch continues after its last committed chunk.
  - Only one import or undo runs per shop at a time.
  - Transports: Vercel Queue `repairos-import` on Vercel; the API's own BullMQ `import` worker with
    `QUEUE_TRANSPORT=bullmq` (`IMPORT_WORKER=0` turns it off).
- Batch rows are purged 7 days after the batch finishes. The batch itself keeps only counts.

## Stuck batches (review S5)

A batch is **stuck** when it is `QUEUED` or `RUNNING` and has not changed for 10 minutes (`IMPORT_STUCK_MINUTES`), or
`UNDOING` for 15 (`IMPORT_UNDO_STUCK_MINUTES`): its job was lost (a queue error after the commit) or the function
running it was killed. The detail then has `stuck: true`, `canRetry`, `canCancel`. Suggested UI: on the batch page,
"This import hasn't moved for a while." with **Try again** (`POST …/retry`) and **Stop import** (`POST …/cancel`).

- **Retry** sends the job again. Safe: chunks never write twice and one delivery runs at a time.
- **Cancel** frees the shop for other imports. The result depends on where it was:
  - `QUEUED` / `RUNNING` → `FAILED`: what was applied stays, **Resume** continues later;
  - `UNDOING` before anything was deleted → back to `COMPLETED` / `COMPLETED_WITH_ERRORS` (undo can be tried again);
  - `UNDOING` after deleting started → `UNDONE`, keeping what was not deleted yet (`lastError` gives the counts).
- Without anyone pressing a button, a sweeper (daily cron and the Pro plan's hourly cron; apps/worker
  `import-sweep`) re-sends stuck `QUEUED` / `RUNNING` jobs, resumes an undo that already started deleting, and puts back
  an undo that never started (`lastError` "Undo did not start. Nothing was deleted; you can try again."). Audited
  `import.recovered` (actor System).
- A repeated commit of a `QUEUED` batch (same preview or Idempotency-Key) also re-sends its job. A queue error right
  after the commit is logged and the commit still answers 202.

## Decisions taken in the API (for review)

- Undo runs in **steps**, each its own transaction, within the function time budget (review S5; it used to be one
  transaction for up to 20,000 customers, which could exceed the Vercel limit and stay `UNDOING` for ever).
  - **Ticket batches** (≤ 2,000 rows) are still undone in one all-or-nothing transaction: locks in the global order
    customers → tickets → devices → counter, blockers re-checked under them, then the deletes and the counter reset
    (only if no number was taken after the batch).
  - **Customer batches** (≤ 20,000): the first step re-checks the blockers and records `undoStartedAt`; then each step
    deletes up to 1,000 customers of the batch with their devices (`IMPORT_UNDO_CHUNK`), then the devices the batch
    added to existing customers. Each step locks the batch row, then the customers, then the devices, and re-checks
    "used" under the locks: a record used while the undo runs (a minute or so) is **kept**, not deleted. The batch ends
    `UNDONE`; `lastError` and the `import.undone` audit (`keptCustomers`, `keptDevices`) say what was kept.
- "Paid before RepairOS" (review N6) is limited server-side: per ticket, the sum of its imported deposits minus what
  was already taken with that method on the ticket (deposits) or on invoices billing it (refunds through it give it
  back). Checked under the ticket locks of the deposit, checkout and invoice-payment routes.
- The batch row is never locked inside a chunk. Progress and counts are recomputed from the rows in a short
  transaction after each chunk. A per-batch advisory lock stops two deliveries from running chunks at the same time.
- Audit entries `customers.imported`, `tickets.imported`, `import.undone`, `import.retried`, `import.cancelled` and
  `import.recovered` use entity type **Shop** (like `products.imported`), with the batch id in `after`. A new
  `ImportBatch` entity type would have needed an apps/web change (`ENTITY_LABELS`). They use a new audit group,
  `imports`.
- `ConsentSource` stays `IMPORT` (it already existed); only its label changed.
- The error CSV of a committed batch has row numbers and value-free reasons only. The dry-run CSV, which has the
  file's values, exists only while the preview does (30 min). This follows "no raw row data is kept after commit".
