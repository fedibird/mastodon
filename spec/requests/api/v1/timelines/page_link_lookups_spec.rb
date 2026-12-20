# frozen_string_literal: true

require 'rails_helper'

RSpec.describe 'List timeline page loading', type: :request do
  let(:user) { Fabricate(:user) }
  let(:list) { Fabricate(:list, account: user.account) }
  let(:headers) { auth_headers_for(user, 'read:lists') }
  let(:tag) { Fabricate(:tag, name: 'listpage') }

  def add(post)
    redis.zadd(FeedManager.instance.key(:list, list.id), post.id, post.id)
    post
  end

  def page(compact)
    get "/api/v1/timelines/list/#{list.id}", params: { limit: 20, compact: compact }, headers: headers
    expect(response).to have_http_status(:ok)
    [response.body, response.headers.fetch('Link').to_s]
  end

  [true, false].each do |compact|
    it "preserves the full response and pagination with boosts and replies (compact=#{compact})" do
      author = Fabricate(:account, domain: 'list.example', username: 'poster', url: 'https://list.example/@poster')
      parent = Fabricate(:status, account: author)
      post = add(Fabricate(:status, account: author, thread: parent, tags: [tag]))
      add(Fabricate(:status, account: author, text: 'Another post'))
      add(Fabricate(:status, account: user.account, reblog: post))
      TagAccountMute.create!(account: user.account, tag: tag)
      ConversationMute.create!(account: user.account, conversation_id: post.conversation_id)

      optimized = false
      allow(ListTimelinePreloader).to receive(:call).and_wrap_original do |original, records, viewer|
        if optimized
          original.call(records, viewer)
        else
          Status.preload_cacheable_associations(records)
          EmojiMutes::IdentityBreakdown.prepare(records, viewer)
          records
        end
      end
      allow(TimelineLinkLookups).to receive(:list_originals).and_wrap_original do |original|
        original.call if optimized
      end
      allow(REST::StatusSerializer).to receive(:new).and_wrap_original do |original, record, options = {}|
        original.call(record, optimized ? options : options.except(:list_accounts))
      end

      expected = page(compact)
      optimized = true
      queries = []
      listener = ->(*args) { queries << args.last[:sql] }
      ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
        expect(page(compact)).to eq(expected)
      end

      statuses = compact ? body_as_json[:statuses] : body_as_json
      expect(statuses.size).to eq(3)
      expect(statuses.find { |s| s[:id] == post.id.to_s }[:muted]).to be(true)
      expect(queries.grep(/FROM "(conversations|tag_account_mutes)"/i)).to be_empty unless compact
    end
  end

  it 'reuses only clean originals for their own wrappers within the list render' do
    original = Fabricate(:status)
    wrapper = Fabricate(:status, account: user.account, reblog: original)
    other = Status.find(wrapper.id)
    originals = {}.compare_by_identity
    originals[wrapper] = original

    TimelineLinkLookups.for_page([wrapper], list_originals: originals) do
      expect(wrapper.proper).to equal(original)
      expect(other.proper).not_to equal(original)
      TimelineLinkLookups.for_page([]) { expect(wrapper.proper).not_to equal(original) }
      expect(wrapper.proper).to equal(original)
      original.text = 'unsaved change'
      expect(wrapper.proper.text).not_to eq(original.text)
    end
    expect(TimelineLinkLookups.list_originals).to be_nil
  end

  it 'renders a repeated author once per normal page, without carrying the result across requests' do
    author = Fabricate(:account, username: 'poster', domain: 'list.example', display_name: 'One')
    3.times { add(Fabricate(:status, account: author)) }
    expect(REST::AccountSerializer).to receive(:new).with(an_object_having_attributes(id: author.id), anything).twice.and_call_original
    page(false)
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['One'] * 3)
    author.update!(display_name: 'Two')
    page(false)
    expect(body_as_json.pluck(:account).pluck(:display_name)).to eq(['Two'] * 3)
  end

  it 'uses a single node lookup for unlisted authors while preserving Misskey visibility compatibility' do
    posts = 3.times.map do |i|
      domain = "list#{i}.example"
      Node.create!(domain: domain, info: { 'upstream_name' => 'misskey' }, last_fetched_at: Time.now.utc)
      author = Fabricate(:account, domain: domain)
      Fabricate(:status, account: author, visibility: :unlisted, searchability: nil)
    end
    records = Status.where(id: posts).to_a
    sql = []
    listener = ->(*args) { sql << args.last[:sql] if args.last[:sql].match?(/FROM "nodes"/i) }
    ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
      loaded = ListTimelinePreloader.call(records, user)
      expect(loaded.map(&:compatible_visibility)).to eq(%w(public public public))
    end
    expect(sql.size).to eq(1)
  end
