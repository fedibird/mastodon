# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Reboost, 'queue routing' do
  let(:dedicated) { ENV['REBOOST_DEDICATED_QUEUES'] == 'true' }
  let(:federation) { dedicated ? 'reboost_federation' : 'push' }
  let(:delivery) { dedicated ? 'reboost_delivery' : 'push' }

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

  it 'keeps ordinary delivery and fan-out on their existing queues' do
    expect(ActivityPub::DeliveryWorker.get_sidekiq_options['queue']).to eq('push')
    expect(DistributionWorker.get_sidekiq_options['queue']).to eq('default')
  end

  it 'checks for consumers of both routes and the legacy push queue' do
    queues = Admin::SystemCheck::SidekiqProcessCheck::SIDEKIQ_QUEUES
    expect(queues).to include('push', federation, delivery)
    expect(queues.grep(/\Areboost_/)).to match_array(dedicated ? %w(reboost_federation reboost_delivery) : [])
  end
end
