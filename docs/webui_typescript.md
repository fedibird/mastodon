# WebUI TypeScript

## Setup

Use the Node.js version in `.nvmrc`. See the [development environment](../README.md#development-environment)
for the Yarn pin and the Node.js versions tested by each CI job. Install Corepack if
your Node.js distribution does not include it. Run `corepack enable yarn`
and check that `yarn --version` in this directory matches `packageManager`
in `package.json`. Rails and Webpacker invoke `yarn` directly, so make sure
that the Corepack shim precedes any global Yarn Classic binary on PATH.

Yarn installs into `node_modules` for Webpacker and streaming. When
switching from Yarn Classic, use a fresh checkout or rebuild the generated
`node_modules` directory. Keep `.yarnrc.yml` alongside `yarn.lock` in
build contexts. Do not set `YARN_PRODUCTION` or use Classic install flags.
Dependency lifecycle scripts are disabled. When adding a native dependency,
verify that it works without an install script on every supported platform.

Webpacker 5 expects Yarn Classic's directory output from `yarn bin`.
Both Webpacker binstubs use the local `node_modules/.bin` path unless
`WEBPACKER_NODE_MODULES_BIN_PATH` is set. The project replaces Webpacker 5's
Yarn version check with checks for the pinned version and the node-modules
linker. Remove this adapter when retiring Webpacker.

To restore dependencies for an earlier revision, use a clean checkout of
that revision. Check its Node.js and Yarn requirements and use its lockfile.
For a revision that pins modern Yarn, verify `corepack yarn --version`
against its `packageManager` and run `corepack yarn install --immutable`.
Use `yarn install --frozen-lockfile` only for a revision using Yarn Classic.
Keep the old compiled assets available while existing tabs may request them.

## Checks

Babel emits JavaScript for both the browser and Jest. It removes type annotations
without checking them. Run the compiler separately for type errors.

```sh
corepack yarn install --immutable
corepack yarn typecheck
corepack yarn jest --runInBand --runTestsByPath \
  app/javascript/mastodon/utils/__tests__/media_gallery_layout-test.js \
  app/javascript/mastodon/components/__tests__/icon_with_badge-test.tsx
```

## Migrating a module

- Rename the file to `.ts` or `.tsx` in place. Keep imports extensionless.
  Use relative paths or `mastodon/…`. Avoid duplicate basenames such as
  `widget.js` and `widget.tsx` because the compiler and Webpack can pick
  different implementations.
- Use `import type` for types. In TSX import React for the classic JSX
  transform. Preserve runtime prop checks and defaults when JS callers rely
  on them. Keep declarations outside the packs directory.
- TypeScript checks TS and TSX under `app/javascript`, including tests.
  Imported JS provides inferred types, while JS diagnostics stay off.
  Keep regression tests for JS callers. The existing ESLint task targets JS.
- Put Jest tests under `app/javascript/mastodon/**/__tests__`. CI runs
  type checking and Jest separately from the test and production asset builds.
