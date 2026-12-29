# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ThreadResolveWorker do
  subject(:resolve) { described_class.new.perform(child.id, url) }

  let(:child) { Fabricate(:status, reply: true) }
  let(:url) { 'https://remote.example/parent' }
  let(:parent) { Fabricate(:status) }

  [HTTP::TimeoutError, HTTP::ConnectionError].each do |failure|
    it "propagates #{failure} without leaking a URL and preserves default callers" do
      stub_request(:get, url).to_raise(failure.new("failed on #{url}"))
      expect(FetchRemoteStatusService.new.call(url)).to be_nil
      expect { resolve }.to raise_error(FetchResourceService::TemporaryError, failure.name)
      expect(child.reload.in_reply_to_id).to be_nil
    end
  end

  [408, 429, 500, 502, 503, 504].each do |code|
    it "propagates HTTP #{code} only on the opt-in path" do
      stub_request(:get, url).to_return(status: code)
      expect(FetchRemoteStatusService.new.call(url)).to be_nil
      expect { resolve }.to raise_error(FetchResourceService::TemporaryError, "HTTP #{code}")
    end
  end

  [400, 403, 404, 410, 501].each do |code|
    it "finishes on HTTP #{code}" do
      stub_request(:get, url).to_return(status: code)
      expect { resolve }.not_to change { child.reload.in_reply_to_id }
    end
  end

  it 'propagates temporary errors when following an alternate link' do
    stub_request(:get, url).to_return(headers: { 'Content-Type' => 'text/html' }, body: '<link rel="alternate" type="application/activity+json" href="https://remote.example/note">')
    stub_request(:get, 'https://remote.example/note').to_return(status: 503)
    expect { resolve }.to raise_error(FetchResourceService::TemporaryError)
  end

  it 'links on retry and skips duplicate lookups' do
    stub_request(:get, url).to_return(status: 503)
    expect { resolve }.to raise_error(FetchResourceService::TemporaryError)
    service = instance_double(FetchRemoteStatusService)
    allow(FetchRemoteStatusService).to receive(:new).and_return(service)
    expect(service).to receive(:call).with(url, raise_on_temporary_error: true).once.and_return(parent)
    2.times { described_class.new.perform(child.id, url) }
    expect(child.reload.in_reply_to_id).to eq(parent.id)
  end

  it 'preserves a link created during the fetch' do
    other = Fabricate(:status)
    service = instance_double(FetchRemoteStatusService)
    allow(FetchRemoteStatusService).to receive(:new).and_return(service)
    allow(service).to receive(:call) do
      Status.find(child.id).update!(thread: other)
      parent
    end
    resolve
    expect(child.reload.in_reply_to_id).to eq(other.id)
  end

  context 'when the parent author is unknown' do
    let(:actor) { 'https://remote.example/users/author' }

    before do
      document = { '@context' => 'https://www.w3.org/ns/activitystreams', id: url, type: 'Note', attributedTo: actor, content: 'parent' }
      stub_request(:get, url).to_return(body: document.to_json, headers: { 'Content-Type' => 'application/activity+json' })
    end

    it 'retries a temporary actor error only for parent resolution' do
      stub_request(:get, actor).to_return(status: 503)
      expect(FetchRemoteStatusService.new.call(url)).to be_nil
      expect { resolve }.to raise_error(FetchResourceService::TemporaryError, 'HTTP 503')
    end

    it 'does not retry a missing actor' do
      stub_request(:get, actor).to_return(status: 404)
      expect { resolve }.not_to change { child.reload.in_reply_to_id }
    end

    it 'retries a temporary WebFinger error without changing default account fetches' do
      document = { '@context' => 'https://www.w3.org/ns/activitystreams', id: actor, type: 'Person', preferredUsername: 'author' }
      stub_request(:get, actor).to_return(body: document.to_json, headers: { 'Content-Type' => 'application/activity+json' })
      stub_request(:get, %r{https://remote.example/.well-known/webfinger}).to_return(status: 429)
      expect(ActivityPub::FetchRemoteAccountService.new.call(actor)).to be_nil
      expect { resolve }.to raise_error(FetchResourceService::TemporaryError, 'HTTP 429') { |error| expect(error.cause).to be_nil }
    end
  end
end
