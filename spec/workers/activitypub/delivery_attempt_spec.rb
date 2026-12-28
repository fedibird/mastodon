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
end
