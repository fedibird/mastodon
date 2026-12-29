# frozen_string_literal: true

require_relative '../../lib/web_ui_domains/entrance'
require_relative '../../lib/web_ui_domains/session_store'

Rails.application.config.middleware.insert_before ActionDispatch::Cookies, WebUiDomains::Entrance
Rails.application.config.session_store(
  WebUiDomains::SessionStore,
  key: '_mastodon_session',
  secure: Rails.env.production? || ENV['LOCAL_HTTPS'] == 'true',
  same_site: :lax
)
