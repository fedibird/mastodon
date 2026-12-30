# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Anonymous public timeline page cache' do
  let(:path) { '/api/v1/timelines/public' }
  let(:page) { "#{path}?limit=40" }
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }

  around do |example|
    previous = ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE']
    ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE'] = 'true'
    example.run
  ensure
    ENV['FEDIBIRD_PUBLIC_TIMELINE_CACHE'] = previous
  end

  before do
    allow(Rails).to receive(:cache).and_return(cache)
    allow(TimelineLinkLookups).to receive(:for_page).and_call_original
  end

  it 'reuses only the anonymous JSON and rebuilds pagination without a session or downstream caching' do
    older = Fabricate(:status)
    newer = Fabricate(:status)
    Fabricate(:status, visibility: :private)
    get page
    expect(body_as_json.pluck(:id)).to eq([newer.id.to_s, older.id.to_s])
    original = response.body.dup
    link = response.headers['Link'].to_s
    expect(link).to include("max_id=#{older.id}", "min_id=#{newer.id}")
    expect(response.headers['Set-Cookie']).to be_nil

    get page
    expect(response).to have_http_status(:ok)
    expect(response.media_type).to eq('application/json')
    expect(response.body).to eq(original)
    expect(response.headers['Link'].to_s).to eq(link)
    expect(response.headers['Set-Cookie']).to be_nil
    expect(response.headers['Cache-Control']).to include('no-store')
    expect(response.headers['Cache-Control']).not_to match(/stale|public/)
    expect(TimelineLinkLookups).to have_received(:for_page).once
  end

  it 'isolates locale and page size and never reuses a 40-row result for the default page' do
    Fabricate(:status)
    get page, headers: { 'Accept-Language' => 'ja' }
    get page, headers: { 'Accept-Language' => 'en' }
    get path, headers: { 'Accept-Language' => 'en' }
    get "#{path}?limit=20", headers: { 'Accept-Language' => 'en' }
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
    expect(response.headers['Link'].to_s).to include('limit=20')
  end

  it 'keeps explicit JSON requests separate and rebuilds them after a cache eviction' do
    Fabricate(:status)
    get page
    headers = { 'Accept' => 'application/json' }
    2.times { get page, headers: headers }
    expect(TimelineLinkLookups).to have_received(:for_page).twice
    cache.clear
    get page, headers: headers
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'does not cache a page beyond five seconds or extend it on hit' do
    old = Fabricate(:status)
    freeze_time do
      get page
      fresh = Fabricate(:status)
      travel 4.seconds
      get page
      expect(body_as_json.pluck(:id)).to eq([old.id.to_s])
      travel 1.second
      get page
      expect(body_as_json.pluck(:id)).to eq([fresh.id.to_s, old.id.to_s])
    end
  end

  it 'does not share a signed request, cookie, extra parameter, cursor, or compact response' do
    status = Fabricate(:status)
    get page
    get page, headers: { 'Signature' => 'present' }
    reset!
    cookies[:test] = '1'
    get page
    reset!
    get "#{page}&without_bot=true"
    get "#{page}&max_id=#{status.id}"
    expect(body_as_json).to eq([])
    get "#{page}&compact=true"
    expect(body_as_json).to have_key(:statuses)
    reset!
    get page
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(6).times
  end

  it 'keeps token-specific projections separate in both directions' do
    Fabricate(:status)
    token = Fabricate(:accessible_access_token, resource_owner_id: Fabricate(:user).id, scopes: 'read:statuses')
    get page
    original = response.body.dup
    expect(body_as_json.first).not_to have_key(:favourited)
    get page, headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(body_as_json.first).to have_key(:favourited)
    expect(response.headers['Cache-Control']).to include('no-store')
    reset!
    get page
    expect(response.body).to eq(original)
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end

  it 'still enforces preview permissions on hit' do
    Fabricate(:status)
    get page
    Setting.timeline_preview = false
    cache.delete(Setting.cache_key('timeline_preview', nil))
    get page
    expect(response).to have_http_status(422)
  end

  it 'rechecks deletion, visibility and account moderation on hit' do
    deleted, hidden, suspended, silenced = Array.new(4) { Fabricate(:status) }
    get page
    expect(body_as_json.size).to eq(4)
    deleted.discard
    hidden.update_column(:visibility, :private)
    suspended.account.update_column(:suspended_at, Time.current)
    silenced.account.update_column(:silenced_at, Time.current)
    get page
    expect(body_as_json).to eq([])
    expect(response.headers['Link']).to be_nil
  end

  it 'checks the quoted original and never replays a removed quote' do
    quoted = Fabricate(:status, text: 'original')
    19.times { Fabricate(:status, account: quoted.account) }
    Fabricate(:status, quote: quoted)
    get path
    expect(body_as_json.pluck(:id)).not_to include(quoted.id.to_s)
    expect(body_as_json.first[:quote][:id]).to eq(quoted.id.to_s)
    get path
    expect(TimelineLinkLookups).to have_received(:for_page).once
    quoted.discard
    get path
    expect(body_as_json.first[:quote]).to be_nil
  end

  it 'does not reuse pages with a scheduled expiry, even when scheduled after the cache fill' do
    status = Fabricate(:status)
    get page
    Fabricate(:status_expire, status_id: status.id, expires_at: 1.hour.from_now)
    2.times { get page }
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'drops the cached body after a post or profile edit' do
    status = Fabricate(:status, text: 'old content')
    get page
    status.update!(text: 'edited content')
    get page
    expect(body_as_json.first[:content]).to include('edited content')
    status.account.update!(display_name: 'Updated name')
    get page
    expect(body_as_json.first[:account][:display_name]).to eq('Updated name')
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'bypasses application-only tokens and transfer-encoded requests' do
    Fabricate(:status)
    token = Fabricate(:accessible_access_token, resource_owner_id: nil, scopes: 'read:statuses')
    get page
    get page, headers: { 'Authorization' => "Bearer #{token.token}" }
    expect(response.headers['Cache-Control']).to include('no-store')
    reset!
    get page, headers: { 'Transfer-Encoding' => 'chunked' }, env: { 'rack.input' => StringIO.new('') }
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'counts only anonymous page reads and reports app credentials separately' do
    Fabricate(:status)
    token = Fabricate(:accessible_access_token, resource_owner_id: nil, scopes: 'read:statuses')
    lines = []
    allow(Rails.logger).to receive(:info).and_wrap_original do |original, *args, &block|
      lines << args.first if args.first.to_s.start_with?('api_cache_v1 ')
      original.call(*args, &block)
    end

    ClimateControl.modify FEDIBIRD_API_CACHE_METRICS: 'true' do
      2.times { get page }
      get page, headers: { 'Authorization' => "Bearer #{token.token}" }
      head page
    end
    expect(lines.size).to eq(3)
    expect(lines[0]).to include('viewer=anonymous', 'page=0/1')
    expect(lines[1]).to include('viewer=anonymous', 'page=1/1')
    expect(lines[2]).to include('viewer=application', 'page=0/0')
  end

  it 'never includes the time spent rendering in a fresh five-second window' do
    status = Fabricate(:status)
    freeze_time do
      store = PublicFeed::AnonymousPageCache.new(PublicFeed.new(nil), 'https://example.org', '', :json, 40)
      store.prepare([status])
      travel 5.seconds
      store.write('[]')
      expect(store.read).to be_nil
    end
  end

  it 'rechecks local author preferences without an account touch' do
    author = Fabricate(:user)
    author.settings.show_application = true
    author.settings.hide_followers_count = false
    author.account.update!(followers_count: 7)
    Fabricate(:status, account: author.account, application: Fabricate(:application, name: 'Demo client'))
    2.times { get page }
    expect(TimelineLinkLookups).to have_received(:for_page).once
    expect(body_as_json.first.dig(:application, :name)).to eq('Demo client')
    author.settings.show_application = false
    get page
    expect(body_as_json.first[:application]).to be_nil
    expect(body_as_json.first.dig(:account, :followers_count)).to eq(7)
    author.settings.hide_followers_count = true
    get page
    expect(body_as_json.first.dig(:account, :followers_count)).to eq(0)
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'does not share a legacy application preference that lags the database' do
    author = Fabricate(:user)
    author.settings.show_application = false
    Fabricate(:status, account: author.account, application: Fabricate(:application, name: 'Demo client'))
    key = Setting.cache_key('show_application', author)
    cache.write(key, true)
    get page
    expect(body_as_json.first.dig(:application, :name)).to eq('Demo client')
    cache.write(key, false)
    get page
    expect(body_as_json.first[:application]).to be_nil
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end

  it 'does not cache the role of a user preloaded before a role change' do
    role = UserRole.create!(name: 'Former role', highlighted: true)
    author = Fabricate(:user, role: role)
    Fabricate(:status, account: author.account)
    allow_any_instance_of(PublicFeed::AnonymousPageCache).to receive(:prepare).and_wrap_original do |method, statuses|
      author.update_column(:role_id, nil)
      method.call(statuses)
    end
    get page
    expect(body_as_json.first.dig(:account, :roles).pluck(:name)).to include('Former role')
    get page
    expect(body_as_json.first.dig(:account, :roles)).to be_empty
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end

  it 'does not cache a moved profile or replay a suspended destination' do
    destination = Fabricate(:account, display_name: 'Old destination')
    status = Fabricate(:status)
    get page
    status.account.update_column(:moved_to_account_id, destination.id)
    get page
    expect(body_as_json.first.dig(:account, :moved, :display_name)).to eq('Old destination')
    destination.update_column(:suspended_at, Time.current)
    get page
    expect(body_as_json.first.dig(:account, :moved, :display_name)).not_to eq('Old destination')
    expect(TimelineLinkLookups).to have_received(:for_page).exactly(3).times
  end

  it 'does not reuse an open poll across its closing time' do
    poll = Fabricate(:poll)
    poll.status.update_column(:poll_id, poll.id)
    freeze_time do
      poll.update_column(:expires_at, 2.seconds.from_now)
      get page
      expect(body_as_json.first.dig(:poll, :expired)).to be(false)
      travel 3.seconds
      get page
      expect(body_as_json.first.dig(:poll, :expired)).to be(true)
    end
  end

  it 'loads quotes and their poll associations before preparing the page' do
    2.times { Fabricate(:status, quote: Fabricate(:status)) }
    allow_any_instance_of(PublicFeed::AnonymousPageCache).to receive(:prepare).and_wrap_original do |method, statuses|
      quoting = statuses.select(&:quote_id)
      expect(quoting.size).to eq(2)
      expect(quoting.all? { |row| row.association(:quote).loaded? }).to be(true)
      expect(quoting.all? { |row| row.quote.association(:preloadable_poll).loaded? }).to be(true)
      method.call(statuses)
    end

    2.times { get page }
    expect(TimelineLinkLookups).to have_received(:for_page).once
  end

  it 'rechecks a quoted poll deadline even without a status or poll timestamp change' do
    poll = Fabricate(:poll)
    poll.status.update_column(:poll_id, poll.id)
    19.times { Fabricate(:status, account: poll.status.account) }
    Fabricate(:status, quote: poll.status)
    freeze_time do
      poll.update_column(:expires_at, 1.hour.from_now)
      2.times { get "#{path}?limit=20" }
      expect(body_as_json.pluck(:id)).not_to include(poll.status.id.to_s)
      expect(body_as_json.first.dig(:quote, :poll, :expired)).to be(false)
      expect(TimelineLinkLookups).to have_received(:for_page).once
      poll.update_column(:expires_at, 1.second.ago)
      get path
      expect(body_as_json.first.dig(:quote, :poll, :expired)).to be(true)
      expect(TimelineLinkLookups).to have_received(:for_page).twice
    end
  end

  it 'does not store an open poll exactly at its deadline' do
    poll = Fabricate(:poll)
    poll.status.update_column(:poll_id, poll.id)
    freeze_time do
      poll.update_column(:expires_at, Time.current)
      get page
      expect(body_as_json.first.dig(:poll, :expired)).to be(false)
      travel 1.second
      get page
      expect(body_as_json.first.dig(:poll, :expired)).to be(true)
    end
  end

  it 'discards a page when poll totals become hidden' do
    poll = Fabricate(:poll, expires_at: 1.hour.from_now, hide_totals: false)
    poll.status.update_column(:poll_id, poll.id)
    get page
    poll.update_column(:hide_totals, true)
    get page
    expect(body_as_json.first.dig(:poll, :options).pluck(:votes_count)).to all(be_nil)
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end

  it 'skips internal reuse but still prevents downstream caching by default' do
    ENV.delete('FEDIBIRD_PUBLIC_TIMELINE_CACHE')
    Fabricate(:status)
    2.times { get page }
    expect(response.headers['Cache-Control']).to include('no-store')
    expect(TimelineLinkLookups).to have_received(:for_page).twice
  end
end
