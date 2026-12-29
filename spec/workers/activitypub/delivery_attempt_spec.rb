# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Mastodon::DeliveryAttempt do
  let(:sender) { Fabricate(:account) }
  let(:url) { 'https://example.com/private-inbox' }
  let(:job) do
    { 'class' => 'ActivityPub::DeliveryWorker', 'queue' => 'push', 'retry' => 16, 'dead' => false,
      'jid' => 'abcd' * 6, 'created_at' => (Time.now.to_f * 1000).to_i, 'args' => ['private-payload', sender.id, url] }
  end
  let(:records) { [] }

  before do
    allow(Rails.logger).to receive(:info).and_wrap_original do |original, *args, &block|
      if block && args.empty?
        message = block.call
        records << JSON.parse(message) if message.to_s.start_with?('{"event":"ap_delivery"')
      else
        original.call(*args, &block)
      end
    end
  end

  def run_delivery
    worker = ActivityPub::DeliveryWorker.new
    worker.jid = job['jid']
    Mastodon::SidekiqMiddleware.new.call(worker, job, job['queue']) { worker.perform(*job['args']) }
  end

  it 'observes HTTP acceptance without logging recipient, content or raw jid' do
    stub_request(:post, url).to_return(status: 202)
    expect(run_delivery).to be true
    expect(records.last).to include('outcome' => 'accepted', 'status' => 202, 'started' => true,
                                    'job' => Digest::SHA256.hexdigest(job['jid'])[0, 16])
    [url, job['jid'], 'private-payload'].each { |value| expect(records.to_json).not_to include(value) }
    expect(described_class.current).to be_nil
  end

  it 'separates non-retryable HTTP rejection from acceptance without changing the worker return value' do
    stub_request(:post, url).to_return(status: 410)
    expect(run_delivery).to be true
    expect(records.last).to include('outcome' => 'rejected', 'status' => 410)
  end

  it 'records retryable responses and lets Sidekiq retry' do
    stub_request(:post, url).to_return(status: 429)
    expect { run_delivery }.to raise_error Mastodon::UnexpectedResponseError
    expect(records.last).to include('outcome' => 'failed', 'status' => 429)
    expect(described_class.current).to be_nil
  end

  it 'separates an unavailable host from a successful HTTP request' do
    allow(DeliveryFailureTracker).to receive(:available?).and_return(false)
    expect(run_delivery).to be false
    expect(records.last).to include('outcome' => 'skipped', 'skip' => 'availability_suppression', 'started' => false)
  end

  it 'reports exhaustion once, separately from the last failed attempt' do
    ActivityPub::DeliveryWorker.sidekiq_retries_exhausted_block.call(job.merge('retry_count' => 16))
    expect(records.map { |event| event['outcome'] }).to eq %w(exhausted)
  end

  it 'does not retry a successful request when recording fails' do
    stub_request(:post, url).to_return(status: 202)
    job
    allow(Rails.logger).to receive(:info).and_raise(IOError)
    expect(run_delivery).to be true
  end

  context 'when the circuit is red' do
    let(:light) { double('light') }

    before do
      allow(light).to receive_messages(with_threshold: light, with_cool_off_time: light)
      allow(light).to receive(:run).and_raise(Stoplight::Error::RedLight, url)
      allow_any_instance_of(ActivityPub::DeliveryWorker).to receive(:Stoplight).and_return(light)
    end

    it 'retains the last retry slot and the original JID without a request' do
      job.merge!('retry_count' => 15, 'failed_at' => 123, 'retry' => 16)
      expect(Sidekiq::Client).to receive(:push) do |copy|
        expect(copy).to include(job.merge('ap_deferrals' => 1))
        expect(copy['at'] - Time.now.to_f).to be_between(60, 91)
        job['jid']
      end
      expect_any_instance_of(DeliveryFailureTracker).not_to receive(:track_failure!)
      expect(FollowImport::DeliveryObserver).to receive(:record_attempt).with(hash_including(skip_reason: nil, error: a_kind_of(Stoplight::Error::RedLight))).and_call_original
      expect(PostingContext::GroupDeliveryObserver).to receive(:record_attempt).with(hash_including(skip_reason: nil, error: a_kind_of(Stoplight::Error::RedLight))).and_call_original
      run_delivery
      expect(records.pluck('outcome')).to eq %w(skipped deferred)
      expect(records.first).to include('started' => false, 'skip' => 'stoplight')
      expect(records.last).to include('retry_count' => 16, 'next_at' => be_a(Integer))
      expect(job).not_to have_key('ap_deferrals')
      expect(described_class.current).to be_nil
    end

    it 'round trips the delayed envelope through the native Sidekiq scheduler' do
      require 'sidekiq/testing'
      require 'sidekiq/api'

      job.merge!('retry_count' => 15, 'failed_at' => 123, 'jid' => SecureRandom.hex(12))
      Sidekiq::Testing.disable! do
        run_delivery
        entry = Sidekiq::ScheduledSet.new.find_job(job['jid'])
        begin
          expect(entry.item).to include(job.merge('ap_deferrals' => 1))
          expect(entry.at.to_f - Time.now.to_f).to be_between(55, 91)
        ensure
          entry&.delete
        end
      end
    end

    it 'keeps a legacy seconds timestamp and bounds repeated deferrals' do
      job.merge!('created_at' => Time.now.to_f - 10, 'ap_deferrals' => 30)
      expect(Sidekiq::Client).to receive(:push) do |copy|
        expect(copy['at'] - Time.now.to_f).to be_between(3600, 3631)
        expect(copy).not_to have_key('retry_count')
        copy['jid']
      end
      run_delivery
    end

    it 'fails the job if scheduling is refused' do
      allow(Sidekiq::Client).to receive(:push).and_return(nil)
      expect { run_delivery }.to raise_error(described_class::SchedulingError)
      expect(records.pluck('outcome')).to eq %w(skipped)
    end

    it 'routes expiry to terminal handling for all supported workers' do
      job['created_at'] -= 73 * 3600 * 1000
      expect(Sidekiq::Client).not_to receive(:push)
      expect { run_delivery }.to raise_error(described_class::Expired) do |error|
        described_class::WORKERS.each do |name|
          expect(name.constantize.sidekiq_retry_in_block.call(1, error)).to eq :kill
        end
      end
      expect(records.last['outcome']).to eq 'expired'
    end

    it 'preserves the enclosing ordered job and resumes only within the same retry round' do
      job.merge!('class' => 'ActivityPub::OrderedReboostDeliveryWorker', 'args' => [1, url], 'queue' => 'reboost_delivery')
      copy = nil
      allow(Sidekiq::Client).to receive(:push) { |item| copy = item; item['jid'] }
      described_class.wrap(job) do
        described_class.current.observe(response: nil, started: true, skip: nil, error: nil, final: true)
        ActivityPub::DeliveryWorker.new.perform('announce', sender.id, url)
      end
      expect(copy).to include(job)
      described_class.wrap(copy) { expect(described_class.current).to be_resume_announce }
      described_class.wrap(copy.merge('retry_count' => 0)) { expect(described_class.current).not_to be_resume_announce }
    end
  end

  it 'leaves an unrelated RedLight exception untouched' do
    expect(Sidekiq::Client).not_to receive(:push)
    expect { described_class.wrap(job) { raise Stoplight::Error::RedLight, 'unrelated' } }.to raise_error(Stoplight::Error::RedLight)
    expect(described_class.current).to be_nil
  end
end
