# frozen_string_literal: true

require 'sidekiq/fetch'

# Restrict admission before BRPOP. No job is held, requeued, or rewritten.
class Mastodon::IngressStartupFetch < Sidekiq::BasicFetch
  LANES = 6
  WINDOW = 20
  QUEUES = %w(default ingress mailers priority pull push).freeze

  def self.install!(config)
    raise 'Unexpected Sidekiq fetch configuration' unless Sidekiq::VERSION == '8.1.8' && config[:fetch_class].nil?

    config[:fetch_class] = self
    # Capsule#fetcher memoizes lazily. Initialize it before launching threads
    # so all processors share one admission window, even on parallel runtimes.
    config.on(:startup) do
      config.capsules.each_value do |capsule|
        raise 'Unexpected cached Sidekiq fetcher' unless capsule.fetcher.instance_of?(self)
      end
    end
  end

  def initialize(capsule)
    super
    @enabled = capsule.concurrency == 50 && capsule.queues.uniq.sort == QUEUES
    @mutex = Mutex.new
    @lanes = []
  end

  def queues_cmd
    queues = super
    return queues unless @enabled

    admitted? ? queues : queues - ['queue:ingress']
  end

  private

  def admitted?
    @mutex.synchronize do
      return true unless @enabled

      now = monotonic
      unless @expires
        @expires = now + WINDOW
        logger.info("ingress_startup begin pid=#{Process.pid} limit=#{LANES} seconds=#{WINDOW}")
      end

      if now >= @expires
        @enabled = false
        @lanes.clear
        logger.info("ingress_startup end pid=#{Process.pid}")
        return true
      end

      @lanes.select!(&:alive?)
      return true if @lanes.include?(Thread.current)
      return false if @lanes.size >= LANES

      @lanes << Thread.current
      true
    end
  end

  def monotonic
    Process.clock_gettime(Process::CLOCK_MONOTONIC)
  end
end
