# frozen_string_literal: true

require 'digest/sha2'
require_relative 'sidekiq7_timestamps'

# Scope metadata to the executing Sidekiq envelope, including the two
# synchronous deliveries inside an ordered reboost. Never log job arguments.
class Mastodon::DeliveryAttempt
  WORKERS = %w(ActivityPub::DeliveryWorker ActivityPub::LowPriorityDeliveryWorker ActivityPub::OrderedReboostDeliveryWorker).freeze
  class Expired < StandardError; end
  class SchedulingError < StandardError; end

  MAX_AGE = 72 * 60 * 60
  MAX_DELAY = 3600
  ORDERED = 'ActivityPub::OrderedReboostDeliveryWorker'
  KEY = :fedibird_delivery_attempt

  def self.current
    Thread.current[KEY]
  end

  def self.wrap(job)
    previous = current
    Thread.current[KEY] = job.is_a?(Hash) && WORKERS.include?(job['class']) ? new(job) : nil
    yield
  rescue Stoplight::Error::RedLight => e
    raise unless current&.suppressed?(e)

    current.defer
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
    @part = resume_announce? ? 1 : 0
    @deferrals = job.fetch('ap_deferrals', 0)
  end

  def observe(response:, started:, skip:, error:, final:)
    @part += 1
    @suppressed = error if skip == 'stoplight'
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

  def suppressed?(error)
    @suppressed.equal?(error)
  end

  # Only resume the second half of an ordered pair after a pre-send refusal.
  # A real failure still retries the whole pair from Undo.
  def resume_announce?
    @job['class'] == ORDERED && @job['ap_resume_at'] == attempt
  end

  def defer
    now = Time.now.to_f
    created = Mastodon::Sidekiq7Timestamps.seconds(@job.fetch('created_at'))
    delay = [ActivityPub::DeliveryWorker::STOPLIGHT_COOLDOWN * (2**[@deferrals, 6].min), MAX_DELAY].min
    deadline = created + MAX_AGE
    if now >= deadline || created > now + 60
      emit('expired')
      raise Expired, 'delivery deferral deadline exceeded'
    end

    at = [now + delay + rand(1..30), deadline].min
    copy = @job.merge('at' => at, 'ap_deferrals' => @deferrals + 1)
    copy['ap_resume_at'] = attempt if @job['class'] == ORDERED && (@part == 2 || resume_announce?)
    # A missing acknowledgement must not turn a failed enqueue into a done job.
    raise SchedulingError, 'delivery scheduling rejected' unless Sidekiq::Client.push(copy) == @job.fetch('jid')

    emit('deferred', next_at: at.to_i)
    nil
  end

  def attempt
    @job.fetch('retry_count', -1) + 1
  end

  def emit(outcome, **fields)
    Rails.logger.info do
      JSON.generate({ event: 'ap_delivery', job: Digest::SHA256.hexdigest(@job.fetch('jid'))[0, 16],
                      worker: @job['class'], part: @part, retry_count: attempt, deferrals: @deferrals,
                      outcome: outcome }.merge(fields).compact)
    end
  rescue StandardError
    nil
  end
end
