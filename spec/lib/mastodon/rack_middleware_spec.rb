# frozen_string_literal: true

require 'rails_helper'
require 'mastodon/rack_middleware'

RSpec.describe Mastodon::RackMiddleware do
  let(:client) { double('Redis client', close: nil) }
  let(:pool) { ConnectionPool.new(size: 1, timeout: 0.3) { client } }
  let(:consumer) { Class.new { include Redisable }.new }

  before do
    # Rails suite hooks use the real Redis client on the main thread.
    allow(RedisConfiguration).to receive(:pool).and_wrap_original do |original|
      Thread.current[:rack_test_pool] || original.call
    end
  end

  def run_request(&block)
    Thread.new(pool) do |request_pool|
      Thread.current.report_on_exception = false
      Thread.current[:rack_test_pool] = request_pool
      described_class.new(block).call({})
      Thread.current[:redis]
    end.value
  end

  it 'returns the checked-out slot before another request runs on a replacement thread' do
    3.times do
      result = run_request do
        consumer.redis
        consumer.redis
        [200, {}, []]
      end

      expect(result).to be_nil
      expect(pool.available).to eq(1)
    end
    expect(client).to have_received(:close).exactly(3).times
  end

  it 'returns the slot even when the request fails' do
    failing_request = lambda do |_env|
      consumer.redis
      raise 'request failed'
    end
    expect { run_request(&failing_request) }.to raise_error('request failed')
    expect(pool.available).to eq(1)
  end

  it 'does not retain the checkout when closing the socket fails' do
    allow(client).to receive(:close).and_raise(IOError)

    expect { run_request { consumer.redis } }.to raise_error(IOError)
    expect(pool.available).to eq(1)
  end

  it 'does not check in a connection for requests without a Redisable checkout' do
    expect(pool).not_to receive(:checkin)
    run_request { [200, {}, []] }
  end
end
