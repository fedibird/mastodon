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

  describe CompactRestBenchmark::Pagination do
    it 'compares every rel and requires the compact flag only on the compact links' do
      nested = '<https://example.test/api/v1/timelines/home?limit=20&max_id=9>; rel="next", <https://example.test/api/v1/timelines/home?limit=20&min_id=10>; rel="prev"'
      compact = '<https://example.test/api/v1/timelines/home?limit=20&max_id=9&compact=true>; rel="next", <https://example.test/api/v1/timelines/home?limit=20&min_id=10&compact=true>; rel="prev"'
      dropped = '<https://example.test/api/v1/timelines/home?limit=20&max_id=9>; rel="next", <https://example.test/api/v1/timelines/home?limit=20&min_id=10>; rel="prev"'
      report = CompactRestBenchmark::Pagination.compare(nested, compact, 20)
      text = JSON.generate(report)

      expect(report['equal']).to eq(true)
      expect(report['expected_compact_query_flag']).to eq(true)
      expect(CompactRestBenchmark::Pagination.compare(nested, dropped, 20)['equal']).to eq(false)
      other_path = '<https://example.test/api/v1/timelines/list/9?limit=20&max_id=9&compact=true>; rel="next", <https://example.test/api/v1/timelines/home?limit=20&min_id=10&compact=true>; rel="prev"'
      expect(CompactRestBenchmark::Pagination.compare(nested, other_path, 20)['differences']).to include('next_path')
      expect(CompactRestBenchmark::Pagination.compare('', 'not a link', 20)).to include('equal' => false, 'differences' => ['link_parse'])
      expect(text).not_to include('max_id=9')
      expect(text).not_to include('min_id=10')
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
        'relationships' => [CompactRestBenchmark::Equivalence.blank_relationship('a1')],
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
        'relationships' => [CompactRestBenchmark::Equivalence.blank_relationship('a1')],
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
        'relationships' => [CompactRestBenchmark::Equivalence.blank_relationship('a1')],
      }

      report = CompactRestBenchmark::Equivalence.compare([left], compact)

      expect(report['equivalent']).to eq(false)
      expect(report['content_field_mismatches']).to include('quote')
    end

    it 'treats repeated nested embeds as the same referenced set' do
      originals = (1..5).map { |index| row_for("o#{index}", "author#{index}") }
      boosts = (1..40).map do |index|
        row_for("b#{index}", "booster#{index}", 'reblog' => originals[(index - 1) % 5])
      end

      report = CompactRestBenchmark::Equivalence.compare(boosts, compact_from(boosts, originals))

      expect(report['equivalent']).to eq(true)
      expect(report['nested_embed_count']).to eq(40)
      expect(report['compact_duplicate_referenced_rows']).to eq(0)
      expect(report['referenced_ids_match']).to eq(true)
    end

    it 'rejects a wrong target, a missing reference, a duplicate compact row, and a conflicting embed' do
      original = row_for('o1', 'author1')
      other = row_for('o2', 'author2')
      boost = row_for('b1', 'booster', 'reblog' => original)
      wrong = compact_from([boost], [other])
      wrong['statuses'][0]['reblog'] = 'o2'
      missing = compact_from([boost], [])
      duplicate = compact_from([boost], [original, original.deep_dup])
      conflicted = row_for('b2', 'booster2', 'reblog' => original.deep_dup.merge('content' => '<p>changed</p>'))

      expect(CompactRestBenchmark::Equivalence.compare([boost], wrong)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([boost], missing)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([boost], duplicate)['compact_duplicate_referenced_rows']).to eq(1)
      expect(CompactRestBenchmark::Equivalence.compare([boost], duplicate)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([boost, conflicted], compact_from([boost, conflicted], [original]))['content_field_mismatches']).to include('projection_conflict')
    end

    it 'compares a primary fully when that id is also a nested quote' do
      quoted = row_for('s1', 'author1', 'quote' => nil)
      nested_quote = quoted.merge('quote' => nil, 'quote_muted' => true)
      quoter = row_for('q1', 'quoter', 'quote' => nested_quote, 'quote_id' => 's1')
      compact = compact_from([quoter, quoted], [])
      changed = compact.deep_dup
      changed['statuses'].find { |row| row['id'] == 's1' }['content'] = '<p>changed</p>'
      wrong_target = compact.deep_dup
      wrong_target['statuses'].find { |row| row['id'] == 'q1' }['quote'] = 'other'

      expect(CompactRestBenchmark::Equivalence.compare([quoter, quoted], compact)['equivalent']).to eq(true)
      expect(CompactRestBenchmark::Equivalence.compare([quoter, quoted], changed)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([quoter, quoted], wrong_target)['equivalent']).to eq(false)
    end

    it 'separates extra relationship ids from shared field mismatches' do
      extra = CompactRestBenchmark::Equivalence.compare_relationships(
        [CompactRestBenchmark::Equivalence.blank_relationship('a'), CompactRestBenchmark::Equivalence.blank_relationship('b')],
        [CompactRestBenchmark::Equivalence.blank_relationship('a')]
      )
      shared = CompactRestBenchmark::Equivalence.compare_relationships(
        [CompactRestBenchmark::Equivalence.blank_relationship('a').merge('following' => true)],
        [CompactRestBenchmark::Equivalence.blank_relationship('a')]
      )

      expect(extra['ids_match']).to eq(false)
      expect(extra['known_extra_relationship_ids']).to eq(1)
      expect(extra['shared_values_match']).to eq(true)
      expect(extra['acceptable']).to eq(true)
      expect(shared['shared_values_match']).to eq(false)
      expect(shared['acceptable']).to eq(false)
      expect(shared['shared_field_mismatches']).to eq(['following'])
    end

    it 'does not treat two absent relationship booleans as equal' do
      right = CompactRestBenchmark::Equivalence.blank_relationship('a').except('blocking')
      report = CompactRestBenchmark::Equivalence.compare_relationships(
        [CompactRestBenchmark::Equivalence.blank_relationship('a')],
        [right]
      )

      expect(report['acceptable']).to eq(false)
      expect(report['shared_field_mismatches']).to include('blocking')
    end

    it 'rejects account_subscribing when both sides use a boolean' do
      left = CompactRestBenchmark::Equivalence.blank_relationship('a').merge('account_subscribing' => false)
      right = CompactRestBenchmark::Equivalence.blank_relationship('a').merge('account_subscribing' => false)
      report = CompactRestBenchmark::Equivalence.compare_relationships([left], [right])

      expect(report['acceptable']).to eq(false)
      expect(report['shared_field_mismatches']).to include('account_subscribing')
    end

    it 'compares quote_id on its own and accepts a real compact second hop' do
      target = row_for('c1', 'authorc')
      quoted = row_for('b1', 'authorb', 'quote' => target, 'quote_id' => 'c1')
      projected = quoted.merge('quote' => nil)
      quoter = row_for('a1', 'authora', 'quote' => projected, 'quote_id' => 'b1')
      compact = compact_from([quoter], [quoted])
      compact['accounts'].reject! { |row| row['id'] == 'authorc' }
      compact['relationships'].reject! { |row| row['id'] == 'authorc' }
      dropped = compact.deep_dup
      dropped['statuses'][0].delete('quote_id')
      typed = compact.deep_dup
      typed['statuses'][0]['quote_id'] = false
      other = compact.deep_dup
      other['statuses'][0]['quote_id'] = 'z9'
      quote_only = compact.deep_dup
      quote_only['statuses'][0]['quote'] = nil
      bad_inner = compact.deep_dup
      bad_inner['referenced_statuses'][0]['quote_id'] = 'z9'
      also = row_for('d1', 'authord', 'quote' => target, 'quote_id' => 'c1')
      missing_required = compact_from([quoter, also], [quoted])
      present = compact_from([quoter, also], [quoted, target])
      dropped_key = compact.deep_dup
      dropped_key['statuses'][0].delete('quote')
      both_nested = [quoter.deep_dup]
      both_nested[0].delete('quote_id')
      both_compact = compact.deep_dup
      both_compact['statuses'][0].delete('quote_id')

      expect(compact['referenced_statuses'][0]['quote']).to eq('c1')
      expect(CompactRestBenchmark::Equivalence.compare([quoter], compact)['equivalent']).to eq(true)
      expect(CompactRestBenchmark::Equivalence.compare([quoter], dropped_key)['content_field_mismatches']).to include('quote')
      expect(CompactRestBenchmark::Equivalence.compare(both_nested, both_compact)['content_field_mismatches']).to include('quote_id')
      expect(CompactRestBenchmark::Equivalence.compare([quoter], dropped)['content_field_mismatches']).to include('quote_id')
      expect(CompactRestBenchmark::Equivalence.compare([quoter], typed)['content_field_mismatches']).to include('quote_id')
      expect(CompactRestBenchmark::Equivalence.compare([quoter], other)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([quoter], quote_only)['content_field_mismatches']).to include('quote')
      expect(CompactRestBenchmark::Equivalence.compare([quoter], bad_inner)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([quoter, also], missing_required)['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([quoter, also], present)['equivalent']).to eq(true)
      boost = row_for('r1', 'booster', 'reblog' => quoted)
      expect(CompactRestBenchmark::Equivalence.compare([boost], compact_from([boost], [quoted]))['equivalent']).to eq(false)
      expect(CompactRestBenchmark::Equivalence.compare([boost], compact_from([boost], [quoted, target]))['equivalent']).to eq(true)
    end

    it 'rejects a nil quote when the other full row omits the key' do
      left = nested_status
      compact = compact_from([left], [])
      missing_compact = compact.deep_dup
      missing_compact['statuses'][0].delete('quote')
      missing_nested = left.deep_dup
      missing_nested.delete('quote')
      both = compact.deep_dup
      both['statuses'][0].delete('quote')

      expect(CompactRestBenchmark::Equivalence.compare([left], compact)['equivalent']).to eq(true)
      expect(CompactRestBenchmark::Equivalence.compare([left], missing_compact)['content_field_mismatches']).to include('quote')
      expect(CompactRestBenchmark::Equivalence.compare([missing_nested], compact)['content_field_mismatches']).to include('quote')
      expect(CompactRestBenchmark::Equivalence.compare([missing_nested], both)['equivalent']).to eq(true)
    end

    it 'rejects an empty compact relationship list when the endpoint has the accounts' do
      missing = CompactRestBenchmark::Equivalence.compare_relationships([], [CompactRestBenchmark::Equivalence.blank_relationship('a')])
      swapped = row_for('s1', 'quoter', 'quote' => row_for('q1', 'quoted'))
      compact = compact_from([swapped], [swapped['quote']])
      compact['referenced_statuses'][0]['account'] = 'quoter'

      expect(missing['acceptable']).to eq(false)
      expect(missing['endpoint_only_count']).to eq(1)
      expect(CompactRestBenchmark::Equivalence.compare([swapped], compact)['content_field_mismatches']).to include('account_binding')
    end

    it 'rejects a compact row whose account is not a string id' do
      compact = compact_from([nested_status], [])
      compact['statuses'][0]['account'] = { 'id' => 'a' }

      expect(CompactRestBenchmark::Equivalence.compare([nested_status], compact)['content_field_mismatches']).to include('account_id')
    end

    def row_for(id, username, extra = {})
      person = { 'id' => username, 'username' => username, 'acct' => username, 'display_name' => username }
      nested_status.merge('id' => id, 'account' => person, 'reblog' => nil, 'quote' => nil).merge(extra)
    end

    def compact_from(rows, referenced = [])
      accounts = {}
      (rows + referenced).each do |row|
        [row, row['reblog'], row['quote']].each do |node|
          next unless node.is_a?(Hash) && node['account'].is_a?(Hash)

          accounts[node['account']['id']] = node['account']
        end
      end
      {
        'statuses' => rows.map { |row| compact_node(row) },
        'referenced_statuses' => referenced.map { |row| compact_node(row) },
        'accounts' => accounts.values,
        'relationships' => accounts.values.map { |person| CompactRestBenchmark::Equivalence.blank_relationship(person['id']) },
      }
    end

    def compact_node(row)
      row.merge(
        'account' => row['account'].is_a?(Hash) ? row['account']['id'] : row['account'],
        'reblog' => row['reblog'].is_a?(Hash) ? row['reblog']['id'] : row['reblog'],
        'quote' => row['quote'].is_a?(Hash) ? row['quote']['id'] : row['quote']
      )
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

    it 'does not join a conflicting, duplicate, or invalid sidecar value' do
      sidecar = <<~LOG
        request_id=req-home-0001 status=500 bytes=9999 cursor=leak-token hour=yesterday
        request_id=req-list-0002 status=200 bytes=10 cursor=since_id+max_id hour=2026-12-05T02
        request_id=req-list-0002 status=200 bytes=11 cursor=since_id
      LOG
      summary = CompactRestBenchmark::LogSummary.parse(rails_log, sidecar)
      text = JSON.generate(summary)
      home = summary['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/home' }

      expect(summary.dig('join', 'contradiction')).to eq(0)
      expect(summary.dig('join', 'invalid_sidecar')).to eq(1)
      expect(summary.dig('join', 'duplicate_request_id')).to eq(1)
      expect(summary.dig('join', 'matched')).to eq(0)
      expect(home['bytes']['n']).to eq(0)
      expect(text).not_to include('leak-token')
      expect(text).not_to include('yesterday')
      expect(text).not_to include('9999')

      absent = CompactRestBenchmark::LogSummary.parse(rails_log, "request_id=req-list-0002 cursor=absent limit=absent status=200 bytes=4\n")
      list = absent['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/list/:id' }

      expect(absent.dig('join', 'invalid_sidecar')).to eq(0)
      expect(absent.dig('join', 'matched')).to eq(1)
      expect(list['cursor']).to eq('absent')
      expect(list['limit']).to eq('absent')
      expect(list['bytes']['median']).to eq(4)

      conflict = CompactRestBenchmark::LogSummary.parse(rails_log, "request_id=req-home-0001 status=500 bytes=9999 cursor=max_id\n")
      filled = CompactRestBenchmark::LogSummary.parse(rails_log, "request_id=req-list-0002 compact=false cursor=since_id+max_id status=200 only_media=true\n")
      list = filled['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/list/:id' }

      expect(conflict.dig('join', 'contradiction')).to eq(1)
      expect(JSON.generate(conflict)).not_to include('9999')
      expect(list['compact']).to eq(false)
      expect(list['cursor']).to eq('max_id+since_id')
      expect(list['only_media']).to eq(true)

      ordered = <<~LOG
        I, [2026-12-05T01:02:03.000000 #1]  INFO -- : [req-home-0001] method=GET path=/api/v1/timelines/home?limit=20&since_id=10&min_id=20 format=json controller=Api::V1::Timelines::HomeController action=show status=200 duration=8.0 view=6.0 db=1.5
      LOG
      joined = CompactRestBenchmark::LogSummary.parse(ordered, "request_id=req-home-0001 status=200 bytes=4 cursor=since_id+min_id hour=2026-12-05T01\n")
      ordered_home = joined['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/home' }
      mixed = CompactRestBenchmark::LogSummary.parse(ordered, "request_id=req-home-0001 status=200 bytes=4 cursor=min_id+since_id hour=2026-12-05T01\nrequest_id=req-home-0001 status=bad bytes=9 cursor=min_id hour=2026-12-05T01\n")

      expect(ordered_home['cursor']).to eq('min_id+since_id')
      expect(ordered_home['bytes']['n']).to eq(1)
      expect(mixed.dig('join', 'duplicate_request_id')).to eq(1)
      expect(mixed.dig('join', 'matched')).to eq(0)
      expect(mixed['groups'].find { |row| row['endpoint'] == '/api/v1/timelines/home' }['bytes']['n']).to eq(0)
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

    it 'keeps a failed relationship sample out of the combined success count' do
      rows = [
        sample('warm', true, 10).merge('pair' => 'warm-0', 'mode' => 'nested'),
        sample('warm', true, 4).merge('pair' => 'warm-0', 'mode' => 'compact'),
        sample('warm', false, 80).merge('layer' => 'http_relationships', 'pair' => 'warm-0', 'cohort' => 'equivalent', 'relationship_fields_match' => true),
      ]
      report = CompactRestBenchmark::Aggregate.report(rows, {})
      combined = report.dig('cases', 0, 'timeline_plus_relationship_get', 'paired_nested_plus_relationship_minus_compact', 'wall_ms')

      expect(report.dig('cases', 0, 'warm', 'http_relationships', 'nested', 'samples')).to eq(0)
      expect(combined['n']).to eq(0)
    end
  end

  describe CompactRestBenchmark::Instrumentation do
    it 'counts a single redis command and a pipeline, then restores the hook' do
      redis = Redis.new(url: ENV['REDIS_URL'])
      key = "compact-rest-benchmark-probe-#{SecureRandom.hex(4)}"
      probe = CompactRestBenchmark::Instrumentation.new
      original_process = Redis::Client.instance_method(:process)
      _value, metrics = probe.measure do
        redis.set(key, '1')
        redis.pipelined do |client|
          client.get(key)
          client.del(key)
        end
      end

      expect(metrics[:redis_command_count]).to eq(3)
      expect(Redis::Client.instance_method(:process)).to eq(original_process)
      expect { probe.measure { raise 'boom' } }.to raise_error(RuntimeError, 'boom')
      expect(Redis::Client.instance_method(:process)).to eq(original_process)
      _again, after = probe.measure { redis.ping }
      expect(after[:redis_command_count]).to eq(1)
    ensure
      redis&.del(key)
    end
  end

  describe CompactRestBenchmark::SerializerCounter do
    it 'keeps NestedQuoteSerializer as its own class while counting and after restore' do
      account = Account.new(id: 2, username: 'bench')
      quoted = Status.new(id: 3, text: 'quoted', visibility: :public, account: account)
      status = Status.new(id: 1, text: 'post', visibility: :public, account: account, quote: quoted, quote_id: 3)
      expect(REST::StatusSerializer.ancestors).to include(ActiveModel::Serializer)
      owner = REST::NestedQuoteSerializer.method(:new).owner
      counter = CompactRestBenchmark::SerializerCounter.new
      counter.enable
      during = REST::NestedQuoteSerializer.new(status, root: false)
      counts = counter.counts.dup
      counter.disable
      restored = REST::NestedQuoteSerializer.new(status, root: false)
      counter.enable
      again = REST::NestedQuoteSerializer.new(status, root: false)
      begin
        raise 'stop'
      rescue RuntimeError
        counter.disable
      end

      expect(during.class).to eq(REST::NestedQuoteSerializer)
      expect(counts['REST::NestedQuoteSerializer']).to eq(1)
      expect(counts['REST::StatusSerializer'].to_i).to eq(0)
      expect(again.class).to eq(REST::NestedQuoteSerializer)
      expect(restored.class).to eq(REST::NestedQuoteSerializer)
      expect(restored.method(:quote).owner).to eq(during.method(:quote).owner)
      expect(REST::NestedQuoteSerializer.method(:new).owner).to eq(owner)
      expect(REST::NestedQuoteSerializer.singleton_class.instance_methods(false)).not_to include(:new)
    ensure
      counter&.disable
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

    it 'rolls the fixture back while an outer transaction stays open' do
      outer = Fabricate(:account)
      before = Account.count
      ActiveRecord::Base.transaction do
        CompactRestBenchmark::Runner.new(pairs: 1, warmup: 0, cases: %w(home_empty)).call
        expect(Account.count).to eq(before)
      end
      expect(Account.exists?(outer.id)).to be(true)
    end

    it 'restores sidekiq mode and the paperclip path when cleanup fails' do
      path = Paperclip::Attachment.default_options[:path]
      Sidekiq::Testing.inline!
      runner = CompactRestBenchmark::Runner.new(pairs: 1, warmup: 0, cases: %w(home_empty))
      allow_any_instance_of(CompactRestBenchmark::Fixtures).to receive(:cleanup_runtime!).and_wrap_original do |method, *args|
        method.call(*args)
        raise 'cleanup failed'
      end

      expect { runner.call }.to raise_error(RuntimeError, 'cleanup failed')
      expect(Sidekiq::Testing.__test_mode).to eq(:inline)
      expect(Paperclip::Attachment.default_options[:path]).to eq(path)
    end

    it 'does not change sidekiq mode when the guard rejects the run' do
      Sidekiq::Testing.inline!
      expect { CompactRestBenchmark::Runner.new(pairs: 0, warmup: 0).call }.to raise_error(ArgumentError)
      expect(Sidekiq::Testing.__test_mode).to eq(:inline)
    end
  end

  describe CompactRestBenchmark::Preflight do
    it 'reads the live redis client and does not rewrite paperclip storage' do
      path = Paperclip::Attachment.default_options[:path]
      local = double(namespace: 'mastodon_test', redis: double(_client: double(host: '127.0.0.1', path: nil)))
      remote = double(namespace: 'mastodon_test', redis: double(_client: double(host: 'redis.internal', path: nil)))
      other = double(namespace: 'production', redis: double(_client: double(host: '127.0.0.1', path: nil)))
      preflight = CompactRestBenchmark::Preflight.new

      expect(preflight.send(:isolated_redis_client?, local)).to be(true)
      expect(preflight.send(:isolated_redis_client?, remote)).to be(false)
      expect(preflight.send(:isolated_redis_client?, other)).to be(false)
      bare = double(redis: double(_client: double(host: '127.0.0.1', path: nil)))
      expect(preflight.send(:isolated_redis_client?, bare)).to be(false)
      CompactRestBenchmark::Preflight.assert!
      expect(Paperclip::Attachment.default_options[:path]).to eq(path)
    end
  end

  describe CompactRestBenchmark::Fixtures do
    it 'deletes the exact feed key and its suffixes without neighboring ids' do
      redis = FeedManager.instance.redis
      manager = FeedManager.instance
      exact = manager.key(:home, 123)
      side = manager.key(:home, 123, 'reblogs')
      neighbor = manager.key(:home, 1234)
      far = manager.key(:home, 12345)
      neighbor_side = manager.key(:home, 1234, 'reblogs')
      keys = [exact, side, neighbor, far, neighbor_side]
      keys.each { |key| redis.set(key, '1') }

      CompactRestBenchmark::Fixtures.allocate.send(:delete_feed, :home, 123)

      expect(redis.get(exact)).to be_nil
      expect(redis.get(side)).to be_nil
      expect(redis.get(neighbor)).to eq('1')
      expect(redis.get(far)).to eq('1')
      expect(redis.get(neighbor_side)).to eq('1')
    ensure
      keys&.each { |key| redis&.del(key) }
    end
  end

  describe 'case cohorts' do
    it 'does not let a later case or a later pair rewrite an earlier cohort' do
      harness = CohortHarness.new
      good = compact_page(nested_page)
      bad = good.deep_dup
      bad['statuses'][0]['content'] = '<p>nope</p>'
      harness.add('alpha', 'warm-0', [nested_page], good)
      harness.add('beta', 'warm-0', [nested_page], bad)
      harness.add('gamma', 'warm-0', [nested_page], good)
      harness.add('alpha', 'warm-1', [nested_page], bad)
      report = CompactRestBenchmark::Aggregate.report(harness.samples, harness.notes)
      alpha = report['cases'].find { |row| row['name'] == 'alpha' }

      expect(harness.cohorts('alpha', 'warm-0')).to eq(['equivalent'])
      expect(harness.cohorts('beta', 'warm-0')).to eq(['inequivalent'])
      expect(harness.cohorts('gamma', 'warm-0')).to eq(['equivalent'])
      expect(harness.cohorts('alpha', 'warm-1')).to eq(['inequivalent'])
      expect(alpha.dig('warm', 'http_timeline', 'nested', 'samples')).to eq(1)
    end

    it 'drops a relationship field mismatch from the combined equivalent count' do
      harness = CohortHarness.new
      page = compact_page(nested_page)
      page['relationships'] = [CompactRestBenchmark::Equivalence.blank_relationship('a1')]
      harness.add('alpha', 'warm-0', [nested_page], page)
      harness.add_relationship('alpha', 'warm-0')
      harness.remember_relationship(Struct.new(:name).new('alpha'), 'warm-0', [CompactRestBenchmark::Equivalence.blank_relationship('a1').merge('following' => true)])
      report = CompactRestBenchmark::Aggregate.report(harness.samples, harness.notes)
      combined = report.dig('cases', 0, 'timeline_plus_relationship_get', 'paired_nested_plus_relationship_minus_compact', 'wall_ms')

      expect(harness.samples.find { |row| row['layer'] == 'http_relationships' }['cohort']).to eq('inequivalent')
      expect(combined['n']).to eq(0)
    end
  end
end

class CohortHarness
  include CompactRestBenchmark::SessionSupport

  def initialize
    @samples = []
    @notes = {}
    @relationship_rows = {}
  end

  attr_reader :samples, :notes

  def add(name, pair, nested, compact)
    prepare(name)
    %w(nested compact).each do |mode|
      @samples << {
        'case' => name, 'pair' => pair, 'layer' => 'http_timeline', 'mode' => mode,
        'ok' => true, 'phase' => 'warm', 'order' => 'ab', 'cohort' => nil,
        'metrics' => { 'wall_ms' => 1, 'sql_count' => 1, 'raw_bytes' => 1, 'allocations' => 1, 'redis_command_count' => 0, 'requests' => 1 },
      }
    end
    assign_comparison(Struct.new(:name, :limit).new(name, 20), { nested: { 'ok' => true, 'json' => nested }, compact: { 'ok' => true, 'json' => compact } }, 'http_timeline', pair)
  end

  def add_relationship(name, pair)
    @samples << {
      'case' => name, 'pair' => pair, 'layer' => 'http_relationships', 'mode' => 'nested',
      'ok' => true, 'phase' => 'warm', 'order' => 'ab', 'cohort' => cohort_for(Struct.new(:name).new(name), pair),
      'relationship_fields_match' => true,
      'metrics' => { 'wall_ms' => 1, 'sql_count' => 0, 'raw_bytes' => 1, 'allocations' => 1, 'redis_command_count' => 0, 'requests' => 1 },
    }
  end

  def cohorts(name, pair)
    @samples.select { |row| row['case'] == name && row['pair'] == pair && row['layer'] == 'http_timeline' }.map { |row| row['cohort'] }.uniq
  end

  private

  def prepare(name)
    @notes[name] ||= {
      'equivalence' => {
        'http_timeline' => { 'compared_pairs' => 0, 'equivalent_pairs' => 0, 'inequivalent_pairs' => 0, 'unpaired' => 0, 'mismatch_fields' => {} },
      },
      'pagination' => { 'equal' => 0, 'unequal' => 0, 'difference_kinds' => [], 'last_equal' => true },
    }
  end
end

def nested_page
  {
    'id' => 's1', 'content' => '<p>c</p>', 'spoiler_text' => '', 'visibility' => 'public',
    'sensitive' => false, 'language' => 'en', 'favourited' => false, 'reblogged' => false,
    'muted' => false, 'bookmarked' => false, 'pinned' => false, 'replies_count' => 0,
    'reblogs_count' => 0, 'favourites_count' => 0,
    'account' => { 'id' => 'a1', 'username' => 'a', 'acct' => 'a', 'display_name' => 'A' },
    'reblog' => nil, 'quote' => nil, 'media_attachments' => [], 'filtered' => [],
  }
end

def compact_page(row)
  {
    'statuses' => [row.merge('account' => row['account']['id'])],
    'referenced_statuses' => [],
    'accounts' => [row['account']],
    'relationships' => [CompactRestBenchmark::Equivalence.blank_relationship('a1')],
  }
end
