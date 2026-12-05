# frozen_string_literal: true

# Explicit compact-versus-nested benchmark. Test environment only.
# Synthetic rows are inserted in a transaction and rolled back.
# This does not add cost to ordinary requests.
#
#   RAILS_ENV=test bundle exec rails runner script/compact_rest_benchmark.rb
#
# Optional: PAIRS (1..40, default 20), WARMUP (0..5, default 2),
# CASES=home_one,home_empty

abort 'Run with RAILS_ENV=test. Refusing to benchmark another environment.' unless Rails.env.test?

require Rails.root.join('lib/compact_rest_benchmark')

pairs = Integer(ENV.fetch('PAIRS', '20'))
warmup = Integer(ENV.fetch('WARMUP', '2'))
cases = ENV['CASES']&.split(',')&.map(&:strip)&.reject(&:empty?)

CompactRestBenchmark::Report.write(
  CompactRestBenchmark::Runner.new(pairs: pairs, warmup: warmup, cases: cases).call
)
