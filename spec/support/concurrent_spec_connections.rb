# frozen_string_literal: true

# These specs create threads outside Rack and Sidekiq. Release their leases
# even when an assertion fails or the operation raises.
module ConcurrentSpecConnections
  def self.with_connections(&block)
    ActiveRecord::Base.connection_pool.with_connection(prevent_permanent_checkout: true, &block)
  ensure
    if Thread.current[:redis]
      RedisConfiguration.pool.checkin
      Thread.current[:redis] = nil
    end
  end
end
