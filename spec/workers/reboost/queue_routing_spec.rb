# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Reboost, 'queue routing' do
  let(:dedicated) { ENV['REBOOST_DEDICATED_QUEUES'] == 'true' }
  let(:federation) { dedicated ? 'reboost_federation' : 'push' }
  let(:delivery) { dedicated ? 'reboost_delivery' : 'push' }
  let(:distribution) { ENV['DISTRIBUTION_DEDICATED_QUEUE'] == 'true' ? 'distribution' : 'default' }

  it 'routes both enqueue paths and preserves the retry policy' do
    Sidekiq::Testing.fake! do
      jid = Reboost::FederationWorker.perform_async(123)
      jids = ActivityPub::OrderedReboostDeliveryWorker.push_bulk(%w(one two)) { |name| [123, "https://#{name}.example/inbox"] }

      jobs = Reboost::FederationWorker.jobs.select { |job| job['jid'] == jid }
      ordered = ActivityPub::OrderedReboostDeliveryWorker.jobs.select { |job| jids.include?(job['jid']) }

      expect(jobs.size).to eq(1)
      expect(jobs.first).to include('queue' => federation, 'retry' => 8, 'args' => [123])
      expect(ordered.size).to eq(2)
      expect(ordered).to all(include('queue' => delivery, 'retry' => 8))
      expect(ordered.pluck('args')).to contain_exactly([123, 'https://one.example/inbox'], [123, 'https://two.example/inbox'])
    end
  end

  it 'keeps ordinary delivery, priority fan-out and ingress on their existing queues' do
    expect(ActivityPub::DeliveryWorker.get_sidekiq_options['queue']).to eq('push')
    expect(PriorityDistributionWorker.get_sidekiq_options['queue']).to eq('priority')
    expect(ActivityPub::ProcessingWorker.get_sidekiq_options['queue']).to eq('ingress')
  end

  it 'routes both ordinary fan-out and updates independently of reboost delivery' do
    Sidekiq::Testing.fake! do
      create = DistributionWorker.perform_async(123)
      update = DistributionWorker.perform_async(456, { 'update' => true })
      jobs = DistributionWorker.jobs.select { |job| [create, update].include?(job['jid']) }

      expect(jobs.size).to eq(2)
      expect(jobs).to all(include('queue' => distribution))
      expect(jobs.pluck('args')).to contain_exactly([123], [456, { 'update' => true }])
    end
  end

  it 'checks for consumers of both routes and the legacy push queue' do
    queues = Admin::SystemCheck::SidekiqProcessCheck::SIDEKIQ_QUEUES
    expect(queues).to include('default', 'push', federation, delivery, distribution)
    expect(queues.include?('distribution')).to eq(distribution == 'distribution')
    expect(queues.grep(/\Areboost_/)).to match_array(dedicated ? %w(reboost_federation reboost_delivery) : [])
  end
end
