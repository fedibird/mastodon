# frozen_string_literal: true

module CompactRestBenchmark
  class Runner
    CASES = %w(
      home_empty home_one home_quote_pair
      home_20_low_overlap home_20_high_overlap
      home_40_reblogs home_quotes_in_page home_rich
      home_only_media home_page_max_id list_full_page
      home_since_20_empty home_since_20_one
      home_since_40_empty home_since_40_one
    ).freeze
    PAIR_CAP = 40

    def initialize(pairs:, warmup:, cases: nil)
      @pairs = pairs
      @warmup = warmup
      @case_names = cases.presence || CASES
    end

    def call
      guard!
      Preflight.assert!
      load_support
      previous_path = Paperclip::Attachment.default_options[:path]
      @storage_dir = nil
      @fixtures = nil
      begin
        @storage_dir = Dir.mktmpdir('compact-rest-benchmark')
        Paperclip::Attachment.default_options[:path] = File.join(@storage_dir, ':class/:id_partition/:style.:extension')
        prepare_sidekiq
        run_measured
      ensure
        release(previous_path)
      end
    end

    private

    def guard!
      raise ArgumentError, 'test environment required' unless Rails.env.test?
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
      metadata(fixtures).merge(body).merge(run_status(session))
    end

    def run_status(session)
      failures = session.samples.reject { |sample| sample['ok'] }
      missing = @case_names - session.notes.keys
      short = warm_pair_shortfall(session)
      inequivalent = session.samples.count { |sample| sample['ok'] && sample['cohort'] == 'inequivalent' }
      {
        'stopped' => session.stop,
        'stop_reason' => session.stop_reason,
        'failure_count' => failures.size,
        'inequivalent_sample_count' => inequivalent,
        'cases_requested' => @case_names,
        'cases_missing' => missing,
        'warm_pair_shortfall' => short,
        'equivalent_warm_pair_shortfall' => equivalent_warm_shortfall(session),
        'expected_warm_pairs' => @pairs,
        'complete_means' => 'run_finished_without_sample_failure',
        'complete' => !session.stop && failures.empty? && missing.empty? && short.empty?,
      }
    end

    def warm_pair_shortfall(session)
      return [] if session.stop

      @case_names.select do |name|
        count = session.samples.count do |sample|
          sample['case'] == name && sample['phase'] == 'warm' && sample['layer'] == 'http_timeline' && sample['mode'] == 'nested' && sample['ok']
        end
        count < @pairs
      end
    end

    def equivalent_warm_shortfall(session)
      return [] if session.stop

      @case_names.select do |name|
        count = session.samples.count do |sample|
          sample['case'] == name && sample['phase'] == 'warm' && sample['layer'] == 'http_timeline' && sample['mode'] == 'nested' && sample['ok'] && sample['cohort'] == 'equivalent'
        end
        count < @pairs
      end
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
      Dir[Rails.root.join('spec/fabricators/**/*.rb')].sort.each do |path|
        require path
      rescue Fabrication::DuplicateFabricatorError
        nil
      end
    end

    def run_measured
      result = nil
      Chewy.strategy(:bypass) do
        ActiveRecord::Base.transaction(requires_new: true) do
          @fixtures = RichFixtures.new
          @fixtures.prepare
          result = execute(@fixtures)
          raise ActiveRecord::Rollback
        end
      end
      result
    end

    def release(previous_path)
      error = nil
      begin
        cleanup(@fixtures, @storage_dir)
      rescue StandardError => e
        error = e
      end
      begin
        restore_sidekiq
      rescue StandardError => e
        error ||= e
      end
      Paperclip::Attachment.default_options[:path] = previous_path
      raise error if error
    end

    def prepare_sidekiq
      @sidekiq_mode = Sidekiq::Testing.__test_mode
      @sidekiq_jobs = snapshot_jobs
      Sidekiq::Testing.fake!
    end

    def restore_sidekiq
      return if @sidekiq_mode.nil?

      restore_jobs
      case @sidekiq_mode
      when :inline then Sidekiq::Testing.inline!
      when :disable then Sidekiq::Testing.disable!
      else Sidekiq::Testing.fake!
      end
    end

    def snapshot_jobs
      {
        queue: Sidekiq::Queues.jobs_by_queue.transform_values(&:dup),
        klass: Sidekiq::Queues.jobs_by_class.transform_values(&:dup),
      }
    end

    def restore_jobs
      return if @sidekiq_jobs.nil?

      Sidekiq::Queues.jobs_by_queue.clear
      @sidekiq_jobs[:queue].each { |name, jobs| Sidekiq::Queues.jobs_by_queue[name].replace(jobs) }
      Sidekiq::Queues.jobs_by_class.clear
      @sidekiq_jobs[:klass].each { |name, jobs| Sidekiq::Queues.jobs_by_class[name].replace(jobs) }
    end

    def cleanup(fixtures, storage_dir)
      error = nil
      begin
        fixtures&.cleanup_runtime!
      rescue StandardError => e
        error = e
      end
      begin
        remove_storage(fixtures, storage_dir)
      rescue StandardError => e
        error ||= e
      end
      raise error if error
    end

    def remove_storage(fixtures, storage_dir)
      root = storage_dir.present? ? "#{File.expand_path(storage_dir)}/" : nil
      Array(fixtures&.artifact_paths).each { |path| delete_owned_file(path, root) }
      FileUtils.remove_entry(storage_dir) if storage_dir.present? && File.directory?(storage_dir)
    end

    def delete_owned_file(path, root)
      return if path.blank? || root.nil?

      full = Pathname(path)
      return unless full.file? && full.realpath.to_s.start_with?(root)

      File.delete(full)
    end
  end
end
