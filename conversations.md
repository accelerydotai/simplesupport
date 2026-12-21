# Calls, ongoing requests and Resend email

SimpleSupport uses Resend by default for support email and requires an explicitly configured mailbox. [Experimental SendGrid support](#experimental-sendgrid) can also send and receive email. Install and pin the package using the [installation guide](phone-support-implementation.md#install-in-a-new-project).

## Decide what each service can do

| Component | Responsibilities |
| --- | --- |
| Public intake | Checks Twilio and Resend signatures, collects consent and keypad choices, serves the support form and queues email IDs. |
| Private worker | Looks up the application account, sends codes, verifies selections, responds to speech, stores media, and files GitHub issues and comments. Also binds incoming mail to forms and issues. |
| Private agent | Runs explicitly enabled application actions. An authorized principal has access to all enabled actions for every configured product. |

Enable the features in the consuming Terraform root. The [example root](example/deployment/main.tf) forwards the following variables to the bundled module.

```hcl
github_user_authorization  = true
enable_ai_voice            = true
enable_operator_forwarding = false
enable_email               = true
enable_email_receiving     = true
enable_email_replies       = true
support_mailbox            = "help@support.example.com"
agent_members              = ["serviceAccount:app-backend@PROJECT_ID.iam.gserviceaccount.com"]
```

- Set `enable_ai_voice` for products with `voice: { mode: 'ai' }`. Give each operator product a `forwardingRef` and keep `enable_operator_forwarding = true` wherever operators remain. Disabling forwarding removes its Terraform-managed secret. Keep it enabled when preserving existing forwarding credentials.
- Set `support_mailbox` to your exact email address and set each product’s `supportEmail` to its customer-facing fallback address. The example configuration reads the mailbox from `SUPPORT_MAILBOX`. Use separate mailboxes, webhook secrets and repositories or labels for test and production.
- `enable_email` provisions the Resend key used for verification codes and form invitations. For verification codes alone, leave `enable_email_receiving` off, omit `mailProductIds`, and use a sending-only key. Enable `enable_email_replies` when using `reply_by_email`.
- Verify the sending domain in Resend and disable link tracking for private form links. [Resend domain setup](https://resend.com/docs/dashboard/domains/introduction)
- Keep worker and agent routes behind Cloud Run IAM. For self-hosting, configure a shared `SUPPORT_INTERNAL_TOKEN` for intake-to-worker requests, a separate agent token, and HTTPS origins in `SUPPORT_WORKER_URL` and `SUPPORT_PUBLIC_URL`.

When upgrading an earlier preview, replace `enable_proton_mail` with `enable_email`, remove `mail_delivery` and `mail_sync_members`, and set `support_mailbox` explicitly. Enable `enable_email_receiving` for the inbox. Replace any SMTP credential with the Resend key and stop any old Bridge connector. Existing Resend forwarders can retain their configured destination and signing secret.

## Connect an application account

The application owns identity. It must have verified the email before registering it. Use the immutable application user ID. The caller's phone number is only a lookup key. A successful code challenge is required to hear titles. Treat these mapping actions as privileged backend operations and keep them out of caller-facing agents, prompts and browsers.

Enable `set_support_contact` and `link_issue` in the product's `actions`. The trusted backend calls `POST /support/internal/actions` on the authenticated **agent** service with a Cloud Run ID token and JSON. For example, register or update the contact after the app verifies the account.

```json
{
  "productId": "example",
  "action": "set_support_contact",
  "input": {
    "userId": "app-user-104",
    "contact": { "phone": "+15550100123", "verifiedEmail": "verified@example.com" }
  }
}
```

Send `"contact": null` for that user to revoke the mapping. Sync changes when an email, number or account changes. One phone maps to one account per product. A number already registered to another user returns 409. Revoke the old mapping before reassigning it.

For pre-existing issues and guest cases, have the backend establish ownership before linking.

```json
{
  "productId": "example",
  "action": "link_issue",
  "input": { "userId": "app-user-104", "number": 42 }
}
```

The worker automatically links new verified phone requests and submitted email forms where the verified email matches one account. For shared addresses use explicit linking after an independent account check. The mapping uses the GitHub issue's immutable ID and an account key scoped to the product, private repository and required labels. Changing that scope requires re-registering contacts and reviewing links. The service refuses to silently move a link between owners.

If you prefer live lookup, provide trusted worker callbacks in the configuration module. Return `null` for no unique match, a disabled account or an unverified email. Resolve `lookupSupportUser` from the signed caller number. The optional second callback receives an address only after a valid private form link is submitted. The directory hooks take precedence over the corresponding Firestore lookup.

```js
async function lookupSupportUser({ productId, phone }) {
  const account = await accounts.findUniqueByPhone(productId, phone);
  return account?.emailVerified ? { userId: account.id, verifiedEmail: account.email } : null;
}

async function lookupSupportUserByEmail({ productId, verifiedEmail }) {
  const account = await accounts.findUniqueByEmail(productId, verifiedEmail);
  return account?.emailVerified ? { userId: account.id, verifiedEmail: account.email } : null;
}
```

Here `accounts` is your own backend. Supply the functions on the default configuration export. Without a phone lookup or the built-in `set_support_contact` action, the product continues directly to the configured operator or automated assistant after consent.

## How calls work

1. Twilio sends a signed POST to `/support/voice/inbound`. Callers choose a product if needed, then press 1 to consent to recording and transcription. Declining ends the call with the support email. SimpleSupport persists consent before continuing.
2. With a GitHub account directory configured, press 1 for an existing request, 2 for a new linked request, or 3 for a new guest request. The first two paths send an eight-digit code to the verified address. Enter it on the keypad. Unknown and throttled numbers hear the same prompt. Codes expire in five minutes, allow three attempts and are single-use. Delivery is limited to one per minute and three per 15 minutes per verified address. The worker checks the mapping again before accepting the code.
3. The worker checks the private repository, labels, immutable issue ID and open state. The caller chooses a spoken title by menu position. It checks up to six linked issues at a time, skipping closed issues and pull requests. Press 9 to check another page, 0 for a new linked request, or 8 to finish. If the request closes or moves, the worker will not redirect the call to another issue.
4. Operator mode screens the receiving person before bridging. AI mode starts [dual-channel recording](https://www.twilio.com/docs/voice/twiml/recording) after the private menu. Twilio [collects speech and digits](https://www.twilio.com/docs/voice/twiml/gather) and speaks the reply. Set per-product `voice.instructions` and an optional top-level `voiceModel`. The voice model inherits `summaryModel` unless overridden. Both default to GPT-6 Luna with reasoning effort set to `none` for short structured responses. Choose a Responses API model that supports Structured Outputs when overriding either setting. GPT-Live uses a separate live audio session. Press 0 to end an AI call. The conversation is bounded to 20 responses and checks `maxCallSeconds` at each turn. Two silent turns end it. [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [GPT-Live](https://developers.openai.com/api/docs/models/gpt-live-1.2)
5. The worker stores the transcript privately. A verified follow-up adds one summarized comment with an IAM-protected Cloud Storage link. A guest or new call creates one issue. Grant the appropriate support staff object viewer access to the transcript bucket. GitHub repository access alone does not grant transcript access. If the selected issue is unavailable at write time, inspect the recording in Firestore and [replay](phone-support-implementation.md#replay-and-verification) after resolving the problem.

The linked JSON contains separate `caller` and `operator` channels. For automated calls the second channel is the assistant's audio. These are machine transcriptions. A caller can interrupt a spoken answer. Check the underlying recording before relying on unclear names or partial phrases while the audio is still available.

To supply your own conversation model, export a top-level async `replyToCaller({ product, instructions, issueTitle, history, speech, signal })`. Return `{ text, endCall }` with up to 600 characters of speech and a boolean. Keep replies short and honor the abort signal. The worker allows eight seconds for the reply. The default conversational model sees the current speech, up to six previous turns and the selected title. Verification codes, other issue titles, raw GitHub threads and agent tools are excluded. Transcription and summarization still use the worker's configured model. Review provider retention settings for audio, text and webhook logs.

The separate `supportVoiceSessions` collection holds temporary dialogue, selection and verification data. Normal completion clears it. A two-hour expiry timestamp gives [Firestore TTL](https://cloud.google.com/firestore/native/docs/ttl) a cleanup path for interrupted calls. TTL deletion is asynchronous. The challenge deadline is enforced in code. Permanent consent records and restricted transcripts use the retention policy in the deployment guide.

## Receive mail in Cloud Run

These steps configure Resend. See [Experimental SendGrid](#experimental-sendgrid) for the SendGrid setup.

1. For direct receiving, configure the mailbox’s domain or subdomain in Resend and leave `resend_forward_to` unset. To keep an existing mailbox provider, forward that exact address to a dedicated Resend receiving address and set `resend_forward_to` to the full destination. A username alone also works with the team’s managed `resend.app` subdomain. [Resend custom domains](https://resend.com/docs/dashboard/receiving/custom-domains) · [Resend receiving addresses](https://resend.com/docs/dashboard/receiving/introduction)
2. Set `enable_email` and `enable_email_receiving`, configure `mailProductIds`, and bootstrap the module. Get `resend_webhook` and `secret_ids` from `terraform output -json support`.
3. Create a webhook for **email.received** at `resend_webhook`. Populate the Secret Manager slots before deploying the image. [Create a Resend receiving webhook](https://resend.com/docs/dashboard/receiving/create-receiving-webhook)

   | Secret slot | Service | Value |
   | --- | --- | --- |
   | `resend-webhook-secret` | Intake | The webhook signing secret beginning with `whsec_`. |
   | `resend-api-key` | Worker | A full-access Resend key for receiving messages and sending invitations. |
   | `resend-reply-key` | Agent | A separate domain-scoped, sending-only key when staff replies are enabled. |

4. Send a message from a different address. Submit the emailed form, then reply to that thread. Verify the issue and follow-up comment.

### Forward from Proton Mail

Keep your existing Proton MX records. In Proton Mail settings, open **Forward and auto-reply** and add a rule for the exact configured support mailbox. Forward it to the Resend receiving address in `resend_forward_to` and confirm the rule from Resend’s Receiving tab. External forwarding disables Proton end-to-end encryption for mail to and from the forwarding address. [Proton forwarding instructions](https://proton.me/support/email-forwarding)

Intake [verifies the Svix signature](https://resend.com/docs/webhooks/verify-webhooks-requests) on the raw JSON and checks the destination before enqueueing a named Cloud Task. Only the provider email ID enters the queue. The authenticated worker [retrieves the message](https://resend.com/docs/api-reference/emails/retrieve-received-email), checks the destination again, requires the original `To` to match the exact support address and rejects explicit DMARC failures. It never downloads attachments. Cloud Tasks retries temporary failures. A successful webhook response means the event was queued or intentionally filtered. Check the mail queue and worker logs for processing failures. An authorized worker operator can replay a previously routed message by posting `{"emailId":"<Resend email UUID>"}` to `/support/internal/resend`. The normal filters and thread deduplication still apply.

For a host-managed deployment, set `SUPPORT_MAILBOX` and `SUPPORT_RESEND_RECEIVING=true` on intake and worker. Set `SUPPORT_RESEND_FORWARD_TO` on both when receiving forwarded mail. Set `SUPPORT_RESEND_WEBHOOK_SECRET` and `SUPPORT_MAIL_QUEUE` on intake. Preserve the exact request bytes in `req.rawBody` if middleware parses JSON. Set `SUPPORT_MAILBOX` and `SUPPORT_RESEND_API_KEY` on the worker and on a reply-enabled agent, using the privileges above.

## Experimental SendGrid

SimpleSupport can use Twilio SendGrid for verification codes, support form invitations, and staff replies, plus inbound email through Inbound Parse. This integration first ships in the `1.1.0-rc.1` preview. Test it on a dedicated dev mailbox before using it for customer traffic.

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@1.1.0-rc.1
```

1. Set `email_provider = "sendgrid"`, `enable_email = true`, and `support_mailbox` to your exact support address. Verify its sending domain in SendGrid. Populate `sendgrid-api-key` for the worker with a Mail Send API key. If you enable `enable_email_replies`, populate `sendgrid-reply-key` with a separate Mail Send key for the agent. [Mail Send API](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send)
2. To receive mail, enable `enable_email_receiving` and configure `mailProductIds`. Point the receiving hostname’s MX record to SendGrid. For direct receiving, use the support mailbox on that hostname. To keep Proton or another mailbox provider, use a dedicated receiving subdomain and set `sendgrid_forward_to` to the full address there. Configure forwarding for only your support mailbox and preserve the original `To` header. Leave `resend_forward_to` unset. [SendGrid Inbound Parse setup](https://www.twilio.com/docs/sendgrid/for-developers/parsing-email/setting-up-the-inbound-parse-webhook)
3. Bootstrap Terraform and set the Inbound Parse URL to the `sendgrid_webhook` output. Enable **Send Raw** and attach a security policy with signature verification enabled. Save the policy’s public verification key in the `sendgrid-webhook-public-key` slot. SimpleSupport accepts a PEM public key or the Base64-encoded public key returned by SendGrid. [SendGrid webhook security](https://www.twilio.com/docs/sendgrid/for-developers/parsing-email/securing-your-parse-webhooks)
4. Deploy, send a test from another account, submit the form, and reply to the same email thread. Verify the follow-up comment and a staff reply. When migrating an existing inbox, drain its pending mail tasks and review Terraform’s provider credential changes before switching the webhook or forwarding rule.

Intake verifies the timestamp and signature against the original multipart bytes. It requires the configured envelope recipient and original `To` address. At least one provider-reported SPF or DKIM pass must match the exact sender domain. Forwarding often changes the SPF identity, so forwarded mail generally needs a matching DKIM pass. This strict check can exclude legitimate senders whose mail uses a different signing subdomain.

The SendGrid webhook limit is 10 MiB, including MIME and attachments. Cloud Tasks carries the normalized sender, recipient, message IDs, subject, and up to 12,000 characters of text to the authenticated worker. Raw MIME and attachments stay out of tasks and tickets. Thread matching uses the original message IDs preserved in `References` or `In-Reply-To`. A client that drops those IDs may start a new request. SendGrid delivery acknowledgements are not retried after an ambiguous send because the original message may have been accepted.

For a host-managed deployment, set `SUPPORT_MAIL_PROVIDER=sendgrid` and `SUPPORT_MAILBOX`. Set `SUPPORT_SENDGRID_API_KEY` on the worker and, with a separate key, on a reply-enabled agent. Set `SUPPORT_SENDGRID_RECEIVING=true` on intake and worker for inbound email. On intake set `SUPPORT_SENDGRID_WEBHOOK_PUBLIC_KEY`, `SUPPORT_MAIL_QUEUE`, and `SUPPORT_SENDGRID_FORWARD_TO` when forwarding. Middleware must preserve the original multipart bytes in `req.rawBody` if it parses the request before SimpleSupport.

## Email thread lifecycle

- Only a single exact `To` match for the configured inbox qualifies. The worker ignores CC-only delivery, unconfigured aliases, conflicting delivery headers, automatic replies, lists, self-mail and messages with missing or invalid message IDs. The Resend API response limit is 10 MiB. Attachments stay out of tickets.
- The first message gets a UUID and an independent random link secret. The invitation sends a private `/support/request#…` link. The URL fragment stays in the browser until the form sends it in a POST body. Firestore stores a digest of the secret. The link expires after 48 hours. Reply to the original thread after expiry to request a new link. A sender can receive five invitations per hour.
- The form lists only products in `mailProductIds`. Include the issue in the form because the initial message stays in the mailbox. Opening a link cannot create an issue. Only submission creates the labeled issue. Reloading a submitted link shows confirmation without exposing any GitHub or account data. A submission with an uncertain outcome checks for the original marker before writing again.
- Later replies match the sender and `In-Reply-To` or `References`. The subject, issue numbers in text and arbitrary `Reply-To` fields cannot choose a target or recipient. The worker summarizes up to 12,000 characters of follow-up text as a comment on the same open issue. A new email without a known reference starts another thread. Handle replies to closed or relabeled issues manually.
- Resend assigns its own Message-ID to outgoing mail. If the mail client drops the earlier references, the cloud worker can [retrieve sent messages by ID](https://resend.com/docs/api-reference/emails/retrieve-email) for up to five recent, unresolved invitations or replies to that sender. It verifies both addresses and remembers the resulting Message-ID for later replies. This needs no additional webhook events. A response that omits every thread identifier starts a new request.
- `list_issue_comments` accepts `{ number, page? }` and returns up to 100 comments. `reply_by_email` sends an explicit message to the original sender on a linked open email issue. Ordinary GitHub comments remain internal. Reuse the same UUID and body on client retry. If a delivery is uncertain, check sent mail or the provider's delivery logs before attempting another send.

```json
{
  "productId": "example",
  "action": "reply_by_email",
  "input": {
    "number": 42,
    "requestId": "44c21729-cf47-4632-84fd-f524b44c13aa",
    "body": "Could you tell us which app version showed the blank preview?"
  }
}
```

## Verification

`npm test` exercises the public and private handlers, account ownership, signatures, pagination, replay, delivery failures and the original operator path. Set `FIRESTORE_EMULATOR_HOST` to run the same tests with a local Firestore emulator. `npm run test:integration` uses Docker, FFmpeg and FFprobe. It starts a disposable Firestore emulator, sends signed Resend and Twilio webhook fixtures, submits the form, returns by phone and checks the resulting comment and reply. GitHub, speech models and storage use test doubles. Use a development number and synthetic data for live provider checks before enabling customer traffic.
