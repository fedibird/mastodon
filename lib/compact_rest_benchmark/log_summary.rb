# frozen_string_literal: true

module CompactRestBenchmark
  # Order-independent lograge parsing. A missing query is unknown, not "compact off".
  class LogSummary
    TIMELINE = %r{\A/api/v1/timelines/(?:home|list/[^/?]+)}

    def self.parse(rails_log, sidecar = nil)
      new(rails_log, sidecar).parse
    end

    def initialize(rails_log, sidecar)
      @rails_log = rails_log.to_s
      @sidecar = sidecar.to_s
    end

    def parse
      events, unrecognized = rails_events
      joined = join_sidecar(events)
      {
        'source' => 'lograge_key_value',
        'api_timing_log_writer_in_repo' => false,
        'sidecar_spec' => 'request_id status bytes ua_class compact limit cursor hour; join only on a unique request_id',
        'unrecognized_lines' => unrecognized,
        'join' => joined[:report],
        'groups' => groups(joined[:events]),
        'unavailable_unless_present' => %w(sql_count redis_command_count fetched_row_count account_id response_body),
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

      fields = fields_for(line)
      path = fields['path']
      return nil unless path && timeline?(path) && fields['controller'] && fields['status'] && fields['duration']

      query = query_flags(path)
      {
        'request_id' => request_id(line),
        'endpoint' => endpoint(path),
        'compact' => query['compact'],
        'limit' => query['limit'],
        'only_media' => query['only_media'],
        'cursor' => query['cursor'],
        'status' => integer_or_nil(fields['status']),
        'duration_ms' => float_or_nil(fields['duration']),
        'view_ms' => float_or_nil(fields['view']),
        'db_ms' => float_or_nil(fields['db']),
        'allocations' => integer_or_nil(fields['allocations']),
        'bytes' => nil,
        'ua_class' => 'unknown',
        'hour' => hour_bucket(line),
      }
    end

    def fields_for(line)
      line.scan(/([a-z_]+)=(\S+)/).to_h
    end

    def timeline?(path)
      path.match?(TIMELINE)
    end

    def endpoint(path)
      path.include?('/timelines/list/') ? '/api/v1/timelines/list/:id' : '/api/v1/timelines/home'
    end

    def request_id(line)
      match = line.match(/\[(?<id>[0-9A-Za-z-]{8,})\]\s+\S+=/)
      match && match[:id]
    end

    def hour_bucket(line)
      stamp = line.match(/\[(\d{4}-\d{2}-\d{2}T\d{2})/)
      stamp && stamp[1]
    end

    def query_flags(path)
      query = path.split('?', 2)[1]
      return { 'compact' => 'unknown', 'limit' => 'unknown', 'only_media' => 'unknown', 'cursor' => 'unknown' } if query.nil?

      pairs = URI.decode_www_form(query).to_h
      cursors = %w(max_id since_id min_id).select { |key| pairs.key?(key) }
      {
        'compact' => pairs.key?('compact') ? bool_flag(pairs['compact']) : 'absent',
        'limit' => pairs.key?('limit') ? integer_or_nil(pairs['limit']) : 'absent',
        'only_media' => pairs.key?('only_media') ? bool_flag(pairs['only_media']) : 'absent',
        'cursor' => cursors.empty? ? 'none' : cursors.join('+'),
      }
    rescue ArgumentError
      { 'compact' => 'unknown', 'limit' => 'unknown', 'only_media' => 'unknown', 'cursor' => 'unknown' }
    end

    def bool_flag(value)
      return true if %w(true 1).include?(value)
      return false if %w(false 0).include?(value)

      'unknown'
    end

    def join_sidecar(events)
      rows = sidecar_rows
      report = { 'matched' => 0, 'unmatched_sidecar' => 0, 'duplicate_request_id' => 0, 'contradiction' => 0, 'coverage' => 0 }
      grouped = events.group_by { |event| event['request_id'] }
      sidecar_groups = rows.group_by { |row| row['request_id'] }
      sidecar_groups.each do |request_id, group|
        targets = request_id && grouped[request_id]
        if request_id.nil? || targets.nil? || targets.empty?
          report['unmatched_sidecar'] += group.size
        elsif targets.size > 1 || group.size > 1
          report['duplicate_request_id'] += 1
        elsif contradict?(targets.first, group.first)
          report['contradiction'] += 1
        else
          apply_sidecar(targets.first, group.first)
          report['matched'] += 1
        end
      end
      identified = events.count { |event| event['request_id'] }
      report['coverage'] = identified.zero? ? 0 : report['matched'].to_f / identified
      { events: events, report: report }
    end

    def contradict?(event, row)
      %w(compact limit cursor).any? do |key|
        row[key] && row[key] != 'unknown' && event[key] != 'unknown' && event[key] != row[key]
      end
    end

    def apply_sidecar(event, row)
      event['bytes'] = row['bytes']
      event['ua_class'] = row['ua_class'] if row['ua_class']
      event['hour'] ||= row['hour']
      %w(compact limit cursor).each do |key|
        event[key] = row[key] if event[key] == 'unknown' && row[key] && row[key] != 'unknown'
      end
    end

    def sidecar_rows
      return [] if @sidecar.strip.empty?

      @sidecar.each_line.filter_map do |line|
        fields = fields_for(line)
        next if fields['request_id'].blank?

        {
          'request_id' => fields['request_id'],
          'bytes' => integer_or_nil(fields['bytes']),
          'ua_class' => ua_class(fields['ua_class']),
          'compact' => fields.key?('compact') ? bool_flag(fields['compact']) : nil,
          'limit' => integer_or_nil(fields['limit']),
          'cursor' => fields['cursor'],
          'hour' => fields['hour'],
        }
      end
    end

    def ua_class(value)
      return 'unknown' if value.nil?

      %w(browser app bot other unknown).include?(value) ? value : 'unknown'
    end

    def groups(events)
      events.group_by { |event| event.slice('endpoint', 'compact', 'limit', 'only_media', 'cursor', 'status', 'hour', 'ua_class') }.map do |key, rows|
        key.merge(
          'count' => rows.size,
          'duration_ms' => Statistics.summarize(rows.map { |row| row['duration_ms'] }),
          'view_ms' => Statistics.summarize(rows.map { |row| row['view_ms'] }),
          'db_ms' => Statistics.summarize(rows.map { |row| row['db_ms'] }),
          'allocations' => Statistics.summarize(rows.map { |row| row['allocations'] }),
          'bytes' => Statistics.summarize(rows.map { |row| row['bytes'] })
        )
      end
    end

    def integer_or_nil(value)
      return nil if value.nil? || value == ''

      Integer(value, 10)
    rescue ArgumentError, TypeError
      nil
    end

    def float_or_nil(value)
      return nil if value.nil?

      Float(value)
    rescue ArgumentError, TypeError
      nil
    end
  end
end
