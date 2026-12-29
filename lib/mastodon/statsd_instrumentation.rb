# frozen_string_literal: true

module Mastodon
  # Keep the metric names used by existing StatsD dashboards.
  class StatsDInstrumentation
    def initialize(client)
      @client = client
    end

    def subscribe
      [
        listen('process_action.action_controller') { |_, duration, payload| report_action(duration, payload) },
        listen('sql.active_record') { |_, duration, payload| report_query(duration, payload[:sql]) },
        listen(/\Acache_\w+\??\.active_support\z/) { |name, duration, payload| report_cache(name, duration, payload) },
      ]
    end

    private

    def listen(event, &report)
      ActiveSupport::Notifications.monotonic_subscribe(event) do |name, start, finish, _, payload|
        report.call(name, (finish - start) * 1000, payload)
      rescue StandardError => e
        Rails.logger.warn("StatsD notification failed (#{e.class})")
      end
    end

    def report_action(duration, payload)
      format = payload[:format]
      format = 'all' if format.nil? || format == '*/*'
      key = "web.#{payload[:controller]}.#{payload[:action]}.#{format}"

      @client.timing("#{key}.total_duration", duration)
      @client.timing("#{key}.db_time", payload[:db_runtime]) if payload[:db_runtime]
      @client.timing("#{key}.view_time", payload[:view_runtime]) if payload[:view_runtime]
      @client.increment("#{key}.status.#{payload[:status]}")
    end

    def report_query(duration, sql)
      # Only emit SQL verbs and identifiers, never arbitrary query text or binds.
      match = /\A\s*(?:(SELECT|DELETE)\b.*?\bFROM|(INSERT)\s+INTO|(UPDATE))\s+"?([a-z_]\w*)\b/im.match(sql)
      return unless match

      verb = match[1] || match[2] || match[3]
      @client.timing("db.tables.#{match[4]}.queries.#{verb.downcase}.duration", duration)
    end

    def report_cache(name, duration, payload)
      operation = name.delete_prefix('cache_').delete_suffix('.active_support')
      operation = payload[:hit] ? 'read_hit' : 'read_miss' if operation == 'read'
      @client.timing("cache.#{operation}.duration", duration)
    end

    class SidekiqMiddleware
      GAUGES = %i(dead_size enqueued failed processed processes_size retry_size scheduled_size workers_size).freeze

      def initialize(client)
        @client = client
      end

      def call(worker, _job, queue)
        started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        result = yield
        completed = true
        result
      ensure
        report(worker, queue, started, completed)
      end

      private

      def report(worker, queue, started, completed)
        key = "sidekiq.#{worker.class.name}"
        if completed
          duration = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started
          @client.timing("#{key}.processing_time", (duration * 1000).round)
          @client.increment("#{key}.success")
        else
          @client.increment("#{key}.failure")
        end

        stats = Sidekiq::Stats.new
        GAUGES.each { |gauge| @client.gauge("sidekiq.#{gauge}", stats.public_send(gauge)) }
        current = Sidekiq::Queue.new(queue)
        @client.gauge("sidekiq.queues.#{queue}.enqueued", current.size)
        @client.gauge("sidekiq.queues.#{queue}.latency", current.latency)
      rescue StandardError => e
        # A reporting failure must never change a job's result or retry behavior.
        Rails.logger.warn("StatsD worker metrics failed (#{e.class})")
      end
    end
  end
end
