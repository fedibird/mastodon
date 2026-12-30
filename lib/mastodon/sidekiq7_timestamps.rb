# frozen_string_literal: true

require 'sidekiq/api'
require 'sidekiq/job_retry'

module Mastodon
  # Sidekiq 8 producers use integer milliseconds. A rollback must also
  # understand jobs already queued by 8, including delayed and retried jobs.
  module Sidekiq7Timestamps
    # Keep integer seconds from older/custom producers. This threshold is
    # beyond year 5000 in seconds and before 1974 in milliseconds.
    MILLISECONDS = 100_000_000_000
    FIELDS = %w(created_at enqueued_at failed_at retried_at).freeze

    def self.seconds(value)
      value.is_a?(Integer) && value >= MILLISECONDS ? value / 1000.0 : value
    end

    module QueueLatency
      def latency
        entry = Sidekiq.redis { |conn| conn.lindex("queue:#{name}", -1) }
        return 0 unless entry

        timestamp = Sidekiq.load_json(entry)['enqueued_at']
        timestamp ? Time.now.to_f - Sidekiq7Timestamps.seconds(timestamp) : 0
      end
    end

    module StatsLatency
      # Stats computes a separate latency inside a Redis pipeline. Re-sample
      # only an impossible result, without penalizing normal stats collection.
      def default_queue_latency
        value = super
        value < -MILLISECONDS ? Sidekiq::Queue.new.latency : value
      end
    end

    module JobTimes
      # Keep the raw item and value identical for removal and re-enqueue.
      def [](key)
        value = super
        FIELDS.include?(key) ? Sidekiq7Timestamps.seconds(value) : value
      end

      def latency
        now = Time.now.to_f
        now - (self['enqueued_at'] || self['created_at'] || now)
      end
    end

    module RetryDeadline
      private

      # JobRetry parses the raw Redis payload independently of JobRecord.
      # Only the first failure timestamp is used for the retry_for deadline.
      def process_retry(jobinst, msg, queue, exception)
        if msg['retry_for'] && msg['failed_at']
          msg = msg.merge('failed_at' => Sidekiq7Timestamps.seconds(msg['failed_at']))
        end

        super(jobinst, msg, queue, exception)
      end
    end
  end
end

if Sidekiq::VERSION.start_with?('7.3.')
  Sidekiq::Queue.prepend(Mastodon::Sidekiq7Timestamps::QueueLatency)
  Sidekiq::Stats.prepend(Mastodon::Sidekiq7Timestamps::StatsLatency)
  Sidekiq::JobRecord.prepend(Mastodon::Sidekiq7Timestamps::JobTimes)
  Sidekiq::JobRetry.prepend(Mastodon::Sidekiq7Timestamps::RetryDeadline)
end
