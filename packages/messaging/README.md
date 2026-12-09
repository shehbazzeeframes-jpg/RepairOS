# @repairos/messaging

Provider-agnostic SMS and WhatsApp for customer notifications. Business code uses `MessagingProvider` only; the
vendor HTTP calls stay in the adapters. All adapters use `fetch` (no vendor SDKs: each vendor needs one POST for
sending, and webhook signature checks are a few lines of HMAC, so an SDK would only add weight).

| Adapter | Channel | Use |
|---|---|---|
| `OutboxMessagingProvider` | sms, whatsapp | development/test. Writes JSON to `<repo>/.outbox/` in the email outbox format plus `channel`, so `/dev/outbox` lists it |
| `TwilioSmsProvider` | sms | US/UK |
| `TwilioWhatsAppProvider` | whatsapp | free text in the 24 h window; templates via Content SID (`HX…`) |
| `MetaWhatsAppProvider` | whatsapp | Pakistan's main channel; template messages with parameters, free text in the 24 h window |

## Public API

```ts
import {
  // config (reads env; production refuses to start on missing keys)
  loadMessagingConfig, createMessagingProviders,       // → { sms: MessagingProvider | null, whatsapp: MessagingProvider | null }
  // interface and types
  type MessagingProvider, type OutgoingMessage, type SendResult, type WhatsAppTemplateRef,
  type WebhookRequest, type MessagingWebhookEvent, type StatusUpdateEvent, type InboundMessageEvent,
  type MessageStatus, MessagingSendError,             // .code (INVALID_RECIPIENT, RECIPIENT_OPTED_OUT, OUTSIDE_SESSION_WINDOW, …), .retryable
  isStatusProgression,                                // ignore out-of-order callbacks
  isWithinCustomerServiceWindow,                      // WhatsApp 24 h rule (5 min safety margin)
  // adapters (normally built by createMessagingProviders)
  OutboxMessagingProvider, TwilioSmsProvider, TwilioWhatsAppProvider, MetaWhatsAppProvider,
  listMessagingOutbox,                                // all outbox items incl. email, with channel
  // webhook security (pure functions)
  validateTwilioSignature, validateTwilioRequest, computeTwilioSignature,
  validateMetaSignature, validateMetaRequest, handleMetaVerification,
  // helpers
  countSmsSegments, toGsmFriendly, isGsm7,            // GSM-7 vs UCS-2, 160/153 and 70/67
  detectOptKeyword,                                   // STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT, START/UNSTOP, HELP
  renderTemplate, validateTemplate, templateVariables, NOTIFICATION_VARIABLES,
  // queue
  MESSAGING_QUEUE, SEND_MESSAGE_JOB, MESSAGING_JOB_OPTIONS, type SendMessageJobData,
} from '@repairos/messaging';
```

### Sending

```ts
const { sms, whatsapp } = createMessagingProviders(loadMessagingConfig());
const text = renderTemplate(shopTemplate, values, { escape: 'none', allowed: NOTIFICATION_VARIABLES });
if (text.unknown.length || text.missing.length) { /* refuse or log; never send half a message */ }

await sms!.send({ channel: 'sms', to: '+14155550100', body: text.text, reference: messageLogId });

// WhatsApp: free text only inside the 24 h window, otherwise an approved template
await whatsapp!.send(
  isWithinCustomerServiceWindow(customer.lastInboundAt)
    ? { channel: 'whatsapp', to, body }
    : { channel: 'whatsapp', to, template: { name: 'repair_ready', language: 'en', bodyParams: [name, ticketNo], twilioContentSid: 'HX…' } },
);
```

`send` throws `MessagingSendError`. The worker rethrows only `error.retryable` (rate limit, provider down) and marks
the rest final (`UnrecoverableError` in BullMQ), so a bad number is not retried and billed five times.
`RECIPIENT_OPTED_OUT` → mark the customer opted out. `OUTSIDE_SESSION_WINDOW` → resend as a template.

### Webhooks (API, later)

```ts
// Twilio: one POST route for status callbacks and inbound messages (form-encoded)
const req: WebhookRequest = { method, url: config.twilio.statusCallbackUrl /* the exact public URL */, headers, rawBody };
if (!provider.verifyWebhook(req)) return 403;
for (const ev of provider.parseWebhook(req)) { /* status → MessageLog (isStatusProgression); inbound → ev.keyword */ }

// Meta: GET handshake, then signed POSTs
const challenge = metaProvider.verifySubscription(req.query); // string → 200 text/plain, null → 403
```

- Keep the **raw body** (Nest: `rawBody: true`); Meta's signature fails on re-serialised JSON.
- Validate Twilio against the configured public URL, not `req.url` behind a proxy.
- Webhooks can repeat and arrive out of order: dedupe on `providerMessageId` + status, and use `isStatusProgression`.
- `keyword` on inbound events: `opt_out` → stop all non-essential messages to that number on that channel;
  `opt_in` → resume; `help` → reply with the shop name and phone. Only a message that is exactly the keyword counts.

## Sprint 3 additions

- `verifySvixRequest(secret, req, now)` / `computeSvixSignature` / `parseResendEvent`: Resend (Svix) email webhooks,
  replay window `SVIX_TOLERANCE_SECONDS` (5 min).
- Keyword set extended to the story's OP1 list: STOP family + `OPTOUT`, `REVOKE`; `YES` opts in; `INFO` is help.
  `detectChannelKeyword('whatsapp', body)` honours only STOP/UNSUBSCRIBE and START/UNSTOP on WhatsApp.