end

RSpec.describe AccountRelationshipsPresenter, 'compact timeline caching' do
  let(:viewer) { Fabricate(:account) }
  let(:other) { Fabricate(:account) }
  let(:targets) { Array.new(3) { Fabricate(:account) } }
  let(:ids) { targets.map(&:id) }

  it 'reads each viewer-scoped key in one batch and skips the fully cached SQL query' do
    keys = ids.map { |id| "relationship:#{viewer.id}:#{id}" }
    ids.zip(keys).each do |id, key|
      Rails.cache.write(key, { notifying_reblogs: { id => false }, following: { id => true }, account_note: { id => { comment: 'private' } } })
    end
    expect(Rails.cache).to receive(:read_multi).with(*keys).once.and_call_original
    queries = []
    listener = ->(*args) { queries << args.last[:sql] if args.last[:sql].include?('subscribe_lists') }
    ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
      relationships = described_class.new(ids.map(&:to_s) + ids, viewer.id, batch_cache: true)
      expect(relationships.following.keys).to eq(ids)
      expect(relationships.account_note.fetch(ids.last)).to eq(comment: 'private')
    end
    expect(queries).to be_empty
  end

  it 'isolates viewers, reloads legacy entries and misses, and preserves explicit overrides' do
    Fabricate(:follow, account: viewer, target_account: targets.second)
    Fabricate(:follow, account: viewer, target_account: targets.third)
    Rails.cache.write("relationship:#{viewer.id}:#{ids.first}", { notifying_reblogs: {}, account_note: { ids.first => { comment: 'private' } } })
    Rails.cache.write("relationship:#{viewer.id}:#{ids.second}", { following: { ids.second => false } })
    Rails.cache.delete("relationship:#{viewer.id}:#{ids.third}")
    first = described_class.new(ids, viewer.id, batch_cache: true, following_map: { ids.third => false })
    expect(first.following).to include(ids.second => true, ids.third => false)
    expect(first.account_note.fetch(ids.first)).to eq(comment: 'private')
    expect(described_class.new(ids, viewer.id, batch_cache: true).following[ids.third]).to be(true)
    second = described_class.new(ids, other.id, batch_cache: true)
    expect(second.account_note[ids.first]).to be_blank
    expect(second.following[ids.second]).to be_falsey
  end
end

RSpec.describe REST::CompactStatusesSerializer, 'viewer visibility' do
  it 'shares both visibility preferences only within one compact response' do
    accounts = Array.new(3) { Fabricate(:account) }
    flags = accounts.index_with(true).transform_keys(&:id)
    maps = double(following: flags, delivery_following: flags, followed_by: flags)
    viewer = double('viewer')
    expect(viewer).to receive(:setting_hide_following_from_yourself).twice.and_return(true, false)
    expect(viewer).to receive(:setting_hide_followers_from_yourself).twice.and_return(false, true)

    [[false, false, true], [true, true, false]].each do |expected|
      serializer = described_class.new([], scope: viewer, scope_name: :current_user)
      allow(serializer).to receive(:source_accounts).and_return(accounts)
      allow(serializer).to receive(:account_relationships).and_return(maps)
      rows = serializer.relationships.map { |row| [row.following, row.delivery_following, row.followed_by] }
      expect(rows).to eq(Array.new(accounts.size, expected))
    end
  end
