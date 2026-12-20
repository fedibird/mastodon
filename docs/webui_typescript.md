# WebUI TypeScript

## Setup

Use Node.js 24 (see `.nvmrc`). CI also tests Node.js 26. Install Corepack if
your Node.js distribution does not include it. Run `corepack enable yarn`
and check that `yarn --version` in this directory matches `packageManager`
in `package.json`. Rails and Webpacker invoke `yarn` directly, so make sure
that the Corepack shim precedes any global Yarn Classic binary on PATH.

Yarn 4 installs into `node_modules` for Webpacker and streaming. When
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

To roll back, restore the previous revision in a clean checkout, confirm
Yarn 1.22.22 via Corepack and run `yarn install --frozen-lockfile` there.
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
  type checking and Jest on Node 24 and 26, and checks compiled test and
  production assets separately.
