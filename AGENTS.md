# Project instructions

## npm releases

- SimpleSupport is a versioned npm package published as `@accelerydotai/simplesupport` on npmjs.com and in GitHub Packages. Preserve compatibility for consumers across patch and minor releases. The public contract includes JavaScript exports, the CLI, product configuration, the agent API, and the bundled Terraform module.
- Use [semantic versioning](https://docs.npmjs.com/about-semantic-versioning/) for every release. Use a patch for backward-compatible fixes, a minor for backward-compatible additions, and a major for breaking changes. Document breaking changes and the migration path.
- Publish versions that are still in testing as SemVer prereleases, such as `0.2.0-rc.1`, under the npm `next` dist-tag. Consumers must explicitly opt in to preview versions.
- Publish to `latest` only when the release is production-ready and its tagged commit is on `main`. Once ready, release the distinct stable version, such as `0.2.0`, from `main`.
- Keep the version in `package.json` and `package-lock.json` in sync. Push the version bump to `main` to run the release workflow. Use a matching Git tag, such as `v0.2.0`, and treat published versions and release tags as immutable. Follow the [release guide](phone-support-implementation.md#release-to-github-packages).
- Attach the published npm tarball to its matching public GitHub Release. Mark preview GitHub Releases as prereleases. Use the existing version and the exact registry archive for download-only releases.
