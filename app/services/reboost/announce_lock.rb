# frozen_string_literal: true

module Reboost
  # Announce and Undo for one actor and one original status share this key.
  module AnnounceLock
    FAST_INTERVAL = 0.025
    FAST_RETRIES = 16

    module_function

    # Only incoming Announce uses fast retries for the actor/original pair.
    # Undo usually releases it shortly after Announce arrives. Bound polling
    # and charge time spent here to the original lock timeout.
    def acquire(**options, &block)
      defaults = RedisLock.new(options)
      window = FAST_RETRIES * FAST_INTERVAL
      return RedisLock.acquire(**options, &block) unless defaults.retry && defaults.retry_timeout > window && defaults.retry_sleep > FAST_INTERVAL

      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      FAST_RETRIES.times do
        RedisLock.acquire(**options, retry: false) do |lock|
          return block.call(lock) if lock.acquired?
        end

        break if Process.clock_gettime(Process::CLOCK_MONOTONIC) - started >= window

        sleep FAST_INTERVAL
      end

      elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started
      RedisLock.acquire(**options, retry_timeout: [defaults.retry_timeout - elapsed, 0].max, &block)
    end

    # A reference Undo cannot know the original until the first Announce
    # commits. Acquire this key before the actor+original key on both paths.
    def activity_key(account_id, uri)
      "reboost:announce:#{account_id}:activity:#{Digest::SHA256.hexdigest(uri)}"
    end

    def key(account_id, status_id)
      "reboost:announce:#{account_id}:status:#{status_id}"
    end
  end
end
