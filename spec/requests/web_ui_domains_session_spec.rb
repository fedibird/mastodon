# frozen_string_literal: true

require 'rails_helper'
require 'webauthn/fake_client'

RSpec.describe 'WebUI isolated entrances', type: :request do
  let(:first) { 'one.web.example.org' }
  let(:second) { 'two.web.example.org' }
  let(:domains) { WebUiDomains::ConfiguredDomains.new(local_domain: 'social.example.org', web_domain: 'web.example.org', alternate_domains: ['old.example.org'], use_https: true) }
  let(:password) { 'test-passphrase-for-entrances' }
  let(:alice) { Fabricate(:user, password: password, current_sign_in_at: nil) }
  let(:bob) { Fabricate(:user, password: password, current_sign_in_at: nil) }

  around do |example|
    previous = Rails.configuration.x.web_ui_domains
    previous_forgery = ActionController::Base.allow_forgery_protection
    Rails.configuration.x.web_ui_domains = WebUiDomains::Configuration.load!("#{first},#{second}", domains: domains)
    ActionController::Base.allow_forgery_protection = true
    example.run
  ensure
    Rails.configuration.x.web_ui_domains = previous
    ActionController::Base.allow_forgery_protection = previous_forgery
  end

  before do
    allow(WebUiDomains::Gate).to receive(:current).and_return(WebUiDomains::Gate.open_for_test)
    https!
    host! first
  end

  def form
    get '/auth/sign_in'
    expect(response).to have_http_status(200)
    Nokogiri::HTML(response.body).at_css('input[name="authenticity_token"]')['value']
  end

  def log_in(user, host)
    host! host
    post '/auth/sign_in', params: { authenticity_token: form, user: { email: user.email, password: password } }, headers: { 'Origin' => "https://#{host}" }
    expect(response).to have_http_status(:redirect)
    expect(URI(response.location).host).to eq host
  end

  def state
    get '/web'
    expect(response).to have_http_status(200)
    JSON.parse(Nokogiri::HTML(response.body).at_css('#initial-state').text).fetch('meta')
  end

  it 'scopes the manifest and share target to each verified entrance' do
    [first, second].each do |host|
      host! host
      get '/manifest'
      expect(response).to have_http_status(:ok)
      manifest = JSON.parse(response.body)
      expect(manifest).to include('start_url' => "https://#{host}/web/timelines/home", 'scope' => "https://#{host}/")
      expect(manifest.dig('share_target', 'action')).to eq "https://#{host}/share"
      expect(manifest.fetch('icons').first.fetch('src')).to start_with("https://#{host}/")
      expect(manifest).not_to have_key('id')
      expect(response.headers['Cache-Control']).to include('private', 'no-store')
    end
  end

  def subscribe(host)
    log_in(alice, host)
    token = state.fetch('access_token')
    csrf = Nokogiri::HTML(response.body).at_css('meta[name="csrf-token"]')['content']
    headers = { 'X-CSRF-Token' => csrf, 'Origin' => "https://#{host}", 'Authorization' => "Bearer #{token}" }
    params = { subscription: { endpoint: "https://push.example.org/#{host}", keys: { auth: 'auth', p256dh: 'key' } } }
    post '/api/web/push_subscriptions', params: params, headers: headers, as: :json
    expect(response).to have_http_status(:ok)
    expect(JSON.parse(response.body).fetch('server_key')).to eq 'shared-key'
    [Web::PushSubscription.find(JSON.parse(response.body).fetch('id')), headers]
  end

  it 'restores the entrance if another tab rotates immediately after the session SELECT' do
    log_in(alice, first)
    other_tab = alice.session_activations.reload.sole
    old_id = other_tab.access_token_id
    Setting.post_draft_sync = true
    Setting.post_draft_sync_testers = alice.id.to_s
    rotated = false
    rotate = lambda do |*args|
      query = args.last.fetch(:sql)
      next if rotated || !query.match?(/SELECT .* FROM "session_activations" .*"session_id" .*"issued_origin"/i)

      rotated = true
      expect(PostDrafts::WebSession.prepare(other_tab).enabled).to be true
    end

    meta = ActiveSupport::Notifications.subscribed(rotate, 'sql.active_record') { state }
    expect(rotated).to be true
    expect(other_tab.reload.access_token_id).not_to eq old_id
    expect(meta.fetch('access_token')).to eq other_tab.token
  end

  it 'keeps the linked web push subscription usable after a draft scope rotation' do
    allow(Rails.configuration.x).to receive(:vapid_public_key).and_return('shared-key')
    subscription, headers = subscribe(first)
    previous_id = subscription.access_token_id
    Setting.post_draft_sync = true
    Setting.post_draft_sync_testers = alice.id.to_s

    credential = state.fetch('access_token')
    expect(subscription.reload.access_token_id).not_to eq previous_id
    expect(subscription.access_token_id).to eq alice.session_activations.reload.sole.access_token_id
    put "/api/web/push_subscriptions/#{subscription.id}", params: { data: { policy: 'none' } },
        headers: headers.merge('Authorization' => "Bearer #{credential}"), as: :json
    expect(response).to have_http_status(:ok)
    expect(subscription.reload.data['policy']).to eq 'none'
  end

  it 'rejects a stale push registration if the grant rotated just after authentication' do
    allow(Rails.configuration.x).to receive(:vapid_public_key).and_return('shared-key')
    subscription, headers = subscribe(first)
    other_tab = alice.session_activations.reload.sole
    Setting.post_draft_sync = true
    Setting.post_draft_sync_testers = alice.id.to_s

    allow(Api::Web::PushSubscriptionsController).to receive(:new).and_wrap_original do |build, *args|
      build.call(*args).tap do |controller|
        allow(controller).to receive(:require_active_session).and_wrap_original do |check|
          check.call
          expect(PostDrafts::WebSession.prepare(other_tab).enabled).to be true
        end
      end
    end

    params = { subscription: { endpoint: "https://push.example.org/new", keys: { auth: 'auth', p256dh: 'key' } } }
    post '/api/web/push_subscriptions', params: params, headers: headers, as: :json
    expect(response).to have_http_status(:unauthorized)
    expect(subscription.reload.access_token_id).to eq other_tab.reload.access_token_id
    expect(other_tab.web_push_subscription_id).to eq subscription.id
  end

  it 'shares a VAPID public key but isolates subscriptions, bearer credentials and updates' do
    allow(Rails.configuration.x).to receive(:vapid_public_key).and_return('shared-key')
    a, = subscribe(first)
    b, headers = subscribe(second)
    expect(a.access_token_id).not_to eq b.access_token_id
    expect(a.session_activation.issued_origin).to eq "https://#{first}"
    expect(b.session_activation.issued_origin).to eq "https://#{second}"
    put "/api/web/push_subscriptions/#{a.id}", params: { data: { policy: 'none' } }, headers: headers, as: :json
    expect(response).to have_http_status(:not_found)
    expect(a.reload.data['policy']).to eq 'all'
    delete '/auth/sign_out', headers: headers.except('Authorization')
    expect(Web::PushSubscription.exists?(a.id)).to be true
    expect(Web::PushSubscription.exists?(b.id)).to be false
  end

  it 'separates two simultaneous accounts, reloading and logging out only one' do
    log_in(alice, first)
    set = Array(response.headers['Set-Cookie'])
    %w(__Host-session_id __Host-mastodon_session).each do |key|
      cookie = set.find { |entry| entry.start_with?("#{key}=") }
      expect(cookie).to match(/; path=\//i).and match(/; secure/i).and match(/; httponly/i)
      expect(cookie).not_to match(/; domain=/i)
    end
    expect(set.grep(/\A(?:remember_user_token|_session_id|_mastodon_session)=/)).to be_empty
    expect(response.headers['Cache-Control']).to include('private', 'no-store')
    a = alice.session_activations.sole
    expect(a.issued_origin).to eq "https://#{first}"
    expect(state['access_token']).to eq a.token
    log_in(bob, second)
    b = bob.session_activations.sole
    expect(state['access_token']).to eq b.token
    host! first
    expect(state['access_token']).to eq a.token
    csrf = Nokogiri::HTML(response.body).at_css('meta[name="csrf-token"]')['content']
    delete '/auth/sign_out', headers: { 'X-CSRF-Token' => csrf, 'Origin' => "https://#{first}" }
    expect(response).to have_http_status(:redirect)
    expect(SessionActivation.exists?(a.id)).to be false
    expect(Doorkeeper::AccessToken.exists?(a.access_token_id)).to be false
    host! second
    expect(state['access_token']).to eq b.token
  end

  it 'rejects cross-origin and absent origins even with a valid CSRF token' do
    csrf = form
    [{ 'Origin' => "https://#{second}" }, {}, { 'Origin' => 'null' }, { 'Referer' => "https://#{second}/" }].each do |headers|
      post '/auth/sign_in', params: { authenticity_token: csrf, user: { email: alice.email, password: password } }, headers: headers
      expect(response).to have_http_status(403)
    end
    expect(alice.session_activations).to be_empty
    post '/auth/sign_in', params: { authenticity_token: csrf, user: { email: alice.email, password: password } }, headers: { 'Referer' => "https://#{first}/auth/sign_in" }
    expect(response).to have_http_status(:redirect)
    expect(alice.session_activations.sole.issued_origin).to eq "https://#{first}"
  end

  it 'rejects duplicate credentials, inconsistent forwarding and unknown hosts before session writes' do
    get '/auth/sign_in', headers: { 'X-Forwarded-Host' => second }
    expect(response).to have_http_status(403)
    get '/auth/sign_in', headers: { 'Cookie' => '__Host-session_id=a; __Host-session_id=b' }
    expect(response).to have_http_status(400)
    host! 'web.example.org'
    get '/auth/sign_in', headers: { 'Cookie' => '_session_id=a; _session_id=b' }
    expect(response).to have_http_status(400)
    host! 'unknown.example.org'
    get '/auth/sign_in'
    expect(response).to have_http_status(403)
    expect(response.headers['Set-Cookie']).to be_nil
  end

  it 'does not use cookies for REST or mix a different bearer owner into a session' do
    log_in(alice, first)
    get '/api/v1/accounts/verify_credentials'
    expect(response).to have_http_status(401)
    other = Fabricate(:session_activation, user: bob, issued_origin: "https://#{first}")
    get '/api/v1/accounts/verify_credentials', headers: { 'Authorization' => "Bearer #{other.token}" }
    expect(response).to have_http_status(401)
    expect(state['access_token']).to eq alice.session_activations.sole.token
  end

  it 'permits the long HTML embed route without serving ActivityPub representations' do
    status = Fabricate(:status, account: alice.account, visibility: :public)
    path = "/users/#{alice.account.username}/statuses/#{status.id}/embed"
    get path, headers: { 'Accept' => 'text/html' }
    expect(response).to have_http_status(:ok)
    expect(response.media_type).to eq 'text/html'
    get path, headers: { 'Accept' => 'application/activity+json' }
    expect(response).to have_http_status(406)
    get "#{path}.json"
    expect(response).to have_http_status(406)
  end

  it 'keeps federation off additional entrances without blocking HTML or REST' do
    %w(/.well-known/webfinger /.well-known/host-meta /nodeinfo/2.0 /actor /users/sample/outbox /users/sample.json /@sample.json /@sample?format=json).each do |path|
      get path
      expect(response).to have_http_status(406), "#{path}: #{response.status}"
      expect(response.headers['Link']).to start_with('<https://web.example.org/')
    end
    %w(application/activity+json application/ld+json application/jrd+json).each do |accept|
      get '/@sample', headers: { 'Accept' => accept }
      expect(response).to have_http_status(406)
    end
    %w(/emoji_reactions/1 /generators/1).each do |path|
      get path, headers: { 'Accept' => '*/*' }
      expect(response).to have_http_status(406)
    end
    get '/@sample', headers: { 'Accept' => 'application/xml, application/json' }
    expect(response).to have_http_status(406)
    post '/inbox', as: :json
    expect(response).to have_http_status(404)
    get '/api/v1/instance', as: :json
    expect(response).to have_http_status(200)
    get '/manifest'
    expect(response).to have_http_status(200)
    get "/@#{alice.account.username}", headers: { 'Accept' => 'text/html' }
    expect(response).to have_http_status(200)
  end

  it 'rejects external login and ATProto entry points' do
    %w(/auth/auth/example /auth/auth/example/callback /settings/external_services/bluesky/authorize /oauth/bluesky/jwks).each do |path|
      get path
      expect(response).to have_http_status(404)
      expect(response.headers['Location']).to be_nil
    end
  end

  it 'never accepts a copied session from another entrance, including the same user' do
    log_in(alice, first)
    copied = cookies.to_hash
    host! second
    copied.each { |key, value| cookies[key] = value }
    get '/web'
    expect(response).to have_http_status(:redirect)
    expect(response.body).not_to include(alice.session_activations.sole.token)
    host! first
    expect(state['access_token']).to eq alice.session_activations.sole.token
  end

  def begin_two_factor
    alice.update!(otp_required_for_login: true, otp_secret: User.generate_otp_secret(32))
    post '/auth/sign_in', params: { authenticity_token: form, user: { email: alice.email, password: password } }, headers: { 'Origin' => "https://#{first}" }
    expect(response).to have_http_status(200)
    expect(alice.session_activations).to be_empty
    Nokogiri::HTML(response.body).at_css('meta[name="csrf-token"]')['content']
  end

  it 'accepts a recovery code once and registers a new security key only for this entrance' do
    codes = alice.generate_otp_backup_codes!
    alice.save!
    csrf = begin_two_factor
    post '/auth/sign_in', params: { authenticity_token: csrf, user: { otp_attempt: codes.first } }, headers: { 'Origin' => "https://#{first}" }
    expect(response).to have_http_status(:redirect)
    expect(alice.reload.otp_backup_codes.size).to eq codes.size - 1
    state
    csrf = Nokogiri::HTML(response.body).at_css('meta[name="csrf-token"]')['content']
    headers = { 'Origin' => "https://#{first}", 'X-CSRF-Token' => csrf }
    get '/settings/security_keys/options', headers: headers, as: :json
    expect(response).to have_http_status(200)
    rp_id = response.parsed_body.dig('rp', 'id')
    expect(rp_id).to eq 'web.example.org'
    client = WebAuthn::FakeClient.new("https://#{first}")
    credential = client.create(challenge: response.parsed_body.fetch('challenge'), rp_id: rp_id)
    params = { credential: credential, nickname: 'test key' }
    post '/settings/security_keys', params: params, headers: headers, as: :json
    expect(response).to have_http_status(200)
    post '/settings/security_keys', params: params, headers: headers, as: :json
    expect(response).to have_http_status(422)
    expect(alice.webauthn_credentials.count).to eq 1
  end

  it 'waits for a valid OTP and rejects a second step without CSRF proof' do
    csrf = begin_two_factor
    post '/auth/sign_in', params: { user: { otp_attempt: alice.current_otp } }, headers: { 'Origin' => "https://#{first}" }
    expect(response).to have_http_status(422)
    expect(alice.session_activations).to be_empty
    post '/auth/sign_in', params: { authenticity_token: csrf, user: { otp_attempt: alice.current_otp } }, headers: { 'Origin' => "https://#{first}" }
    expect(response).to have_http_status(:redirect)
    expect(alice.session_activations.reload.sole.issued_origin).to eq "https://#{first}"
  end

  [0, 2].each do |counter|
    it "limits an existing key to the issuing origin, with sign count #{counter}" do
      authenticator = WebAuthn::FakeAuthenticator.new
      rp_id = 'web.example.org'
      client = WebAuthn::FakeClient.new("https://#{rp_id}", authenticator: authenticator)
      key = WebAuthn::Credential.from_create(client.create)
      alice.webauthn_credentials.create!(external_id: key.id, nickname: 'test', public_key: key.public_key, sign_count: 0)
      csrf = begin_two_factor
      headers = { 'Origin' => "https://#{first}", 'X-CSRF-Token' => csrf }
      get '/auth/sessions/security_key_options', headers: headers, as: :json
      expect(response.parsed_body.fetch('rpId')).to eq rp_id
      bad = client.get(challenge: response.parsed_body.fetch('challenge'), rp_id: rp_id, sign_count: 1)
      post '/auth/sign_in', params: { user: { credential: bad } }, headers: headers, as: :json
      expect(response).to have_http_status(422)
      expect(alice.session_activations).to be_empty
      get '/auth/sessions/security_key_options', headers: headers, as: :json
      client = WebAuthn::FakeClient.new("https://#{first}", authenticator: authenticator)
      good = client.get(challenge: response.parsed_body.fetch('challenge'), rp_id: rp_id, sign_count: counter)
      post '/auth/sign_in', params: { user: { credential: good } }, headers: headers, as: :json
      expect(response).to have_http_status(200)
      expect(alice.session_activations.reload.sole.issued_origin).to eq "https://#{first}"
      expect(alice.webauthn_credentials.sole.reload.sign_count).to eq counter
    end
  end
end
