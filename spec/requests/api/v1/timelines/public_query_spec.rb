# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'Public timeline rendering' do
  def queries
    names = []
    callback = lambda do |*, payload|
      names << payload[:name] unless payload[:cached]
    end
    ActiveRecord::Base.uncached do
      ActiveSupport::Notifications.subscribed(callback, 'sql.active_record') { yield }
    end
    names.tally
  end

  def remote_status(index)
    link = %(<a href="https://short.example/#{index}">short</a>)
    note = %(<a href="https://profile.example/#{index}">profile</a>)
    account = Fabricate(:account, domain: "server#{index}.example", note: note,
                                  fields: [{ 'name' => 'URL', 'value' => %(<a href="https://field.example/#{index}">field</a>) }])
    Fabricate(:status, account: account, text: "<p>#{link}</p>")
  end

  it 'batches missing and present links across posts and profiles and preserves reference state' do
    records = Array.new(5) { |i| remote_status(i) }
    Fabricate(:unresolve_status_reference_param, status: records.first)
    RedirectLink.create!(url: 'https://short.example/0', redirected_url: 'https://target.example/page')
    RedirectLink.create!(url: 'https://field.example/1', redirected_url: 'https://target.example/field')
    Fabricate(:custom_emoji, domain: 'profile.example', uri: 'https://profile.example/2')

    counts = queries { get '/api/v1/timelines/public', params: { limit: 40 } }
    expect(response).to have_http_status(:ok)
    results = body_as_json.index_by { |entry| entry[:id] }
    first, second, third = records.take(3).map { |status| results.fetch(status.id.to_s) }

    expect(first[:content]).to include('https://target.example/page')
    expect(first[:needs_fetch]).to be(true)
    expect(second).not_to have_key(:needs_fetch)
    expect(second[:account][:fields].first[:value]).to include('https://target.example/field')
    expect(third[:account][:note]).to include('custom-emoji-url-link')
    expect(counts.fetch('CustomEmoji Load', 0)).to eq(1)
    expect(counts.fetch('RedirectLink Load', 0)).to eq(1)
    expect(counts.fetch('UnresolveStatusReferenceParam Load', 0)).to eq(1)
    expect(counts.fetch('Status Exists?', 0)).to eq(0)
    expect(counts.fetch('Node Load', 0)).to eq(0)
  end

  it 'preloads author statistics in the compact response' do
    records = Array.new(5) { |i| remote_status(i) }
    counts = queries { get '/api/v1/timelines/public', params: { limit: 40, compact: true } }

    expect(response).to have_http_status(:ok)
    expect(body_as_json[:accounts].pluck(:id)).to match_array(records.map { |status| status.account_id.to_s })
    expect(counts.fetch('AccountStat Load', 0)).to be_between(1, 2)
  end

  it 'bounds cold lookups across many remote links without persisting speculative results' do
    posts = Array.new(8) { |i| remote_status(i) }
    allow(Rails.cache).to receive(:read_multi).and_return({})
    allow(EntityCache.instance).to receive(:holding_status).and_call_original
    allow(EntityCache.instance).to receive(:holding_account).and_call_original

    counts = queries do
      TimelineLinkLookups.for_page(posts) do
        posts.each do |post|
          Formatter.instance.format(post, rest: true)
          Formatter.instance.simplified_format(post.account, rest: true)
          Formatter.instance.format_field(post.account, post.account.fields.first.value, rest: true)
        end
      end
    end
    expect(EntityCache.instance).not_to have_received(:holding_status)
    expect(EntityCache.instance).not_to have_received(:holding_account)
    expect(counts.fetch('Status Load', 0)).to eq(1)
    expect(counts.fetch('Account Load', 0)).to eq(1)
  end

  it 'keeps cached aliases, local routes, fragments and account suffixes distinct' do
    status = remote_status(0)
    url = 'https://other.example/@someone'
    status.text = %(<a href="#{url}/following#top">profile</a><a href="#{url}/123/references">refs</a>)
    cache = EntityCache.instance
    keys = {
      cache.resource_url_cache_key(:holding_account_v2, url) => status.account,
      cache.resource_url_cache_key(:holding_status_v2, "#{url}/123") => status,
    }
    allow(Rails.cache).to receive(:read_multi).and_return(keys)
    TimelineLinkLookups.for_page([status]) do
      content = Formatter.instance.format(status, rest: true)
      expect(content).to include('data-path="/following"', 'data-path="/references"')
      expect(TimelineLinkLookups.cached_entity(:holding_account_v2, 'https://local.test/unknown') { :fallback }).to eq(:fallback)
    end
  end

  it 'preserves whitespace when removing an inline reference span' do
    status = remote_status(0)
    status.text = '<p>before</p><span class="reference-link-inline"><a href="https://other.example/item">ref</a></span>'
    expected = Formatter.instance.format(status, rest: true)
    actual = TimelineLinkLookups.for_page([status]) { Formatter.instance.format(status, rest: true) }
    expect(actual).to eq(expected)
    expect(actual).not_to include('reference-link-inline')
  end

  it 'limits profile reuse to the same object and rendering scope' do
    status = remote_status(0)
    account = status.account
    second = Account.find(account.id)
    TimelineLinkLookups.for_page([status]) do
      expect(TimelineLinkLookups.profile(account, :note) { 'once' }).to eq('once')
      expect(TimelineLinkLookups.profile(account, :note) { 'twice' }).to eq('once')
      expect(TimelineLinkLookups.profile(second, :note) { 'other' }).to eq('other')
      expect(TimelineLinkLookups.sanitizer).to be_present
    end
    expect(TimelineLinkLookups.profile(account, :note) { 'fresh' }).to eq('fresh')
    expect(TimelineLinkLookups.sanitizer).to be_nil
  end

  it 'ignores unsaved references but recognizes persisted references after preloading' do
    status = remote_status(0)
    target = remote_status(1)
    status.references.load
    status.references.build
    expect(status.persisted_references?).to be(false)

    Fabricate(:status_reference, status: status, target_status: target)
    expect(status.persisted_references?).to be(true)
    status.reload.references.load
    TimelineLinkLookups.for_page([status]) do
      expect(queries { expect(status.persisted_references?).to be(true) }).to be_empty
    end
    StatusReference.where(status_id: status.id).delete_all
    expect(status.persisted_references?).to be(false)
  end

  it 'only checks follows for messages and does not expose them to non-followers' do
    user = Fabricate(:user)
    token = Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read:statuses')
    posts = Array.new(8) { |i| remote_status(i) }
    posts.take(2).each { |post| post.account.update!(followed_message: 'followers only') }
    Fabricate(:follow, account: user.account, target_account: posts.first.account)

    counts = queries do
      get '/api/v1/timelines/public', params: { limit: 40 }, headers: { 'Authorization' => "Bearer #{token.token}" }
    end
    expect(response).to have_http_status(:ok)
    accounts = body_as_json.map { |entry| entry[:account] }
    expect(accounts.select { |account| account.key?(:followed_message) }.pluck(:id)).to eq([posts.first.account_id.to_s])
    expect(counts.fetch('Follow Exists?', 0)).to be <= 2
    expect(counts.fetch('Mention Load', 0)).to be <= 2
  end

  it 'resolves cold preview cards in bulk and preserves exact card identity' do
    posts = Array.new(8) { |i| remote_status(i) }
    target = posts.first
    target.update!(uri: 'https://remote.example/users/test/statuses/1')
    target.account.update!(uri: 'https://remote.example/users/test')
    urls = ["#{target.uri}/references", target.account.uri] + Array.new(6) { |i| "https://unseen.example/card/#{i}" }
    posts.zip(urls).each { |post, url| post.preview_cards << Fabricate(:preview_card, url: url) }
    allow(EntityCache.instance).to receive(:holding_status).and_call_original
    allow(EntityCache.instance).to receive(:holding_account).and_call_original

    get '/api/v1/timelines/public', params: { limit: 40 }
    expect(response).to have_http_status(:ok)
    cards = body_as_json.index_by { |item| item[:id] }
    expect(cards.fetch(target.id.to_s)[:card][:status_id]).to eq(target.id.to_s)
    expect(cards.fetch(posts.second.id.to_s)[:card][:account_id]).to eq(target.account_id.to_s)
    expect(EntityCache.instance).not_to have_received(:holding_status)
    expect(EntityCache.instance).not_to have_received(:holding_account)
  end

  it 'loads the authors of cached statuses in one query' do
    posts = Array.new(8) { |i| remote_status(i) }
    cached = posts.each_with_index.to_h do |post, i|
      [EntityCache.instance.resource_url_cache_key(:holding_status_v2, "https://short.example/#{i}"), Status.find(post.id)]
    end
    allow(Rails.cache).to receive(:read_multi).and_return(cached)
    counts = queries do
      TimelineLinkLookups.for_page(posts) do
        posts.each do |post|
          expect(Formatter.instance.format(post, rest: true)).to include('status-url-link', post.account.acct)
        end
      end
    end
    expect(counts.fetch('Account Load', 0)).to be <= 3
  end

  it 'batches quote targets and their links in both representations' do
    originals = Array.new(8) { |i| remote_status(i) }
    authors = Array.new(8) { |i| remote_status(i + 10).account }
    originals.each_with_index do |original, i|
      Fabricate(:status, account: authors[i], quote: original, text: '<p>Quote</p>')
    end
    [false, true].each do |compact|
      counts = queries { get '/api/v1/timelines/public', params: { limit: 16, compact: compact } }
      expect(response).to have_http_status(:ok)
      data = body_as_json
      targets = compact ? data[:referenced_statuses] : data.filter_map { |item| item[:quote] }
      expect(targets.pluck(:id)).to match_array(originals.map { |post| post.id.to_s })
      expect(counts.fetch('CustomEmoji Load', 0)).to eq(1)
      expect(counts.fetch('UnresolveStatusReferenceParam Load', 0)).to be <= 2
      expect(counts.fetch('Status Load', 0)).to be <= 6
    end
  end

  it 'uses the same response and pagination with or without page lookups' do
    remote_status(0)
    remote_status(1)
    RedirectLink.create!(url: 'https://short.example/0', redirected_url: 'https://target.example/page')
    Fabricate(:custom_emoji, domain: 'profile.example', uri: 'https://profile.example/1')
    get '/api/v1/timelines/public', params: { limit: 40 }
    expected = [body_as_json, response.headers['Link'].to_s]

    allow(TimelineLinkLookups).to receive(:for_page).and_yield
    get '/api/v1/timelines/public', params: { limit: 40 }
    expect([body_as_json, response.headers['Link'].to_s]).to eq(expected)
  end

  it 'distinguishes cached misses, unseen paths and ambiguous emoji URIs' do
    status = remote_status(0)
    url = 'https://short.example/0'
    key = EntityCache.instance.resource_url_cache_key(:holding_status_v2, url)
    allow(Rails.cache).to receive(:read_multi).with(any_args).and_return({ key => nil })
    Fabricate(:custom_emoji, shortcode: 'first', domain: 'short.example', uri: url)
    Fabricate(:custom_emoji, shortcode: 'second', domain: 'short.example', uri: url)

    TimelineLinkLookups.for_page([status]) do
      expect(TimelineLinkLookups.cached_entity(:holding_status_v2, url) { :not_cached }).to be_nil
      expect(TimelineLinkLookups.cached_entity(:holding_status_v2, 'https://short.example/Other') { :not_cached }).to eq(:not_cached)
      expect(TimelineLinkLookups.emojis_by_uri).not_to have_key(url)
      expect(TimelineLinkLookups.emoji(url)).to eq(CustomEmoji.find_by(uri: url))
    end
  end

  it 'reuses page keys for both lookup types without keeping a miss on the next page' do
    post = remote_status(0)
    url = 'https://short.example/0'
    allow(Rails.cache).to receive(:read_multi).and_return({})
    cache = EntityCache.instance

    TimelineLinkLookups.for_page([post]) do
      allow(cache).to receive(:resource_url_cache_key).and_raise('unexpected digest')
      expect(TimelineLinkLookups.cached_entity(:holding_status_v2, url) { :fallback }).to be_nil
      expect(TimelineLinkLookups.cached_entity(:holding_account_v2, url) { :fallback }).to be_nil
    end

    allow(cache).to receive(:resource_url_cache_key).and_call_original
    status = Fabricate(:status, uri: url)
    TimelineLinkLookups.for_page([post]) do
      expect(TimelineLinkLookups.cached_entity(:holding_status_v2, url) { :fallback }).to eq(status)
      expect(TimelineLinkLookups.cached_entity(:holding_account_v2, url) { :fallback }).to be_nil
    end
  end

  it 'isolates misses, falls back for unseen links, and releases state on exceptions' do
    status = remote_status(0)
    other = RedirectLink.create!(url: 'https://outside.example/a', redirected_url: 'https://target.example/page')
    expect do
      TimelineLinkLookups.for_page([status]) do
        expect(TimelineLinkLookups.redirect(other.url)).to eq(other)
        expect(TimelineLinkLookups.redirect('https://short.example/0')).to be_nil
        raise 'stop'
      end
    end.to raise_error('stop')
    expect(TimelineLinkLookups.profiles).to be_nil
    expect(TimelineLinkLookups.sanitizer).to be_nil
    expect(TimelineLinkLookups.entities).to be_nil
    expect(TimelineLinkLookups.emojis_by_uri).to be_nil
    expect(TimelineLinkLookups.redirects_by_url).to be_nil
  end
end
