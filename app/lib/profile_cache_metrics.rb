# frozen_string_literal: true

# Only count actual probes. Bypassed keys never enter the denominator.
# GC and allocation deltas span the action and can include other Puma threads.
class ProfileCacheMetrics < ActiveSupport::CurrentAttributes
  GROUPS = {
    'api/v1/timelines/public' => :public, 'api/v1/timelines/tag' => :tag,
    'api/v1/timelines/home' => :home, 'api/v1/timelines/list' => :list,
    'api/v1/accounts/statuses' => :account, 'api/v1/statuses' => :status,
    'api/v1/trends/statuses' => :trends, 'api/v1/polls' => :poll,
    'api/v1/statuses/histories' => :history,
    'api/v1/statuses/favourited_by_accounts' => :favourites,
    'api/v1/statuses/reblogged_by_accounts' => :reblogs,
  }.freeze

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

    def ratio(key)
      "#{key}=#{@hits[key]}/#{@probes[key]}"
    end

    def summary
      %i(links fragments bodies).map { |key| ratio(key) }.join(' ')
    end
  end

  def self.measure(size)
    set(counts: counts || Counts.new) do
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
