# frozen_string_literal: true

require 'rails_helper'
require 'timeout'

RSpec.describe KeywordSubscribe::PatternCache do
  let(:cache) { described_class.new(max_entries: 2) }
  let(:options) { { ignorecase: true, match_hashtags: false, match_urls: false } }

  def pattern(words)
    cache.fetch(words, **options) { |source| Regexp.new(Regexp.escape(source)) }
  end

  it 'retains a snapshot and evicts in insertion order' do
    words = +'first'
    first = pattern(words)
    words.replace('second')
    second = pattern(words)

    expect(pattern('first')).to equal(first)
    expect(second).to match('second')
    pattern('third')
    expect(pattern('second')).to equal(second)
    expect(pattern('first')).not_to equal(first)
  end

  it 'does not cache a failed build' do
    expect { cache.fetch('a', **options) { raise RegexpError } }.to raise_error(RegexpError)
    expect(pattern('a')).to match('a')
  end

  it 'bypasses very large inputs without displacing other entries' do
    first = pattern('first')
    ['x' * (described_class::MAX_INPUT_BYTES + 1), 'x,' * described_class::MAX_TERMS].each do |words|
      expect(pattern(words)).not_to equal(pattern(words))
    end
    expect(pattern('first')).to equal(first)
  end

  it 'evicts both smaller entries when one insertion needs the whole budget' do
    small = described_class.new(max_bytes: 2)
    allow(small).to receive(:estimated_bytes).and_return(1, 1, 2, 1, 1)
    fetch = ->(word) { small.fetch(word, **options) { Regexp.new(word) } }
    first = fetch.call('first')
    second = fetch.call('second')
    third = fetch.call('third')

    expect(fetch.call('third')).to equal(third)
    expect(fetch.call('second')).not_to equal(second)
    expect(fetch.call('first')).not_to equal(first)
  end

  it 'bypasses an oversized pattern without evicting a resident pattern' do
    small = described_class.new(max_bytes: 2)
    allow(small).to receive(:estimated_bytes).and_return(2, 3, 3)
    fetch = ->(word) { small.fetch(word, **options) { Regexp.new(word) } }
    resident = fetch.call('first')

    expect(fetch.call('oversize')).not_to equal(fetch.call('oversize'))
    expect(fetch.call('first')).to equal(resident)
  end

  it 'publishes one immutable result even for concurrent misses' do
    ready = Queue.new
    release = Queue.new
    threads = Array.new(2) do
      Thread.new do
        cache.fetch('race', **options) do
          ready << true
          release.pop
          Regexp.new('race')
        end
      end
    end

    Timeout.timeout(5) { 2.times { ready.pop } }
    2.times { release << true }
    results = threads.map(&:value)
    expect(results.first).to be_frozen
    expect(results.last).to equal(results.first)
    pattern('second')
    expect(pattern('race')).to equal(results.first)
  ensure
    release.close
    threads.each(&:join)
  end

  it 'reuses equivalent generated patterns across records and never caches raw regexps' do
    one = KeywordSubscribe.new(keyword: 'alpha')
    two = KeywordSubscribe.new(keyword: 'other', exclude_keyword: 'alpha')
    raw = KeywordSubscribe.new(regexp: true, keyword: 'alpha')

    expect(one.keyword_regexp).to equal(two.exclude_keyword_regexp)
    expect(raw.keyword_regexp).not_to equal(one.keyword_regexp)
    expect(raw.keyword_regexp).not_to equal(raw.keyword_regexp)
  end

  it 'matches a fresh builder after edits to every input' do
    subscription = KeywordSubscribe.new(keyword: 'A.b,猫', exclude_keyword: 'x')
    [true, false].repeated_permutation(3) do |ignorecase, hashtags, urls|
      flags = { ignorecase: ignorecase, match_hashtags: hashtags, match_urls: urls }
      subscription.assign_attributes(flags)
      builder = KeywordSubscribe::PatternBuilder.new(**flags)

      expect(subscription.keyword_regexp).to eq(builder.call(['A.b', '猫']))
      expect(subscription.exclude_keyword_regexp).to eq(builder.call(['x']))
      expect(subscription.keyword_regexp.timeout).to eq(KeywordSubscribe::PatternBuilder::MATCH_TIMEOUT)
    end

    subscription.keyword = 'other'
    subscription.exclude_keyword = 'blocked'
    expect(subscription.match?('other')).to be(true)
    expect(subscription.match?('other blocked')).to be(false)
    expect(subscription.match?('猫')).to be(false)
  end
end