end

RSpec.describe 'Timeline page link lookups', type: :request do
  let(:user) { Fabricate(:user) }
  let(:list) { Fabricate(:list, account: user.account) }
  let(:tag) { Fabricate(:tag, name: 'pagelinks') }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read') }

  before do
    4.times do |i|
      author = Fabricate(:account, domain: "server#{i}.example", note: %(<a href="https://note.example/#{i}">note</a>))
      author.update!(fields: [{ 'name' => 'Web', 'value' => %(<a href="https://field.example/#{i}">field</a>) }])
      post = Fabricate(:status, account: author, text: %(<p><a href="https://short.example/#{i}">url</a></p>), tags: [tag])
      redis.set("statuses/#{post.id}/processing", '1', ex: 300) if i == 1
      redis.zadd(FeedManager.instance.key(:home, user.account_id), post.id, post.id)
      redis.zadd(FeedManager.instance.key(:list, list.id), post.id, post.id)
    end
    RedirectLink.create!(url: 'https://short.example/1', redirected_url: 'https://target.example/page')
  end

  def fetch_page(path, compact, headers)
    get "/api/v1/timelines/#{path}", params: { limit: 4, compact: compact }, headers: headers
    expect(response).to have_http_status(:ok)
    statuses = compact ? body_as_json[:statuses] : body_as_json
    expect(statuses.pluck(:processing)).to contain_exactly(true, false, false, false)
    [response.body, response.headers['Link'].to_s]
  end

  %i(home list tag anonymous_tag).each do |timeline|
    [false, true].each do |compact|
      it "batches links without changing #{timeline} JSON or pagination (compact=#{compact})" do
        path = { home: 'home', list: "list/#{list.id}", tag: "tag/#{tag.name}", anonymous_tag: "tag/#{tag.name}" }.fetch(timeline)
        headers = timeline == :anonymous_tag ? {} : { 'Authorization' => "Bearer #{token.token}" }
        batch = false
        allow(TimelineLinkLookups).to receive(:for_page).and_wrap_original do |original, *args, **options, &block|
          batch ? original.call(*args, **options, &block) : block.call
        end

        expected = fetch_page(path, compact, headers)
        batch = true
        names = []
        listener = lambda do |*args|
          names << args.last[:name] unless args.last[:cached]
        end
        ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
          expect(fetch_page(path, compact, headers)).to eq(expected)
        end

        expect(names.count('RedirectLink Load')).to eq(1)
        expect(TimelineLinkLookups.processing_flags).to be_nil
        expect(TimelineLinkLookups.profiles).to be_nil
      end
    end
  end
end

RSpec.describe TimelineLinkLookups do
  it 'pipelines unique status and boost flags once, then falls back for other IDs' do
    connection = double('Redis')
    pipeline = double('pipeline')
    expect(connection).to receive(:pipelined).once.and_yield(pipeline).and_return([false, true])
    expect(pipeline).to receive(:exists?).with('statuses/11/processing').ordered
    expect(pipeline).to receive(:exists?).with('statuses/12/processing').ordered
    expect(connection).to receive(:exists?).with('statuses/13/processing').and_return(true)

    described_class.set(processing_ids: [11, 12], processing_flags: nil) do
      expect(described_class.processing(11, connection)).to be(false)
      expect(described_class.processing(12, connection)).to be(true)
      expect(described_class.processing(11, connection)).to be(false)
      expect(described_class.processing(13, connection)).to be(true)
    end
  end

  it 'reuses field objects only within the page and still hides suspended fields' do
    account = Fabricate(:account, fields: [{ 'name' => 'Web', 'value' => 'test' }])
    serializer = REST::AccountSerializer.new(account)
    described_class.set(profiles: {}.compare_by_identity) do
      fields = serializer.fields
      expect(fields.map(&:name)).to eq(['Web'])
      expect(serializer.fields).to equal(fields)
      allow(account).to receive(:suspended?).and_return(true)
      expect(serializer.fields).to be_empty
    end
    expect(described_class.profiles).to be_nil
  end

  it 'preloads local users and their roles on compact pages' do
    role = UserRole.create!(name: 'Timeline role')
    posts = Array.new(3) { Fabricate(:status, account: Fabricate(:user, role: role).account) }
    presenter = CompactStatusesPresenter.new(statuses: posts)
    described_class.for_page(posts) do
      authors = REST::CompactStatusesSerializer.new(presenter).source_accounts
      expect(authors.size).to eq(3)
      authors.each do |author|
        expect(author.association(:user)).to be_loaded
        expect(author.user.association(:role)).to be_loaded
      end
    end
  end
