# frozen_string_literal: true

require 'rails_helper'

RSpec.describe CacheBuster do
  let(:url) { 'https://media.example.org/file.png' }

  it 'preserves GET with explicit credentials and never forwards them on redirect' do
    first = stub_request(:get, url).with(headers: { 'X-Bust' => 'test' }).to_return(status: 302, headers: { 'Location' => 'https://other.example.org/file' })
    expect { described_class.new(secret_header: 'X-Bust', secret: 'test').bust(url) }.to raise_error(Mastodon::UnexpectedResponseError)
    expect(first).to have_been_requested.once
    expect(a_request(:get, 'https://other.example.org/file')).not_to have_been_made
  end

  it 'supports PURGE without a default credential and tolerates an already missing key' do
    hit = stub_request(:purge, url).with { |r| !r.headers.key?('Secret-Header') }.to_return(status: 404)
    described_class.new(http_method: 'PURGE').bust(url)
    expect(hit).to have_been_requested.once
  end

  it 'rejects method names outside the allowlist' do
    expect { described_class.new(http_method: 'send') }.to raise_error(KeyError)
  end

  it 'propagates upstream failure for Sidekiq retries' do
    stub_request(:post, url).to_return(status: 503)
    expect { described_class.new(http_method: 'post').bust(url) }.to raise_error(Mastodon::UnexpectedResponseError)
  end
end
