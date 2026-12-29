# frozen_string_literal: true

require 'rails_helper'
require 'sidekiq/api'
require_relative '../../lib/mastodon/statsd_instrumentation'

RSpec.describe Mastodon::StatsDInstrumentation, type: :request do
  let(:client) { instance_spy(Statsd) }

  describe 'Rails notifications' do
    let!(:subscriptions) { described_class.new(client).subscribe }

    after do
      subscriptions.each { |subscription| ActiveSupport::Notifications.unsubscribe(subscription) }
    end

    it 'keeps controller, SQL and cache metric names without including cache keys' do
      get '/health'
      Status.unscoped.limit(1).load
      Rails.cache.delete('private-key')
      Rails.cache.read('private-key')
      Rails.cache.write('private-key', true)
      Rails.cache.read('private-key')

      expect(response).to have_http_status(200)
      expect(client).to have_received(:increment).with('web.HealthController.show.html.status.200')
      expect(client).to have_received(:timing).with('web.HealthController.show.html.total_duration', a_kind_of(Numeric))
      expect(client).to have_received(:timing).with('db.tables.statuses.queries.select.duration', a_kind_of(Numeric)).at_least(:once)
      %w(delete read_miss write read_hit).each do |operation|
        expect(client).to have_received(:timing).with("cache.#{operation}.duration", a_kind_of(Numeric)).at_least(:once)
      end
      expect(client).not_to have_received(:timing).with(/private-key/, anything)
    end

    it 'does not fail a request if the metrics client raises' do
      allow(client).to receive(:timing).and_raise(IOError)

      get '/health'

      expect(response).to have_http_status(200)
    end
  end

  describe Mastodon::StatsDInstrumentation::SidekiqMiddleware do
    subject(:middleware) { described_class.new(client) }

    let(:worker) { DigestMailerWorker.new }

    it 'retains the job result and emits timing, success and queue gauges' do
      expect(middleware.call(worker, {}, 'default') { :sent }).to eq :sent
      expect(client).to have_received(:timing).with('sidekiq.DigestMailerWorker.processing_time', a_kind_of(Numeric))
      expect(client).to have_received(:increment).with('sidekiq.DigestMailerWorker.success')
      expect(client).to have_received(:gauge).with('sidekiq.retry_size', a_kind_of(Numeric))
      expect(client).to have_received(:gauge).with('sidekiq.queues.default.latency', a_kind_of(Numeric))
    end

    it 'counts a failed job and preserves its exception even when gauge collection fails' do
      allow(client).to receive(:gauge).and_raise(IOError)
      error = ArgumentError.new('worker failed')

      expect { middleware.call(worker, {}, 'default') { raise error } }.to raise_error(error)
      expect(client).to have_received(:increment).with('sidekiq.DigestMailerWorker.failure')
      expect(client).not_to have_received(:increment).with('sidekiq.DigestMailerWorker.success')
    end
  end
end