end

RSpec.describe 'Empty timeline pages', type: :request do
  let(:user) { Fabricate(:user) }
  let(:list) { Fabricate(:list, account: user.account) }
  let(:token) { Fabricate(:accessible_access_token, resource_owner_id: user.id, scopes: 'read') }
  let(:headers) { { 'Authorization' => "Bearer #{token.token}" } }

  [false, true].each do |compact|
    it "skips link and relationship work without changing empty responses (compact=#{compact})" do
      expected = compact ? { statuses: [], referenced_statuses: [], accounts: [], relationships: [] } : []
      paths = ['home', "list/#{list.id}", 'tag/unusedpagelinks']
      expect(TimelineLinkLookups).not_to receive(:for_page)
      expect(StatusRelationshipsPresenter).not_to receive(:new)
      expect(AccountRelationshipsPresenter).not_to receive(:new)

      paths.each do |path|
        get "/api/v1/timelines/#{path}", params: { compact: compact }, headers: headers
        expect(response).to have_http_status(:ok)
        expect(body_as_json).to eq(expected)
        expect(response.headers['Link']).to be_nil
      end

      redis.set("account:#{user.account_id}:regeneration", '1', ex: 300)
      get '/api/v1/timelines/home', params: { compact: compact }, headers: headers
      expect(response).to have_http_status(:partial_content)
      expect(body_as_json).to eq(expected)
      expect(response.headers['Link']).to be_nil
    end
  end
end

RSpec.describe CustomFilter, 'timeline text preparation' do
  let(:post) { Fabricate(:status) }

  it 'does not parse text for empty, status-only or tag-only rules' do
    expect(post).not_to receive(:filterable_text)
    expect(described_class.apply_cached_filters([], post)).to eq([])
    rules = [[nil, { status_ids: [post.id] }], [nil, { tag_names: ['unused'] }]]
    expect(described_class.apply_cached_filters(rules, post).map(&:status_matches)).to eq([[post.id]])
  end

  it 'builds the selected target text once and keeps keyword matches separate' do
    target = Fabricate(:status)
    expect(post).not_to receive(:filterable_text)
    expect(target).to receive(:filterable_text).once.and_return('one two')
    rules = [[nil, { keywords: /one/ }], [nil, { status_ids: [post.id] }], [nil, { keywords: /two/ }]]
    results = described_class.apply_cached_filters(rules, post, filterable_status: target)
    expect(results.map(&:keyword_matches)).to eq([['one'], nil, ['two']])
  end
end

RSpec.describe REST::AccountSerializer, 'timeline image URLs' do
  it 'keeps the source and original extension distinct and releases the page cache' do
    serializer = described_class.new(Fabricate(:account))
    source = '/avatars/sample.webp'
    expected = [nil, 'photo.gif', 'photo.png'].map { |name| serializer.full_asset_url(source, ext: name) }
    expect(serializer).to receive(:full_asset_url).exactly(3).times.and_call_original
    TimelineLinkLookups.for_page([]) do
      2.times do
        urls = [nil, 'photo.gif', 'photo.png'].map { |name| serializer.send(:profile_asset_url, source, ext: name) }
        expect(urls).to eq(expected)
      end
    end
    expect(TimelineLinkLookups.profile_asset_urls).to be_nil
  end
