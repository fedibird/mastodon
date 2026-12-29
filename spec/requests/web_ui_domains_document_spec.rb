# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'WebUI document origins' do
  let(:domains) do
    WebUiDomains::ConfiguredDomains.new(
      local_domain: 'social.example.org',
      web_domain: 'web.example.org',
      alternate_domains: [],
      use_https: true
    )
  end

  let(:entrance) { 'cf.web.example.org' }
  let(:configuration) { WebUiDomains::Configuration.load!(entrance, domains: domains) }

  before do
    https!
    host! entrance
    manifest = Webpacker.instance.manifest
    resolver = ->(name, **opts) { opts[:with_integrity] ? ["/packs-test/#{name}", nil] : "/packs-test/#{name}" }
    allow(manifest).to receive(:lookup!, &resolver)
    allow(manifest).to receive(:lookup, &resolver)
  end

  def document(gate)
    request = ActionDispatch::Request.new(Rack::MockRequest.env_for("https://#{entrance}/about", 'HTTP_HOST' => entrance))
    context = WebUiDomains::RequestContext.build(request, configuration: configuration, gate: gate)
    get '/about', env: { WebUiDomains::Middleware::CONTEXT_KEY => context }
    expect(response).to have_http_status(:ok)
    Nokogiri::HTML(response.body)
  end

  it 'projects initial streaming and keeps public metadata canonical for a verified entrance' do
    html = document(WebUiDomains::Gate.open_for_test)
    expect(html.at_css('head meta[name="web-ui-canonical-origin"]')['content']).to eq 'https://web.example.org'
    expect(html.at_css('link[rel="canonical"]')['href']).to eq 'https://web.example.org/about'
    expect(html.at_css('meta[property="og:url"]')['content']).to eq 'https://web.example.org/about'
    expect(JSON.parse(html.at_css('#initial-state').text).dig('meta', 'streaming_api_base_url')).to eq "wss://#{entrance}"
  end

  it 'excludes sibling asset hosts from markup and CSP, leaving explicit storage available' do
    ClimateControl.modify(CDN_HOST: 'https://web.example.org', S3_ENABLED: 'true', S3_ALIAS_HOST: 'files.example.org') do
      html = document(WebUiDomains::Gate.open_for_test)
      expect(html.at_css('meta[name="cdn-host"]')).to be_nil
      expect(html.css('link[rel="dns-prefetch"]').map { |node| node['href'] }).to eq ['https://files.example.org']
      csp = response.headers.fetch('Content-Security-Policy').split(';').map(&:strip)
      expect(csp.grep(/\Aconnect-src/).first.split).to contain_exactly('connect-src', "'self'", "wss://#{entrance}", 'https://files.example.org')
      expect(csp.grep(/\Ascript-src/).first).to eq "script-src 'self'"
      expect(csp).to include "form-action 'self'"
    end
  end

  it 'does not activate from a configured candidate alone' do
    html = document(WebUiDomains::Gate.closed)
    expect(html.at_css('head meta[name="web-ui-canonical-origin"]')).to be_nil
    expect(html.at_css('link[rel="canonical"]')['href']).to eq "https://#{entrance}/about"
    expect(JSON.parse(html.at_css('#initial-state').text).dig('meta', 'streaming_api_base_url')).to eq Rails.configuration.x.streaming_api_base_url
  end
end
