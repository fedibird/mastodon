# frozen_string_literal: true

require 'json'
require_relative '../app/lib/activitypub/inbox_timing'

# Offline, bounded-memory summarizer. It never emits original log lines.
module InboxTimingSummary
  BOUNDS_US = [0, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 200_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 30_000_000, 60_000_000, 120_000_000, 300_000_000].freeze
  STAGES = ActivityPub::InboxTiming::STAGES.map(&:to_s).freeze
  FIELDS = %w(version sample_permille outcome status total_us stage_us stage_calls enqueue).sort.freeze
  MAX_RECORD_BYTES = 4_096
  MAX_DURATION_US = 604_800_000_000
  MAX_CALLS = 10_000

  class Histogram
    def initialize
      @bins = Array.new(BOUNDS_US.size + 1, 0)
      @n = @sum = @max = 0
    end

    def add(value)
      @bins[BOUNDS_US.bsearch_index { |bound| bound >= value } || BOUNDS_US.size] += 1
      @n += 1
      @sum += value
      @max = [@max, value].max
    end

    def summary
      {
        count: @n,
        mean_us: @n.zero? ? nil : (@sum + @n / 2) / @n,
        max_us: @n.zero? ? nil : @max,
        p50_upper_us: percentile(50),
        p95_upper_us: percentile(95),
        p99_upper_us: percentile(99),
      }
    end

    private

    def percentile(percent)
      return if @n.zero?

      target = (@n * percent + 99) / 100
      count = 0
      index = @bins.index { |n| (count += n) >= target }
      BOUNDS_US[index] || @max
    end
  end

  class Summary
    def initialize
      @total = Histogram.new
      @stages = STAGES.each_with_object({}) { |stage, histograms| histograms[stage] = Histogram.new }
      @calls = Hash.new(0)
      @outcomes = Hash.new(0)
      @enqueue = Hash.new(0)
      @rates = Hash.new(0)
      @malformed = 0
    end

    def add_line(line)
      line = line.b
      index = line.index(ActivityPub::InboxTiming::PREFIX)
      return unless index

      offset = index + ActivityPub::InboxTiming::PREFIX.bytesize
      content = line.byteslice(offset, line.bytesize - offset)
      if content.nil? || content.bytesize > MAX_RECORD_BYTES
        @malformed += 1
        return
      end

      data = JSON.parse(content)
      unless valid?(data)
        @malformed += 1
        return
      end

      @total.add(data['total_us'])
      data['stage_us'].each do |stage, time|
        @stages.fetch(stage).add(time)
        @calls[stage] += data['stage_calls'].fetch(stage)
      end
      @outcomes[data['status']&.to_s || 'raised'] += 1
      @enqueue[data['enqueue'] || 'not_returned'] += 1
      @rates[data['sample_permille'].to_s] += 1
    rescue JSON::ParserError, EncodingError
      @malformed += 1
    end

    def result
      {
        total: @total.summary,
        stages: @stages.transform_values(&:summary),
        stage_calls: @calls,
        outcomes: @outcomes,
        enqueue: @enqueue,
        sample_permille_counts: @rates,
        malformed: @malformed,
      }
    end

    private

    def valid?(data)
      return false unless data.is_a?(Hash) && data.keys.sort == FIELDS && data['version'].eql?(1)
      return false unless data['sample_permille'].is_a?(Integer) && data['sample_permille'].between?(1, 1_000)
      return false unless data['total_us'].is_a?(Integer) && data['total_us'].between?(0, MAX_DURATION_US)
      return false unless [nil, 'job_id_returned', 'no_job_id'].include?(data['enqueue'])

      status = data['status']
      return false unless (data['outcome'] == 'raised' && status.nil?) ||
                          (data['outcome'] == 'completed' && status.is_a?(Integer) && status.between?(100, 599))

      times = data['stage_us']
      calls = data['stage_calls']
      times.is_a?(Hash) && calls.is_a?(Hash) && times.keys.sort == calls.keys.sort &&
        times.all? { |stage, time| STAGES.include?(stage) && time.is_a?(Integer) && time.between?(0, MAX_DURATION_US) && calls[stage].is_a?(Integer) && calls[stage].between?(1, MAX_CALLS) }
    end
  end
end

if $PROGRAM_NAME == __FILE__
  summary = InboxTimingSummary::Summary.new
  $stdin.each_line { |line| summary.add_line(line) }
  puts JSON.pretty_generate(summary.result)
end