end

RSpec.describe REST::AccountSerializer, 'timeline thumbnail preferences' do
  it 'reads only needed settings once per viewer and refreshes them on the next page' do
    author = Fabricate(:account)
    first = double('default viewer')
    second = double('low resolution viewer')
    expect(first).to receive(:setting_use_low_resolution_thumbnails).twice.and_return(false, true)
    expect(second).to receive(:setting_use_low_resolution_thumbnails).once.and_return(true)
    expect(second).to receive(:setting_use_fullsize_avatar_on_detail).once.and_return(false)
    expect(second).to receive(:setting_use_fullsize_header_on_detail).once.and_return(true)
    build = lambda do |viewer|
      described_class.new(author, scope: viewer, scope_name: :current_user)
    end

    TimelineLinkLookups.for_page([]) do
      2.times do
        expect(build.call(first).with_fullsize_avatar?).to be(false)
        expect(build.call(second).with_fullsize_avatar?).to be(false)
        expect(build.call(second).with_fullsize_header?).to be(true)
      end
    end
    expect(TimelineLinkLookups.thumbnail_preferences).to be_nil
    TimelineLinkLookups.for_page([]) { expect(build.call(first).low_resolution_thumbnails?).to be(true) }
  end
end

RSpec.describe Formatter::ProfileFragments do
  subject(:cache) { described_class.new }

  it 'bounds immutable entries and bypasses large inputs, large results and empty results' do
    stub_const('Formatter::ProfileFragments::MAX_ENTRIES', 2)
    input = +'first'
    expect(cache.fetch(input, &:itself)).to be_frozen
    input.replace('second')
    expect(cache.fetch('first') { raise 'miss' }).to eq('first')
    cache.fetch(input, &:itself)
    cache.fetch('third', &:itself)
    expect(cache.fetch('first') { 'recomputed' }).to eq('recomputed')

    long = 'x' * 4097
    cache.fetch(long) { 'short' }
    cache.fetch('large result') { long }
    cache.fetch('failed') { '' }
    [long, 'large result', 'failed'].each do |value|
      expect(cache.fetch(value) { 'fresh' }).to eq('fresh')
    end
  end

  it 'shares only sanitized remote HTML and rechecks redirects and edits on subsequent pages' do
    stub_const('Formatter::PROFILE_FRAGMENTS', cache)
    formatter = Formatter.instance
    url = 'https://profile.example/link'
    note = %(<p onclick="bad()"><script>bad()</script><a href="#{url}">profile</a></p>)
    author = Fabricate(:account, domain: 'remote.example')
    author.note = note
    first = TimelineLinkLookups.for_page([]) { formatter.simplified_format(author, rest: true) }
    expect(first).to include(url)
    expect(first).not_to match(/onclick|script|bad\(\)/)

    RedirectLink.create!(url: url, redirected_url: 'https://target.example/updated')
    TimelineLinkLookups.for_page([]) do
      expect(TimelineLinkLookups.sanitizer).not_to receive(:fragment)
      field = formatter.format_field(author, note.dup, rest: true)
      expect(field).to include('https://target.example/updated')
      expect(field).not_to match(/onclick|script|bad\(\)/)
    end

    author.note = '<p>changed</p>'
    expect(TimelineLinkLookups.for_page([]) { formatter.simplified_format(author, rest: true) }).to include('changed')
  end

  it 'does not share local profiles, posts or rendering outside timeline pages' do
    stub_const('Formatter::PROFILE_FRAGMENTS', cache)
    expect(cache).not_to receive(:fetch)
    formatter = Formatter.instance
    formatter.simplified_format(Fabricate(:account, domain: 'remote.example', note: 'outside'))
    TimelineLinkLookups.for_page([]) do
      formatter.simplified_format(Fabricate(:account, note: 'local'))
      formatter.reformat('<p>post</p>')
    end
  end
