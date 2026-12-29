# frozen_string_literal: true

require 'rails_helper'

RSpec.describe ProfileCacheMetrics do
  it 'counts misses and hits separately from bypasses and only logs aggregate data' do
    links = TimelineLinkLookups::ProfileLinks.new
    fragments = Formatter::ProfileFragments.new
    bodies = Formatter::ProfileBodies.new
    url = 'https://private.example/'
    allow(Rails.logger).to receive(:info)

    result = described_class.measure(-> { 40 }) do
      fragments.fetch('') { |html| html }
      2.times do
        links.fetch(url) { Addressable::URI.parse(url) }
        source = fragments.fetch(url) { |html| html }
        bodies[source] || bodies.remember(source, source, [])
      end
      :done
    end

    expect(result).to eq(:done)
    expect(Rails.logger).to have_received(:info).with(/\Aprofile_cache rows=40 links=1\/2 fragments=1\/2 bodies=1\/2 gc_ms=[\d.]+ minor=\d+ major=\d+ alloc=\d+\z/)
    expect(described_class.counts).to be_nil
  end

  it 'restores the previous counters on failure' do
    described_class.measure(-> { 1 }) do
      outer = described_class.counts
      expect { described_class.measure(-> { 0 }) { raise 'failed' } }.to raise_error('failed')
      expect(described_class.counts).to equal(outer)
    end
    expect(described_class.counts).to be_nil
  end
end
