# frozen_string_literal: true

module CompactRestBenchmark
  class Runner
    CASES = %w(
      home_empty home_one home_quote_pair
      home_20_low_overlap home_20_high_overlap
      home_40_reblogs home_quotes_in_page home_rich
      home_only_media home_page_max_id list_full_page
    ).freeze
    PAIR_CAP = 40

    def initialize(pairs:, warmup:, cases: nil)
      @pairs = pairs
      @warmup = warmup
      @case_names = cases.presence || CASES
    end

    def call
      guard!
      load_support
      Sidekiq::Testing.fake!
      result = nil
      fixtures = nil
      Chewy.strategy(:bypass) do
        ActiveRecord::Base.transaction do
          fixtures = RichFixtures.new.prepare
          result = execute(fixtures)
          raise ActiveRecord::Rollback
        end
      end
      result
    ensure
      cleanup_redis(fixtures)
    end

    private

    def guard!
      raise ArgumentError, 'pairs must be 1..40' unless @pairs.between?(1, PAIR_CAP)
      raise ArgumentError, 'warmup must be 0..5' unless @warmup.between?(0, 5)
      unknown = @case_names - CASES
      raise ArgumentError, 'unknown case' if unknown.any?
    end

    def execute(fixtures)
      token = Fabricate(
        :accessible_access_token,
        resource_owner_id: fixtures.viewer.id,
        scopes: 'read:statuses read:lists read:follows'
      )
      session = Session.new(fixtures.viewer, token, pairs: @pairs, warmup: @warmup)
      @case_names.each do |name|
        break if session.stop

        session.run(fixtures.build(name))
      rescue StandardError => e
        session.record_setup_failure(name, e)
      end
      body = Aggregate.report(session.samples, session.notes)
      metadata(fixtures).merge(body)
    end

    def metadata(fixtures)
      {
        'benchmark' => 'compact_rest_p2a',
        'baseline_sha' => baseline_sha,
        'ruby' => RUBY_DESCRIPTION,
        'rails' => Rails.version,
        'rails_env' => Rails.env,
        'pairs' => @pairs,
        'warmup_pairs' => @warmup,
        'external_bridge_feeds_permitted' => ExternalBridge::Feeds::Feature.permitted?(fixtures.viewer),
        'unmeasured' => unmeasured,
        'confounding' => confounding,
        'definitions' => definitions,
      }
    end

    def unmeasured
      %w(
        gc_time_ms http_client_ttfb_ms http_client_wall_ms nginx_transfer_bytes
        browser_react_commit_ms browser_gc_ms browser_peak_memory process_cpu_of_postgres process_cpu_of_redis
      )
    end

    def confounding
      [
        'Single process, no concurrent load. Test cache store is memory_store, not the production Redis cache.',
        'Serializer wall excludes feed read and preload. HTTP wall includes them. Do not add the two walls together.',
        'db_runtime_ms and view_runtime_ms come from one process_action event. They are not added to wall_ms. SQL is counted once from sql.active_record.',
        'gzip_bytes is Zlib.gzip of the JSON string after the timed section. rack_deflater is a separate in-process probe.',
        'Sidekiq is not executed. Feeds are inserted directly. Distribution worker cost is not included.',
        'Relationship GET wall is measured as its own in-process request. The combined figure sums those walls and is not a browser waterfall.',
      ]
    end

    def definitions
      {
        'wall_ms' => 'CLOCK_MONOTONIC milliseconds. Not CPU time.',
        'process_cpu_ms' => 'CLOCK_PROCESS_CPUTIME_ID milliseconds for this Ruby process only.',
        'allocations' => 'GC.stat total_allocated_objects delta.',
        'sql_count' => 'sql.active_record events except SCHEMA and transaction control. Cached queries are included once and also listed in sql_cached_count.',
        'redis_command_count' => 'Redis::Client#process command count. Null when the probe could not be installed.',
        'raw_bytes' => 'JSON bytesize. gzip_bytes is Zlib.gzip of that string, not the HTTP frame.',
        'paired_nested_minus_compact' => 'Positive means the nested sample measured higher than compact for that pair.',
      }
    end

    def baseline_sha
      sha = IO.popen(['git', '-C', Rails.root.to_s, 'rev-parse', 'HEAD'], err: File::NULL, &:read).to_s.strip
      sha.match?(/\A[0-9a-f]{40}\z/) ? sha : nil
    end

    def load_support
      require 'fabrication'
      require 'faker'
      require 'sidekiq/testing'
      require 'zlib'
      Dir[Rails.root.join('spec/fabricators/**/*.rb')].sort.each { |path| require path }
    end

    def cleanup_redis(fixtures)
      return if fixtures.nil?

      manager = FeedManager.instance
      redis = manager.redis
      fixtures.account_ids.each { |id| delete_feed(redis, manager, :home, id) }
      fixtures.list_ids.each { |id| delete_feed(redis, manager, :list, id) }
    end

    def delete_feed(redis, manager, type, id)
      redis.del(manager.key(type, id))
      redis.del(manager.key(type, id, 'reblogs'))
    end
  end
end
