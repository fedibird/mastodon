# frozen_string_literal: true

module CompactRestBenchmark
  # Nearest-rank percentiles and sample variance. Empty input stays empty:
  # missing measurements are not reported as zero.
  module Statistics
    module_function

    def summarize(values)
      numbers = Array(values).select { |value| value.is_a?(Numeric) }
      return { 'n' => 0 } if numbers.empty?

      sorted = numbers.sort
      count = sorted.size
      mean = numbers.sum.to_f / count
      variance = count < 2 ? nil : numbers.sum { |value| (value - mean)**2 } / (count - 1)
      {
        'n' => count,
        'min' => sorted.first,
        'max' => sorted.last,
        'range' => sorted.last - sorted.first,
        'mean' => mean,
        'variance' => variance,
        'median' => percentile(sorted, 50),
        'p95' => percentile(sorted, 95),
        'p95_note' => count < 20 ? 'small_sample_reference_only' : nil,
      }
    end

    def paired(left, right)
      pairs = Array(left).zip(Array(right))
      return { 'n' => 0, 'error' => 'unpaired' } if pairs.any? { |a, b| !a.is_a?(Numeric) || !b.is_a?(Numeric) }

      deltas = pairs.map { |a, b| a - b }
      summarize(deltas).merge('direction' => 'nested_minus_compact')
    end

    def percentile(sorted, percent)
      return nil if sorted.empty?

      rank = ((percent.to_f / 100.0) * sorted.size).ceil
      sorted[[rank, 1].max - 1]
    end
  end
end
