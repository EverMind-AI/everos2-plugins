# Releasing EverOS plugins

[EverMind-AI/everos2-plugins](https://github.com/EverMind-AI/everos2-plugins)
owns the source and all installable packages. The public installer reads the
default branch. A release reaches users when its reviewed commit is on `main`.
There is no second repository to synchronize or npm package to publish.

## Prepare the change

1. Start from an up-to-date `main`. Record the current version from
   [package.json](package.json). Make the change in the [owning source](ARCHITECTURE.md#where-to-make-a-change)
   and add regression tests. Keep unrelated changes out of the release.
2. For a new installable revision, increase the root version before building.
   [Version checks](build/plugin-version.mjs) accept `X.Y.Z` and `X.Y.Z-dev.N`.
   Documentation and test changes alone can keep the current version.
3. Update [CONNECT.md](CONNECT.md) and [CONNECT.zh-CN.md](CONNECT.zh-CN.md)
   together when the connection flow changes. Edit shared invitation guidance
   in [onboarding.md](adapters/hosts/common/onboarding.md). Build the assistant
   indexes and package versions from their sources.

After [setting up the test environment](README.md#verification), run the
following from the repository root for an installable revision. Fetch the
current `origin/main` first. If it has advanced, review the newer changes
and reconcile them before publishing.

```sh
previous=$(git show origin/main:package.json | node -p 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).version')
npm run build
node scripts/sync-shared.mjs --check --after "$previous"
npm test
git diff --check
git status --short
```

## Publish and verify

- Inspect all changed and new files, including manifests, generated bundles
  and test fixtures. Exclude internal addresses, real credentials, personal
  data, test profiles, caches and logs. Commit sources and outputs together.
- With publication approval, land the reviewed commit on GitHub `main`.
  Use a pull request for review when appropriate. Never overwrite a newer
  remote revision. [GitHub Actions](.github/workflows/plugins.yml) checks pull
  requests and the published commit.
- Confirm the remote commit and root version. Verify the affected assistant
  manifests and generated files match the tested tree. Check the
  [workflow result](https://github.com/EverMind-AI/everos2-plugins/actions).
  Report an incomplete or failed run separately from a successful push.
- Verify a fresh installation and an upgrade for changed host integrations
  in isolated profiles. Check the loaded version, tools and hook events
  separately. Preserve the user's existing identities and data. Identify
  live integrations that remain unverified.

## Correct a published revision

If a release is broken, restore the last verified behavior with a follow-up
change and a higher version. Repeat the build and verification so cached
installations can distinguish the fix. Never move a released revision
backward. Separately packaged engine archives can have different versions.
