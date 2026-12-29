# frozen_string_literal: true

class Scheduler::OnlineActivityScheduler
  include Sidekiq::Worker

  READ_WINDOW = (70..3600).freeze

  sidekiq_options queue: 'scheduler', retry: 0

  def perform(metadata)
    # Use the scheduled minute, even if the queue ran late. Once per hour
    # expire old counts, including after collection has been switched off.
    scheduled = metadata.fetch('scheduled_at').to_i
    now = Time.now.to_i
    OnlineActivityMinute.where('minute < ?', now / 60 - OnlineActivityMinute::RETENTION).delete_all if (scheduled / 60 % 60).zero?

    return unless OnlineActivityMinute.enabled?

    minute = scheduled / 60 - 1
    return unless READ_WINDOW.cover?(now - minute * 60)

    counts = read_counts(minute)
    return unless counts

    OnlineActivityMinute.insert({ minute: minute, **OnlineActivity::METRICS.map(&:to_sym).zip(counts).to_h }, unique_by: :minute)
  end

  private

  def read_counts(minute)
    path = ENV['ONLINE_ACTIVITY_SOCKET']
    raise ArgumentError, 'Online activity socket is not configured' unless path&.start_with?('/')

    client = RedisClient.config(path: path, timeout: 0.2, reconnect_attempts: 0).new_client
    info, *counts = client.multi do |tx|
      tx.call('INFO', 'server')
      OnlineActivity::METRICS.each { |metric| tx.call('PFCOUNT', "online:v1:#{metric}:#{minute}") }
    end

    # A restarted, empty collector would otherwise look like four zeroes.
    # Use the time after reading, since cleanup and I/O can stall.
    age = Time.now.to_i - minute * 60
    counts if READ_WINDOW.cover?(age) && info[/^uptime_in_seconds:(\d+)/, 1].to_i > age
  ensure
    client&.close
  end
end
