# frozen_string_literal: true

require 'objspace'

# Per-process FIFO for generated patterns only. Never retain subscriptions,
# target text, match results or raw user-supplied regexps.
class KeywordSubscribe::PatternCache
  MAX_ENTRIES = 4096
  MAX_BYTES = 12 * 1024 * 1024
  MAX_INPUT_BYTES = 16 * 1024
  MAX_TERMS = 1024

  def initialize(max_entries: MAX_ENTRIES, max_bytes: MAX_BYTES)
    raise ArgumentError unless max_entries.positive? && max_bytes.positive?

    @max_entries = max_entries
    @max_bytes = max_bytes
    @entries = {}
    @bytes = 0
    @mutex = Mutex.new
  end

  def fetch(words, ignorecase:, match_hashtags:, match_urls:)
    source = words.to_s
    return yield(source) if source.bytesize > MAX_INPUT_BYTES || source.count(',') >= MAX_TERMS

    # Snapshot mutable Active Record strings before both lookup and compilation.
    key = [String.new(source).freeze, source.encoding, ignorecase, match_hashtags, match_urls].freeze
    hit = @mutex.synchronize { @entries[key] }
    return hit.first if hit

    # Compile outside the mutex. Concurrent misses may compile twice but only
    # one result is admitted and charged, and a failed build leaves no entry.
    pattern = yield(key.first).freeze
    cost = estimated_bytes(key.first, pattern)
    return pattern if cost > @max_bytes

    @mutex.synchronize { store(key, pattern, cost) }
  end

  private

  # ObjectSpace may omit native allocations. Charge source bytes as well as
  # the compiled regexp and an allowance for containers. This is not an RSS cap.
  def estimated_bytes(source, pattern)
    256 + source.bytesize + pattern.source.bytesize + ObjectSpace.memsize_of(pattern)
  end

  def store(key, pattern, cost)
    return @entries[key].first if @entries.key?(key)

    while @entries.size >= @max_entries || @bytes + cost > @max_bytes
      @bytes -= @entries.shift.last.last
    end

    @entries[key] = [pattern, cost]
    @bytes += cost
    pattern
  end
end
