# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Status API cache measurements' do
  let(:user) { Fabricate(:user) }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read read:statuses') }
  let(:lines) { [] }

  before do
    allow(Rails.logger).to receive(:info).and_wrap_original do |original, *args, &block|
      lines << args.first if args.first.to_s.start_with?('api_cache_v1 ')
      original.call(*args, &block)
    end
  end

  it 'separates resolved viewers without copying identifiers or treating bypass as miss' do
    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: 'true', FEDIBIRD_PUBLIC_TIMELINE_CACHE: nil do
      get '/api/v1/timelines/public'
      get '/api/v1/timelines/public', headers: { 'Authorization' => "Bearer #{token.token}" }
      get '/api/v1/timelines/tag/testtag'
      get '/api/v1/custom_emojis'
      get '/api/v1/statuses/0'
    end
    expect(lines.size).to eq(3)
    expect(lines[0]).to include('group=public viewer=anonymous')
    expect(lines[1]).to include('group=public viewer=authenticated')
    expect(lines[2]).to include('group=tag viewer=anonymous')
    expect(lines).to all(match(%r{\Aapi_cache_v1 group=(public|tag) viewer=(anonymous|authenticated) links=\d+/\d+ fragments=\d+/\d+ bodies=\d+/\d+ page=0/0\z}))
    expect(ProfileCacheMetrics.counts).to be_nil
  end

  it 'counts actual anonymous page cache probes while authenticated and extra-query requests bypass it' do
    allow(Rails).to receive(:cache).and_return(ActiveSupport::Cache::MemoryStore.new)
    Fabricate(:status)
    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: 'true', FEDIBIRD_PUBLIC_TIMELINE_CACHE: 'true' do
      2.times { get '/api/v1/timelines/public?limit=40' }
      get '/api/v1/timelines/public?limit=40', headers: { 'Authorization' => "Bearer #{token.token}" }
      get '/api/v1/timelines/public?limit=1'
    end
    expect(lines.size).to eq(4)
    expect(lines[0]).to end_with('page=0/1')
    expect(lines[1]).to end_with('page=1/1')
    expect(lines[2]).to include('viewer=authenticated')
    expect(lines[2]).to end_with('page=0/0')
    expect(lines[3]).to end_with('page=0/0')
  end

  it 'counts tag page probes and keeps no-store with both flags disabled' do
    allow(Rails).to receive(:cache).and_return(ActiveSupport::Cache::MemoryStore.new)
    tag = Fabricate(:tag, name: 'delivery_test_tag')
    Fabricate(:status, tags: [tag])
    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: 'true', FEDIBIRD_PUBLIC_TIMELINE_CACHE: nil, FEDIBIRD_TAG_TIMELINE_CACHE: 'true' do
      2.times { get '/api/v1/timelines/tag/delivery_test_tag' }
      get '/api/v1/timelines/tag/delivery_test_tag', headers: { 'Authorization' => "Bearer #{token.token}" }
    end
    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: 'true', FEDIBIRD_PUBLIC_TIMELINE_CACHE: nil, FEDIBIRD_TAG_TIMELINE_CACHE: nil do
      get '/api/v1/timelines/tag/delivery_test_tag'
      expect(response.headers['Cache-Control']).to include('no-store')
    end
    expect(lines.size).to eq(4)
    expect(lines[0]).to end_with('page=0/1')
    expect(lines[1]).to end_with('page=1/1')
    expect(lines[2]).to end_with('page=0/0')
    expect(lines[3]).to end_with('page=0/0')
  end

  it 'preserves the outer counters when profiling a nested render' do
    ProfileCacheMetrics.set(counts: ProfileCacheMetrics::Counts.new) do
      ProfileCacheMetrics.measure(-> { 2 }) do
        ProfileCacheMetrics.counts.record(:links, nil)
        ProfileCacheMetrics.counts.record(:links, 'cached')
      end
      expect(ProfileCacheMetrics.counts.summary).to eq('links=1/2 fragments=0/0 bodies=0/0')
    end
  end

  it 'is opt-in' do
    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: nil do
      get '/api/v1/timelines/public'
    end
    expect(lines).to be_empty
  end
end
