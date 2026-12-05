# frozen_string_literal: true

module CompactRestBenchmark
  # Synthetic local rows only. Feed inserts are explicit because Sidekiq is
  # not run. The SQL transaction that calls this class is rolled back.
  class Fixtures
    Page = Struct.new(
      :name, :endpoint, :list_id, :limit, :max_id, :only_media, :expected_ids,
      keyword_init: true
    )

    def initialize
      @account_ids = []
      @list_ids = []
    end

    attr_reader :account_ids, :list_ids, :viewer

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
      status
    end

    def reset_home!
      manager = FeedManager.instance
      redis = manager.redis
      redis.del(manager.key(:home, @viewer.account_id))
      redis.del(manager.key(:home, @viewer.account_id, 'reblogs'))
    end

    def attach_jpeg(status)
      MediaAttachment.create!(
        account: status.account,
        status: status,
        file: File.open(Rails.root.join('spec/fixtures/files/attachment.jpg'))
      )
      status
    end

    def page(**attrs)
      name = attrs.fetch(:name)
      limit = attrs.fetch(:limit)
      max_id = attrs[:max_id]
      only_media = attrs[:only_media] == true
      endpoint = attrs[:endpoint] || :home
      list_id = attrs[:list_id]
      feed = endpoint == :list ? ListFeed.new(List.find(list_id)) : HomeFeed.new(@viewer.account)
      ids = feed.get(limit, max_id, nil, nil, [], only_media: only_media).map { |status| status.id.to_s }
      Page.new(name: name, endpoint: endpoint, list_id: list_id, limit: limit, max_id: max_id, only_media: only_media, expected_ids: ids)
    end
  end
end
