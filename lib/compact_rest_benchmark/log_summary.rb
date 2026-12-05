# frozen_string_literal: true

module CompactRestBenchmark
  # Anonymized counts from lograge lines. Raw paths, query values, addresses
  # and request bodies are not copied into the summary.
  class LogSummary
    HOME = %r{\A/api/v1/timelines/home(?:\?|\z)}
    LIST = %r{\A/api/v1/timelines/list/[^/?]+}
    KEEPERS = %w(compact limit only_media).freeze

    def self.parse(rails_log, sidecar = nil)
      new(rails_log, sidecar).parse
    end

    def initialize(rails_log, sidecar)
      @rails_log = rails_log.to_s
      @sidecar = sidecar.to_s
    end

    def parse
      events, unrecognized = rails_events
      joined, unmatched = join_sidecar(events)
      {
        'source' => 'lograge_tagged_request_id',
        'api_timing_log_writer_in_repo' => false,
        'unrecognized_lines' => unrecognized,
        'unmatched_sidecar_lines' => unmatched,
        'groups' => groups(joined),
        'unavailable_from_default_lograge' => %w(
          allocations transfer_bytes sql_count redis_command_count
          fetched_row_count user_agent account_id response_body
        ),
      }
    end

    private

    def rails_events
      unrecognized = 0
      events = []
      @rails_log.each_line do |line|
        event = parse_line(line)
        event ? events << event : unrecognized += 1
      end
      [events, unrecognized]
    end

    def parse_line(line)
      return nil if line.match?(/\b(?:\d{1,3}\.){3}\d{1,3}\b/) && !line.include?('controller=')

      match = line.match(/method=(?<method>[A-Z]+)\s+path=(?<path>\S+)\s+.*?controller=(?<controller>\S+)\s+action=(?<action>\S+)\s+status=(?<status>\d+)\s+duration=(?<duration>[\d.]+)(?:\s+view=(?<view>[\d.]+))?(?:\s+db=(?<db>[\d.]+))?/)
      return nil unless match && timeline?(match[:path])

      query = query_flags(match[:path])
      {
        'request_id' => request_id(line),
        'endpoint' => endpoint(match[:path]),
        'compact' => query['compact'],
        'limit' => query['limit'],
        'only_media' => query['only_media'],
        'cursor' => query['cursor'],
        'status' => match[:status].to_i,
        'duration_ms' => match[:duration].to_f,
        'view_ms' => optional_float(match[:view]),
        'db_ms' => optional_float(match[:db]),
        'hour' => hour_bucket(line),
        'allocations' => nil,
        'bytes' => nil,
      }
    end

    def timeline?(path)
      path.match?(HOME) || path.match?(LIST)
    end

    def endpoint(path)
      path.match?(LIST) ? '/api/v1/timelines/list/:id' : '/api/v1/timelines/home'
    end

    def request_id(line)
      tagged = line.match(/\[(?<id>[0-9A-Za-z-]{8,})\]\s+method=/)
      tagged && tagged[:id]
    end

    def hour_bucket(line)
      stamp = line.match(/\[(\d{4}-\d{2}-\d{2}T\d{2})/)
      stamp && stamp[1]
    end

    def query_flags(path)
      query = path.split('?', 2)[1].to_s
      pairs = URI.decode_www_form(query).to_h
      flags = {}
      flags['compact'] = bool_flag(pairs['compact'])
      flags['limit'] = integer_or_nil(pairs['limit'])
      flags['only_media'] = bool_flag(pairs['only_media'])
      flags['cursor'] = cursor_flag(pairs)
      flags
    rescue ArgumentError
      { 'compact' => nil, 'limit' => nil, 'only_media' => nil, 'cursor' => 'unparsed' }
    end

    def cursor_flag(pairs)
      return 'max_id' if pairs.key?('max_id')
      return 'since_id' if pairs.key?('since_id')
      return 'min_id' if pairs.key?('min_id')

      'none'
    end

    def bool_flag(value)
      return nil if value.nil?
      return true if %w(true 1).include?(value)
      return false if %w(false 0).include?(value)

      nil
    end

    def join_sidecar(events)
      rows = sidecar_rows
      by_id = events.select { |event| event['request_id'] }.group_by { |event| event['request_id'] }
      unmatched = 0
      rows.each do |row|
        targets = by_id[row['request_id']]
        if targets.blank?
          unmatched += 1
          next
        end
        targets.each do |event|
          event['allocations'] = row['allocations']
          event['bytes'] = row['bytes']
        end
      end
      [events, unmatched]
    end

    def sidecar_rows
      return [] if @sidecar.strip.empty?

      @sidecar.each_line.filter_map do |line|
        fields = line.scan(/([a-z_]+)=(\S+)/).to_h
        next if fields['request_id'].blank?

        {
          'request_id' => fields['request_id'],
          'allocations' => integer_or_nil(fields['allocations']),
          'bytes' => integer_or_nil(fields['bytes']),
        }
      end
    end

    def groups(events)
      events.group_by { |event| group_key(event) }.map do |key, rows|
        key.merge(
          'count' => rows.size,
          'duration_ms' => Statistics.summarize(rows.map { |row| row['duration_ms'] }),
          'view_ms' => Statistics.summarize(rows.map { |row| row['view_ms'] }),
          'db_ms' => Statistics.summarize(rows.map { |row| row['db_ms'] }),
          'allocations' => present_summary(rows, 'allocations'),
          'bytes' => present_summary(rows, 'bytes')
        )
      end
    end

    def group_key(event)
      event.slice('endpoint', 'compact', 'limit', 'only_media', 'cursor', 'status', 'hour')
    end

    def present_summary(rows, key)
      values = rows.map { |row| row[key] }
      summary = Statistics.summarize(values)
      summary.merge('coverage' => values.count { |value| value.is_a?(Numeric) }, 'unmeasured' => values.any?(&:nil?))
    end

    def optional_float(value)
      value&.to_f
    end

    def integer_or_nil(value)
      return nil if value.nil? || value == ''

      Integer(value, 10)
    rescue ArgumentError, TypeError
      nil
    end
  end
end
