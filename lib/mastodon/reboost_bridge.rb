# frozen_string_literal: true

# Temporary, single-host consumer-first release. No state in Redis, which could
# be evicted. The supervisor atomically replaces standby with ready, once.
module Mastodon::ReboostBridge
  JOBS = %w(
    Reboost::ResumeWorker Reboost::RemoteApplyWorker Reboost::FederationWorker
    ActivityPub::OrderedReboostDeliveryWorker Scheduler::ReboostDeliveryScheduler
  ).freeze

  def self.phase
    path = ENV['REBOOST_BRIDGE_STATE']
    return :off if path.nil?

    case File.read(path, 32).chomp
    when 'standby' then :standby
    when 'ready' then :ready
    else raise 'Invalid reboost bridge state'
    end
  end

  def self.standby?
    phase == :standby
  end

  def self.enabled?
    ENV.key?('REBOOST_BRIDGE_STATE')
  end

  # Fail before push, including bulk and scheduled pushes. Do not acknowledge
  # a suppressed job. The legacy entry points normally avoid this guard.
  class Guard
    include Sidekiq::ClientMiddleware

    def call(_worker, job, _queue, _pool)
      name = job['class'].to_s
      withdrawal = name == 'RemovalWorker' && job['args'].second.is_a?(Hash) && job['args'].second.key?('withdrawal_id')
      raise 'Cannot enqueue reboost work during standby' if (withdrawal || JOBS.include?(name)) && Mastodon::ReboostBridge.standby?

      yield
    end
  end
end
