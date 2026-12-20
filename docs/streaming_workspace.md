# Streaming dependencies

Use Node 24 and the version of Yarn pinned in the root `package.json`.
Run the commands below from the repository root. Both workspaces share one
`yarn.lock`. Keep both package manifests and `.yarnrc.yml` when staging
a build. See [toolchain setup](webui_typescript.md#setup) for Corepack.

## Full checkout

```sh
corepack yarn install --immutable
corepack yarn test:streaming:unit
```

This installs the WebUI and Streaming together. Rails asset builds continue
to use the full installation. Add server dependencies with
`corepack yarn workspace @fedibird/streaming add <package>`. Declare
shared dependencies in each workspace that imports them.

## Streaming only

In a **separate clean checkout** on the target platform, run

```sh
corepack yarn workspaces focus @fedibird/streaming --production
corepack yarn test:streaming:unit
NODE_ENV=production node ./streaming/index.js
```

The last command starts the service with the usual PostgreSQL, Redis and
environment settings. Start from the repository root so dotenv finds
`.env.production`. Keep the root `node_modules` and any
`streaming/node_modules` together with the source. Yarn may hoist
dependencies into the root directory.

Focus changes the installed packages in place. Use a separate checkout from
any running release. Restore the full installation with
`corepack yarn install --immutable` before building the WebUI. For rollback,
keep the previous release and its dependencies together.

## Isolated check

The Streaming CI job starts from a fresh checkout on Node 24 and 26.
After the focused install, it runs the unit tests and checks that Webpack,
React and Jest cannot be resolved. To repeat the connection test, use a
disposable local Redis instance and a checkout without `.env.production`.
Set `STREAMING_TEST_REDIS_PORT` to that instance's port, then run

```sh
timeout --kill-after=5s 45s node streaming/check_workspace.mjs
```

The check starts one worker on loopback port 4027, receives a hashtag event
over WebSocket, disconnects, verifies that the Redis subscriber count returns
to zero, then reconnects and verifies a second event. It uses a random Redis
namespace. The separate authenticated tests still require a test database.
