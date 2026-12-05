# frozen_string_literal: true

module CompactRestBenchmark
  # Compares Link contracts without copying cursor values into the report.
  class Pagination
    def self.compare(nested_header, compact_header, limit)
      nested = contract(nested_header)
      compact = contract(compact_header)
      if nested[:rels].empty? && compact[:rels].empty?
        return { 'equal' => true, 'differences' => [], 'expected_compact_query_flag' => false }
      end
      differences = []
      differences << 'rels' unless nested[:rels] == compact[:rels]
      differences << 'limit' unless nested[:limit] == limit.to_s && compact[:limit] == limit.to_s
      differences << 'cursor_kind' unless nested[:cursor_kind] == compact[:cursor_kind]
      differences << 'cursor_value' unless nested[:cursor_value] == compact[:cursor_value]
      {
        'equal' => differences.empty?,
        'differences' => differences,
        'expected_compact_query_flag' => nested[:compact_flag] != compact[:compact_flag],
      }
    end

    def self.contract(header)
      links = parse(header.to_s)
      next_link = links.find { |link| link[:rel] == 'next' } || {}
      {
        rels: links.map { |link| link[:rel] }.sort,
        limit: next_link[:limit],
        cursor_kind: next_link[:cursor_kind],
        cursor_value: next_link[:cursor_value],
        compact_flag: next_link[:compact_flag],
      }
    end

    def self.parse(header)
      header.scan(/<([^>]+)>\s*;\s*rel="([^"]+)"/).map do |url, rel|
        query = URI(url).query
        pairs = query ? URI.decode_www_form(query).to_h : {}
        cursor_kind = %w(max_id since_id min_id).select { |key| pairs.key?(key) }.join('+')
        cursor_kind = 'none' if cursor_kind.empty?
        {
          rel: rel,
          limit: pairs['limit'],
          cursor_kind: cursor_kind,
          cursor_value: pairs['max_id'] || pairs['since_id'] || pairs['min_id'],
          compact_flag: pairs.key?('compact') ? pairs['compact'] : 'absent',
        }
      end
    rescue URI::InvalidURIError
      []
    end
  end
end
