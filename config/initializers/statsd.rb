# frozen_string_literal: true

if ENV['STATSD_ADDR'].present?
  require_relative '../../lib/mastodon/statsd_instrumentation'

  host, port = ENV['STATSD_ADDR'].split(':')

  begin
    statsd = Statsd.new(host, port)
    statsd.namespace = ENV.fetch('STATSD_NAMESPACE') { ['Mastodon', Rails.env].join('.') }

    Mastodon::StatsDInstrumentation.new(statsd).subscribe

    if ENV['STATSD_SIDEKIQ'] == 'true'
      require 'sidekiq/api'

      Sidekiq.configure_server do |config|
        config.server_middleware { |chain| chain.add(Mastodon::StatsDInstrumentation::SidekiqMiddleware, statsd) }
      end
    end
  rescue StandardError => e
    Rails.logger.warn("StatsD initialization failed (#{e.class}), proceeding without statsd")
  end
end
