# frozen_string_literal: true

# Only count actual probes. Bypassed keys never enter the denominator.
# GC and allocation deltas span the action and can include other Puma threads.
class ProfileCacheMetrics < ActiveSupport::CurrentAttributes
  attribute :counts

  class Counts
    def initialize
      @hits = Hash.new(0)
      @probes = Hash.new(0)
    end

    def record(cache, value)
      @probes[cache] += 1
      @hits[cache] += 1 if value
    end

    def summary
      %i(links fragments bodies).map { |key| "#{key}=#{@hits[key]}/#{@probes[key]}" }.join(' ')
    end
  end

  def self.measure(size)
    set(counts: Counts.new) do
      before = GC.stat
      started = GC.total_time
      yield.tap do
        elapsed = GC.total_time - started
        after = GC.stat
        Rails.logger.info("profile_cache rows=#{size.call} #{counts.summary} " \
                          "gc_ms=#{(elapsed / 1_000_000.0).round(2)} minor=#{after[:minor_gc_count] - before[:minor_gc_count]} " \
                          "major=#{after[:major_gc_count] - before[:major_gc_count]} alloc=#{after[:total_allocated_objects] - before[:total_allocated_objects]}")
      end
    end
  end
end
