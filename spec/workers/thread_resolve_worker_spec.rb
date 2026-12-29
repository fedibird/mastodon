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
end
