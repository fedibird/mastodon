# frozen_string_literal: true

module CompactRestBenchmark
  # Synthetic local rows only. Feed inserts are explicit because Sidekiq is
  # not run. The SQL transaction that calls this class is rolled back.
  class Fixtures
    Page = Struct.new(
      :name, :endpoint, :list_id, :limit, :max_id, :since_id, :only_media, :expected_ids, :feed_ids, :feed_matches_inserts,
      keyword_init: true
    )

    def initialize
      @account_ids = []
      @list_ids = []
      @inserted = []
      @artifact_paths = []
    end

    attr_reader :account_ids, :list_ids, :viewer, :artifact_paths

    def prepare
      @viewer = Fabricate(:user)
      @viewer.settings.aggregate_reblogs = false
      @viewer.save!
      @account_ids << @viewer.account_id
      self
    end

    def build(name)
      reset_home!
      send("build_#{name}")
    end

    def cleanup_runtime!
      account_ids.each { |id| delete_feed(:home, id) }
      list_ids.each { |id| delete_feed(:list, id) }
    end

    def build_home_empty
      page(name: 'home_empty', limit: 20)
    end

    def build_home_one
      push_home(Fabricate(:status, account: author('one'), text: 'bench one'))
      page(name: 'home_one', limit: 20)
    end

    def build_home_quote_pair
      target = push_home(Fabricate(:status, account: author('quote'), text: 'bench target'))
      push_home(Fabricate(:status, account: author('quoter'), text: 'bench quote', quote: target))
      page(name: 'home_quote_pair', limit: 20)
    end

    def build_home_20_low_overlap
      20.times { |index| push_home(Fabricate(:status, account: author("low#{index}"), text: "bench low #{index}")) }
      page(name: 'home_20_low_overlap', limit: 20)
    end

    def build_home_20_high_overlap
      authors = [author('higha'), author('highb')]
      20.times { |index| push_home(Fabricate(:status, account: authors[index % 2], text: "bench high #{index}")) }
      page(name: 'home_20_high_overlap', limit: 20)
    end

    def build_home_since_20_empty
      20.times { |index| push_home(Fabricate(:status, account: author("se#{index}"), text: "bench since empty #{index}")) }
      page(name: 'home_since_20_empty', limit: 20, since_id: newest_insert_id)
    end

    def build_home_since_20_one
      20.times { |index| push_home(Fabricate(:status, account: author("so#{index}"), text: "bench since one #{index}")) }
      page(name: 'home_since_20_one', limit: 20, since_id: insert_id_before_newest)
    end

    def build_home_since_40_empty
      40.times { |index| push_home(Fabricate(:status, account: author("s4e#{index}"), text: "bench since40 empty #{index}")) }
      page(name: 'home_since_40_empty', limit: 20, since_id: newest_insert_id)
    end

    def build_home_since_40_one
      40.times { |index| push_home(Fabricate(:status, account: author("s4o#{index}"), text: "bench since40 one #{index}")) }
      page(name: 'home_since_40_one', limit: 20, since_id: insert_id_before_newest)
    end

    def build_home_40_reblogs
      originals = Array.new(5) { |index| Fabricate(:status, account: author("orig#{index}"), text: 'bench original') }
      boosters = Array.new(8) { |index| author("bt#{index}") }
      originals.each do |original|
        boosters.each do |booster|
          push_home(Fabricate(:status, account: booster, reblog: original, text: ''))
        end
      end
      page(name: 'home_40_reblogs', limit: 40)
    end

    private

    def author(suffix)
      Fabricate(:account, username: "b#{suffix}#{SecureRandom.hex(2)}".slice(0, 30))
    end

    def push_home(status)
      FeedManager.instance.push_to_home(@viewer.account, status)
      remember_insert(status)
      status
    end

    def push_list(list, status)
      FeedManager.instance.push_to_list(list, status)
      remember_insert(status)
      status
    end

    def reset_home!
      @inserted = []
      delete_feed(:home, @viewer.account_id)
    end

    def attach_jpeg(status)
      record = File.open(Rails.root.join('spec/fixtures/files/attachment.jpg')) do |file|
        MediaAttachment.create!(account: status.account, status: status, file: file)
      end
      track_paperclip(record, :file)
      mark = @inserted.find { |row| row[:id] == status.id.to_s }
      mark[:media] = true if mark
      status
    end

    def track_paperclip(record, name)
      attachment = record.public_send(name)
      return unless attachment

      @artifact_paths << attachment.path
      attachment.styles.each_key { |style| @artifact_paths << attachment.path(style) } if attachment.respond_to?(:styles)
    end

    def page(**attrs)
      name = attrs.fetch(:name)
      limit = attrs.fetch(:limit)
      max_id = attrs[:max_id]
      since_id = attrs[:since_id]
      only_media = attrs[:only_media] == true
      endpoint = attrs[:endpoint] || :home
      list_id = attrs[:list_id]
      feed = endpoint == :list ? ListFeed.new(List.find(list_id)) : HomeFeed.new(@viewer.account)
      feed_ids = feed.get(limit, max_id, since_id, nil, [], only_media: only_media).map { |status| status.id.to_s }
      expected = expected_from_inserts(limit, max_id, since_id, only_media)
      Page.new(
        name: name, endpoint: endpoint, list_id: list_id, limit: limit, max_id: max_id, since_id: since_id, only_media: only_media,
        expected_ids: expected, feed_ids: feed_ids, feed_matches_inserts: feed_ids == expected
      )
    end

    def remember_insert(status)
      @inserted << { id: status.id.to_s, media: status.media_attachments.exists? }
    end

    def expected_from_inserts(limit, max_id, since_id, only_media)
      rows = @inserted
      rows = rows.select { |row| row[:media] } if only_media
      rows = rows.select { |row| row[:id].to_i < max_id.to_i } if max_id
      rows = rows.select { |row| row[:id].to_i > since_id.to_i } if since_id
      rows.sort_by { |row| -row[:id].to_i }.first(limit).map { |row| row[:id] }
    end

    def newest_insert_id
      @inserted.max_by { |row| row[:id].to_i }[:id]
    end

    def insert_id_before_newest
      @inserted.sort_by { |row| row[:id].to_i }[-2][:id]
    end

    def delete_feed(type, id)
      return if id.nil?

      manager = FeedManager.instance
      redis = manager.redis
      exact = manager.key(type, id)
      suffix = "#{exact}:"
      found = [exact]
      redis.scan_each(match: "#{exact}:*") { |key| found << key }
      found.uniq.each { |key| redis.del(key) if key == exact || key.start_with?(suffix) }
    end
  end
end
