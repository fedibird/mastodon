# Comparing Vite with Webpacker

Webpacker remains the default in every environment. Rails development
can opt into a separate Vite build for local browser checks. Neither Vite
build is intended for deployment. Keep both outputs outside `public`.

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

## Checking the Rails markup

Use the test database and Redis setup from the test asset job. With the
Vite output present, run:

```sh
RAILS_ENV=test bundle exec rspec spec/lib/vite/
RAILS_ENV=test bundle exec rails runner script/check_vite_views.rb
```

The runner includes `Vite::PackHelper` only on an unrouted controller.
It renders the home page and six additional layouts using test data for
navigation, user state and settings. It checks the HTML over simulated
HTTPS with a local origin and a CDN path prefix. The test environment
does not install a route or static file server for `/vite/`.

The layouts link shared styles before the selected theme. The helper
walks the application's static imports in dependency order to find the
shared CSS. It excludes dynamic imports and deduplicates by file. The
check fails if another pack needs additional initial styles. There is no
separate common script. Locale and page modules run in document order.
Only the four features explicitly requested by the home template receive
modulepreload tags. SRI is checked against the files for these links and
direct script and stylesheet tags. This does not check browser enforcement
or integrity of transitive imports.

## Trying Vite in Rails development

Use a local development database, Redis and a same-origin asset host.
With the dependencies above installed, run the following from the repository
root. Finish the offline build first because both builds generate locale
inputs under `tmp/vite-packs`.

```sh
corepack yarn build:vite:development
RAILS_ENV=development FEDIBIRD_VITE=true bundle exec rails runner script/check_vite_development.rb
RAILS_ENV=development FEDIBIRD_VITE=true bundle exec rails server
```

Open the sign-in page and the WebUI. Check the network panel for module,
theme and image requests under `/vite/assets/`. Rails serves only files
listed in `tmp/vite-development/.vite/manifest.json` via GET and HEAD.
The runner checks the helpers and compares served bytes with the manifest.
Running it without the flag checks the default Webpacker wiring.

This uses a local build with development React and unminified modules.
There is no HMR or separate Vite server. After changes, rerun
`corepack yarn build:vite:development` and reload the page. Rails reads
the new manifest without restarting. Requests during the build can fail
and old tabs can lose access to earlier chunks. Reload after completion.
If the manifest is missing, rebuild it before loading pages.

To switch back, restart Rails without `FEDIBIRD_VITE` and reload.
The flag has no effect in test or production. This experiment leaves
service worker generation and production precompilation with Webpacker.

## Before switching

Exercise real pages with and without a CDN, including the error page,
admin, public pages and logged-in WebUI. Check CSS ordering and theme
changes, translations, OCR, SRI enforcement, push notifications, service
worker updates and lazy imports from a tab opened before deployment.
Retain the old hashed files for that test and for rollback. Passing the
offline comparison alone does not enable Vite in Rails.
