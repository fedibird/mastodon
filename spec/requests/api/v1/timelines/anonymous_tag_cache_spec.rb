# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Anonymous tag timeline page cache' do
  let(:tag) { Fabricate(:tag, name: 'cachetag') }
  let(:path) { "/api/v1/timelines/tag/#{tag.name}" }
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }

  around do |example|
    previous = ENV['FEDIBIRD_TAG_TIMELINE_CACHE']
    ENV['FEDIBIRD_TAG_TIMELINE_CACHE'] = 'true'
    example.run
  ensure
    ENV['FEDIBIRD_TAG_TIMELINE_CACHE'] = previous
  end

  before do
    allow(Rails).to receive(:cache).and_return(cache)
    allow(TimelineLinkLookups).to receive(:for_page).and_call_original
  end

  it 'isolates tags and rebuilds the requested links for each hit' do
    other = Fabricate(:tag, name: 'othercachetag')
    first = Fabricate(:status, tags: [tag], thread: Fabricate(:status))
    second = Fabricate(:status, tags: [other])
    get path
    expect(body_as_json.pluck(:id)).to eq([first.id.to_s])
    body = response.body.dup
    get "/api/v1/timelines/tag/#{other.name}"
    expect(body_as_json.pluck(:id)).to eq([second.id.to_s])
    get "#{path}?limit=20"
    expect(response.body).to eq(body)
    expect(response.headers['Link'].to_s).to include('limit=20', "max_id=#{first.id}")
    expect(response.headers['Set-Cookie']).to be_nil
    expect(response.headers['Cache-Control']).to include('no-store')
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end

  it 'rechecks tag membership and excluded authors without relying on status timestamps' do
    removed = Fabricate(:status, tags: [tag])
    hidden = Fabricate(:status, tags: [tag])
    get path
    expect(body_as_json.size).to eq(2)
    removed.tags.delete(tag)
    get path
    expect(body_as_json.pluck(:id)).to eq([hidden.id.to_s])
    get path
    expect(TimelineLinkLookups).to have_received(:for_page).twice
    TagAccountMute.create!(tag_id: tag.id, account_id: hidden.account_id)
    expect(tag.mute_accounts.exists?(hidden.account_id)).to be(true)
    get path
    expect(body_as_json).to eq([])
    expect(response.headers['Link']).to be_nil
  end

  it 'validates an untagged quote on hit' do
    quote = Fabricate(:status)
    Fabricate(:status, tags: [tag], quote: quote)
    2.times { get path }
    expect(body_as_json.first.dig(:quote, :id)).to eq(quote.id.to_s)
    expect(TimelineLinkLookups).to have_received(:for_page).once
    quote.discard
    get path
    expect(body_as_json.first[:quote]).to be_nil
  end

  it 'keeps filtered, signed, cookie and authenticated responses out of the anonymous cache' do
    Fabricate(:status, tags: [tag])
    token = Fabricate(:accessible_access_token, resource_owner_id: Fabricate(:user).id, scopes: 'read:statuses')
    get path
    original = response.body.dup
    get "#{path}?only_media=true"
    expect(body_as_json).to eq([])
    reset!
    get path, headers: { 'Signature' => 'test' }
    reset!
    cookies[:test] = '1'
    get path
    reset!
    get path, headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(body_as_json.first).to have_key(:favourited)
    reset!
    get path
    expect(response.body).to eq(original)
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(4).times
  end

  it 'checks preview access before a cache hit' do
    Fabricate(:status, tags: [tag])
    get path
    Setting.timeline_preview = false
    cache.delete(Setting.cache_key('timeline_preview', nil))
    get path
    expect(response).to have_http_status(422)
  end

  it 'expires the first page after five seconds' do
    first = Fabricate(:status, tags: [tag])
    freeze_time do
      get path
      second = Fabricate(:status, tags: [tag])
      travel 4.seconds
      get path
      expect(body_as_json.pluck(:id)).to eq([first.id.to_s])
      travel 1.second
      get path
      expect(body_as_json.pluck(:id)).to include(second.id.to_s)
    end
  end

  it 'does not share anything by default' do
    ENV.delete('FEDIBIRD_TAG_TIMELINE_CACHE')
    Fabricate(:status, tags: [tag])
    2.times { get path }
    expect(response.headers['Cache-Control']).to include('no-store')
    expect(response.headers['Cache-Control']).not_to match(/public|stale/)
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end
end
