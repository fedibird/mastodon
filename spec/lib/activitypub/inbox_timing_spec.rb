# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ActivityPub::InboxTiming do
  describe '.parse_rate' do
    it 'accepts only explicit integers from 0 to 1000 per mille' do
      expect(%w(0 1 10 999 1000).map { |value| described_class.parse_rate(value) }).to eq([0, 1, 10, 999, 1000])
      ['', '-1', '1001', '1.5', ' true ', '01', '10%'].each do |value|
        expect(described_class.parse_rate(value)).to eq(0)
      end
    end
  end

  describe ActivityPub::InboxTiming::Sampler do
    it 'does not sample, access the clock, or draw randomness at zero' do
      clock = double('clock')
      random = double('random')
      expect(clock).not_to receive(:call)
      expect(random).not_to receive(:rand)
      sampler = described_class.new(0, clock: clock, random: random)
      expect(sampler.start).to be_nil
    end

    it 'applies the sampling probability before consulting the clock' do
      clock = double('clock')
      random = double('random')
      expect(random).to receive(:rand).with(1_000).and_return(10, 9)
      expect(clock).to receive(:call).once.and_return(10)
      sampler = described_class.new(10, clock: clock, random: random)
      expect(sampler.start).to be_nil
      expect(sampler.start).to be_a(ActivityPub::InboxTiming)
    end

    it 'bounds observation starts per process under concurrency and renews the window' do
      now = 0
      sampler = described_class.new(1_000, clock: -> { now })
      threads = Array.new(8) { Thread.new { Array.new(20) { sampler.start }.compact.size } }
      expect(threads.sum(&:value)).to eq(60)
      expect(sampler.start).to be_nil
      now += 59_999_999
      expect(sampler.start).to be_nil
      now += 1
      expect(sampler.start).to be_a(ActivityPub::InboxTiming)
    end

    it 'fails open when the sampling clock fails' do
      sampler = described_class.new(1_000, clock: -> { raise IOError })
      expect(sampler.start).to be_nil
    end
  end

  describe 'recording and logging' do
    let(:clock) do
      now = 0
      -> { now += 10 }
    end
    let(:recorder) { described_class.new(0, 10, clock: clock) }
    let(:logger) { instance_double(Logger) }

    it 'accumulates inclusive durations and counts without serializing results' do
      expect(recorder.measure(:signature) do
        2.times { recorder.measure(:signature_crypto) { 'private-signature' } }
        :original_result
      end).to eq(:original_result)
      recorder.note_enqueue('private-job-id')
      recorder.measure(:unlisted_field) { 'not exported' }
      expect(logger).to receive(:info) do |line|
        data = JSON.parse(line.delete_prefix(described_class::PREFIX))
        expect(data['stage_us']).to eq('signature' => 50, 'signature_crypto' => 20)
        expect(data['stage_calls']).to eq('signature' => 1, 'signature_crypto' => 2)
        expect(data.values).to include('job_id_returned', 202, 'completed')
        expect(line).not_to include('private-', 'unlisted_field', 'not exported')
      end
      recorder.emit(logger, completed: true, status: 202)
    end

    it 'records failed stages and propagates exactly the original exception' do
      error = RuntimeError.new('private remote error')
      expect { recorder.measure(:key_resolution) { raise error } }.to raise_error { |raised| expect(raised).to equal(error) }
      expect(logger).to receive(:info) do |line|
        data = JSON.parse(line.delete_prefix(described_class::PREFIX))
        expect(data).to include('outcome' => 'raised', 'status' => nil, 'stage_calls' => { 'key_resolution' => 1 })
        expect(line).not_to include(error.message)
      end
      recorder.emit(logger, completed: false, status: 200)
    end

    it 'preserves nil job results and skips logging when the clock fails' do
      broken = described_class.new(0, 10, clock: -> { raise IOError })
      expect(broken.measure(:enqueue) { nil }).to be_nil
      expect(logger).not_to receive(:info)
      broken.emit(logger, completed: true, status: 202)
    end

    it 'tolerates a logger failure after a nil job result' do
      recorder.note_enqueue(nil)
      expect(logger).to receive(:info).with(including('"enqueue":"no_job_id"')).and_raise(IOError)
      expect { recorder.emit(logger, completed: true, status: 202) }.not_to raise_error
    end
  end
end
