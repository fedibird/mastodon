# frozen_string_literal: true

require 'rails_helper'
require Rails.root.join('lib/compact_rest_benchmark')

RSpec.describe CompactRestBenchmark do
  def sample(phase, ok, wall_ms, kind = nil, http_status = nil)
    {
      'case' => 'home_one',
      'layer' => 'http_timeline',
      'mode' => 'nested',
      'phase' => phase,
      'pair' => "#{phase}-0",
      'order' => 'ab',
      'ok' => ok,
      'cohort' => ok ? 'equivalent' : 'unpaired',
      'failure' => kind && { 'kind' => kind, 'http_status' => http_status },
      'primary_count' => 1,
      'metrics' => ok ? { 'wall_ms' => wall_ms, 'sql_count' => 3 } : { 'wall_ms' => wall_ms },
    }
  end

  describe CompactRestBenchmark::Statistics do
    it 'uses nearest-rank percentiles and sample variance' do
      summary = CompactRestBenchmark::Statistics.summarize([1, 2, 3, 4, 10])

      expect(summary['n']).to eq(5)
      expect(summary['median']).to eq(3)
      expect(summary['p95']).to eq(10)
      expect(summary['mean']).to eq(4)
      expect(summary['variance']).to eq(12.5)
      expect(summary['range']).to eq(9)
      expect(summary['p95_note']).to eq('reference_only')
    end

    it 'leaves an empty sample empty' do
      expect(CompactRestBenchmark::Statistics.summarize([nil])).to eq('n' => 0)
      expect(CompactRestBenchmark::Statistics.paired([1], [nil])['error']).to eq('unpaired')
    end
  end

  describe CompactRestBenchmark::Envelope do
    it 'rejects a compact object for an empty nested page and duplicate ids' do
      expect(CompactRestBenchmark::Envelope.problem([], :nested)).to be_nil
      expect(CompactRestBenchmark::Envelope.problem({ 'statuses' => [] }, :compact)).to eq('missing_referenced_statuses')
      expect(CompactRestBenchmark::Envelope.problem([{ 'id' => '1' }, { 'id' => '1' }], :nested)).to eq('duplicate_id')
      expect(CompactRestBenchmark::Envelope.problem([{ 'id' => 1 }], :nested)).to eq('bad_id')
    end
  end

  describe CompactRestBenchmark::Equivalence do
    let(:account) { { 'id' => 'a1', 'username' => 'a', 'acct' => 'a', 'display_name' => 'A' } }
    let(:nested_status) do
      {
        'id' => 's1', 'content' => '<p>c</p>', 'spoiler_text' => '', 'visibility' => 'public',
        'sensitive' => false, 'language' => 'en', 'favourited' => false, 'reblogged' => false,
        'muted' => false, 'bookmarked' => false, 'pinned' => false, 'replies_count' => 0,
        'reblogs_count' => 0, 'favourites_count' => 0, 'account' => account, 'reblog' => nil,
        'quote' => nil, 'media_attachments' => [], 'filtered' => [],
      }
    end

    it 'accepts the known envelope difference' do
      compact = {
        'statuses' => [nested_status.merge('account' => 'a1')],
        'referenced_statuses' => [],
        'accounts' => [account],
        'relationships' => [{ 'id' => 'a1', 'following' => false }],
      }

      report = CompactRestBenchmark::Equivalence.compare([nested_status], compact)

      expect(report['equivalent']).to eq(true)
      expect(report['expected_shape_differences']).to include('relationships_embedded_on_compact_only')
      expect(JSON.generate(report)).not_to include('<p>')
    end

    it 'reports a content mismatch without the text' do
      compact = {
        'statuses' => [nested_status.merge('account' => 'a1', 'content' => '<p>other</p>')],
        'referenced_statuses' => [],
        'accounts' => [account],
        'relationships' => [],
      }

      report = CompactRestBenchmark::Equivalence.compare([nested_status], compact)

      expect(report['equivalent']).to eq(false)
      expect(report['content_field_mismatches']).to eq(['content'])
      expect(JSON.generate(report)).not_to include('other')
    end

    it 'does not treat two missing quote ids as the same reference' do
      left = nested_status.merge('quote' => { 'id' => 'q1' })
      right = nested_status.merge('account' => 'a1', 'quote' => { 'id' => 'q2' })
      compact = {
        'statuses' => [right],
        'referenced_statuses' => [],
        'accounts' => [account],
        'relationships' => [],
      }

      report = CompactRestBenchmark::Equivalence.compare([left], compact)

      expect(report['equivalent']).to eq(false)
      expect(report['content_field_mismatches']).to include('quote_id')
    end
  end

  describe CompactRestBenchmark::LogSummary do
    let(:rails_log) do
      <<~LOG
        I, [2026-12-05T01:02:03.000000 #1]  INFO -- : [req-home-0001] method=GET path=/api/v1/timelines/home?limit=20&compact=true&max_id=999999 format=json controller=Api::V1::Timelines::HomeController action=show status=200 allocations=1200 duration=12.5 view=9.0 db=2.1
        I, [2026-12-05T01:02:03.000000 #1]  INFO -- : [req-list-0002] method=GET path=/api/v1/timelines/list/42 format=json controller=Api::V1::Timelines::ListController action=show status=200 duration=8.0 view=6.0 db=1.5
        I, [2026-12-05T01:02:03.000000 #1]  INFO -- : [req-other-0003] method=GET path=/api/v1/accounts/7 format=json controller=Api::V1::AccountsController action=show status=200 duration=3.0 view=2.0 db=1.0
        10.1.2.3 - secret
      LOG
    end
    let(:sidecar) { "request_id=req-home-0001 allocations=1200 bytes=3400\nrequest_id=missing-0009 allocations=5 bytes=6\n" }

    it 'groups timelines, redacts identifiers, and does not invent missing fields' do
      summary = CompactRestBenchmark::LogSummary.parse(rails_log, sidecar)
      text = JSON.generate(summary)
      home = summary['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/home' }
      list = summary['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/list/:id' }

      expect(home['compact']).to eq(true)
      expect(home['cursor']).to eq('max_id')
      expect(home['limit']).to eq(20)
      expect(home['hour']).to eq('2026-12-05T01')
      expect(home['allocations']['median']).to eq(1200)
      expect(home['bytes']['median']).to eq(3400)
      expect(list['compact']).to eq('unknown')
      expect(list['cursor']).to eq('unknown')
      expect(list['allocations']['n']).to eq(0)
      expect(summary.dig('join', 'unmatched_sidecar')).to eq(1)
      expect(summary['api_timing_log_writer_in_repo']).to eq(false)
      expect(summary['unavailable_unless_present']).to include('fetched_row_count')
      expect(text).not_to include('999999')
      expect(text).not_to include('10.1.2.3')
      expect(text).not_to include('/api/v1/timelines/list/42')
      expect(text).not_to include('/api/v1/accounts/7')
    end
  end

  describe CompactRestBenchmark::Aggregate do
    it 'excludes failures and warmup from the success median' do
      samples = [
        sample('warm', true, 10),
        sample('warm', false, 999, 'rate_limited', 429),
        sample('warmup', true, 1),
      ]
      report = CompactRestBenchmark::Aggregate.report(samples, 'home_one' => { 'fixture_count' => 1, 'endpoint' => 'home', 'limit' => 20 })
      nested = report.dig('cases', 0, 'warm', 'http_timeline', 'nested', 'wall_ms')

      expect(nested['n']).to eq(1)
      expect(nested['median']).to eq(10)
      expect(report['warmup_samples_excluded']).to eq(1)
      expect(report['failures'].map { |row| row.dig('failure', 'kind') }).to eq(['rate_limited'])
    end
  end

  describe CompactRestBenchmark::Instrumentation do
    it 'counts a single redis command and a pipeline, then restores the hook' do
      redis = Redis.new(url: ENV['REDIS_URL'])
      key = "compact-rest-benchmark-probe-#{SecureRandom.hex(4)}"
      probe = CompactRestBenchmark::Instrumentation.new
      _value, metrics = probe.measure do
        redis.set(key, '1')
        redis.pipelined do |client|
          client.get(key)
          client.del(key)
        end
      end

      expect(metrics[:redis_command_count]).to eq(3)
      expect { probe.measure { raise 'boom' } }.to raise_error(RuntimeError, 'boom')
      _again, after = probe.measure { redis.ping }
      expect(after[:redis_command_count]).to eq(1)
    ensure
      redis&.del(key)
    end
  end

  describe CompactRestBenchmark::Runner do
    it 'measures the same synthetic home page for nested and compact, then rolls back' do
      before_users = User.count
      result = CompactRestBenchmark::Runner.new(pairs: 1, warmup: 0, cases: %w(home_empty home_one home_quote_pair)).call
      text = JSON.generate(result)
      home = result['cases'].find { |row| row['name'] == 'home_one' }
      quote = result['cases'].find { |row| row['name'] == 'home_quote_pair' }
      empty = result['cases'].find { |row| row['name'] == 'home_empty' }

      expect(User.count).to eq(before_users)
      expect(result['baseline_sha']).to match(/\A[0-9a-f]{40}\z/)
      expect(result['rails_env']).to eq('test')
      expect(home['fixture_count']).to eq(1)
      expect(home.dig('equivalence', 'http_timeline', 'equivalent_pairs')).to be > 0
      expect(home.dig('equivalence', 'http_timeline', 'inequivalent_pairs')).to eq(0)
      expect(home.dig('equivalence', 'serializer', 'inequivalent_pairs')).to eq(0)
      expect(home['cold']).to eq('unmeasured')
      expect(home.dig('warm', 'serializer', 'nested', 'samples')).to eq(1)
      expect(home.dig('warm', 'serializer', 'compact', 'samples')).to eq(1)
      expect(home.dig('warm', 'http_timeline', 'nested', 'wall_ms', 'n')).to eq(1)
      expect(home.dig('warm', 'http_timeline', 'compact', 'raw_bytes', 'median')).to be > 0
      expect(home.dig('warm', 'http_timeline', 'nested', 'gzip_bytes', 'median')).to be < home.dig('warm', 'http_timeline', 'nested', 'raw_bytes', 'median')
      expect(home.dig('warm', 'http_timeline', 'nested', 'sql_count', 'median')).to be > 0
      expect(home.dig('warm', 'serializer', 'nested', 'status_serializer_count', 'median')).to eq(1)
      expect(home.dig('warm', 'serializer', 'compact', 'relationship_serializer_count', 'median')).to eq(1)
      expect(home['relationships']['ids_match']).to eq(true)
      expect(home.dig('warm', 'http_timeline', 'nested', 'redis_command_count', 'n')).to eq(1)
      expect(home.dig('pagination', 'unequal')).to eq(0)
      expect(quote['fixture_count']).to eq(2)
      expect(quote.dig('equivalence', 'http_timeline', 'inequivalent_pairs')).to eq(0)
      expect(quote.dig('warm', 'serializer', 'nested', 'nested_quote_serializer_count', 'median')).to eq(1)
      expect(quote.dig('warm', 'serializer', 'compact', 'nested_quote_serializer_count', 'median')).to eq(0)
      expect(empty['fixture_count']).to eq(0)
      expect(empty.dig('equivalence', 'http_timeline', 'inequivalent_pairs')).to eq(0)
      expect(empty['relationship_get']).to eq('measured_zero')
      expect(result['unmeasured']).to include('http_client_ttfb_ms', 'gc_time_ms')
      expect(result['failures']).to eq([])
      expect(text).not_to include('bench one')
      expect(text).not_to include('bench target')
      expect(text).not_to include('Bearer')
    end
  end
end
