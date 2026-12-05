# frozen_string_literal: true

module CompactRestBenchmark
  module SessionSupport
    def assign_comparison(page, captured, layer, pair)
      nested = captured[:nested]
      compact = captured[:compact]
      tally = @notes[page.name]['equivalence'][layer]
      unless nested && nested['ok'] && compact && compact['ok']
        tally['unpaired'] += 1
        mark_cohort(pair, layer, 'unpaired')
        return
      end

      report = Equivalence.compare(nested['json'], compact['json'])
      tally['compared_pairs'] += 1
      if report['equivalent']
        tally['equivalent_pairs'] += 1
        mark_cohort(pair, layer, 'equivalent')
      else
        tally['inequivalent_pairs'] += 1
        mark_cohort(pair, layer, 'inequivalent')
        Array(report['content_field_mismatches']).each do |field|
          tally['mismatch_fields'][field] = tally['mismatch_fields'].fetch(field, 0) + 1
        end
        tally['mismatch_fields']['primary_ids'] = tally['mismatch_fields'].fetch('primary_ids', 0) + 1 unless report['primary_ids_match']
        tally['mismatch_fields']['referenced_ids'] = tally['mismatch_fields'].fetch('referenced_ids', 0) + 1 unless report['referenced_ids_match']
        tally['mismatch_fields']['account_binding'] = tally['mismatch_fields'].fetch('account_binding', 0) + 1 if report['account_bindings_match'] == false
      end
      @relationship_rows[pair] = compact['json']['relationships'] if layer == 'http_timeline'
    end

    def mark_cohort(pair, layer, cohort)
      @samples.each do |sample|
        next unless sample['pair'] == pair && sample['layer'] == layer && sample['ok']

        sample['cohort'] = cohort
      end
    end

    def compare_pagination(page, captured)
      nested = captured[:nested]
      compact = captured[:compact]
      return unless nested && compact

      report = Pagination.compare(nested['link_header'], compact['link_header'], page.limit)
      box = @notes[page.name]['pagination']
      if report['equal']
        box['equal'] += 1
      else
        box['unequal'] += 1
        box['difference_kinds'] |= report['differences']
      end
      box['expected_compact_query_flag'] = report['expected_compact_query_flag']
    end

    def remember_relationship(page, pair, endpoint_json)
      rows = @relationship_rows.delete(pair)
      return if rows.nil?

      @notes[page.name]['relationships'] = Equivalence.compare_relationships(rows, endpoint_json)
    end

    def cohort_for(pair)
      sample = @samples.find { |row| row['pair'] == pair && row['layer'] == 'http_timeline' && row['mode'] == 'nested' }
      sample && sample['cohort']
    end

    def relationship_ids(json)
      return nil unless json.is_a?(Array)

      ids = []
      json.each do |status|
        return nil unless status.is_a?(Hash)

        source = status['reblog'].is_a?(Hash) ? status['reblog'] : status
        account = source['account']
        return nil unless account.is_a?(Hash) && account['id'].is_a?(String)

        ids << account['id']
        quote_account = source.dig('quote', 'account', 'id')
        ids << quote_account if quote_account.is_a?(String)
      end
      ids.uniq
    end

    def serializer_counts
      counts = @counter.counts
      {
        status_serializer_count: counts['REST::StatusSerializer'] || 0,
        nested_quote_serializer_count: counts['REST::NestedQuoteSerializer'] || 0,
        account_serializer_count: counts['REST::AccountSerializer'] || 0,
        relationship_serializer_count: counts['REST::RelationshipSerializer'] || 0,
      }
    end

    def byte_metrics(text)
      return { raw_bytes: nil, gzip_bytes: nil } if text.nil?

      { raw_bytes: text.bytesize, gzip_bytes: Zlib.gzip(text).bytesize }
    end

    def parse_json(body)
      JSON.parse(body)
    rescue JSON::ParserError, TypeError
      nil
    end

    def stringify(metrics)
      metrics.transform_keys(&:to_s)
    end

    def error_failure(exception)
      { 'kind' => 'exception', 'error_class' => exception.class.name }
    end

    def probe_public(result)
      {
        'status' => result['status'],
        'content_encoding' => result['content_encoding'],
        'body_bytes' => result['body_bytes'],
      }
    end
  end
end
