Fedibird
========

[![GitHub release](https://img.shields.io/github/release/fedibird/mastodon.svg)][releases]
[![Compiled assets](https://github.com/fedibird/mastodon/actions/workflows/check-compiled-assets.yml/badge.svg?branch=fedibird)][assets]
[![Code Climate](https://img.shields.io/codeclimate/maintainability/fedibird/mastodon.svg)][code_climate]

[releases]: https://github.com/fedibird/mastodon/releases
[assets]: https://github.com/fedibird/mastodon/actions/workflows/check-compiled-assets.yml?query=branch%3Afedibird
[code_climate]: https://codeclimate.com/github/fedibird/mastodon

Fedibird is a **free, open-source social network server** based on ActivityPub, which is a fork of Mastodon arranged with features maintained by Takeshi Umeda (noellabo). For the official version of Mastodon, please visit the [official website](https://joinmastodon.org) and the [upstream repository](https://github.com/mastodon/mastodon).

For shared concepts and administration, see the [Mastodon documentation](https://docs.joinmastodon.org/).
Check the Fedibird revision you plan to use before following upstream installation or upgrade instructions.

## Mission

Fedibird's mission is to expand the possibilities of Mastodon and the Fediverse by providing features that the official Mastodon is unable to adopt for various reasons.

Some features are intentionally left out of the official Mastodon. Some features also bring a different user experience. Some features are simply in an experimental status.

Fedibird will follow the official Mastodon and provide feedback on the results obtained here.

## Highlighted features

### Subscription

Feeds information of interest to your timeline in a different way than following. Accounts, hashtags, keywords, domains, and more.

### Emoji Reactions

Emoji reactions are available, compatible with Misskey and Pleroma.

### Quotes

Allows quotes that are reachable to the original post, not dead copies.

### Groups

Allows you to create and manage groups, discover groups, a timeline dedicated to groups, and post to groups. You can join a group from your existing Fediverse account.

### Post expiry

When scheduling expiry, choose **Delete** or **Mark as expired**. Marking
a post as expired hides it from normal timelines. On Fedibird, the author,
people mentioned in the post and people who have favourited, bookmarked
or reacted to it with an emoji may still be able to open it. The post's
original visibility and other access checks still apply.

## Development environment

For a new checkout, start with the recommended versions below. Enable Yarn with
`corepack enable yarn`, then run `bundle install` and `yarn install --immutable`.
See [Web UI setup](docs/webui_typescript.md) for Corepack and build details.

Declared constraints describe what the manifests accept. Dependencies can impose
stricter limits. The CI table lists configured jobs. Follow the results links and
check the commit and individual jobs before treating a combination as verified.
PostgreSQL and Redis tags identify CI services. Their minimum supported server
versions are unspecified here.

<!-- BEGIN generated:development-environment -->

| Runtime | Recommended for development | Declared constraints |
| --- | --- | --- |
| Ruby | [4.0.10](.ruby-version) | `>= 3.2.0, < 4.1.0` in [Gemfile](Gemfile) |
| Node.js | [24](.nvmrc) | `>=20` [root](package.json) · `>=20` [Streaming](streaming/package.json) |
| Yarn | [4.19.0](package.json) | Pinned by `packageManager` |

[Gemfile](Gemfile) constraints include Rails `~> 8.1.0`, Rack `~> 3.2.9`, Sidekiq `~> 8.1.8`.

| Configured CI job | Ruby | Node.js | Services |
| --- | --- | --- | --- |
| [Development boot](.github/workflows/check-development.yml) ([results](https://github.com/fedibird/mastodon/actions/workflows/check-development.yml?query=branch%3Afedibird)) | 4.0.10, 3.2.8, 3.4.13 | 24 | — |
| [Assets](.github/workflows/check-compiled-assets.yml) ([results](https://github.com/fedibird/mastodon/actions/workflows/check-compiled-assets.yml?query=branch%3Afedibird)) · test | 4.0.10, 3.4.13, 3.2.8 | 24 | PostgreSQL 18, Redis 8 |
| [Assets](.github/workflows/check-compiled-assets.yml) ([results](https://github.com/fedibird/mastodon/actions/workflows/check-compiled-assets.yml?query=branch%3Afedibird)) · production | 4.0.10, 3.4.13, 3.2.8 | 24 | PostgreSQL 18, Redis 8 |
| [JS install and tests](.github/workflows/check-js-dependencies.yml) ([results](https://github.com/fedibird/mastodon/actions/workflows/check-js-dependencies.yml?query=branch%3Afedibird)) | — | 24, 26 | — |
| [Streaming](.github/workflows/check-js-dependencies.yml) ([results](https://github.com/fedibird/mastodon/actions/workflows/check-js-dependencies.yml?query=branch%3Afedibird)) | — | 24, 26 | Redis 8 |

<!-- END generated:development-environment -->

After changing a version or CI matrix, run `node script/check_readme.mjs --write`
and review the diff. Run `node script/check_readme.mjs --check` to verify it.

## Contributing

Fedibird is **free, open-source software** licensed under **AGPLv3**.

However, if you are not targeting Fedibird-specific features, please consider contributing to the upstream first; see Mastodon's [CONTRIBUTING.md](CONTRIBUTING.md). If you want to make an issue or pull request to Fedibird, please do so to the default branch of fedibird/mastodon.

## License

Copyright (C) 2018-2021 Takeshi Umeda  
based on code by Mastodon Copyright (C) 2016-2021 Eugen Rochko & other Mastodon contributors (see [AUTHORS.md](AUTHORS.md))

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License along with this program. If not, see <https://www.gnu.org/licenses/>.
