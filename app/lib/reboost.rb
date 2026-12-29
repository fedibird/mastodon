# frozen_string_literal: true

module Reboost
  # Select queues at boot. Existing jobs keep the queue stored in Redis.
  DEDICATED_QUEUES = ENV['REBOOST_DEDICATED_QUEUES'] == 'true'
  FEDERATION_QUEUE = DEDICATED_QUEUES ? 'reboost_federation' : 'push'
  ORDERED_DELIVERY_QUEUE = DEDICATED_QUEUES ? 'reboost_delivery' : 'push'

  COOLDOWN_SECONDS = 300
end