end

RSpec.describe TimelineLinkLookups::ProfileLinks do
  subject(:cache) { described_class.new }

  def parse(url)
    cache.fetch(url) { Addressable::URI.parse(url).normalize }
  end

  it 'reuses immutable syntax for exact URLs and preserves ports, query and fragment' do
    url = 'https://EXAMPLE.org:8443/a/../b?q=1#part'
    first = parse(url)
    expect(cache.fetch(url.dup) { raise 'unexpected miss' }).to equal(first)
    expect(first.to_s).to eq('https://example.org:8443/b?q=1#part')
    expect([first.host, first.port, first.fragment]).to eq(['example.org', 8443, 'part'])
    expect([first, first.to_s, first.host, first.fragment]).to all(be_frozen)
    expect(parse(url.sub('q=1', 'q=2')).to_s).to end_with('?q=2#part')
  end

  it 'bounds retained entries and skips oversized URLs and userinfo' do
    stub_const('TimelineLinkLookups::ProfileLinks::MAX_ENTRIES', 2)
    first = parse('https://one.example/')
    parse('https://two.example/')
    parse('https://three.example/')
    expect(parse('https://one.example/')).not_to equal(first)

    ['https://user@example.org/', "https://example.org/#{'x' * 1024}"].each do |url|
      expect(parse(url)).not_to equal(parse(url))
    end
  end

  it 'resolves redirects again across pages and honors profile edits' do
    url = 'https://profile.example/link'
    author = Fabricate(:account, domain: 'remote.example', note: %(<a href="#{url}">profile</a>))
    post = Fabricate(:status, account: author, text: '<p>post</p>')
    stub_const('TimelineLinkLookups::PROFILE_LINKS', cache)
    render = lambda do
      TimelineLinkLookups.for_page([post]) do
        [TimelineLinkLookups.parsed_links.keys, TimelineLinkLookups.redirect(url)&.redirected_url]
      end
    end

    expect(render.call).to eq([[url], nil])
    RedirectLink.create!(url: url, redirected_url: 'https://target.example/new')
    expect(render.call).to eq([[url], 'https://target.example/new'])
    post.account.note = '<a href="https://other.example/">other</a>'
    expect(render.call.first).to eq(['https://other.example/'])
  end
end

RSpec.describe REST::StatusSerializer, 'timeline tag links' do
  let(:author) { Fabricate(:account, username: 'alice', domain: 'remote.example', url: 'https://remote.example/@alice') }
  let(:post) { Fabricate(:status, account: author) }
  let(:pages) { AccountTagPage::Pages.new('remote.example' => { name: 'mastodon', version: '4.5.4' }) }
  let(:serializer) { described_class.new(post, account_tag_pages: pages) }

  def payload(name, instance = serializer)
    instance.send(:tag_payload, Tag.new(name: name))
  end

  it 'shares exact spellings only within a page, and validates the same profile once' do
    expect(pages).to receive(:url_for).exactly(4).times.and_call_original
    allow(Addressable::URI).to receive(:parse).and_call_original
    profile = author.url
    expect(Addressable::URI).to receive(:parse).with(profile).twice.and_call_original
    TimelineLinkLookups.for_page([]) do
      first = payload('Ruby')
      expect(first[:account_url]).to eq('https://remote.example/@alice/tagged/Ruby')
      expect(payload('Ruby')).to eq(first)
      expect(payload('ruby')[:url]).to end_with('/tags/ruby')
      expect(payload('猫')[:account_url]).to end_with('/tagged/%E7%8C%AB')
    end
    TimelineLinkLookups.for_page([]) { expect(payload('Ruby')[:url]).to end_with('/tags/Ruby') }
  end

  it 'isolates software snapshots, nested pages, and changes to the profile even after a miss' do
    unknown = described_class.new(post, account_tag_pages: AccountTagPage::Pages.empty)
    TimelineLinkLookups.for_page([]) do
      expect(payload('tag', unknown)).not_to have_key(:account_url)
      expect(payload('tag')[:account_url]).to end_with('/@alice/tagged/tag')
      author.url = 'https://other.example/@alice'
      expect(payload('tag')).not_to have_key(:account_url)
      author.url = 'https://remote.example/@alice'
      author.username = 'bob'
      expect(payload('tag')).not_to have_key(:account_url)
      author.url = 'https://remote.example/@bob'
      expect(payload('tag')[:account_url]).to end_with('/@bob/tagged/tag')
      TimelineLinkLookups.for_page([]) { expect(TimelineLinkLookups.tag_urls).to be_empty }
      expect(TimelineLinkLookups.tag_urls.keys).to eq(['tag'])
    end
    expect(TimelineLinkLookups.tag_urls).to be_nil
  end

  it 'falls back to generating uncached links at capacity and outside a page' do
    stub_const('TimelineLinkLookups::MAX_URLS', 1)
    TimelineLinkLookups.for_page([]) do
      expect(TimelineLinkLookups.tag_url_for('a') { 'first' }).to eq('first')
      expect(TimelineLinkLookups.tag_url_for('b') { 'second' }).to eq('second')
      expect(TimelineLinkLookups.tag_url_for('b') { 'again' }).to eq('again')
      expect(TimelineLinkLookups.tag_url_for('a') { raise 'unexpected miss' }).to eq('first')
    end
    expect(TimelineLinkLookups.tag_url_for('a') { 'new' }).to eq('new')
  end
