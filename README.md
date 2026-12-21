# SimpleSupport

SimpleSupport adds phone and email support to Node.js applications. The intake service handles consent and customer requests. A private worker transcribes calls and creates or updates issues in your private GitHub repository. Your application controls account verification and the actions available to support staff.

The npm package `@accelerydotai/simplesupport` includes the Node.js runtime, a Terraform module for Google Cloud, and deployment examples. Get the public tarball from [GitHub Releases](https://github.com/accelerydotai/simplesupport/releases).

## Install

Use Node.js 22 or newer. Install the pinned version from the public npm registry.

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@0.1.1
```

For this install, use the default npm registry for the `@accelerydotai` scope. The alias keeps the local import `simplesupport` and the Terraform module at `node_modules/simplesupport/terraform`. Install `zod@4` if you use the sample custom action.

### Preview

This checkout contains the `1.0.0-rc.4` preview. [Configure conversations and Resend](conversations.md) · [Example configuration](example/conversations.config.mjs)

- After consent, callers can choose an existing request. An eight-digit code goes to the email their application account already verified. They hear only their own open titles and choose one by keypad. The worker comments on that issue with a Google Cloud access-controlled transcript link.
- Choose screened operator calls or an automated assistant for each product. Twilio handles speech and playback. SimpleSupport uses OpenAI or your own reply function for conversation.
- [Receive mail directly in Resend or forward an existing mailbox](conversations.md#receive-mail-in-cloud-run) to run email support entirely in Cloud Run. SimpleSupport verifies the webhook and the original recipient, then sends a private link to a product-specific support form. Subsequent emails and calls can continue that issue. Staff can reply through the authenticated API.

Check the published `next` tag before installing. Until this preview is available on npm, run `npm ci` and `npm pack` in this checkout. Install the resulting archive in the consuming project with `npm install --save-exact /path/to/simplesupport-1.0.0-rc.4.tgz`.

```sh
npm view @accelerydotai/simplesupport dist-tags --registry=https://registry.npmjs.org
```

Beginning with `1.0.0-rc.1`, the preview supports public GitHub App authorization through Device Flow and requires a Twilio SharedKey for webhook signing. Configure the `twilio-webhook-keys` secret before deployment.

### GitHub Releases

The public tarball needs no registry credentials.

```sh
npm install --save-exact simplesupport@https://github.com/accelerydotai/simplesupport/releases/download/v0.1.1/accelerydotai-simplesupport-0.1.1.tgz
```

### GitHub Packages

For an authenticated registry install, add these settings to the consuming application's `.npmrc`.

```ini
@accelerydotai:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` to a GitHub classic personal access token with `read:packages` and access to the package. For GitHub Actions, grant the consuming repository read access in the package settings and use its GitHub Actions token with `packages: read`. [GitHub Packages authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry#authenticating-to-github-packages)

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@0.1.1
```

## Configure and deploy

Copy the sample product configuration, Dockerfile, and Terraform root into the consuming application. The Terraform module provisions Cloud Run services for intake, recording processing, and the agent API in an existing Google Cloud project. Deploy from a workstation or with the reusable GitHub Actions workflow. [Installation and deployment guide](phone-support-implementation.md#install-in-a-new-project)

For an existing Node.js HTTP server, use `createSupportHandler(config)` to mount the support routes. Use `defineSupportAction` to add an action and enable it in the product registry. [Agent API and custom actions](phone-support-implementation.md#agent-capabilities)

For the preview, see [rotatable Twilio signing keys](phone-support-implementation.md#configure-and-rotate-twilio-webhook-signing-keys) and [public GitHub App setup](phone-support-implementation.md#use-a-public-github-app).

## Test a checkout

Run `npm ci` and `npm test` on Node.js 22 or newer. With Docker, FFmpeg and FFprobe installed, run `npm run test:integration` to exercise the signed Resend webhook, form, returning call and agent reply against local services. The tests use synthetic data and require no live provider credentials.

With Terraform 1.7 or newer, run `terraform -chdir=terraform init -backend=false` followed by `terraform -chdir=terraform test` to check mailbox isolation, service permissions and credential provisioning with a mock Google provider.

## Releases

SimpleSupport uses semantic versioning. A version bump on `main` triggers publication to npmjs.com and GitHub Packages. Production releases use `latest`. Prereleases use versions such as `0.2.0-rc.1` and go to `next`. [Release policy](https://github.com/accelerydotai/simplesupport/blob/main/AGENTS.md#npm-releases) · [Publishing guide](phone-support-implementation.md#release-to-github-packages)

## License

[GNU General Public License v3.0](LICENSE)
