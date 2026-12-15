# WebUI TypeScript

Use the pinned Yarn with the existing Webpacker, Babel and Jest configuration.
Babel emits JavaScript for both the browser and Jest. It removes type annotations
without checking them. Run the compiler separately for type errors.

```sh
corepack yarn install --frozen-lockfile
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
