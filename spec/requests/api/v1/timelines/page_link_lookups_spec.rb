# frozen_string_literal: true

require 'rails_helper'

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

# Temporary measurements in disposable Rails CI. No production data.
if RUBY_VERSION.start_with?('4.') && ENV['GITHUB_ACTIONS'] == 'true'
  RSpec.describe 'Timeline render probe', type: :request do
    let(:viewer) { Fabricate(:user) }
    let(:feed_list) { Fabricate(:list, account: viewer.account) }
    let(:api_token) { Fabricate(:accessible_access_token, resource_owner_id: viewer.id, scopes: 'read') }
    let(:auth) { { 'Authorization' => "Bearer #{api_token.token}" } }

    def fill(kind)
      authors = Array.new(kind == :repeat ? 4 : 40) do |i|
        if kind == :local
          Fabricate(:user).account
        else
          fields = kind == :plain ? [] : [{ 'name' => 'site', 'value' => %(<a href="https://field.example/#{i}">Site</a>) }]
          note = kind == :plain ? '' : %(<p>Profile <a href="https://bio.example/#{i}">サイト</a></p>)
          Fabricate(:account, domain: "author#{i}.example", fields: fields, note: note)
        end
      end
      40.times do |i|
        text = case kind
               when :local then "テスト #{i} https://link.example/#{i}"
               when :plain then "<p>テスト #{i} の投稿です。</p>"
               else %(<p>テスト #{i} <a href="https://link.example/#{i}">Link</a></p>)
               end
        status = Fabricate(:status, account: authors[i % authors.size], text: text)
        redis.zadd(FeedManager.instance.key(:list, feed_list.id), status.id, status.id)
      end
    end

    def measure_page(compact)
      sql = 0
      listener = ->(*args) { sql += 1 unless args.last[:cached] }
      GC.start
      before = GC.stat(:total_allocated_objects)
      start = Process.clock_gettime(Process::CLOCK_THREAD_CPUTIME_ID)
      wall = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      ActiveSupport::Notifications.subscribed(listener, 'sql.active_record') do
        get "/api/v1/timelines/list/#{feed_list.id}", params: { limit: 40, compact: compact }, headers: auth
      end
      elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - wall
      cpu = Process.clock_gettime(Process::CLOCK_THREAD_CPUTIME_ID) - start
      allocated = GC.stat(:total_allocated_objects) - before
      expect(response).to have_http_status(:ok)
      expect((compact ? body_as_json[:statuses] : body_as_json).size).to eq(40)
      [[response.body, response.headers['Link'].to_s], [(cpu * 1000).round(1), (elapsed * 1000).round(1), allocated, sql]]
    end

    %i(plain links repeat local).each do |kind|
      it "measures #{kind}" do
        fill(kind)
        legacy = true
        allow(TimelineLinkLookups).to receive(:for_page).and_wrap_original do |method, *args, **kwargs, &block|
          method.call(*args, **kwargs) do
            TimelineLinkLookups.profile_asset_urls = nil if legacy
            block.call
          end
        end
        allow(CustomFilter).to receive(:apply_cached_filters).and_wrap_original do |method, filters, post, **opts|
          opts.fetch(:filterable_status, post.proper).filterable_text if legacy
          method.call(filters, post, **opts)
        end
        [false, true].each do |compact|
          legacy = true
          expected = measure_page(compact).first
          legacy = false
          expect(measure_page(compact).first == expected).to be(true)
          rows = { before: [], after: [] }
          [true, false, false, true, true, false].each do |mode|
            legacy = mode
            actual, row = measure_page(compact)
            expect(actual == expected).to be(true)
            rows[mode ? :before : :after] << row
          end
          puts "TLPAIR #{kind} compact=#{compact} #{rows.to_json}"
        end
      end
    end
  end
end
