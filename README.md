# SimpleSupport

SimpleSupport adds phone support to Node.js applications. It handles Twilio call routing and recording consent, transcribes completed calls, and files support summaries as issues in a configured private GitHub repository. It also provides an authenticated API for product-specific support actions.

The npm package `@accelerydotai/simplesupport` includes the Node.js runtime, a Terraform module for Google Cloud, and deployment examples. Get the public tarball from [GitHub Releases](https://github.com/accelerydotai/simplesupport/releases).

## Install

Use Node.js 22 or newer. Install the pinned version from the public npm registry.

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@0.1.1
```

For this install, use the default npm registry for the `@accelerydotai` scope. The alias keeps the local import `simplesupport` and the Terraform module at `node_modules/simplesupport/terraform`. Install `zod@4` if you use the sample custom action.

### Preview

The `1.0.0-rc.1` preview adds public GitHub App authorization through Device Flow and requires a Twilio SharedKey for webhook signing. Configure the `twilio-webhook-keys` secret before deploying this version.

```sh
npm install --save-exact simplesupport@npm:@accelerydotai/simplesupport@1.0.0-rc.1
```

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

## Releases

SimpleSupport uses semantic versioning. A version bump on `main` triggers publication to npmjs.com and GitHub Packages. Production releases use `latest`. Prereleases use versions such as `0.2.0-rc.1` and go to `next`. [Release policy](https://github.com/accelerydotai/simplesupport/blob/main/AGENTS.md#npm-releases) · [Publishing guide](phone-support-implementation.md#release-to-github-packages)

## License

[GNU General Public License v3.0](LICENSE)
