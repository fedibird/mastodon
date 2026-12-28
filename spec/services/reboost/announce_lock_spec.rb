# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Reboost::AnnounceLock do
  let(:client) { double('redis') }
  let(:options) { { redis: client, key: 'lock:reboost:announce:1:status:2', autorelease: 900 } }

  before do
    allow(described_class).to receive(:sleep)
  end

  it 'retries a busy pair and releases it even on a non-local exit' do
    expect(client).to receive(:set).with(options[:key], anything, nx: true, px: 900_000).twice.and_return(false, true)
    expect(client).to receive(:eval).once.and_return(1)

    result = described_class.acquire(**options) { |lock| lock.acquired? }

    expect(result).to be true
    expect(described_class).to have_received(:sleep).with(0.025).once
  end

  it 'releases the lock and never retries the critical section when it raises' do
    expect(client).to receive(:set).once.and_return(true)
    expect(client).to receive(:eval).once.and_return(1)
    expect { described_class.acquire(**options) { raise 'failed' } }.to raise_error('failed')
    expect(described_class).not_to have_received(:sleep)
  end

  it 'bounds the fast phase, deducts elapsed time and reports a failed lock only once' do
    attempts = []
    results = []
    allow(Process).to receive(:clock_gettime).and_call_original
    allow(Process).to receive(:clock_gettime).with(Process::CLOCK_MONOTONIC) { 1.0 + (attempts.size * 0.02) }
    allow(RedisLock).to receive(:acquire) do |**args, &block|
      attempts << args
      block.call(double(acquired?: false))
    end

    described_class.acquire(**options) { |lock| results << lock.acquired? }

    expect(results).to eq [false]
    expect(attempts.take(8)).to eq Array.new(8, options.merge(retry: false))
    expect(attempts.size).to eq 9
    expect(attempts.last).to match options.merge(retry_timeout: be_within(0.001).of(9.84))
  end

  it 'respects disabled retries' do
    expect(client).to receive(:set).once.and_return(false)
    expect(described_class.acquire(**options, retry: false) { |lock| lock.acquired? }).to be false
    expect(described_class).not_to have_received(:sleep)
  end
end
