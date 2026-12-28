# frozen_string_literal: true

require 'open3'
require 'sidekiq'
require 'sidekiq/config'
require 'sidekiq/capsule'

module Mastodon; end

require_relative '../../../lib/mastodon/ingress_startup_fetch'

RSpec.describe Mastodon::IngressStartupFetch do
  # Config copies its defaults shallowly. Never share hooks across examples.
  let(:config) { Sidekiq::Config.new(lifecycle_events: { startup: [] }) }
  let(:capsule) { config.default_capsule }

  def configure(queues, concurrency)
    described_class.install!(config)
    capsule.queues = queues
    capsule.concurrency = concurrency
    config[:lifecycle_events][:startup].each(&:call)
    capsule.fetcher
  end

  it 'leaves an existing fetcher alone and refuses an incompatible configuration' do
    config[:fetch_class] = Sidekiq::BasicFetch
    expect { described_class.install!(config) }.to raise_error(RuntimeError)
    expect(config[:fetch_class]).to eq Sidekiq::BasicFetch
  end

  it 'rejects a fetcher cached before server startup' do
    capsule.fetcher
    described_class.install!(config)
    expect { config[:lifecycle_events][:startup].each(&:call) }.to raise_error(RuntimeError, /cached/)
  end

  it 'does not register a fetcher when the setting is absent or false' do
    middleware = File.expand_path('../../../lib/mastodon/sidekiq_middleware.rb', __dir__)
    script = 'module Mastodon; end; module Sidekiq; def self.configure_server; abort "unexpected hook"; end; end; load ARGV.fetch(0)'
    [nil, 'false'].each do |value|
      output, status = Open3.capture2e({ 'SIDEKIQ_INGRESS_STARTUP_LIMIT' => value }, RbConfig.ruby, '-e', script, middleware)
      expect(status).to be_success, output
    end
  end

  it 'does not restrict dedicated, unknown or smaller capsules' do
    [[%w(distribution), 5], [%w(reboost_delivery reboost_federation), 5], [%w(ingress), 50],
     [described_class::QUEUES + %w(extra), 50], [described_class::QUEUES, 10]].each do |list, size|
      capsule.queues = list
      capsule.concurrency = size
      fetch = described_class.new(capsule)
      gate = Queue.new
      replies = Queue.new
      threads = 8.times.map do
        Thread.new do
          replies << fetch.queues_cmd
          gate.pop
        end
      end
      8.times { expect(replies.pop).to match_array(list.map { |q| "queue:#{q}" }) }
    ensure
      gate&.close
      threads&.each(&:join)
    end
  end

  it 'keeps six stable lanes, replaces a dead lane and restores every lane at 20s' do
    fetch = configure(%w(priority,12 default,8 push,6 ingress,4 mailers,2 pull,1), 50)
    now = 0.0
    fetch.define_singleton_method(:monotonic) { now }
    replies = Queue.new
    workers = {}
    spawn_lane = lambda do
      gate = Queue.new
      workers[Thread.new { replies << [Thread.current, capsule.fetcher.queues_cmd] while gate.pop }] = gate
    end
    50.times { spawn_lane.call }
    sample = lambda do
      workers.each_value { |gate| gate << true }
      batch = workers.size.times.map { replies.pop }
      other = %w(queue:default queue:mailers queue:priority queue:pull queue:push)
      batch.each { |_, qs| expect(qs - ['queue:ingress']).to match_array(other) }
      batch.select { |_, qs| qs.include?('queue:ingress') }.map(&:first)
    end
    lanes = sample.call
    expect(lanes.size).to eq 6
    now = 19.999
    expect(sample.call).to match_array(lanes)
    lost = lanes.pop
    workers.delete(lost) << false
    lost.join
    spawn_lane.call
    updated = sample.call
    expect(updated.size).to eq 6
    expect(updated).to include(*lanes)
    now = 20.0
    expect(sample.call.size).to eq 50
    expect(sample.call.size).to eq 50
  ensure
    workers&.each_value { |gate| gate << false }
    workers&.each_key(&:join)
  end
end
