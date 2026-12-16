# frozen_string_literal: true

# Run only against the disposable database and Redis service in the asset job.
abort 'Expected isolated Rails test database' unless Rails.env.test? && ActiveRecord::Base.connection_db_config.database == 'fedibird_ci_test' && ENV['DB_HOST'] == '127.0.0.1'
abort 'Expected isolated Redis' unless URI(ENV.fetch('REDIS_URL')).host == '127.0.0.1'

abort 'Expected HTTP loopback for browser session checks' if Rails.configuration.x.use_https

require 'capybara'
require 'English'
require_relative '../lib/vite/release'

paths = ENV.values_at('FEDIBIRD_VITE_MANIFEST', 'FEDIBIRD_VITE_NEXT_MANIFEST').map { |path| Pathname.new(path) }
store = paths.first.dirname.parent
abort 'Expected two releases in one store' unless paths.uniq.size == 2 && paths.last.dirname == paths.first.dirname

releases = paths.map do |path|
  Vite::Release.new(
    path.to_s,
    asset_host: 'http://127.0.0.1',
    locales: I18n.available_locales,
    themes: YAML.safe_load_file(Rails.root.join('config', 'themes.yml')).keys
  )
end

# Simulate routing to two pinned releases without changing global settings
# mid-request or exposing an HTTP endpoint to switch releases.
module SessionReleaseHelper
  private

  def vite_manifest
    request.env.fetch('fedibird.vite_manifest')
  end
end

Webpacker::Helper.prepend(Vite::PackHelper)
Webpacker::Helper.prepend(SessionReleaseHelper)
# Exercise the form tokens even though Rails normally disables CSRF in tests.
ActionController::Base.allow_forgery_protection = true

# Exercise a single administrative permission without granting administrator.
settings_role = UserRole.create!(name: 'Vite settings', permissions_as_keys: %w(manage_settings))
viewers = %w(alpha beta).map do |name|
  username = "vite_#{name}_#{SecureRandom.hex(4)}"
  password = SecureRandom.hex(24)
  user = User.create!(account: Account.new(username: username), email: "#{username}@example.org",
                      role: (settings_role if name == 'alpha'), password: password,
                      agreement: true, approved: true, confirmed_at: Time.current, locale: 'ja')
  Web::Setting.find_or_initialize_by(user: user).update!(data: { 'introductionVersion' => 20_181_216_044_202 })
  { username: username, id: user.account_id.to_s, email: user.email, password: password }
end

# Serve the staged assets and optional worker on the same loopback origin.
# Rails serves the real sign-in form, home, API and sign-out endpoints.
assets = Rack::Static.new(
  Rails.application,
  root: store.join('public').to_s,
  urls: ['/vite/assets/'],
  header_rules: [[%r{^/vite/assets/}, { 'Cache-Control' => 'public, max-age=31536000, immutable' }]]
)
workers = %w(sw.js sw-next.js).map { |file| store.join('public', file).binread }
# Restrict the temporary asset host and CSP to the pages exercised here.
cdn_paths = %w(/ /web/timelines/home /settings/preferences/appearance /about /missing-vite-fixture /admin/settings/edit /admin/roles)
app = lambda do |env|
  # Chromium can check /sw.js outside Playwright's offline emulation.
  next [503, { 'Cache-Control' => 'no-store' }, []] if store.join('offline').exist?

  index = store.join('use-next').exist? ? 1 : 0
  if env['PATH_INFO'] == '/sw.js'
    [200, { 'Content-Type' => 'application/javascript', 'Cache-Control' => 'no-store' }, [workers.fetch(index)]]
  else
    env['fedibird.vite_manifest'] = releases.fetch(index).manifest
    env['fedibird.vite_cdn'] = cdn_paths.include?(env['PATH_INFO']) && store.join('use-cdn').exist?
    assets.call(env)
  end
end
Capybara.server = :puma, { Silent: true }
# A second loopback origin serves only staged files, never Rails endpoints.
# Use a different hostname too, since cookies are shared across ports.
cors = { 'Access-Control-Allow-Origin' => '*' }
files = Rack::URLMap.new(
  '/vite/assets' => Rack::Files.new(store.join('public/vite/assets').to_s, cors),
  '/ocr/lang-data' => Rack::Files.new(Rails.public_path.join('ocr/lang-data').to_s, cors)
)
unexpected = Queue.new
static = lambda do |env|
  if env['HTTP_AUTHORIZATION'] || env['HTTP_COOKIE'] || !env['QUERY_STRING'].to_s.empty? || env['REQUEST_METHOD'] != 'GET'
    unexpected << true
    next [403, {}, []]
  end

  files.call(env)
end
cdn_app = Rack::URLMap.new('/prefix' => static)
cdn = Capybara::Server.new(cdn_app, host: '127.0.0.1').boot
host = "http://localhost:#{cdn.port}/prefix"
# The OCR language URL comes from the layout's cdn-host meta tag.
HomeController.helper do
  define_method(:cdn_host) { request.env['fedibird.vite_cdn'] ? host : super() }
end
# The unmatched route is handled by ApplicationController itself.
ApplicationController.asset_host = proc do |source, request|
  host if source.start_with?('/vite/assets/') && request&.env&.fetch('fedibird.vite_cdn', false)
end
ApplicationController.content_security_policy do |policy|
  if request.env['fedibird.vite_cdn']
    %w(script-src style-src font-src img-src connect-src).each do |directive|
      policy.directives.fetch(directive) << "#{host}/"
    end
  end
end

server = Capybara::Server.new(app, host: '127.0.0.1').boot

# Keep generated passwords out of arguments, artifacts and logs.
IO.popen(['node', 'script/check_vite_sessions.mjs', server.port.to_s, cdn.port.to_s], 'w') { |pipe| pipe.write(viewers.to_json) }
abort 'Vite browser session check failed' unless $CHILD_STATUS.success?
abort 'Unexpected credentials or request at the static origin' unless unexpected.empty?
abort 'Unexpected active WebUI session after logout' if SessionActivation.where(user_id: User.where(account_id: viewers.pluck(:id)).select(:id)).exists?

puts 'Verified Rails password login and session expiry for both Vite viewers'
