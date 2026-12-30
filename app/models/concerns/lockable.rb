# frozen_string_literal: true

module Lockable
  # @param [String] lock_name
  # @param [ActiveSupport::Duration] autorelease Automatically release the lock after this time
  # @param [Boolean] raise_on_failure Raise an error if a lock cannot be acquired, or fail silently
  # @param lock_acquirer [#acquire] RedisLock-compatible acquisition strategy
  # @raise [Mastodon::RaceConditionError]
  def with_redis_lock(lock_name, autorelease: 15.minutes, raise_on_failure: true, lock_acquirer: RedisLock)
    # Only nested reboost phases may reuse a lock. Other operations,
    # including Create/Delete, must still report contention on this thread.
    if lock_name.to_s.start_with?('reboost:')
      held = Thread.current[:reboost_redis_locks] ||= {}
      return yield if held[lock_name]
    end

    with_redis do |redis|
      lock_acquirer.acquire(redis: redis, key: "lock:#{lock_name}", autorelease: autorelease.seconds) do |lock|
        next unless lock.acquired? || raise_on_failure
        raise Mastodon::RaceConditionError, "Could not acquire lock for #{lock_name}, try again later" unless lock.acquired?

        held[lock_name] = true if held
        begin
          yield
        ensure
          held&.delete(lock_name)
        end
      end
    end
  end
end
