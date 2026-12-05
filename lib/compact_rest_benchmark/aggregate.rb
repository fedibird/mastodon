# frozen_string_literal: true

module CompactRestBenchmark
  class Aggregate
    COMBINED_KEYS = %w(wall_ms sql_count raw_bytes allocations redis_command_count requests).freeze
    METRICS = %w(
      wall_ms process_cpu_ms allocations gc_count_delta minor_gc_count_delta major_gc_count_delta
      sql_count sql_cached_count sql_uncached_count redis_command_count
      db_runtime_ms view_runtime_ms controller_wall_ms
      raw_bytes gzip_bytes
      status_serializer_count nested_quote_serializer_count account_serializer_count relationship_serializer_count
    ).freeze

    def self.report(samples, notes)
      new(samples, notes).report
    end

    def initialize(samples, notes)
      @samples = samples
      @notes = notes
    end

    def report
      {
        'cases' => case_names.map { |name| case_report(name) },
        'failures' => failures,
        'warmup_samples_excluded' => @samples.count { |sample| sample['phase'] == 'warmup' },
      }
    end

    private

    def case_names
      @samples.map { |sample| sample['case'] }.uniq
    end

    def case_report(name)
      rows = @samples.select { |sample| sample['case'] == name }
      note = @notes[name] || {}
      {
        'name' => name,
        'fixture_count' => note['fixture_count'],
        'endpoint' => note['endpoint'],
        'limit' => note['limit'],
        'only_media' => note['only_media'],
        'cursor' => note['cursor'],
        'fetch_shape' => note['fetch_shape'],
        'relationship_comparisons' => note['relationship_comparisons'],
        'pagination' => note['pagination'],
        'equivalence' => note['equivalence'],
        'relationships' => note['relationships'],
        'relationship_get' => note['relationship_get'],
        'rack_deflater' => note['rack_deflater'],
        'cold' => 'unmeasured',
        'first_pass' => layers(rows, 'first_pass'),
        'warm' => layers(rows, 'warm'),
        'warm_by_order' => orders(rows),
        'timeline_plus_relationship_get' => combined(rows),
        'warm_http_cohorts' => rows.select { |sample| sample['phase'] == 'warm' && sample['layer'] == 'http_timeline' }.map { |sample| sample['cohort'] }.tally,
      }
    end

    def layers(rows, phase)
      %w(serializer http_timeline http_relationships).index_with do |layer|
        modes(rows, phase, layer)
      end
    end

    def modes(rows, phase, layer)
      selected = rows.select { |sample| sample['ok'] && sample['phase'] == phase && sample['layer'] == layer && sample['cohort'] == 'equivalent' }
      inequivalent = rows.select { |sample| sample['ok'] && sample['phase'] == phase && sample['layer'] == layer && sample['cohort'] == 'inequivalent' }
      block = {
        'nested' => metric_summary(selected.select { |sample| sample['mode'] == 'nested' }),
        'compact' => metric_summary(selected.select { |sample| sample['mode'] == 'compact' }),
        'paired_nested_minus_compact' => paired(selected),
        'inequivalent' => {
          'nested' => metric_summary(inequivalent.select { |sample| sample['mode'] == 'nested' }),
          'compact' => metric_summary(inequivalent.select { |sample| sample['mode'] == 'compact' }),
        },
      }
      block.merge('median_nested_minus_compact_wall_ms' => median_gap(block))
    end

    def median_gap(block)
      left = block.dig('nested', 'wall_ms', 'median')
      right = block.dig('compact', 'wall_ms', 'median')
      return nil unless left.is_a?(Numeric) && right.is_a?(Numeric)

      left - right
    end

    def metric_summary(rows)
      { 'samples' => rows.size }.merge(METRICS.index_with { |key| Statistics.summarize(rows.map { |row| row.dig('metrics', key) }) })
    end

    def paired(rows)
      left = rows.select { |sample| sample['mode'] == 'nested' }.index_by { |sample| sample['pair'] }
      right = rows.select { |sample| sample['mode'] == 'compact' }.index_by { |sample| sample['pair'] }
      ids = (left.keys & right.keys).sort
      METRICS.index_with do |key|
        Statistics.paired(ids.map { |id| left[id].dig('metrics', key) }, ids.map { |id| right[id].dig('metrics', key) })
      end
    end

    def orders(rows)
      %w(ab ba).index_with do |order|
        chosen = rows.select { |sample| sample['ok'] && sample['phase'] == 'warm' && sample['cohort'] == 'equivalent' && sample['layer'] == 'http_timeline' && sample['order'] == order }
        {
          'nested_wall_ms' => Statistics.summarize(chosen.select { |sample| sample['mode'] == 'nested' }.map { |sample| sample.dig('metrics', 'wall_ms') }),
          'compact_wall_ms' => Statistics.summarize(chosen.select { |sample| sample['mode'] == 'compact' }.map { |sample| sample.dig('metrics', 'wall_ms') }),
        }
      end
    end

    def combined(rows)
      timelines = index_equivalent(rows, 'http_timeline', 'nested')
      relationships = index_equivalent(rows, 'http_relationships', 'nested')
      compact = index_equivalent(rows, 'http_timeline', 'compact')
      ids = (timelines.keys & relationships.keys & compact.keys).sort
      paired = COMBINED_KEYS.index_with do |key|
        left = sum_series(ids, timelines, relationships, key)
        right = series(ids, compact, key)
        left.nil? || right.nil? ? { 'n' => 0 } : Statistics.paired(left, right)
      end
      {
        'definition' => 'nested timeline plus its relationship GET, minus compact timeline. requests=0 is a measured zero cost. Not one network waterfall and not TTFB.',
        'paired_nested_plus_relationship_minus_compact' => paired,
      }
    end

    def index_equivalent(rows, layer, mode)
      chosen = rows.select do |sample|
        sample['ok'] && sample['phase'] == 'warm' && sample['layer'] == layer && sample['mode'] == mode && sample['cohort'] == 'equivalent' && sample['relationship_fields_match'] != false
      end
      chosen.index_by { |sample| sample['pair'] }
    end

    def sum_series(ids, left_rows, extra_rows, key)
      values = []
      ids.each do |id|
        left = left_rows[id].dig('metrics', key)
        extra = extra_rows[id].dig('metrics', key)
        return nil unless left.is_a?(Numeric) && extra.is_a?(Numeric)

        values << (left + extra)
      end
      values
    end

    def series(ids, rows, key)
      values = []
      ids.each do |id|
        value = rows[id].dig('metrics', key)
        return nil unless value.is_a?(Numeric)

        values << value
      end
      values
    end

    def failures
      @samples.reject { |sample| sample['ok'] }.map do |sample|
        sample.slice('case', 'phase', 'layer', 'mode', 'pair', 'failure')
      end
    end
  end
end
