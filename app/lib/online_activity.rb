# frozen_string_literal: true

require 'openssl'
require 'redis-client'

# Process-local, bounded and best effort. No DB, queue service or network I/O
# on request threads. Start only on first use in a serving worker, after fork.
class OnlineActivity
  METRICS = %w(streaming api reading interaction).freeze
  WINDOWS = [1, 5, 15, 60].freeze
  LIMIT = 4096
  INTERVAL = 5
  RETENTION = 65
  LOCK = Mutex.new

  def self.enabled?
    ENV['ONLINE_ACTIVITY_SOCKET']&.start_with?('/') && ENV['ONLINE_ACTIVITY_SECRET']&.match?(/\A[0-9a-f]{64}\z/)
  end

  def self.record(metric, account_id)
    return unless account_id && enabled?

    collector = LOCK.synchronize do
      @collector = new if @collector.nil? || @collector.pid != Process.pid
      @collector.start
      @collector
    end
    collector.add(metric, account_id)
  rescue StandardError
    # Never propagate telemetry errors or log request data.
    nil
  end

  attr_reader :pid

  def initialize(client: nil)
    @pid = Process.pid
    @secret = ENV.fetch('ONLINE_ACTIVITY_SECRET')
    @client = client || RedisClient.config(path: ENV.fetch('ONLINE_ACTIVITY_SOCKET'), timeout: 0.2, reconnect_attempts: 0).new_client
    @lock = Mutex.new
    @pending = {}
  end

  def start
    @worker = Thread.new { run } unless @worker&.alive?
  end

  def add(metric, account_id)
    return unless METRICS.include?(metric)

    minute = Time.now.to_i / 60
    digest = OpenSSL::HMAC.hexdigest('SHA256', @secret, "#{metric}:#{account_id}")
    @lock.synchronize do
      return if @pending.size >= LIMIT

      @pending[[minute, metric, digest]] = true
    end
  end

  def flush
    batch = @lock.synchronize do
      old = @pending
      @pending = {}
      old
    end

    batch.keys.group_by { |minute, metric, _| [minute, metric] }.each do |(minute, metric), entries|
      key = bucket(metric, minute)
      @client.multi do |tx|
        tx.call('PFADD', key, *entries.map(&:last))
        tx.call('EXPIREAT', key, (minute + RETENTION) * 60)
      end
    end
  rescue StandardError
    # Discard this batch. Do not retry or log command arguments.
    nil
  end

  # Use only closed UTC minutes, with time for both producers to flush.
  def snapshot(now = Time.now.to_i)
    stop = (now - 10) / 60
    counts = METRICS.index_with do |metric|
      WINDOWS.index_with do |minutes|
        keys = ((stop - minutes)...stop).map { |minute| bucket(metric, minute) }
        @client.call('PFCOUNT', *keys)
      end
    end
    { until_exclusive: stop * 60, estimated_accounts: counts }
  end

  private

  def run
    loop do
      sleep INTERVAL
      flush
    end
  end

  def bucket(metric, minute)
    "online:v1:#{metric}:#{minute}"
  end
end
