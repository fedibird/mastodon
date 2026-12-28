# frozen_string_literal: true

require 'digest/sha2'

# Scope metadata to the executing Sidekiq envelope, including the two
# synchronous deliveries inside an ordered reboost. Never log job arguments.
class Mastodon::DeliveryAttempt
  WORKERS = %w(ActivityPub::DeliveryWorker ActivityPub::LowPriorityDeliveryWorker ActivityPub::OrderedReboostDeliveryWorker).freeze
  KEY = :fedibird_delivery_attempt

  def self.current
    Thread.current[KEY]
  end

  def self.wrap(job)
    previous = current
    Thread.current[KEY] = job.is_a?(Hash) && WORKERS.include?(job['class']) ? new(job) : nil
    yield
  ensure
    Thread.current[KEY] = previous
  end

  def self.exhausted(job)
    new(job).emit('exhausted', retry_count: job['retry_count'])
  rescue StandardError
    nil
  end

  def initialize(job)
    @job = job
    @part = 0
  end

  def observe(response:, started:, skip:, error:, final:)
    @part += 1
    status = response&.code&.to_i
    outcome = if skip
                'skipped'
              elsif status&.between?(200, 299)
                'accepted'
              elsif status && final
                'rejected'
              elsif error.is_a?(Mastodon::HostValidationError)
                'blocked'
              else
                'failed'
              end
    emit(outcome, status: status, started: started, skip: skip, error: error&.class&.name)
  rescue StandardError
    nil
  end

  def emit(outcome, **fields)
    Rails.logger.info do
      JSON.generate({ event: 'ap_delivery', job: Digest::SHA256.hexdigest(@job.fetch('jid'))[0, 16],
                      worker: @job['class'], part: @part, retry_count: @job.fetch('retry_count', -1) + 1,
                      outcome: outcome }.merge(fields).compact)
    end
  rescue StandardError
    nil
  end
end
