# frozen_string_literal: true

require 'rails_helper'

RSpec.describe WebUiDomains::AssetPolicy do
  let(:domains) do
    WebUiDomains::ConfiguredDomains.new(local_domain: 'social.example.org', web_domain: 'web.example.org',
                                        alternate_domains: ['old.example.org'], use_https: true)
  end
  let(:configuration) { WebUiDomains::Configuration.load!('cf.web.example.org,2.web.example.org', domains: domains) }
  let(:context) { instance_double(WebUiDomains::RequestContext, access_origin: 'https://cf.web.example.org') }
  let(:settings) { { 'CDN_HOST' => 'https://static.example.org', 'S3_ENABLED' => 'true', 'S3_ALIAS_HOST' => 'files.example.org', 'SWIFT_ENABLED' => 'true', 'SWIFT_OBJECT_URL' => 'https://swift.example.org/v1/test' } }
  let(:policy) { described_class.new(context, configuration, env: settings) }

  it 'projects only fixed asset paths on all instance hosts' do
    %w(social.example.org web.example.org old.example.org 2.web.example.org).each do |host|
      expect(policy.project("https://#{host}/system/a.png?original_ext=jpg")).to eq 'https://cf.web.example.org/system/a.png?original_ext=jpg'
      expect(policy.project("https://#{host}/auth/sign_in")).to be_nil
    end
    expect(policy.project('//web.example.org/media_proxy/1/small')).to eq 'https://cf.web.example.org/media_proxy/1/small'
    expect(policy.project('/emoji/x.svg')).to eq '/emoji/x.svg'
  end

  it 'retains signed bytes on explicitly configured dedicated origins only' do
    %w(files.example.org static.example.org).each do |host|
      url = "https://#{host}/a%2Fb?X-Amz-Signature=ABC%2Fdef&k=1&k=2"
      expect(policy.project(url)).to eq url
    end
    %w(https://web.example.org/system/a?Signature=x https://third.example.org/system/a
       https://files.example.org:9443/p https://x@files.example.org/p http://static.example.org/a
       https://web.example.org/system/%2e%2e/admin //external.invalid/x).each do |value|
      expect(policy.project(value)).to be_nil
    end
  end

  it 'preserves explicit third party images without treating another entrance as external' do
    expect(policy.project('https://third.example.org/icon', external: true)).to eq 'https://third.example.org/icon'
    expect(policy.project('https://old.example.org./icon', external: true)).to be_nil
    expect(policy.project('https://web.example.org/system/icon', external: true)).to eq 'https://cf.web.example.org/system/icon'
  end

  it 'never promotes an entrance to a dedicated delivery host and preserves the request policy' do
    settings.merge!('CDN_HOST' => 'https://old.example.org', 'S3_ALIAS_HOST' => '2.web.example.org')
    expect(policy.cdn).to be_nil
    expect(policy.storage).to be_empty
    original = ActionDispatch::ContentSecurityPolicy.new
    original.script_src :self, 'https://old.example.org', "'wasm-unsafe-eval'"
    original.img_src :https, 'https://web.example.org'
    adjusted = original.clone
    policy.apply(adjusted, 'wss://cf.web.example.org')
    expect(adjusted.directives.fetch('connect-src')).to contain_exactly("'self'", 'wss://cf.web.example.org')
    expect(adjusted.directives.fetch('script-src')).to contain_exactly("'self'", "'wasm-unsafe-eval'")
    expect(adjusted.directives.fetch('img-src')).to eq ['https:']
    expect(original.directives.fetch('script-src')).to include 'https://old.example.org'
  end
end

RSpec.describe WebUiDomains::AssetPolicy, 'delivery configuration' do
  let(:configuration) { Rails.configuration.x.web_ui_domains }
  let(:context) { instance_double(WebUiDomains::RequestContext, access_origin: 'https://cf.web.example.org') }
  let(:settings) { { 'SWIFT_ENABLED' => 'true', 'SWIFT_OBJECT_URL' => 'https://swift.example.org/v1/test' } }
  let(:policy) { described_class.new(context, configuration, env: settings) }

  it 'allows only the configured delivery host of the active backend' do
    settings.merge!('S3_ENABLED' => 'true', 'S3_ALIAS_HOST' => 'files.example.org', 'S3_HOSTNAME' => 's3.example.org', 'S3_BUCKET' => 'files')
    storage = -> { described_class.new(context, configuration, env: settings).storage }
    expect(storage.call).to eq ['https://files.example.org']
    settings.delete('S3_ALIAS_HOST')
    expect(storage.call).to eq ['https://files.s3.example.org']
    settings['S3_ENDPOINT'] = 'https://s3.example.org'
    expect(storage.call).to eq ['https://s3.example.org']
    settings.delete('S3_HOSTNAME')
    expect(storage.call).to be_empty
    settings.delete('S3_ENABLED')
    expect(storage.call).to eq ['https://swift.example.org']
    expect(policy.project('https://swift.example.org/v1/a?sig=%2F')).to eq 'https://swift.example.org/v1/a?sig=%2F'
  end
end
