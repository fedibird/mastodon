# frozen_string_literal: true

# Loaded only by the CI worker, never by the web or production entrypoints.
abort 'CI test worker only' unless ENV['GITHUB_ACTIONS'] == 'true' && ENV['RAILS_ENV'] == 'test'
url = ENV.fetch('SIDEKIQ_REDIS_URL')
abort 'Expected isolated Redis' unless url == "redis://127.0.0.1:#{Integer(ENV.fetch('REDIS_PORT'))}/15"

require 'rails'
require 'sidekiq/rails'
require_relative '../config/environment'

# Verify the configured pool actually reaches the dedicated service database.
key = "fedibird:probe:#{SecureRandom.hex(16)}"
Redis.new(url: url).set(key, 'ready', ex: 120)
abort 'Unexpected Sidekiq Redis pool' unless Sidekiq.redis { |connection| connection.get(key) } == 'ready'

# rspec-sidekiq loads the fake client in test. Use Redis only after checking
# the pool above and only in this isolated worker process.
Sidekiq.testing!(:disable)
SidekiqUniqueJobs.configure { |config| config.enabled = true }

class CiSchedulerProbe
  include Sidekiq::Job
  sidekiq_options queue: 'ci_probe', retry: false, lock: :until_executed

  def perform
    raise 'Unique jobs disabled' unless SidekiqUniqueJobs.config.enabled
    File.write(ENV.fetch('CI_PROBE_MARKER'), jid)
  end
end
