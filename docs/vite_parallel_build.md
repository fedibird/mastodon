# Comparing Vite with Webpacker

Webpacker remains the default in every environment. Rails development
can opt into a separate Vite build for local browser checks. Keep both
build directories outside `public`. Staging assets does not enable Vite
in Rails production or change the deployment tasks.

## Running the comparison

Use a clean development checkout with [Node.js and Corepack](webui_typescript.md#setup).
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

## Staging assets for a release

Use a completed production-mode Vite build from the comparison above.
Run this from the repository root. For a local rehearsal, create an empty
store once and reuse that directory across builds.

```sh
store=$(mktemp -d)
manifest=$(node script/stage_vite_assets.mjs "$store")
cmp tmp/vite-build/.vite/manifest.json "$manifest"
```

The command verifies each manifest path, import, asset reference and
SHA-256 digest. It copies only listed files. It prints the absolute path
of the release manifest on success. The store has two separate areas.

- `public/vite/assets/` contains the immutable files for all staged builds.
  Serve only this subtree at `/vite/assets/`. Missing paths should return
  404. Keep the store outside the checkout and any existing web root.
- `manifests/<sha256>.json` contains the original manifest bytes. Save
  the printed path with the application release. Never serve this directory.

Use a trusted directory on one filesystem with hard-link support. The
command writes verified copies to a private temporary directory, then
links each file into place without replacing existing paths. An identical
file is reused. Different bytes at the same URL stop staging. A failed
attempt can leave additional complete assets. It cannot publish a new
manifest before all its files are in place. Fix the conflict or rebuild
with a new hash before retrying. Do not overwrite a live asset.

For a future cutover, stage every serving node first. Verify the public
URLs and digests before selecting the corresponding manifest with the
new Rails release. Keep each process pinned to its release during a
rolling restart. Roll back the application and its manifest together,
leaving both sets of assets available for existing tabs. There is no
global current pointer and no automatic deletion. Monitor disk usage.
A deletion policy must account for old tabs, offline clients, cached
HTML and the rollback window before removing any files.

## Checking Nginx delivery

`dist/nginx-vite.conf` is an optional include for the HTTPS server in
`dist/nginx.conf`. The default configuration does not enable it. Set the
include's `root` to the shared store's **public** subdirectory. Keep
`mime.types` loaded in the HTTP context. Give the Nginx worker directory
traversal and read access to the public assets only. A private rehearsal
directory made by `mktemp -d` is not accessible to other users by default.

Reserve `/vite/` for these files. Nginx serves flat, hashed asset names
with one year of immutable caching and anonymous cross-origin access.
Keep the store trusted and put no other files there. Naming checks are
not a manifest allowlist. Missing or disallowed paths return a non-cacheable
404 without consulting Rails. Leave `/packs/` and `/sw.js` on their existing
routes. If the CDN URL includes a path prefix, strip that prefix before
forwarding the request to this origin. Preserve the cache and CORS headers.

After the production Vite build, run this as a regular user with
[the recommended Node.js version](../README.md#development-environment),
Chrome, an Nginx binary supporting `-e stderr` and its MIME table:

```sh
NGINX_BIN=/usr/sbin/nginx NGINX_MIME_TYPES=/etc/nginx/mime.types \
  CHROME_BIN="$(command -v google-chrome)" node script/check_vite_delivery.mjs
```

This stages a fresh copy and runs Nginx on loopback with temporary files.
The symlink rejection test can produce an expected `openat()` error in
the Nginx log. The script checks every manifest record over HTTP, then
loads the Japanese locale, default theme and a lazy feature from a second
origin in Chrome. Deliberately incorrect integrity values must fail even
with HTTP 200. This does not cover TLS, real CDN behavior, cache lifetime
or automatic deletion. Verify the deployed URLs before switching Rails.

## Checking the deployment before switching Rails

After staging, check each intended asset base from a machine with the
private manifests. Pass the HTTPS base including any CDN prefix, without
the /vite/ suffix. For the first release omit the previous manifest.

```sh
node script/check_vite_distribution.mjs https://cdn.example.org/prefix \
  "$manifest" "$previous_manifest"
```

Use trusted staging output. The command checks each manifest filename
against its SHA-256 digest and rejects conflicting mappings before sending
requests. It never uploads the manifests. It performs one sequential GET
per distinct hashed asset across the releases, including old lazy chunks.
Budget for a full download of both generations minus shared files. The
check stops at the first failure and exits nonzero. Fix the distribution
and rerun before switching. No Rails or store settings are changed.

The required response is HTTP 200 without redirection, with the original
digest after decompression, JS or CSS MIME type where applicable, and the
sample Nginx headers (exact Cache-Control value `public, max-age=31536000,
immutable`, wildcard CORS and `nosniff`). A CDN that rewrites even equivalent
cache directives may fail this strict check. Each request has a 15-second
deadline. Plain HTTP is allowed only for 127.0.0.1 and [::1] in rehearsals.
A pass covers the endpoint reached from this machine. Check other CDN
regions, Rails markup, worker activation and device notifications separately.

## Pinning a Rails process to a release

The production-only `FEDIBIRD_VITE_MANIFEST` setting selects the absolute
path printed by the staging command. Keep that value with the specific
application release. A shared environment file that changes for every
release could start an older application against the wrong manifest.
The filename proves which bytes were loaded. It cannot identify the Git
revision that produced them.

For an isolated production boot check, use the same temporary keys,
domain and disposable PostgreSQL and Redis services as the compiled-assets
workflow. Production eager loading needs the database schema. Use a
fresh CI database with the schema loaded and no production credentials.
After staging, run these checks in separate processes:

```sh
RAILS_ENV=production FEDIBIRD_VITE=true bundle exec rails runner script/check_vite_release.rb
env -u CDN_HOST RAILS_ENV=production FEDIBIRD_VITE_MANIFEST="$manifest" bundle exec rails runner script/check_vite_release.rb
RAILS_ENV=production FEDIBIRD_VITE_MANIFEST="$manifest" CDN_HOST=https://cdn.example.test/prefix \
  bundle exec rails runner script/check_vite_release.rb
```

At boot Rails checks the SHA-256 filename against the exact bytes it parses
and checks the expected scripts, configured locales and themes, shared
styles, preloads and mail assets. A blank value, relative path, symlinked
file, missing file, digest mismatch or missing required entry fails startup.
The process keeps the parsed manifest in memory. It never follows a new
build or switches back to Webpacker on a lookup error. Production does
not install the development asset server. The boot check does not fetch
files from a CDN. It delivers a message to the in-memory test transport
and checks the inlined styles in the actual mail layout.

Keep the manifest in its staged location. The web and mail processes
need read access to the sibling `public/vite/assets/` mail stylesheet
even with a CDN. At boot the release reads that file, checks the manifest
digest for the CSS and keeps its contents in memory. Premailer accepts
only the release's mail stylesheet URL or path. Relative font references
use the configured asset host, falling back to the HTTPS web domain.

Keep `FEDIBIRD_VITE_MANIFEST` unset during Webpacker precompilation.
For a rollout, supply the release-specific value to the corresponding
web and background processes, including mail delivery. To roll back, start
the previous release with its original value. To use Webpacker, remove
the variable completely and restart. The development flag
`FEDIBIRD_VITE=true` alone has no effect in production.

## Checking old tabs and the existing service worker

Use the production Webpacker build and the offline Vite build from the
comparison above. With Chrome installed, run:

```sh
CHROME_BIN="$(command -v google-chrome)" node script/check_vite_releases.mjs
```

The check uses a temporary loopback server and a fresh browser context.
It checks the Vite application bundle for the root worker URL. Vite maps
`offline-plugin/runtime` to a small registration module because only
Webpack replaces that package's placeholder at build time. The module
registers the existing same-origin `/sw.js` at scope `/`. The development
entry still skips registration.

The browser loads two small fixture builds using the same Vite alias. Only
the lazy module's contents change. The check stages each build in the same
on-disk store before switching the HTML. It reads the module path and
integrity from each staged manifest and serves both generations from disk.
The test requires a first network fetch from the A tab after switching to B,
then one from the B tab after switching back to A. It also checks a fresh A
tab. A comment appended to the served worker simulates an update. The
original worker stays active until the tabs close. The file on disk is
unchanged.

This exercises the staging command's file handling and the actual Webpacker
worker. The browser check uses fixture pages on a loopback server.
Keep the Webpacker packs available while the worker still precaches them.

## Optional same-origin worker for Vite

To test offline support with a staged release, build a separate worker
after producing the Webpacker worker and staging the Vite assets above.

```sh
release=$(mktemp -d)
node script/build_vite_worker.mjs "$manifest" "$release/sw.js"
node --check "$release/sw.js"
```

The command requires an absolute path to the hash-named manifest and a
new output file. It embeds only the asset paths and SHA-256 digests in a
copy of the compiled worker. The usual build and `public/sw.js` stay
unchanged. Selecting a Rails manifest alone does not select this worker.

On an isolated host, serve that completed file as JavaScript at the
original `/sw.js` URL with revalidation. Switch the worker together with
the matching Rails release and manifest, including on rollback. Keep
both generations of assets and the Webpacker packs available. Existing
tabs can delay activation. Reopen the app online after activation if
the target release has not yet loaded online.

Prepare rollback workers **before** enabling Vite. For each retained Vite
release, run the command above with its staged manifest and the current
worker builder and compiled base worker. Test the pair together. Never
restore an archived worker that ignores pending home deletions. It could
read signed-out HTML if both deletion and replacement failed. This also
applies when switching Rails back to Webpacker on the same origin.
A server-side rollback cannot clear storage in offline browsers.

For Webpacker rollback, use the current compiled base worker with the
matching Webpacker packs. Prepare a separate output before switching.

```sh
node script/build_vite_worker.mjs --webpacker "$release/webpacker-sw.js"
node --check "$release/webpacker-sw.js"
```

Serve that output at /sw.js with the Webpacker release. Wait for activation
and navigate online to /web/home under its control. This variant checks
the same pending deletions and session changes. It stores a signed-in home
with a /packs/ script and no Vite entry directly on navigation, without
waiting for a Vite resource report. Pack delivery stays with the compiled
base worker. Verify offline startup and sign-out before rollout. Do not
replace it with an archived worker that ignores deletion markers.

The worker handles only exact, same-origin Vite static asset URLs. On each
visit the registration module reports resources observed during startup.
Another tab can cause a worker to take control after an asset loads and
before the application registers the worker.
The worker checks this list against its own manifest. It also handles
subsequent requests for scripts, styles, fonts, images and workers. It
fetches without credentials or redirects, checks integrity, and stores
only successful public, immutable responses. Sign-out and Push keep
their existing behavior.

### First Vite installation

On a fresh registration the optional worker removes any leftover home
from `mastodon-web`. A previous registration can leave data behind after
unregistration. Installing the worker no longer requires a successful
download of the signed-in document. The Webpacker-only worker keeps its
original install behavior.

The first page loaded before the new worker took control. After warming
the reported assets, the worker uses the first eligible report from a
same-origin home window (`/`, `/web` or `/web/…`) to fetch `/` once with
cookies, without following redirects or using the HTTP cache. The page
supplies neither the HTML nor credentials. Save the document only when
its initial state identifies a session, the report includes its Vite
scripts and styles, and the corresponding digest keys are present.
A controlled navigation or sign-out cancels this opportunity.

If the worker stops, the report never arrives, or a required download
fails, the initial page can still work online. There is no offline home
until a successful online visit. Reopen a signed-in `/web/` page online
to retry. Failure to download the worker script or its Webpacker install
dependencies can still prevent registration.

### While a Vite update waits

Installing an optional worker over an active one leaves the cached root
document alone. Until the next online visit, the last visited home and
its assets still belong together. If sign-out removed
the root, updating a worker alone does not restore it, even if the
assets are unchanged. Visit a signed-in /web/ page online to cache the
current account's home. This avoids repopulating a signed-out home
during a background update.

For a controlled signed-in navigation under `/web/`, return the online
response immediately. Keep one candidate in worker memory for up to 30
seconds. Compare the account ID and access token in both documents'
initial state. Delete the previous home if either value changes or the
session cannot be identified. A later navigation supersedes the candidate.
Even a superseded response can invalidate the old session until a newer
response confirms the session. Check network bodies outside the write
queue. Offline fallback waits for checks that have already received
headers, with a 30 second body deadline per response. On timeout cancel
the inspection stream and retain the last usable home. Successful sign-out
invalidates pending checks and serializes deletion with any pending write
without waiting for the network body. No extra authenticated document is
persisted.

Start deleting the home immediately, in parallel with recording a pending
deletion in IndexedDB (`fedibird-vite-home`, separate from the `mastodon`
database cleared at sign-out). Neither hashing nor a database operation
must delay the initial deletion. Clear the marker after success.
If deletion fails, immediately try overwriting the root with an empty
503 response. Refine the provisional marker (`true`) with the SHA-256
digest of the remaining cached body when readable. Do not copy the HTML,
account ID or access token into IndexedDB.

A restarted worker checks the marker before offline fallback. Retry the
deletion and refuse fallback unless a different signed-in document has
replaced the marked one during rollback. In that case clear the obsolete
marker before reuse. If the marker cannot be read, skip offline fallback
and retry the read on the next visit. During that outage, an online
response matching the stored account and token leaves the document
untouched. Sign-out or a different session still triggers removal.
Read the marker outside the cache mutation queue. Compare a confirmed
online session with the stored session before waiting for any marker.
Recheck navigation order after the read so a late result cannot restore
a signed-out home. Each database operation has a three-second deadline.

An abrupt shutdown before either store commits can still leave stale data.
If recording, deletion and replacement all fail, only the running worker
can block the stale home. The Chromium check exercises this protocol
with Cache Storage deletion and overwrite failures, a worker restart,
online recovery, and replacement through the old cache key.

Only the resulting window's existing post-load resource report can commit
the new home. Check the same-origin Vite JS and CSS from both the HTML
and the report against the active or waiting manifest and the digest keys
in Cache Storage. If the application never starts, a stylesheet is missing,
the worker stops or the report arrives too late, retry online to update the
home. The interrupted tab itself may need a reload. This preserves the
previous usable home for a fresh offline tab in the same session.

After a successful load the shared root document can reference the
target release while the previous worker still controls the browser.
For eligible same-origin Vite requests absent from its own manifest, the
active worker asks the waiting worker for the exact URL's SHA-256 digest
over a private message port. It checks that the same worker is still
waiting when the reply arrives. A match uses the same integrity check,
credential-free fetch and cache policy as a local manifest entry.
An unknown URL, a changed worker or no reply within 1.5 seconds falls
back to the original network request without writing the Vite cache.
Window messages cannot supply digests. Neither worker forces activation.

A later update can replace the waiting worker before it activates. The
saved HTML still references the last visited release by hashed URL.
If neither manifest covers such a URL and the network fetch rejects,
look for a single matching digest key in `fedibird-vite-v1`. Require a
same-origin network response with the exact original URL and public,
immutable cache policy. Recompute SHA-256 over its bytes before serving
it. A stored digest never authorizes a network download. An HTTP error
response does not trigger this fallback.

Activation normally removes obsolete URL and digest pairs. If the saved
home still links to assets outside the activating manifest, defer pruning
until a later activation so the last visited release remains available.
This may temporarily retain more static files. There is still only one
cached home document.

Both releases need this support for the full transition. A previous
worker without it cannot serve the next release's assets offline.
Only resources successfully stored while online are available offline.
Unvisited features, entries missing from the browser's resource timing
buffer, quota eviction, cross-origin CDN assets and release transitions
before the new cache is populated can still require connectivity.

## Offline navigation and Push

The browser check uses isolated Chrome contexts and serves the optional
worker with the staged production Vite build. Start with a stale saved
home, interrupt only the worker's first document download, and verify
activation, removal of the stale home and recovery on the next online
visit. A separate worker check waits for the full report handler to
finish with a missing script, a missing stylesheet or a concurrent
sign-out. None may leave a saved home.

A fixture with synthetic session data loads
the Japanese locale, default theme and keyboard shortcuts. It checks
that modified module bytes fail integrity verification, private responses
stay out of the static cache, and query strings and authenticated fetches
bypass it.

The check cuts off both browser networking and loopback responses. A new
tab at `/web/home` must recover the cached HTML, run the locale, load the
theme and import the feature. It repeats this after clearing Chrome's HTTP
cache while keeping Cache Storage. Both passes are required. After
reconnecting, sign-out must remove the root HTML from `mastodon-web`.
The fixture does not mount a signed-in WebUI.

While online, Chrome's DevTools protocol delivers three synthetic Push
events to the actual root registration. The fixture serves fake notification
data on loopback and replaces the operating system notification interface
inside the disposable worker. It checks the Japanese mention, a content
warning with the body and preview hidden, the fallback after an API error,
and that these API responses are absent from Cache Storage.

The worker also receives synthetic `notificationclick` events for the
actions on the hidden mention. Expanding must restore the body and image.
Favourite and reblog must each POST once to the fixture status with the
fixture token and remove the completed action. The test waits for the
handler's `waitUntil` tasks and checks the updated notification each time.
Only the worker retains the full notification data. The test uses no real
accounts, tokens or push subscriptions. Subscription, encrypted delivery,
OS display, real clicks, window activation and device behavior still need
separate checks.

## WebUI startup with a synthetic account

A separate disposable context runs the production Vite application and
Japanese locale with a synthetic signed-in viewer on a desktop, in the
single-column layout. The check uses the application's own registration
code. It verifies a successful request for the home timeline, the account
name, Japanese home heading, composer, Font Awesome and navigation to
keyboard shortcuts. After the observed scripts, styles and fonts are
cached, it blocks the network, clears the HTTP cache and repeats the UI
checks in a new tab. It uses the keyboard to activate the shortcut link
offline because network errors can cover the footer with notifications.

The Vite build drops the redundant version query from Font Awesome's
WOFF2, WOFF and TTF references. Vite already includes the content hash in
each filename. Other query strings still bypass the worker.

Only synthetic data enters this context. The loopback server returns empty
API results for the fixture token, and the test isolates WebSockets and
disables Push subscriptions. The browser must keep API requests out of
Cache Storage and remove the cached root document on fixture sign-out.
Rails login, live streaming, timeline contents and sending posts require
separate verification.

## Public landing page and Rails errors

Before signing in, the session check opens `/about` and an unmatched URL
in Chromium. It runs once with local Vite assets and once with a separate
loopback host and path prefix. Each pass has a fresh browser context so
the guest session and stored return URL cannot affect the login tests.

Check the Japanese guest state, local sign-in form, preview image and
client-side password confirmation without submitting a form. Require
HTTP 404 on the missing route. Hover over the error illustration and
move away to verify that the error module switches between the local PNG
and GIF. Both pages must load the expected modules and styles with
anonymous CORS and manifest integrity values. The precompiled static
`500.html` remains on Webpacker and has a separate asset reference check.

On each host, replay the public entry and application stylesheet in a
separate tab. Chromium must report a load event for both original HTTP
200 responses and an error for both after appending a harmless comment
to each body. Keep the Rails integrity attributes and response headers
in place. Only the browser test changes the bytes, leaving staged files
and the subsequent login checks untouched.

## Two Rails sessions in one browser

The default Ruby test job also uses a disposable PostgreSQL database and
Redis instance to run `script/check_vite_sessions.rb`. It builds production
Webpacker packs for the worker and stages two Vite releases in one
temporary store. Only the test runner selects these releases. The Rails
server binds to HTTP loopback. Set `LOCAL_HTTPS=false` only on that
runner so Rails writes the session cookie
on this connection. The browser verifies the cookie and form token before
submitting the form. The check enables
CSRF protection, creates two confirmed users and passes their generated
credentials to a child process over stdin.

Chrome uses the actual sign-in form and WebUI logout confirmation in one
browser context. For each account the initial state, rendered username,
credential API and cached home document must agree. The signed-out token
must return 401 and the worker must remove the cached home document before
the next login. The test does not manually clear cookies or Cache Storage
between accounts.
Streaming and Push subscriptions stay isolated. Run this check only in
disposable CI services, since it creates users and queues test jobs.

### System theme preview

Open the first viewer's appearance form in a separate tab for each asset
host. Record the body backgrounds for the default theme and Mastodon
Light. Select the system theme once, then emulate dark, light and dark
OS preferences without navigating. Both preview stylesheets must match
the pinned manifest and use anonymous CORS. Only the matching media
query may apply, and the rendered background must match the corresponding
explicit theme. Close the tab without submitting the form.

### Image description OCR

The signed-in home page permits WebAssembly compilation with
`'wasm-unsafe-eval'` in `script-src`. The Tesseract blob worker inherits
this policy. This applies to both asset pipelines. It does not enable
JavaScript string evaluation or change the policy for admin pages.

The Rails session check opens a fresh browser context for each asset host
with the first viewer's cookies. It draws an English test image, intercepts
the media upload with a local response and runs text detection in the
composer's image editor. It requires the recognized text in the description
field and successful requests for both manifest scripts and
`/ocr/lang-data/eng.traineddata.gz`. The language file is served separately
from Vite assets and must also be available with CORS under the configured
CDN prefix. No description is saved and no post is submitted.

### Admin settings across a change of user

Only the first test user has a custom role adding `manage_settings`.
Before the offline and rollout checks, open the admin settings in a
separate tab of the current session with both local and cross-origin
assets. Verify the locale, public and admin modules, CSS and integrity.
Switch the registration selector between approval and open registration.
The reason checkbox must follow the selection. Never submit the form.

After logout, repeat the requests with the ordinary second user in the
same browser context. Settings must now return HTTP 403. Both users must
receive HTTP 403 for role management. Verify the error layout and its
assets on denied requests and check that Cache Storage contains no
requests under `/admin/`. The disposable database is the only place
where the test creates a role.

### Display language across asset hosts

After the first viewer's offline check, keep the original Japanese tab
open. In another tab, save French through the appearance form. The
browser's preferred language stays Japanese. A newly loaded home must
show `Accueil` while the original tab still shows `ホーム`. Save Japanese
again and require `ホーム` on the next navigation. Repeat with the separate
asset host. Both times, check the redirected form, HTML language, initial
state, React props, unchanged viewer and token, and the requested locale
module and its integrity against the pinned manifest. Only the disposable
test account's preferences are changed.

For same-origin assets, wait for the online home in each new language
to replace the worker's saved document. Disconnect the browser, clear
the HTTP cache and open a new tab. The worker must supply the HTML,
language module and application entry. Check the translated heading,
current viewer and session, usable composer and absence of cached API
responses after both the French switch and the return to Japanese.
Saving preferences alone does not refresh the offline page. Separate
asset hosts are tested online only.

### Signed-in upgrades, rollbacks and offline startup

Pass the two private manifest paths as `FEDIBIRD_VITE_MANIFEST` and
`FEDIBIRD_VITE_NEXT_MANIFEST`. The asset job builds the second release
from a temporary checkout with markers in the keyboard shortcuts module
and the default theme so both the application JS and stylesheet URLs change.
It supplies both workers in the store as `public/sw.js` and
`public/sw-next.js`. A private file selects the release for each request.
The browser always registers the same URL, `/sw.js`.

During the second session the browser moves from A to B and back to A.
While the new worker waits, a new tab must show the target release and
the old tab must still load its own shortcuts module. After closing both
tabs, reopen the home timeline online to populate the active worker's
cache. The old module must disappear from Cache Storage.

For the first user, interrupt only the worker's initial application
module download. The original window must mount, the worker must take
control and the cache must contain neither the module nor a saved home.
Retry online and check offline startup on A. On each transition the
second user checks it three times. While the update waits, a new offline
tab must show the source home before visiting the target, then the
target home after visiting it online. The target module must be cached
under its manifest digest. Also replace the waiting B with A without
visiting A, and check that the cached B still opens offline. Restore
the B update. After activation, repeat the offline check
on the target. Keep the old tab open through both waiting checks.

On the upgrade to B, abort the application JS and the default stylesheet
in separate navigations after receiving B's HTML. Require an offline
restart on A after each interruption. Then substitute an expired token in
the saved A document and interrupt B again. Require removal of the stale
home before retrying B online.

Each offline check puts Chrome offline, makes the loopback server return 503
even for browser-initiated worker updates and clears the HTTP cache.
A fresh tab must receive the HTML and application module from the worker.
Check the Japanese home heading, composer, username, account ID and
session token, and reject any cached API requests. Restore connectivity
before continuing or signing out. Interruptions after the startup report,
eviction under storage pressure and offline CDN delivery remain unverified.

### Signed-in WebUI with assets on another origin

After rolling back to A, keep the second viewer signed in and open a new
tab with Vite URLs under `/prefix/vite/assets/` on another loopback host.
Only the test runner selects this asset host and extends the content
security policy for the tested public, error, admin, home and appearance pages.
The second server exposes staged assets and OCR language data with anonymous CORS. The check fails if a static request
carries a cookie, Authorization header or query string.

Verify the Rails module, preload and stylesheet tags, Japanese home,
composer, web font and lazy keyboard shortcuts. The page must retain
the signed-in account and token. The API and worker stay on the original
origin. Check that neither API requests nor cross-origin requests enter
Cache Storage.

Keep the original tab and the new tab open. In the appearance form on
the second host's assets, preview Mastodon Light. Check the background
color change and the preview stylesheet's integrity against the manifest.
Submit the form and check the active theme after the Rails redirect.
The original tab still uses its default theme and imports keyboard
shortcuts from its original worker. Switch asset delivery back to the
application host. A fresh tab must use the saved light theme and keep the
same session. Only then open shortcuts in the older CDN tab and verify
that it still loads its module directly from the CDN. Finish with the
ordinary logout and token revocation checks.

This tests online loading with a separate hostname. It does not exercise
a deployed CDN, TLS, shared parent-domain cookies or offline CDN support.

## Before switching

Exercise real pages with and without a CDN, including the error page,
admin, public pages and logged-in WebUI. Check CSS ordering and theme
changes, translations, OCR, SRI enforcement, push notifications, service
worker updates and lazy imports from a tab opened before deployment.
Retain the old hashed files for that test and for rollback. Passing the
offline comparison alone does not enable Vite in Rails.
