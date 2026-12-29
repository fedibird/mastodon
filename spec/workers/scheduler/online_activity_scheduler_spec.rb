# frozen_string_literal: true

require 'rails_helper'

RSpec.describe Scheduler::OnlineActivityScheduler do
  subject(:perform) { described_class.new.perform('scheduled_at' => scheduled) }

  let(:scheduled) { 60_075.0 }
  let(:now) { scheduled.to_i + 120 }
  let(:client) { instance_double(RedisClient) }

  before do
    allow(Time).to receive(:now).and_return(Time.at(now).utc)
    allow(OnlineActivityMinute).to receive(:enabled?).and_return(true)
    allow(ENV).to receive(:[]).and_call_original
    allow(ENV).to receive(:[]).with('ONLINE_ACTIVITY_SOCKET').and_return('/test/activity.sock')
    allow(RedisClient).to receive(:config).with(path: '/test/activity.sock', timeout: 0.2, reconnect_attempts: 0).and_return(instance_double(RedisClient::Config, new_client: client))
    allow(client).to receive(:call)
    allow(client).to receive(:multi).and_yield(client).and_return(["uptime_in_seconds:900\r\n", 8, 3, 0, 1])
    allow(client).to receive(:close)
  end

  it 'stores only the four counts and the original completed minute, even when delayed and repeated' do
    2.times { described_class.new.perform('scheduled_at' => scheduled) }

    expect(OnlineActivityMinute.count).to eq(1)
    expect(OnlineActivityMinute.first.attributes).to eq('minute' => 1000, 'streaming' => 8, 'api' => 3, 'reading' => 0, 'interaction' => 1)
    expect(client).to have_received(:call).with('PFCOUNT', 'online:v1:streaming:1000').twice
    expect(client).to have_received(:close).twice
  end

  it 'does not manufacture zeros on a failed read' do
    allow(client).to receive(:multi).and_raise(RedisClient::ConnectionError)
    expect { perform }.to raise_error(RedisClient::ConnectionError)
    expect(client).to have_received(:close)
    expect(OnlineActivityMinute.count).to eq(0)
  end

  # The minute is 195s old at job start. A stall can mask a restart or exhaust the read window.
  [[160, 0], [250, 90], [5000, 3500]].each do |uptime, delay|
    it "leaves a gap with uptime #{uptime}s after a #{delay}s wait" do
      allow(client).to receive(:multi) do
        allow(Time).to receive(:now).and_return(Time.at(now + delay).utc)
        ["uptime_in_seconds:#{uptime}\r\n", 0, 0, 0, 0]
      end
      expect { perform }.not_to change(OnlineActivityMinute, :count)
    end
  end

  context 'when the source keys may already have expired' do
    let(:now) { scheduled.to_i + 4000 }

    it 'does not read or insert' do
      expect { perform }.not_to change(OnlineActivityMinute, :count)
      expect(client).not_to have_received(:multi)
    end
  end

  context 'at the hourly cleanup with collection disabled' do
    let(:scheduled) { 6_048_015.0 }

    it 'retains the lower boundary and does not collect anything' do
      allow(OnlineActivityMinute).to receive(:enabled?).and_return(false)
      cutoff = now / 60 - OnlineActivityMinute::RETENTION
      [cutoff - 1, cutoff].each { |minute| OnlineActivityMinute.create!(minute: minute, streaming: 0, api: 0, reading: 0, interaction: 0) }
      perform
      expect(OnlineActivityMinute.pluck(:minute)).to eq([cutoff])
      expect(client).not_to have_received(:multi)
    end
  end
end
