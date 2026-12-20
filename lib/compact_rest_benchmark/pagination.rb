# frozen_string_literal: true

module CompactRestBenchmark
  # Compares Link contracts without copying cursor values into the report.
  class Pagination
    def self.compare(nested_header, compact_header, limit)
      nested = parse(nested_header.to_s)
      compact = parse(compact_header.to_s)
      if nested[:error] || compact[:error]
        return { 'equal' => false, 'differences' => ['link_parse'], 'expected_compact_query_flag' => false }
      end
      if nested[:links].empty? && compact[:links].empty?
        return { 'equal' => true, 'differences' => [], 'expected_compact_query_flag' => false }
      end

      differences = rel_differences(nested[:links], compact[:links], limit)
      {
        'equal' => differences.empty?,
        'differences' => differences,
        'expected_compact_query_flag' => compact[:links].any? { |link| truthy?(link[:compact_flag]) } && nested[:links].none? { |link| truthy?(link[:compact_flag]) },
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
        differences << "#{rel}_path" unless left[:path] == right[:path]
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
      text = header.to_s.strip
      return { links: [], error: false } if text.empty?

      links = text.scan(/<([^>]+)>\s*;\s*rel="([^"]+)"/).map { |url, rel| link_contract(url, rel) }
      return { links: [], error: true } if links.empty?

      { links: links, error: false }
    rescue URI::InvalidURIError, ArgumentError
      { links: [], error: true }
    end

    def self.link_contract(url, rel)
      uri = URI(url)
      pairs = uri.query ? URI.decode_www_form(uri.query).to_h : {}
      cursors = %w(max_id min_id since_id).select { |key| pairs.key?(key) }
      {
        rel: rel,
        path: uri.path,
        limit: pairs['limit'],
        cursor_kind: cursors.empty? ? 'none' : cursors.join('+'),
        cursor_values: pairs.slice(*%w(max_id since_id min_id)),
        unsigned: pairs.except('compact', 'max_id', 'since_id', 'min_id').sort,
        compact_flag: pairs.key?('compact') ? pairs['compact'] : 'absent',
      }
    end
  end
end
