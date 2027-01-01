# frozen_string_literal: true

require 'rails_helper'
require_relative '../../script/summarize_inbox_timing'

RSpec.describe InboxTimingSummary::Summary do
  let(:entry) do
    { version: 1, sample_permille: 10, outcome: 'completed', status: 202,
      total_us: 900, stage_us: { signature: 250 }, stage_calls: { signature: 1 }, enqueue: 'job_id_returned' }
  end

  def line(data)
    "[request-tag] #{ActivityPub::InboxTiming::PREFIX}#{JSON.generate(data)}"
  end

  it 'aggregates stage counts and bounded histogram estimates without retaining log tags' do
    summary = described_class.new
    summary.add_line(line(entry))
    summary.add_line(line(entry.merge(total_us: 3_000, stage_us: { signature: 600 }, stage_calls: { signature: 2 })))
    summary.add_line(line(entry.merge(outcome: 'raised', status: nil, stage_us: {}, stage_calls: {}, enqueue: nil)))
    data = summary.result
    expect(data[:total]).to include(count: 3, p50_upper_us: 1_000, p95_upper_us: 5_000, max_us: 3_000)
    expect(data[:stages]['signature']).to include(count: 2, mean_us: 425, p95_upper_us: 1_000)
    expect(data[:stage_calls]).to eq('signature' => 3)
    expect(data[:outcomes]).to eq('202' => 2, 'raised' => 1)
    expect(data[:enqueue]).to eq('job_id_returned' => 2, 'not_returned' => 1)
    expect(JSON.generate(data)).not_to include('request-tag')
  end

  it 'ignores other logs and rejects unknown fields, types, stages and malformed JSON' do
    summary = described_class.new
    summary.add_line('unrelated log')
    summary.add_line("#{ActivityPub::InboxTiming::PREFIX}{")
    summary.add_line(line(entry.merge(secret: 'private')))
    summary.add_line(line(entry.merge(stage_us: { private: 0 }, stage_calls: { private: 1 })))
    summary.add_line(line(entry.merge(total_us: -1)))
    summary.add_line(line(entry.merge(status: '202')))
    summary.add_line(line(entry.merge(total_us: 10**309)))
    summary.add_line(line(entry.merge(stage_calls: { signature: 10**50 })))
    expect(summary.result[:total][:count]).to eq(0)
    expect(summary.result[:malformed]).to eq(7)
    expect(JSON.generate(summary.result)).not_to include('private')
  end
end