- Business rules (channel choice, quiet hours, quota, rendering with dotted variables, per-shop Twilio subaccounts) live in
  `@repairos/notifications`, which uses this package's providers.

## Environment

See `.env.example` → "Messaging". Summary: `MESSAGING_SMS_PROVIDER` (outbox | twilio | none),
`MESSAGING_WHATSAPP_PROVIDER` (outbox | twilio | meta | none), `MESSAGING_OUTBOX_DIR`, `TWILIO_ACCOUNT_SID`,
`TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` or `TWILIO_MESSAGING_SERVICE_SID`, `TWILIO_WHATSAPP_FROM`,
`TWILIO_STATUS_CALLBACK_URL`, `META_WHATSAPP_ACCESS_TOKEN`, `META_WHATSAPP_PHONE_NUMBER_ID`,
`META_WHATSAPP_APP_SECRET`, `META_WHATSAPP_VERIFY_TOKEN`, `META_WHATSAPP_API_VERSION` (default v23.0).

Development/test default each channel to the outbox. Any other `NODE_ENV` must name both channels explicitly,
refuses `outbox`, and refuses to start without the chosen providers' keys (and, for Twilio, the callback URL).

## Adding a local SMS gateway (Pakistan)

Twilio delivery to Pakistan is unreliable and costly, and PTA requires a registered sender ("masking") through a
local aggregator. The interface is vendor-neutral, so a local gateway is one more adapter:

1. Add `src/<gateway>.ts` with a class implementing `MessagingProvider` (`channel: 'sms'`, `name: 'pk-<gateway>'`;
   `name` accepts any string). `send` POSTs to the gateway with `fetch`, maps its response to `SendResult` and its
   errors to `MessagingSendError` codes (`retryable` for timeouts/5xx). Use `countSmsSegments` if the gateway does
   not report parts (Urdu is UCS-2: 70/67 characters).
2. If the gateway posts delivery reports, implement `verifyWebhook` (shared secret, HMAC or IP allow-list; whatever
   it offers) and map its statuses in `parseWebhook`; otherwise return `false` / `[]` and keep `statusCallbacks: false`.
   Inbound STOP on a masked sender usually does not exist: honour opt-out from WhatsApp and the shop's own records.
3. Add the name to `SMS_PROVIDERS` and its env keys in `loadMessagingConfig` (required in production), plus
   `.env.example` and the manual sandbox check below.
4. Routing by country (US/UK Twilio, PK gateway) belongs to the API: hold one provider per (channel, market) and pick
   by the shop's country. Nothing in this package assumes one global SMS vendor.

## Manual sandbox checklist (no live calls are made by the tests)

Run once per provider with test/sandbox credentials before enabling it for real shops; note the date and result in
the sprint QA doc.

**Twilio SMS**
1. Trial account or test credentials; verify your own phone as a recipient (trial). Set `MESSAGING_SMS_PROVIDER=twilio`,
   `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` (US: a 10DLC-registered number, or toll-free verified).
2. Expose the API (e.g. `cloudflared tunnel --url http://localhost:4000`) and set `TWILIO_STATUS_CALLBACK_URL` to the
   public webhook URL; set the same URL as the number's "A message comes in" webhook.
3. Send a 1-segment GSM text, a 2-segment text and an Urdu/emoji text; compare `num_segments` in the Twilio log with
   `countSmsSegments`.
4. See `queued → sent → delivered` callbacks arrive and pass `verifyWebhook`; change one byte of the URL to see a 403.
5. Reply `STOP`: Twilio blocks further sends with error 21610 → `RECIPIENT_OPTED_OUT`; reply `START` to undo.
6. Magic test numbers with test credentials: `+15005550001` (invalid → INVALID_RECIPIENT), `+15005550009` (not SMS-capable).

**Twilio WhatsApp**
1. Join the WhatsApp sandbox (Console → Messaging → Try it out → WhatsApp: send "join <code>" to +1 415 523 8886).
   `MESSAGING_WHATSAPP_PROVIDER=twilio`, `TWILIO_WHATSAPP_FROM=+14155238886`.
2. Free text after you messaged the sandbox (inside 24 h) → delivered. Wait > 24 h (or use a number that never wrote)
   → error 63016 → `OUTSIDE_SESSION_WINDOW`.
3. Create a Content template from an approved WhatsApp template, send it with `twilioContentSid` and body params.
4. Status callbacks (`sent`, `delivered`, `read`) and an inbound reply arrive with a valid signature.

**Meta WhatsApp Cloud API**
1. developers.facebook.com → app with the WhatsApp product → API setup: test number, add your phone as a recipient,
   create a system-user token. Set the four `META_WHATSAPP_*` keys, `MESSAGING_WHATSAPP_PROVIDER=meta`.
2. Webhook: callback URL = public API URL, verify token = `META_WHATSAPP_VERIFY_TOKEN`; Meta's "Verify and save"
   must succeed (GET handshake). Subscribe to the `messages` field.
3. Send the built-in `hello_world` template (language `en_US`, no params) → `wamid…`; then your own approved template
   with body params and a URL button param.
4. Reply from your phone, then send free text (inside 24 h) → delivered. Free text to a number that has not written
   for > 24 h → 131047 → `OUTSIDE_SESSION_WINDOW`.
5. `sent`/`delivered`/`read` statuses arrive, `X-Hub-Signature-256` validates; a request with a tampered body → 403.
6. Reply `STOP` → inbound event with `keyword: 'opt_out'` (Meta does not block automatically; we must).

## Scripts

`pnpm build` · `pnpm typecheck` · `pnpm lint` · `pnpm test` (all HTTP mocked).