end

RSpec.describe Formatter::ProfileBodies do
  subject(:cache) { described_class.new }

  let(:formatter) { Formatter.instance }
  let(:account) { Fabricate(:account, domain: 'remote.example') }

  before do
    stub_const('Formatter::PROFILE_BODIES', cache)
    stub_const('Formatter::PROFILE_FRAGMENTS', Formatter::ProfileFragments.new)
  end

  def render_note(**options)
    TimelineLinkLookups.for_page([]) { formatter.simplified_format(account, rest: true, **options) }
  end

  it 'keeps the exact parser output for plain text and skips repeat parsing' do
    account.note = 'Plain &amp; simple'
    expected = formatter.simplified_format(account, rest: true)
    expect(render_note).to eq(expected)
    expect(Nokogiri::HTML).not_to receive(:parse)
    expect(render_note).to eq(expected)
  end

  it 'rechecks every href, lazily edits the correct anchors and never shares edits' do
    first = 'https://first.example/path'
    second = 'https://second.example/?a=1&b=2'
    target = 'https://target.example/new'
    account.note = %(<p><a href="#{first}">one</a><a href="https://second.example/?a=1&amp;b=2">two</a><a href="https://second.example/?a=1&amp;b=2">three</a></p>)
    original = render_note
    expect(original).to eq(formatter.simplified_format(account, rest: true))
    redirects = { second => target }
    edited = render_note(redirected_urls: redirects)
    expect(edited).to eq(formatter.simplified_format(account, rest: true, redirected_urls: redirects))
    expect(Nokogiri::HTML.fragment(edited).css('a').map { |node| node['href'] }).to eq([first, target, target])
    expect(render_note).to eq(original)
    account.note = '<p>changed</p>'
    expect(render_note).to include('changed')
  end

  it 'bounds retained bodies and bypasses excessive anchor lists' do
    stub_const('Formatter::ProfileBodies::MAX_ENTRIES', 1)
    stub_const('Formatter::ProfileBodies::MAX_LINKS', 1)
    first = 'first'.freeze
    second = 'second'.freeze
    cache.remember(first, 'one', [])
    cache.remember(second, 'two', [])
    expect(cache[first]).to be_nil
    expect(cache[second].html).to be_frozen
    expect(cache[second].hrefs).to be_frozen
    cache.remember(first, 'many', [nil, nil])
    expect(cache[first]).to be_nil
    expect(cache[second].html).to eq('two')
  end
end
