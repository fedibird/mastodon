# frozen_string_literal: true

require 'rails_helper'

RSpec.describe OnlineActivity do
  subject(:collector) { described_class.new(client: client) }

  let(:client) { instance_double(RedisClient) }
  let(:commands) { [] }

  before do
    allow(ENV).to receive(:fetch).and_call_original
    allow(ENV).to receive(:fetch).with('ONLINE_ACTIVITY_SECRET').and_return('a' * 64)
    allow(client).to receive(:multi).and_yield(client)
    allow(client).to receive(:call) { |*args| commands << args }
    allow(Time).to receive(:now).and_return(Time.at(120).utc)
  end

  it 'buffers only per-metric digests and atomically sets absolute expiration' do
    2.times { collector.add('api', 123) }
    collector.add('reading', 123)
    collector.add('unknown', 123)
    expect(commands).to be_empty
    collector.flush

    expect(client).to have_received(:multi).twice
    expect(commands).to eq [
      ['PFADD', 'online:v1:api:2', OpenSSL::HMAC.hexdigest('SHA256', 'a' * 64, 'api:123')],
      ['EXPIREAT', 'online:v1:api:2', 4020],
      ['PFADD', 'online:v1:reading:2', OpenSSL::HMAC.hexdigest('SHA256', 'a' * 64, 'reading:123')],
      ['EXPIREAT', 'online:v1:reading:2', 4020],
    ]
  end

  it 'bounds the pending batch and drops it on failure' do
    stub_const('OnlineActivity::LIMIT', 2)
    3.times { |id| collector.add('api', id) }
    collector.flush
    expect(commands.first.size).to eq 4

    allow(client).to receive(:multi).and_raise(IOError)
    collector.add('api', 123)
    expect { collector.flush }.to_not raise_error
    expect(client).to_not receive(:multi)
    collector.flush
  end

  it 'counts unions of closed minutes after a ten second grace period' do
    allow(client).to receive(:call).and_return(7)
    result = collector.snapshot(6010)
    expect(result[:until_exclusive]).to eq 6000
    expect(result[:estimated_accounts].keys).to match_array(%w(api streaming reading interaction))
    expect(result[:estimated_accounts]['api']).to eq(1 => 7, 5 => 7, 15 => 7, 60 => 7)
    expect(client).to have_received(:call).with('PFCOUNT', *(95..99).map { |m| "online:v1:api:#{m}" })
    expect(collector.snapshot(6009)[:until_exclusive]).to eq 5940
  end

  it 'does not allocate a collector with a missing or invalid secret' do
    allow(ENV).to receive(:[]).and_call_original
    allow(ENV).to receive(:[]).with('ONLINE_ACTIVITY_SOCKET').and_return('/test.sock')
    allow(ENV).to receive(:[]).with('ONLINE_ACTIVITY_SECRET').and_return('invalid')
    expect(described_class).to_not receive(:new)
    described_class.record('api', 123)
  end
end
