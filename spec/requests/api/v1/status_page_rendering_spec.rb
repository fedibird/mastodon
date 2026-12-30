# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Request-local status rendering' do
  let(:viewer) { Fabricate(:user) }
  let(:headers) { auth_headers_for(viewer, 'read') }
  let(:author) { Fabricate(:account, username: 'poster', domain: 'page.example', display_name: 'First') }
  let(:profile) { "/api/v1/accounts/#{author.id}/statuses" }
  let(:posts) { Array.new(3) { Fabricate(:status, account: author) } }

  def fetch_page(path, params = {}, auth = headers)
    get path, params: params, headers: auth
    expect(response).to have_http_status(:ok)
    [response.body, response.headers['Link'].to_s]
  end

  def compare_rendering
    optimized = false
    allow(TimelineLinkLookups).to receive(:for_page).and_wrap_original do |original, records, **options, &block|
      optimized ? original.call(records, **options, &block) : block.call
    end
    allow(REST::StatusSerializer).to receive(:new).and_wrap_original do |original, record, options = {}|
      original.call(record, optimized ? options : options.except(:page_accounts))
    end
    expected = yield
    optimized = true
    expect(yield).to eq(expected)
    expect(TimelineLinkLookups).to have_received(:for_page).twice
    expect(TimelineLinkLookups.processing_ids).to be_nil
  end

  it 'preserves anonymous profile JSON, embedded quotes, boosts and pagination' do
    Fabricate(:status, account: author, quote: Fabricate(:status))
    Fabricate(:status, account: author, reblog: Fabricate(:status))
    compare_rendering { fetch_page(profile, { limit: 2 }, {}) }
    expect(body_as_json.size).to eq(2)
    expect(body_as_json.first[:reblog]).to be_present
    expect(body_as_json.last[:quote]).to be_present
    expect(body_as_json.first).not_to have_key(:favourited)
  end

  it 'renders an author once per profile request and separates viewers' do
    author.update!(followed_message: 'Followers only')
    Fabricate(:follow, account: viewer.account, target_account: author)
    posts
    allow(REST::AccountSerializer).to receive(:new).and_call_original
    expect(REST::AccountSerializer).to receive(:new).with(an_object_having_attributes(id: author.id), anything).twice.and_call_original
    fetch_page(profile)
    expect(body_as_json.first[:account][:followed_message]).to include('Followers only')
    expect(body_as_json.first).to have_key(:favourited)
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['First'] * 3)
    author.update!(display_name: 'Second')
    fetch_page(profile, {}, {})
    expect(body_as_json.first[:account]).not_to have_key(:followed_message)
    expect(body_as_json.first).not_to have_key(:favourited)
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['Second'] * 3)
  end

  it 'keeps the compact profile on its original path' do
    posts
    expect(TimelineLinkLookups).not_to receive(:for_page)
    fetch_page(profile, compact: true)
    expect(body_as_json[:statuses].size).to eq(3)
  end

  it 'preserves batch responses with viewer-specific fields' do
    ids = posts.map(&:id)
    compare_rendering do
      fetch_page('/api/v1/statuses', id: ids)
    end
    expect(body_as_json.pluck(:id)).to match_array(ids.map(&:to_s))
    expect(body_as_json.first).to have_key(:favourited)
  end

  it 'preserves the response for a batch of updated statuses' do
    changes = posts.map { |post| { id: post.id, updated_at: 1.hour.ago.iso8601 } }
    compare_rendering { fetch_page('/api/v1/statuses/updated', d: changes) }
    expect(body_as_json.pluck(:id)).to match_array(posts.map { |post| post.id.to_s })
  end

  it 'retains every updated status above the lookup budget' do
    ids = Array.new(41) { Fabricate(:status, account: author).id }
    expect(TimelineLinkLookups).not_to receive(:for_page)
    fetch_page('/api/v1/statuses/updated', d: ids.map { |id| { id: id, updated_at: 1.hour.ago.iso8601 } })
    expect(body_as_json.pluck(:id)).to match_array(ids.map(&:to_s))
  end

  it 'preserves conversation ordering and embedded posts' do
    parent = Fabricate(:status)
    root = Fabricate(:status, thread: parent)
    child = Fabricate(:status, thread: root, quote: Fabricate(:status))
    compare_rendering { fetch_page("/api/v1/statuses/#{root.id}/context") }
    expect(body_as_json[:ancestors].pluck(:id)).to include(parent.id.to_s)
    expect(body_as_json[:descendants].pluck(:id)).to include(child.id.to_s)
  end

  it 'renders a repeated home author once and refreshes the next page' do
    posts.each { |post| redis.zadd(FeedManager.instance.key(:home, viewer.account_id), post.id, post.id) }
    allow(REST::AccountSerializer).to receive(:new).and_call_original
    expect(REST::AccountSerializer).to receive(:new).with(an_object_having_attributes(id: author.id), anything).twice.and_call_original
    fetch_page('/api/v1/timelines/home')
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['First'] * 3)
    author.update!(display_name: 'Second')
    fetch_page('/api/v1/timelines/home')
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['Second'] * 3)
  end
end
