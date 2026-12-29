# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Mastodon::Sidekiq7Timestamps do
  let(:queue_connection) { double('isolated queue') }
  let(:queue) { Sidekiq::Queue.new('default') }

  before do
    # Sidekiq 8 reads milliseconds from the process clock, outside freeze_time.
    allow(Process).to receive(:clock_gettime).and_call_original
    allow(Process).to receive(:clock_gettime).with(Process::CLOCK_REALTIME, :millisecond) { (Time.now.to_f * 1000).to_i }
    allow(Sidekiq).to receive(:redis).and_yield(queue_connection)
    allow(queue_connection).to receive(:llen).with('queue:default').and_return(1)
  end

  %i(seconds milliseconds).each do |unit|
    it "keeps the load guard active for a 30 second wait in #{unit}" do
      freeze_time do
        timestamp = Time.now.to_f - 30
        timestamp = (timestamp * 1000).to_i if unit == :milliseconds
        entry = Sidekiq.dump_json('enqueued_at' => timestamp)
        allow(queue_connection).to receive(:lindex).with('queue:default', -1).and_return(entry)
        allow(queue_connection).to receive(:pipelined).and_return([0, 0, 0, 0, 0, 0, entry])

        expect(queue.latency).to be_within(0.1).of(30)
        expect(Sidekiq::Stats.new.default_queue_latency).to be_within(0.1).of(30)
        expect(FollowImport::LoadSnapshot.new.send(:queue_stats, 'default')['latency']).to be_within(0.1).of(30)
        expect(Scheduler::AccountsStatusesCleanupScheduler.new.send(:queue_under_load?, 'default', 2, 5)).to be(true)
      end
    end
  end

  it 'keeps empty queues and jobs without a timestamp at zero' do
    allow(queue_connection).to receive(:lindex).with('queue:default', -1).and_return(nil, '{}')
    2.times { expect(queue.latency).to eq(0) }
  end

  it 'preserves legacy integer seconds and clock skew' do
    freeze_time do
      timestamp = Time.now.to_i + 1
      expect(described_class.seconds(timestamp)).to eq(timestamp)
      expect(described_class.seconds(timestamp * 1000)).to eq(timestamp)
    end
  end

  it 'reads job times without changing the original payload, arguments or sorted-set score' do
    freeze_time do
      stamp = (Time.now.to_i - 30) * 1000
      item = { 'created_at' => stamp - 1000, 'enqueued_at' => stamp, 'failed_at' => stamp, 'retried_at' => stamp, 'args' => [stamp] }
      raw = Sidekiq.dump_json(item)
      job = Sidekiq::SortedEntry.new(nil, Time.now.to_i + 300, raw)

      expect(job.created_at).to eq(31.seconds.ago)
      expect(job.enqueued_at).to eq(30.seconds.ago)
      expect(job.latency).to be_within(0.1).of(30)
      expect(job.at).to eq(5.minutes.from_now)
      expect(job.args).to eq([stamp])
      expect(job.item).to eq(item)
      expect(job.value).to eq(raw)
    end
  end

  it 'honors retry_for when the first failure happened under Sidekiq 8' do
    retryer = Sidekiq::JobRetry.new(Sidekiq.default_configuration)
    msg = { 'retry' => 5, 'retry_count' => 1, 'retry_for' => 20, 'failed_at' => 40.seconds.ago.to_i * 1000 }
    expect(retryer).to receive(:retries_exhausted)
    retryer.send(:process_retry, nil, msg, 'default', RuntimeError.new('example'))
  end
end
