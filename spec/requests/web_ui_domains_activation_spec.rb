# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Activation of additional Web UI entrances', type: :request do
  let(:host) { 'one.web.example.org' }
  let(:domains) do
    WebUiDomains::ConfiguredDomains.new(local_domain: 'social.example.org', web_domain: 'web.example.org', alternate_domains: ['old.example.org'], use_https: true)
  end

  def configuration(raw = host, **options)
    WebUiDomains::Configuration.load!(raw, domains: domains, **options)
  end

  around do |example|
    previous = Rails.configuration.x.web_ui_domains
    example.run
  ensure
    Rails.configuration.x.web_ui_domains = previous
  end

  it 'keeps a staged list closed without the server switch' do
    Rails.configuration.x.web_ui_domains = configuration
    expect(WebUiDomains::Gate.current.enabled?).to be(false)
    expect(Rails.configuration.x.web_ui_domains.authorized_hosts).to be_empty
  end

  it 'uses the same frozen snapshot for host admission and session isolation' do
    active = configuration(" #{host.upcase}, two.web.example.org ", enabled: true)
    Rails.configuration.x.web_ui_domains = active
    expect(active.authorized_hosts).to eq([host, 'two.web.example.org'])
    expect(active.authorized_hosts).to be_frozen
    expect(WebUiDomains::Gate.current.enabled?).to be(true)
    https!
    host! host
    get '/auth/sign_in'
    expect(response).to have_http_status(:ok)
    expect(response.headers['Cache-Control']).to include('private', 'no-store')
    expect(response.cookies).to have_key('__Host-mastodon_session')
    expect(request.get_header(WebUiDomains::Entrance::ORIGIN)).to eq("https://#{host}")
    host! 'web.example.org'
    get '/auth/sign_in'
    expect(response).to have_http_status(:ok)
    expect(request.get_header(WebUiDomains::Entrance::ORIGIN)).to be_nil
    Rails.configuration.x.web_ui_domains = configuration
    expect(WebUiDomains::Gate.current.enabled?).to be(false)
  end

  it 'preserves the host-independent liveness check without permitting application requests' do
    Rails.configuration.x.web_ui_domains = configuration(enabled: true)
    host! '127.0.0.1'
    get '/health'
    expect(response).to have_http_status(:ok)
    get '/auth/sign_in'
    expect(response).to have_http_status(:forbidden)
  end

  it 'fails closed on missing, ambiguous or colliding settings' do
    [nil, ' , ', 'web.example.org', '例.web.example.org', "#{host},#{host.upcase}"].each do |raw|
      expect { configuration(raw, enabled: true) }.to raise_error(WebUiDomains::ConfigurationError)
    end
    expect { configuration(enabled: true, streaming_url: "wss://#{host}:443") }.to raise_error(WebUiDomains::ConfigurationError)
    expect { configuration(enabled: true, streaming_url: 'wss://stream.example.org') }.not_to raise_error
  end
end
