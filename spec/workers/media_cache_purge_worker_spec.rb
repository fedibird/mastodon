# frozen_string_literal: true

require 'rails_helper'

RSpec.describe MediaCachePurgeWorker do
  let(:endpoint) { 'https://media.example.org/evict' }

  before do
    allow(CacheBuster).to receive(:media_enabled?).and_return(true)
    allow(CacheBuster).to receive(:media_endpoint).and_return(endpoint)
    allow(ENV).to receive(:fetch).and_call_original
    allow(ENV).to receive(:fetch).with('CACHE_BUSTER_MEDIA_KEY_FILE').and_return('/test/key')
    allow(File).to receive(:read).and_call_original
    allow(File).to receive(:read).with('/test/key').and_return('a' * 64)
  end

  it 'signs the deletion only after checking the row is absent' do
    allow(MediaAttachment).to receive_message_chain(:unscoped, :exists?).and_return(false)
    hit = stub_request(:post, endpoint).with do |req|
      payload, _, mac = req.body.rpartition(':')
      payload.match?(/\Apurge-v1:\d+:42:all\z/) && mac == OpenSSL::HMAC.hexdigest('SHA256', 'a' * 64, payload)
    end.to_return(status: 204)
    described_class.new.perform('42')
    expect(hit).to have_been_requested.once
  end

  it 'does not send notifications for live attachments' do
    media = Fabricate(:media_attachment)
    described_class.new.perform(media.id.to_s)
    expect(a_request(:post, endpoint)).not_to have_been_made
  end

  it 'does not accept paths as attachment IDs' do
    expect { described_class.new.perform('../x') }.to raise_error(ArgumentError)
  end

  [200, 302, 307, 308].each do |status|
    it "rejects HTTP #{status} without following a Location header" do
      target = 'https://other.example.org/ignored'
      allow(MediaAttachment).to receive_message_chain(:unscoped, :exists?).and_return(false)
      hit = stub_request(:post, endpoint).to_return(status: status, headers: { 'Location' => target })

      expect { described_class.new.perform('42') }.to raise_error(Mastodon::UnexpectedResponseError)
      expect(hit).to have_been_requested.once
      expect(a_request(:any, target)).not_to have_been_made
    end
  end

  it 'retries a non-acknowledgement' do
    allow(MediaAttachment).to receive_message_chain(:unscoped, :exists?).and_return(false)
    stub_request(:post, endpoint).to_return(status: 500)
    expect { described_class.new.perform('42') }.to raise_error(Mastodon::UnexpectedResponseError)
  end
end
