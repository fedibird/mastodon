# frozen_string_literal: true

module CompactRestBenchmark
  # Compares Link contracts without copying cursor values into the report.
  class Pagination
    def self.compare(nested_header, compact_header, limit)
      nested = parse(nested_header.to_s)
      compact = parse(compact_header.to_s)
      if nested.empty? && compact.empty?
        return { 'equal' => true, 'differences' => [], 'expected_compact_query_flag' => false }
      end

      differences = rel_differences(nested, compact, limit)
      {
        'equal' => differences.empty?,
        'differences' => differences,
        'expected_compact_query_flag' => compact.any? { |link| truthy?(link[:compact_flag]) } && nested.none? { |link| truthy?(link[:compact_flag]) },
      }
    end

    def self.rel_differences(nested, compact, limit)
      differences = []
      nested_rels = nested.map { |link| link[:rel] }.sort
      compact_rels = compact.map { |link| link[:rel] }.sort
      differences << 'rels' unless nested_rels == compact_rels
      (nested_rels | compact_rels).each do |rel|
        left = nested.find { |link| link[:rel] == rel }
        right = compact.find { |link| link[:rel] == rel }
        next if left.nil? || right.nil?

        differences << "#{rel}_limit" unless left[:limit] == limit.to_s && right[:limit] == limit.to_s
        differences << "#{rel}_cursor_kind" unless left[:cursor_kind] == right[:cursor_kind]
        differences << "#{rel}_cursor_value" unless left[:cursor_values] == right[:cursor_values]
        differences << "#{rel}_query" unless left[:unsigned] == right[:unsigned]
        differences << "#{rel}_compact_flag" unless compact_kept?(left, right)
      end
      differences
    end

    def self.compact_kept?(left, right)
      !truthy?(left[:compact_flag]) && truthy?(right[:compact_flag])
    end

    def self.truthy?(value)
      %w(true 1).include?(value.to_s)
    end

    def self.parse(header)
      header.scan(/<([^>]+)>\s*;\s*rel="([^"]+)"/).map do |url, rel|
        query = URI(url).query
        pairs = query ? URI.decode_www_form(query).to_h : {}
        cursors = %w(max_id since_id min_id).select { |key| pairs.key?(key) }
        {
          rel: rel,
          limit: pairs['limit'],
          cursor_kind: cursors.empty? ? 'none' : cursors.join('+'),
          cursor_values: pairs.slice(*%w(max_id since_id min_id)),
          unsigned: pairs.except('compact', 'max_id', 'since_id', 'min_id').sort,
          compact_flag: pairs.key?('compact') ? pairs['compact'] : 'absent',
        }
      end
    rescue URI::InvalidURIError
      []
    end
  end
end
