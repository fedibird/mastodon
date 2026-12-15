# Comparing Vite with Webpacker

Webpacker still serves the application. The Vite build is an offline check.
It has no Rails helper, development server, service worker or deployment step.
Do not publish its output.

## Running the comparison

Use a clean development checkout with [Node 24 and Corepack](webui_typescript.md#setup).
From the repository root, install the full dependency tree and run:

```sh
corepack yarn install --immutable
corepack yarn build:vite
```

This regenerates `tmp/vite-packs` (locale inputs) and `tmp/vite-build`
(output including `.vite/manifest.json`). It does not need a Rails boot,
a database or a populated Webpacker directory.

For the comparison, first compile production assets as in
[Check compiled assets](../.github/workflows/check-compiled-assets.yml)
in an isolated checkout. Run the builds sequentially to limit peak memory.
Keep `public/packs` and `tmp/packs` from the same revision, then run:

```sh
corepack yarn build:vite
bundle exec ruby script/check_vite_build.rb
```

The check compares entry names, locale inputs and Rails image keys with
Webpacker. It checks Vite's static and dynamic manifest references, all output
files and SHA-256 digests, plus the original OCR worker and core bytes.
CI checks that the production manifest, error page, service worker and
Webpacker locale inputs keep their checksums.

## Differences to account for in Rails

- Webpack's `public-path` only sets a Webpack runtime variable. Vite omits
  that entry and uses a relative base. Rails must select the origin and
  directory for the initial module and stylesheet URLs.
- `stylesheet_pack_tag 'mailer'` needs the CSS. The Vite entry is
  `app/javascript/styles/mailer.scss` directly. Review this mapping if the
  current JavaScript wrapper gains other responsibilities.
- Map `media/images/…` to `app/javascript/images/…` in the Vite manifest.
  Images used only by Rails must still be emitted. Shared CSS can belong
  to imported chunks, so looking at the entry alone is insufficient.

## Before switching

Exercise real pages with and without a CDN, including the error page,
admin, public pages and logged-in WebUI. Check CSS ordering and theme
changes, translations, OCR, SRI enforcement, push notifications, service
worker updates and lazy imports from a tab opened before deployment.
Retain the old hashed files for that test and for rollback. Passing the
offline comparison alone does not enable Vite in Rails.
