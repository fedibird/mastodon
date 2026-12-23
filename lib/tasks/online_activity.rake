# frozen_string_literal: true

namespace :online_activity do
  desc 'Estimate unique accounts in the last 1/5/15/60 completed minutes'
  task snapshot: :environment do
    abort 'Online activity is disabled or misconfigured' unless OnlineActivity.enabled?

    puts JSON.generate(OnlineActivity.new.snapshot)
  rescue RedisClient::Error
    abort 'Online activity store unavailable'
  end
end
