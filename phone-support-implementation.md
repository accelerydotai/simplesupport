# SimpleSupport implementation

SimpleSupport 1.0 supports verified returning callers, automated conversations and [email through Resend](conversations.md#receive-mail-in-cloud-run). See [Calls, ongoing requests and Resend email](conversations.md) for account mapping, provider settings, the support form and development inbox isolation.

SimpleSupport is a versioned Node.js package embedded by each product. The package also ships a Terraform module that provisions the support services in an existing Google Cloud project. Run the webhook intake, recording worker, and agent API as separate Cloud Run services. Each deployment owns its phone configuration, credentials, data, and ticket destinations.

The host supplies a versioned configuration module and a container image. It can run the bundled entry point or mount `createSupportHandler(config)` at the root of its HTTP application. Each instance selects the intake, worker, or agent role through `SUPPORT_ROLE`. The Terraform module sets the runtime environment, service identities, and IAM permissions. Credentials are added as Secret Manager versions outside Terraform state.

## Configure each product

In `support.config.mjs`, keep a versioned product registry with a stable product ID, spoken name, aliases, support email, forwarding destination reference, and ticket destination and label. Point each Twilio number’s webhooks to its owning product deployment. When one deployment handles several products, map the number to its allowed products and use a short keypad menu. On a dedicated number, select its product directly. Keep phone destinations and credentials in Secret Manager. The caller, transcript, and model cannot choose a destination outside the registry.

## Call flow and consent

1. Twilio sends the inbound call webhook to Cloud Run. Validate the Twilio signature with the configured webhook signing credential. Select the product before playing the consent prompt.
2. Play “To speak with support, press 1 to agree to have this call recorded and transcribed for your support case. To decline, press 2. You can also email us at [product support address].”
3. Accept only an explicit 1 for the current call and prompt. Write consent durably before continuing. If the write fails, play the email fallback and end the call. For 2, replay the address and hang up. Repeat the prompt once on invalid input or silence, then play the fallback and hang up. No audio capture, transcription or forwarding takes place on those paths.
4. With a configured account directory, ask whether this is an existing request, a new linked request or a guest request. Verify the account with a code sent to its previously verified email before reading any titles. Only the verified user's open, labeled GitHub issues qualify. Revalidate the selected issue on selection and before posting the comment. Verification and the issue menu precede recording. [Account setup and call flow](conversations.md#connect-an-application-account)
5. AI products start dual-channel recording, collect speech and play short responses from the worker. The host can supply its own model callback. Operator products dial the configured phone using dual-channel recording from answer. Have operators agree to the workflow before taking calls. Use a short ring timeout and a press-to-accept prompt before bridging. If no operator accepts, announce the support email and hang up. The worker deletes recordings for unaccepted operator legs directly from Twilio.

Store the call ID, product ID, choice, UTC timestamp, prompt version, and exact wording in a restricted Firestore consent record. Save the recording ID against the call when the callback arrives. Track declined or timed-out calls as operational outcomes without storing their conversation. The recording and transcript usually begin after the keypad choice and the audio expires after 30 days, so keep the consent record independently. Retain consent records and transcripts indefinitely. Keep consent records in Firestore without a TTL and transcripts in a private bucket without an age-based deletion rule. Restrict access and include both in the product’s backup and restore plan. Keep the 30-day deletion rule scoped to raw audio. Have counsel review the prompt, consent requirements, and email-only fallback for the jurisdictions served.

## Recording and ticket processing

1. Accept and validate Twilio’s completed-recording callback. Match the recording to a known, consented call. Queue the download in Cloud Tasks and use the recording ID as the processing key. Cloud Tasks invokes the worker with an OIDC token.
2. Fetch the media using Twilio credentials and upload it to a private Cloud Storage bucket. Verify the object before deleting the Twilio copy. Retry and alert if cleanup fails. Use a 30-day age-based delete rule, disable soft delete and object versioning on the audio bucket, and verify that backups do not retain audio. Lifecycle deletion is asynchronous. Use a scheduled sweeper if the retention policy requires tighter timing.
3. Eventarc invokes the authenticated worker when the audio object is finalized. FFmpeg splits the caller and operator channels into mono segments of up to ten minutes. The worker sends each segment to OpenAI transcription. The default model is `gpt-transcribe` and the host may configure a different model. Save the transcript in the separate private bucket configured for indefinite retention. Keep access to audio and transcripts restricted and avoid writing them to application logs. Confirm the provider’s retention settings because sending audio for transcription can create a separate copy outside the bucket.
4. Generate a short summary with the reported issue, requested outcome, and any commitments. Treat the transcript as untrusted input. File the summary in a dedicated private GitHub support repository with a product label, or configure an adapter for Quackback. Keep raw media, transcripts, and unnecessary personal information out of tickets. The GitHub adapter uses an App installed on the configured private repository with Issues write access. Authorize a public App through GitHub Device Flow or supply credentials for a product-owned App. A host may supply the `ticketAdapter` interface for a destination such as Quackback.
5. A new request creates an issue. A selected existing request receives a comment with a private transcript link. GitHub issue and comment bodies carry a recording marker. Track each stage in Firestore, serialize processing per recording ID and reconcile an uncertain write against the same destination. A second write requires operator confirmation as described below.

## Agent capabilities

Each product explicitly enables action names in its `actions` array. Built-in GitHub actions are `get_issue`, `list_issue_comments`, `create_issue`, `comment_on_issue` and `update_issue`. The private backend can also enable [`set_support_contact`, `link_issue` and `reply_by_email`](conversations.md#connect-an-application-account). Issue creation adds the configured product label and any `ticket.additionalLabels`. Reads and mutations require all those labels and exclude pull requests. The registry selects the repository and labels.

Register custom actions with `defineSupportAction({ name, description, input, run })`. Use a Zod input schema and add the definition to the deployment's top-level `actions` array. A custom action can replace a built-in definition by name. Its handler receives validated input and a context with product ID and name, plus a scoped `issues` client for GitHub products. A custom ticket destination can expose host-defined actions. [Example config](example/support.config.mjs)

The agent service accepts Cloud Run ID tokens from principals in `agent_members`. Each authorized principal can access the enabled actions for every product in the deployment. Deploy separate instances when products require separate caller access.

| Method | Route | Contract |
| --- | --- | --- |
| GET | `/support/internal/capabilities?productId=example` | Returns `{ capabilities }` with action names, descriptions, and JSON Schema inputs. |
| POST | `/support/internal/actions` | Accepts `{ "productId": "example", "action": "get_issue", "input": { "number": 42 } }` and returns `{ result }`. |

Hosts that already authenticate and authorize requests can use `createSupportAgent(config)` directly and call `capabilities(productId)` or `run(productId, action, input)`. The telephone pipeline never supplies its transcripts to these actions. Action calls run once per HTTP request, so callers should check the issue before retrying a create or comment after a timeout.

For a custom ticket adapter, set `ticket: { type: 'custom', destination, label }` on the product and implement async `create({ product, title, body, marker })` and `find({ product, marker, since })`. Persist the marker verbatim, return `{ url, number? }` with an HTTPS URL, and return `null` from `find` only if no matching ticket was found. The host handles the provider's credentials and restricts access to its destinations.

## Release to GitHub Packages

The [publish workflow](.github/workflows/publish-package.yml) publishes `@accelerydotai/simplesupport` to npmjs.com and GitHub Packages. Bump the version in `package.json` and `package-lock.json` and push to `main`. After testing the source, the workflow creates the matching Git tag if needed, publishes to GitHub Packages, and attaches the same archive to the public GitHub Release. It publishes that archive to npmjs.com, checks its integrity against the GitHub Release, and installs it from the public registry. A push to `main` with the existing package version skips publication. [GitHub Packages npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry)

Follow the [npm release policy](https://github.com/accelerydotai/simplesupport/blob/main/AGENTS.md#npm-releases) when choosing a version. Prereleases such as `1.0.0-rc.1` go to `next`. Once the release is production-ready, push the distinct stable version to `main`. The workflow checks that stable release commits are on `main` before publishing to `latest`. [npm distribution tags](https://docs.npmjs.com/adding-dist-tags-to-packages)

To retry a release, run the workflow on `main` with its existing `release_tag`. The workflow reuses the published version and checks that the archives match. Tag pushes and branches named `publish/<tag>` can also trigger releases. To attach only the tarball for an existing GitHub Packages version, push a branch named `download/<tag>`.

### Configure npm trusted publishing

In the npm package settings, add a GitHub Actions trusted publisher for organization `accelerydotai`, repository `simplesupport`, and workflow filename `publish-package.yml`. Leave the environment blank and allow `npm publish`. Run a release within two days to validate the connection. The workflow authenticates directly to npmjs.com through GitHub Actions OIDC. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Install in a new project

Use Node.js 22 or newer. Install the pinned version from the public npm registry. Include Zod if you use the sample custom action.

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@1.0.0 zod@4
```

Use the default npm registry for the `@accelerydotai` scope. This alias preserves the `simplesupport` import and the `node_modules/simplesupport/terraform` module path.

### Install from GitHub Releases

The same version is available as a public tarball without registry credentials.

```sh
npm install --save-exact simplesupport@https://github.com/accelerydotai/simplesupport/releases/download/v1.0.0/accelerydotai-simplesupport-1.0.0.tgz zod@4
```

### Install from GitHub Packages

For an authenticated registry install, add these lines to `.npmrc` in the application root. Keep the token reference literal in the file.

```ini
@accelerydotai:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` in your shell to a GitHub personal access token (classic) with `read:packages` and access to the package. Install the pinned version under the local `simplesupport` alias so application imports and the Terraform source path stay the same. Add Zod for the sample custom action. [GitHub Packages authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry#authenticating-to-github-packages)

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@1.0.0 zod@4
```

### Configure the installed package

Copy the installed example config and Terraform root into the application. Use the current consumer Dockerfile for either install method.

```sh
mkdir -p infra/support
cp node_modules/simplesupport/example/support.config.mjs ./support.config.mjs
curl -fsSL https://raw.githubusercontent.com/accelerydotai/simplesupport/main/example/Dockerfile.consumer -o Dockerfile.support
cp node_modules/simplesupport/example/deployment/main.tf ./infra/support/main.tf
```

1. Set `support_mailbox` in Terraform or provide `SUPPORT_MAILBOX` on a self-hosted deployment when using the example config. Edit `support.config.mjs` with the incoming Twilio number, support email, forwarding reference, business hours, private GitHub repository, and existing issue label. The forwarding phone number goes in Secret Manager.
2. In `infra/support/main.tf`, change the module's `source` to `"../../node_modules/simplesupport/terraform"`. Keep the `support` output so deployment can read the resource names.
3. Add `infra/support/terraform.tfvars` with the target `project_id` and `twilio_account_sid`. To use a public GitHub App, set `github_user_authorization = true` before bootstrapping Terraform. Set `agent_members`, `operator_members`, and `notification_channels` as needed.
4. Commit the npm lockfile. Exclude `node_modules`, `.git`, local Terraform state, and credential files with `.dockerignore`. For GitHub Packages installs, commit the token-reference `.npmrc` and keep it in the Docker build context. The support image runs the installed `simplesupport` executable using your `support.config.mjs`.

For direct integration into a Node HTTP server, import `createSupportHandler` from `simplesupport` and mount it at the application root. The supplied Dockerfile is ready for the separate support services.

## Upgrade to 1.0

1. Use Node.js 22 or newer. Pin the new package and regenerate the lockfile. Keep the existing Terraform state and review the plan before applying.
2. Deployments upgrading from 0.1.x need to set up the `twilio-webhook-keys` Secret Manager slot and Twilio SharedKey rules for both Voice and recording callbacks. Keep the Twilio recording API key for media access. Coordinate the webhook signing switch with the rollout and verify both callbacks afterward. [Twilio webhook signing setup](#configure-and-rotate-twilio-webhook-signing-keys)
3. Keep the current repository, labels, and GitHub authorization mode when carrying over deployment settings. To adopt a public GitHub App, set up its authorization database and complete Device Flow before enabling it in the deployed worker. [Public GitHub App setup](#use-a-public-github-app)
4. For email or caller verification, supply `support_mailbox` explicitly and configure Resend. If you ran an earlier preview with Proton SMTP or Bridge, replace the legacy Terraform inputs and use the signed Resend webhook for incoming mail. [Email migration and setup](conversations.md#receive-mail-in-cloud-run)

## Deploy

Use an existing billed Google Cloud project, a Twilio number, and an OpenAI project. Choose the manual steps below or [deploy from GitHub Actions](#deploy-from-github-actions). The manual commands use `infra/support` and `Dockerfile.support` from the install walkthrough. In a SimpleSupport checkout, use `example/deployment` and `example/Dockerfile` instead.

1. Authenticate Terraform with Google Application Default Credentials for the target project. Run `terraform -chdir=infra/support init`.
2. Run `terraform -chdir=infra/support apply` with `image` unset for the initial bootstrap. This provisions an Artifact Registry repository, named Firestore database, audio and transcript buckets, Cloud Tasks queue, service accounts, and Secret Manager slots. Use a shared state backend when multiple operators manage the deployment. Run `terraform -chdir=infra/support output support` to see the resource names.
3. Add the secret versions from the `support.secret_ids` output. Use `gcloud secrets versions add SECRET_ID --project PROJECT_ID --data-file=FILE` for each slot. [Set up Twilio webhook signing](#configure-and-rotate-twilio-webhook-signing-keys) and enable authentication on Twilio recording media. Use a media API key with recording read and delete access. [Authorize a public GitHub App](#use-a-public-github-app) or fill the separate worker and agent slots for a product-owned App. The `installations` map for a product-owned App uses lowercase `owner/repo` keys. [GitHub installation tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)
4. Use the `support.artifact_repository` output as the image prefix. From the project root, build and push the consumer image with `docker buildx build --platform linux/amd64 -f Dockerfile.support -t IMAGE_URI --push .`. For a GitHub Packages install, also pass `--secret id=github_packages_token,env=NODE_AUTH_TOKEN`. Docker mounts the registry token during dependency installation. Configure Docker for the Artifact Registry hostname with `gcloud auth configure-docker REGION-docker.pkg.dev` before pushing. Apply again with `terraform -chdir=infra/support apply -var="image=IMAGE_URI"`, using the pushed digest reference when available. The second apply creates Cloud Run services and the storage finalization trigger. For a new project, rerun the apply if Eventarc is still provisioning its service identity.
5. Set the phone number's incoming Voice webhook to the `support.twilio_voice_webhook` output using POST. Run a test call through intake, consent, operator acceptance, and the recording callback. Staff the support mailbox and arrange operator consent before enabling production calls. After rotating secret versions, roll out a new Cloud Run revision so running instances pick up the change.

| Secret slot | Value |
| --- | --- |
| `twilio-webhook-keys` | JSON object keyed by Twilio SharedKey ID, with a `secret` and optional `algorithm` for each key. The algorithm defaults to `HMAC_SHA256`. |
| `forwarding` | JSON object mapping forwarding references to E.164 numbers when operator forwarding is enabled. |
| `resend-api-key` | Provider credential for verification codes and form links. The private worker also needs Resend read access when using [cloud email delivery](conversations.md#receive-mail-in-cloud-run). |
| `resend-webhook-secret` | Signing secret for the intake service's `email.received` webhook. Provisioned when `enable_email_receiving` is enabled. |
| `resend-reply-key` | Separate domain-restricted sending key for the private agent when using `enable_email_replies`. |
| `sendgrid-api-key`, `sendgrid-reply-key`, `sendgrid-webhook-public-key` | Mail Send credentials and the Inbound Parse verification key for [experimental SendGrid](conversations.md#experimental-sendgrid). |
| `twilio-media` | JSON object with `keySid` and `keySecret`. |
| `openai-api-key` | The OpenAI project API key, with no trailing newline. |
| `github-worker`, `github-agent` | For a product-owned App, a JSON object with `appId`, `privateKey` (PEM text), and `installations`. Each installation token is restricted to one repository with Issues write access. |

The deployment enables daily Firestore backups with four weeks of backup retention and point-in-time recovery. The transcript bucket has object versioning and seven-day soft delete. To recover transcripts, restore the required object generations. To recover Firestore, restore to a new database and test replay with the worker before switching traffic. Keep any additional backup or replication limited to Firestore and transcripts. [Firestore backups](https://docs.cloud.google.com/firestore/native/docs/backups)

## Configure and rotate Twilio webhook signing keys

In SimpleSupport 1.0, Voice and recording webhooks require a Twilio SharedKey signature. The `twilio-webhook-keys` secret replaces the webhook Auth Token setting from `0.1.1`. Configure at least one key and its algorithm using the JSON map below. In a host-managed deployment, set `SUPPORT_TWILIO_WEBHOOK_KEYS` to this value. Use the recording API key in `twilio-media` for downloads and deletion. [Twilio SharedKeys](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys)

```json
{
  "webhooks_sharedkey_aaaaaaaaaaaaaaaaaaaaaaaaaa": {
    "secret": "SECRET_FROM_TWILIO",
    "algorithm": "HMAC_SHA256"
  }
}
```

1. Create a SharedKey in Twilio. Before deploying the intake service, add the JSON map to the Terraform secret slot `support.secret_ids["twilio-webhook-keys"]`.
2. Create a Twilio Setting with `signature.type = "SHARED_KEY"`, the key ID, and `HMAC_SHA256`. Use `{"source":"INLINE","value":{"scheme":"NONE"}}` for `auth` because the intake authenticates the webhook by signature. Point a `PREFIX_MATCH` Rule at the exact HTTPS prefix in `support.twilio_voice_prefix`. It ends in `/support/voice/` and covers the inbound route, the TwiML actions, and the recording callback. Review existing exact-match Rules because they take precedence over the prefix. [Twilio webhook Rules](https://www.twilio.com/docs/usage/webhooks/webhook-rules)
3. A matching Setting controls retries. To preserve recording retries, give `/support/voice/recording` an `EXACT_MATCH` Rule with the same signature settings. Set `connection.retryPolicy.retryCount` to `3` and include `HTTP_5XX`, `CONNECTION_TIMEOUT`, and `READ_TIMEOUT` in `retryOn`. The Setting's connection configuration takes precedence over the TwiML callback URL fragment. [Twilio webhook Settings](https://www.twilio.com/docs/usage/webhooks/webhook-settings#connection)
4. Wait for Twilio's Rule operation to finish before testing a call.

To rotate the signing key, add the replacement alongside the current key in a new secret version. Set `twilio_webhook_keys_version` to that version and apply Terraform to roll out the intake revision. Point both Twilio Rules at Settings that use the new key and run a test call. Then deploy a secret version containing only the new key and delete the retired SharedKey in Twilio. [Twilio SharedKey rotation](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys#rotate-a-shared-key)

## Use a public GitHub App

GitHub Device Flow lets each customer authorize SimpleSupport directly with GitHub. The existing SimpleSupport worker and agent use the resulting tokens to act on behalf of the authorizing GitHub account. GitHub limits access to repositories and permissions shared by the user and the installed App. SimpleSupport also checks the private repository IDs authorized during setup. [GitHub App user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)

### Register the App

Register the App in the publisher's GitHub organization. Enable Device Flow and expiring user authorization tokens, disable active webhooks, and grant repository **Issues: Read and write** plus **Metadata: Read**. Choose **Any account**. Give customers the public client ID and the installation link at `https://github.com/apps/APP_SLUG/installations/new`. The publisher setup ends at GitHub App registration. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) · [GitHub Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token)

### Connect a consuming deployment

Use the [SimpleSupport GitHub App](https://github.com/apps/accelerydotai-simplesupport/installations/new) with public client ID `Iv23lim0WehdwcgwptCO`, or use the client ID of your own App.

1. Install the App with access to only the private support repositories you plan to use. Set each product's GitHub destination and create its issue label.
2. Bootstrap Terraform with `github_user_authorization = true`. The module provisions a dedicated Firestore database in your Google Cloud project and gives the worker and agent service accounts access to it. Read its name from `support.github_authorization_database`. For a host-managed deployment, set `SUPPORT_GITHUB_AUTH_DATABASE` to your dedicated database name and `SUPPORT_PROJECT` to its project ID.
3. With Google Application Default Credentials that have Firestore data access to that database, run the CLI as shown below. Use a GitHub account that can manage issues in the listed repositories. Add each repository to the same command if your deployment supports multiple products. The CLI shows a GitHub URL and code, then saves the authorization directly to Firestore without printing the tokens.

```sh
./node_modules/.bin/simplesupport-github authorize PROJECT_ID AUTH_DATABASE APP_CLIENT_ID OWNER/PRIVATE_SUPPORT_REPO
```

4. Deploy and create a test issue for each product. The existing runtime refreshes the customer authorization as needed, directly with GitHub. If the GitHub account loses access, the authorization is revoked, or the deployment goes unused past GitHub's six-month refresh-token lifetime, rerun the command with an account that has access. To disconnect, revoke the App authorization in GitHub or remove the relevant repository from the App installation. [Refreshing GitHub user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)

For a separately registered, product-owned App that files issues as the App identity, leave `github_user_authorization` at its default and configure `SUPPORT_GITHUB_APP` for each service using the GitHub adapter.

## Deploy from GitHub Actions

The [reusable deployment workflow](.github/workflows/deploy-support.yml) checks out the calling application's repository, runs Terraform, pushes the image to Artifact Registry, and deploys its digest to Cloud Run. Copy the workflow files from the installed package into your application.

```sh
mkdir -p .github/workflows
cp node_modules/simplesupport/.github/workflows/deploy-support.yml .github/workflows/deploy-support.yml
cp node_modules/simplesupport/example/deploy-support.yml .github/workflows/deploy-phone-support.yml
```

For a GitHub Packages install, grant the consuming repository **Read** access under **Manage Actions access** in the package settings. The caller grants `packages: read` so the GitHub Actions token can install the package for Terraform and for the Docker build. Add these inputs under the caller's existing `with` block. [GitHub Packages permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages#maintaining-access-to-packages-in-github-actions-workflows)

```yaml
terraform_directory: infra/support
dockerfile: Dockerfile.support
install_node_dependencies: true
```

To call the reusable workflow from another repository, point `uses` to the published workflow at a pinned ref. The Terraform root takes `project_id` and `image` and exports the module as `support`, as in the example. [GitHub reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)

1. Set up Google Workload Identity Federation for GitHub Actions and allow your repository's trusted deployment ref to impersonate the deploy service account. Grant that account the permissions to provision the support resources, push to Artifact Registry, and read and write the Terraform state bucket. Keep the deploy identity separate from the Cloud Run service accounts. [Google Cloud deployment pipeline authentication](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)
2. Create a GCS state bucket before running the workflow. Add a `terraform { backend "gcs" {} }` block to the application's Terraform root. The workflow passes the bucket and prefix during initialization. If you already applied locally, migrate that state with `terraform init -migrate-state` and the same bucket and prefix before using CI. [Terraform GCS backend](https://developer.hashicorp.com/terraform/language/backend/gcs)
3. Set the repository variables from the caller example. Use a unique state prefix for each deployment. Set the remaining Terraform inputs, such as the Twilio account SID and agent IAM principals, in the application's Terraform variable files. Keep runtime credentials in Secret Manager.
4. Run **Deploy phone support** with `bootstrap_only` enabled. Add the Secret Manager versions listed in the bootstrap output. Run it again with `bootstrap_only` disabled to publish the image and apply the Cloud Run deployment. Use that same deploy mode for future releases.

## Replay and verification

An operator with worker invoke permission can POST `{ "recordingId": "RE…" }` to `/support/internal/replay` using a Google-signed ID token for the worker. Replay resumes audio copy, Twilio cleanup, transcription and ticket creation from the recorded checkpoints. Its response indicates if Twilio cleanup is still pending. Use the Cloud Run logs and Firestore recording document to locate errors. If GitHub accepted an issue but the write response was lost, replay searches for its stable marker, including in closed issues. If no issue is found, inspect the target repository before sending `"confirmNoIssue": true` in the replay request. That override is available five minutes after the last creation attempt and the worker searches again before writing.

Run `npm test` and validate the Terraform module before deploying. Test real calls for acceptance, refusal, silence, both product routes, operator no-answer, carrier voicemail, and a failed consent write. Replay the same recording callback and test a ticket API timeout after issue creation. Verify that declined calls leave no media, both audio channels can be transcribed, and the audio expiry and Twilio cleanup work. Confirm that consent records and transcripts survive audio deletion and that each deployment can only access its own project data. Review failed processing and escalation queues during normal support operations.

The proposal's $6–$7/month estimate assumed a U.S. number, 30 five-minute calls, and dual-channel OpenAI Mini transcription. Use the configured transcription and summary models, current regional pricing, backup storage, and call volume when budgeting the implemented deployment.

## References

- [Twilio keypad input](https://www.twilio.com/docs/voice/twiml/gather)
- [Twilio forwarding and recording callbacks](https://www.twilio.com/docs/voice/twiml/dial)
- [Twilio recording and deletion](https://www.twilio.com/docs/voice/api/recording)
- [Cloud Storage lifecycle rules](https://docs.cloud.google.com/storage/docs/lifecycle)
- [Cloud Run storage triggers](https://docs.cloud.google.com/run/docs/triggering/storage-triggers)
- [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- [GitHub Issues API](https://docs.github.com/en/rest/issues/issues)
- [Terraform Eventarc triggers](https://docs.cloud.google.com/eventarc/docs/creating-triggers-terraform)
