# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'WebUI token binding', type: :request do
  let(:user) { Fabricate(:user) }
  let(:origin) { 'https://one.web.example.org' }
  let(:activation) { Fabricate(:session_activation, user: user, issued_origin: origin) }
  let(:token) { activation.access_token }
  let(:domains) { WebUiDomains::ConfiguredDomains.new(local_domain: 'web.example.org', web_domain: 'web.example.org', alternate_domains: [], use_https: true) }
  let(:configuration) { WebUiDomains::Configuration.load!('one.web.example.org,two.web.example.org', domains: domains) }

  def api_request(host, credential, path: '/api/v1/accounts/verify_credentials')
    https!
    host! host
    req = ActionDispatch::Request.new(Rack::MockRequest.env_for("https://#{host}/", 'HTTP_HOST' => host))
    context = WebUiDomains::RequestContext.build(req, configuration: configuration, gate: WebUiDomains::Gate.open_for_test)
    get path, headers: { 'Authorization' => "Bearer #{credential}" }, env: { WebUiDomains::Middleware::CONTEXT_KEY => context }
  end

  it 'preserves entrance and activation checks when enabling draft sync on an existing session' do
    previous = token
    Setting.post_draft_sync = true
    Setting.post_draft_sync_testers = user.id.to_s

    expect(PostDrafts::WebSession.prepare(activation).enabled).to be true
    replacement = activation.reload.access_token
    expect(replacement.scopes.to_s.split).to include('read:post_drafts', 'write:post_drafts')
    expect(replacement.requires_session).to be true
    expect(replacement.refresh_token).to be_nil
    api_request('one.web.example.org', replacement.token)
    expect(response).to have_http_status(200)
    api_request('one.web.example.org', previous.token)
    expect(response).to have_http_status(401)
    %w(two.web.example.org web.example.org).each do |host|
      api_request(host, replacement.token)
      expect(response).to have_http_status(401)
    end
    activation.delete
    api_request('one.web.example.org', replacement.token)
    expect(response).to have_http_status(401)
  end

  it 'removes the replacement on logout even when the legacy session was loaded before rotation' do
    legacy = Fabricate(:session_activation, user: user, session_id: 'legacy')
    logout = SessionActivation.find(legacy.id)
    expect(logout.access_token.id).to eq legacy.access_token_id
    Setting.post_draft_sync = true
    Setting.post_draft_sync_testers = user.id.to_s

    expect(PostDrafts::WebSession.prepare(legacy).enabled).to be true
    replacement = legacy.reload.access_token
    api_request('web.example.org', replacement.token)
    expect(response).to have_http_status(200)
    logout.destroy!
    api_request('web.example.org', replacement.token)
    expect(response).to have_http_status(401)
    expect(Doorkeeper::AccessToken.exists?(replacement.id)).to be false
  end

  it 'accepts only the issuing entrance, including after the gate closes' do
    expect(token.requires_session).to be true
    expect(token.refresh_token).to be_nil
    api_request('one.web.example.org', token.token)
    expect(response).to have_http_status(200)
    expect(response.parsed_body['id']).to eq user.account_id.to_s
    %w(two.web.example.org web.example.org).each do |host|
      api_request(host, token.token)
      expect(response).to have_http_status(401)
    end
    host! 'one.web.example.org'
    get '/api/v1/accounts/verify_credentials', headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(response).to have_http_status(401)
    api_request('web.example.org', token.token, path: '/oauth/token/info')
    expect(response).to have_http_status(401)
  end

  it 'rejects a mismatched owner and an orphan without changing the token to legacy' do
    credential = token.token
    activation.update_column(:user_id, Fabricate(:user).id)
    api_request('one.web.example.org', credential)
    expect(response).to have_http_status(401)
    activation.delete
    expect(token.reload.requires_session).to be true
    %w(one.web.example.org web.example.org).each do |host|
      api_request(host, credential)
      expect(response).to have_http_status(401)
    end
  end

  it 'keeps unbound tokens on legacy paths and rejects invalid credentials even on public reads' do
    legacy = Fabricate(:session_activation, user: user, session_id: 'legacy').access_token
    expect(legacy.requires_session).to be_nil
    api_request('web.example.org', legacy.token)
    expect(response).to have_http_status(200)
    [legacy.token, 'invalid'].each do |credential|
      api_request('one.web.example.org', credential, path: '/api/v1/instance')
      expect(response).to have_http_status(401)
    end
  end

  it 'does not reuse a bound token for OAuth or leave it alive on normal logout' do
    id = token.id
    expect(Doorkeeper::AccessToken.matching_token_for(token.application, user.id, token.scopes)).to be_nil
    activation.destroy!
    expect(Doorkeeper::AccessToken.exists?(id)).to be false
  end

  it 'rolls back token creation when the activation cannot be saved' do
    activation
    expect do
      SessionActivation.transaction(requires_new: true) do
        Fabricate(:session_activation, user: user, issued_origin: origin)
      end
    end.to raise_error(ActiveRecord::RecordNotUnique)
    expect(Doorkeeper::AccessToken.where(resource_owner_id: user.id).count).to eq 1
  end
end
