# frozen_string_literal: true

module CompactRestBenchmark
  class Aggregate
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
        'pagination' => note['pagination'],
        'equivalence' => note['equivalence'],
        'relationships' => note['relationships'],
        'relationship_get' => note['relationship_get'],
        'rack_deflater' => note['rack_deflater'],
        'cold' => layers(rows, 'cold'),
        'warm' => layers(rows, 'warm'),
        'warm_by_order' => orders(rows),
        'timeline_plus_relationship_get' => combined(rows),
      }
    end

    def layers(rows, phase)
      %w(serializer http_timeline http_relationships).index_with do |layer|
        modes(rows, phase, layer)
      end
    end

    def modes(rows, phase, layer)
      selected = rows.select { |sample| sample['phase'] == phase && sample['layer'] == layer }
      {
        'nested' => metric_summary(selected.select { |sample| sample['ok'] && sample['mode'] == 'nested' }),
        'compact' => metric_summary(selected.select { |sample| sample['ok'] && sample['mode'] == 'compact' }),
        'paired_nested_minus_compact' => paired(selected),
      }
    end

    def metric_summary(rows)
      { 'samples' => rows.size }.merge(METRICS.index_with { |key| Statistics.summarize(rows.map { |row| row.dig('metrics', key) }) })
    end

    def paired(rows)
      left = index_ok(rows, 'nested')
      right = index_ok(rows, 'compact')
      ids = (left.keys & right.keys).sort
      METRICS.index_with do |key|
        Statistics.paired(ids.map { |id| left[id].dig('metrics', key) }, ids.map { |id| right[id].dig('metrics', key) })
      end
    end

    def orders(rows)
      %w(ab ba).index_with do |order|
        chosen = rows.select { |sample| sample['phase'] == 'warm' && sample['ok'] && sample['layer'] == 'http_timeline' && sample['order'] == order }
        {
          'nested_wall_ms' => Statistics.summarize(chosen.select { |sample| sample['mode'] == 'nested' }.map { |sample| sample.dig('metrics', 'wall_ms') }),
          'compact_wall_ms' => Statistics.summarize(chosen.select { |sample| sample['mode'] == 'compact' }.map { |sample| sample.dig('metrics', 'wall_ms') }),
        }
      end
    end

    def combined(rows)
      timelines = index_ok(rows.select { |sample| sample['phase'] == 'warm' && sample['layer'] == 'http_timeline' }, 'nested')
      relationships = index_ok(rows.select { |sample| sample['phase'] == 'warm' && sample['layer'] == 'http_relationships' }, 'nested')
      compact = index_ok(rows.select { |sample| sample['phase'] == 'warm' && sample['layer'] == 'http_timeline' }, 'compact')
      ids = (timelines.keys & relationships.keys & compact.keys).sort.select do |id|
        [timelines[id], relationships[id], compact[id]].all? { |sample| sample.dig('metrics', 'wall_ms').is_a?(Numeric) }
      end
      nested_sum = ids.map { |id| timelines[id].dig('metrics', 'wall_ms') + relationships[id].dig('metrics', 'wall_ms') }
      compact_wall = ids.map { |id| compact[id].dig('metrics', 'wall_ms') }
      {
        'definition' => 'sum of separately measured in-process timeline and relationship GET wall_ms, minus compact timeline wall_ms. Not one network waterfall and not TTFB.',
        'paired_nested_plus_relationship_minus_compact' => Statistics.paired(nested_sum, compact_wall),
      }
    end

    def index_ok(rows, mode)
      rows.select { |sample| sample['ok'] && sample['mode'] == mode }.index_by { |sample| sample['pair'] }
    end

    def failures
      @samples.reject { |sample| sample['ok'] }.map do |sample|
        sample.slice('case', 'phase', 'layer', 'mode', 'pair', 'failure')
      end
    end
  end
end
