# frozen_string_literal: true

module CompactRestBenchmark
  class Report
    def self.write(result, directory = Rails.root.join('tmp/compact_rest_benchmark'))
      new(result, directory).write
    end

    def initialize(result, directory)
      @result = result
      @directory = directory
    end

    def write
      FileUtils.mkdir_p(@directory)
      path = @directory.join("result-#{Process.pid}.json")
      File.write(path, JSON.pretty_generate(@result))
      $stdout.puts(text)
      $stdout.puts("json=#{path}")
      path
    end

    private

    def text
      lines = [
        "compact_rest_benchmark sha=#{@result['baseline_sha']} ruby=#{@result['ruby']} rails=#{@result['rails']} env=#{@result['rails_env']}",
        "pairs=#{@result['pairs']} warmup_excluded=#{@result['warmup_pairs']} bridge_feeds=#{@result['external_bridge_feeds_permitted']}",
      ]
      Array(@result['cases']).each { |row| lines << case_line(row) }
      lines << "failures=#{Array(@result['failures']).size}"
      lines << "unmeasured=#{Array(@result['unmeasured']).join(',')}"
      lines.join("\n")
    end

    def case_line(row)
      http = row.dig('equivalence', 'http_timeline') || {}
      nested = dig_median(row, 'http_timeline', 'nested')
      compact = dig_median(row, 'http_timeline', 'compact')
      format(
        '%s fixture=%s http_equivalent_pairs=%s http_inequivalent_pairs=%s http_wall_median_ms nested=%s compact=%s',
        row['name'], row['fixture_count'], http['equivalent_pairs'], http['inequivalent_pairs'], display(nested), display(compact)
      )
    end

    def dig_median(row, layer, mode)
      row.dig('warm', layer, mode, 'wall_ms', 'median')
    end

    def display(value)
      value.is_a?(Numeric) ? format('%.2f', value) : 'unmeasured'
    end
  end
end
