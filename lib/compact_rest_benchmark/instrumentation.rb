# frozen_string_literal: true

module CompactRestBenchmark
  # One explicit sample. SQL is counted from sql.active_record only, so render
  # queries are not added a second time. Wall time is not reported as CPU time.
  class Instrumentation
    SQL_SKIP = /\A(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|RELEASE)\b/i
    METRIC_KEYS = %i(
      wall_ms process_cpu_ms allocations gc_count_delta minor_gc_count_delta major_gc_count_delta
      sql_count sql_cached_count sql_uncached_count redis_command_count
      db_runtime_ms view_runtime_ms controller_wall_ms controller_event_count
    ).freeze

    def measure
      redis_count = install_redis_probe
      sql = { total: 0, cached: 0 }
      controller = []
      gc_before = GC.stat
      allocated_before = GC.stat(:total_allocated_objects)
      wall_started = monotonic
      cpu_started = cpu_clock
      result = nil

      subscribe_sql(sql) do
        subscribe_controller(controller) do
          result = yield
        end
      end

      metrics = timings([wall_started, cpu_started, allocated_before, gc_before], sql, redis_count, controller)
      [result, metrics]
    ensure
      remove_redis_probe
    end

    private

    def timings(clocks, sql, redis_count, controller)
      wall_started, cpu_started, allocated_before, gc_before = clocks
      gc_after = GC.stat
      event = controller_event(controller)
      {
        wall_ms: elapsed_ms(wall_started, monotonic),
        process_cpu_ms: elapsed_ms(cpu_started, cpu_clock),
        allocations: GC.stat(:total_allocated_objects) - allocated_before,
        gc_count_delta: stat_delta(gc_after, gc_before, :count),
        minor_gc_count_delta: stat_delta(gc_after, gc_before, :minor_gc_count),
        major_gc_count_delta: stat_delta(gc_after, gc_before, :major_gc_count),
        gc_time_ms: nil,
        sql_count: sql[:total],
        sql_cached_count: sql[:cached],
        sql_uncached_count: sql[:total] - sql[:cached],
        redis_command_count: redis_count[0],
        db_runtime_ms: event && event[:db_runtime_ms],
        view_runtime_ms: event && event[:view_runtime_ms],
        controller_wall_ms: event && event[:controller_wall_ms],
        controller_event_count: controller.size,
      }
    end

    def controller_event(controller)
      return nil unless controller.size == 1

      controller.first
    end

    def subscribe_sql(sql, &block)
      callback = lambda do |*, payload|
        statement = payload[:sql].to_s
        next if payload[:name] == 'SCHEMA' || statement.match?(SQL_SKIP)

        sql[:total] += 1
        sql[:cached] += 1 if payload[:cached] || payload[:name] == 'CACHE'
      end
      ActiveSupport::Notifications.subscribed(callback, 'sql.active_record', &block)
    end

    def subscribe_controller(controller, &block)
      callback = lambda do |_name, start, finish, _id, payload|
        next if payload[:controller].blank?

        controller << {
          db_runtime_ms: payload[:db_runtime],
          view_runtime_ms: payload[:view_runtime],
          controller_wall_ms: (finish - start) * 1000.0,
        }
      end
      ActiveSupport::Notifications.subscribed(callback, 'process_action.action_controller', &block)
    end

    def install_redis_probe
      count = [nil]
      client = Redis::Client
      return count unless client.instance_methods(false).include?(:process) || client.private_instance_methods(false).include?(:process) || client.method_defined?(:process)

      original = client.instance_method(:process)
      client.define_method(:process) do |commands, &block|
        count[0] = count[0].to_i + Array(commands).size
        original.bind(self).call(commands, &block)
      end
      count[0] = 0
      @redis_original = original
      count
    rescue StandardError
      [nil]
    end

    def remove_redis_probe
      return if @redis_original.nil?

      Redis::Client.define_method(:process, @redis_original)
      @redis_original = nil
    end

    def stat_delta(after, before, key)
      return nil unless after.key?(key) && before.key?(key)

      after[key].to_i - before[key].to_i
    end

    def elapsed_ms(started, finished)
      (finished - started) * 1000.0
    end

    def monotonic
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    def cpu_clock
      Process.clock_gettime(Process::CLOCK_PROCESS_CPUTIME_ID)
    end
  end
end
