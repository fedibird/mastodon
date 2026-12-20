# frozen_string_literal: true

module CompactRestBenchmark
  module SessionSamples
    include SessionSupport

    def run_serializer(page, mode, phase, pair, order_name)
      records = @rendering.load(page)
      @counter.enable
      text, metrics = @instrument.measure do
        ActiveRecord::Base.connection.clear_query_cache
        ActiveRecord::Base.cache { @rendering.render(mode, records) }
      end
      json = parse_json(text)
      metrics = metrics.merge(byte_metrics(text)).merge(serializer_counts).merge(requests: nil)
      failure = serializer_failure(records, json, page, mode)
      record_sample(page: page, layer: 'serializer', mode: mode, phase: phase, pair: pair, order_name: order_name, success: failure.nil?, failure: failure, metrics: metrics, primary_count: records.size)
      { 'json' => json, 'ok' => failure.nil? }
    rescue StandardError => e
      record_sample(page: page, layer: 'serializer', mode: mode, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
      nil
    ensure
      @counter.disable
    end

    def run_http(page, mode, phase, pair, order_name)
      captured, metrics = @instrument.measure { @http.timeline(page, compact: mode == :compact) }
      json = parse_json(captured['body'])
      failure = http_failure(captured, json, page, mode)
      metrics = metrics.merge(byte_metrics(captured['body'])).merge(requests: 1)
      record_sample(page: page, layer: 'http_timeline', mode: mode, phase: phase, pair: pair, order_name: order_name, success: failure.nil?, failure: failure, metrics: metrics, primary_count: json && Envelope.primary_ids(json, mode)&.size)
      { 'json' => json, 'ok' => failure.nil?, 'status' => captured['status'], 'link_header' => captured['link_header'] }
    rescue StandardError => e
      record_sample(page: page, layer: 'http_timeline', mode: mode, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
      nil
    end

    def run_relationships(page, http, phase, pair, order_name)
      return unless http && http['ok']

      ids = relationship_ids(http['json'])
      return record_measured_zero(page, phase, pair, order_name) if ids && ids.empty?
      return record_sample(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: false, failure: { 'kind' => 'relationship_expectation_unavailable' }, metrics: {}, primary_count: nil) if ids.nil?

      captured, metrics = @instrument.measure { @http.relationships(ids) }
      json = parse_json(captured['body'])
      failure = relationship_failure(captured, json, ids)
      metrics = metrics.merge(byte_metrics(captured['body'])).merge(requests: 1)
      record_sample(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: failure.nil?, failure: failure, metrics: metrics, primary_count: ids.size)
      remember_relationship(page, pair, json) if failure.nil?
    rescue StandardError => e
      record_sample(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
    end

    def compare_http(page, captured, pair)
      compare_pagination(page, captured)
      assign_comparison(page, captured, 'http_timeline', pair)
    end

    def compare_serializer(page, captured, pair)
      assign_comparison(page, captured, 'serializer', pair)
    end

    def remember_deflater(page)
      nested = @http.deflater(page, compact: false)
      stop_for_probe(nested)
      compact = @stop ? nil : @http.deflater(page, compact: true)
      stop_for_probe(compact) if compact
      @notes[page.name]['rack_deflater'] = {
        'nested' => probe_public(nested),
        'compact' => compact && probe_public(compact),
        'note' => 'Accept-Encoding gzip through Rack::Deflater in-process. Not nginx transfer size. Excluded from paired timings.',
      }
    rescue StandardError => e
      @notes[page.name]['rack_deflater'] = { 'error_class' => e.class.name }
      @stop = true
      @stop_reason ||= { 'kind' => 'exception', 'error_class' => e.class.name }
    end

    private

    def serializer_failure(records, json, page, mode)
      return { 'kind' => 'invalid_json' } if json.nil?

      shape = Envelope.problem(json, mode)
      return { 'kind' => 'invalid_shape', 'detail' => shape } if shape

      ids = records.map { |status| status.id.to_s }
      return { 'kind' => 'count_mismatch' } unless ids == page.expected_ids && Envelope.primary_ids(json, mode) == page.expected_ids

      nil
    end

    def http_failure(captured, json, page, mode)
      status = captured['status']
      return stop_failure('rate_limited', status) if status == 429
      return stop_failure('partial_206', status) if status == 206
      return stop_failure('http_status', status) unless status == 200
      return { 'kind' => 'invalid_json' } if json.nil?

      shape = Envelope.problem(json, mode)
      return { 'kind' => 'invalid_shape', 'detail' => shape } if shape
      return { 'kind' => 'count_mismatch', 'http_status' => 200 } unless Envelope.primary_ids(json, mode) == page.expected_ids

      nil
    end

    def relationship_failure(captured, json, expected_ids)
      status = captured['status']
      return stop_failure('rate_limited', status) if status == 429
      return stop_failure('partial_206', status) if status == 206
      return stop_failure('http_status', status) unless status == 200
      return { 'kind' => 'invalid_json' } if json.nil?

      shape = Envelope.relationship_problem(json, expected_ids)
      return { 'kind' => 'invalid_shape', 'detail' => shape } if shape

      nil
    end

    def stop_failure(kind, status)
      @stop = true
      @stop_reason ||= { 'kind' => kind, 'http_status' => status }
      { 'kind' => kind, 'http_status' => status }
    end

    def stop_for_probe(result)
      return if result.nil? || result['status'] == 200

      kind = if result['status'] == 429
               'rate_limited'
             elsif result['status'] == 206
               'partial_206'
             else
               'http_status'
             end
      stop_failure(kind, result['status'])
    end

    def record_measured_zero(page, phase, pair, order_name)
      @notes[page.name]['relationship_get'] = 'measured_zero'
      record_sample(
        page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name,
        success: true, failure: nil, primary_count: 0,
        metrics: { requests: 0, wall_ms: 0, sql_count: 0, raw_bytes: 0, gzip_bytes: 0, allocations: 0, redis_command_count: 0, additional_request_cost: 'measured_zero' }
      )
    end

    def record_sample(**attrs)
      page = attrs[:page]
      layer = attrs.fetch(:layer)
      pair = attrs.fetch(:pair)
      @samples << {
        'case' => page&.name,
        'layer' => layer,
        'mode' => attrs.fetch(:mode).to_s,
        'phase' => attrs.fetch(:phase),
        'pair' => pair,
        'order' => attrs.fetch(:order_name),
        'ok' => attrs.fetch(:success),
        'cohort' => layer == 'http_relationships' ? cohort_for(page, pair) : nil,
        'relationship_fields_match' => layer == 'http_relationships' ? true : nil,
        'failure' => attrs[:failure],
        'primary_count' => attrs[:primary_count],
        'metrics' => stringify(attrs.fetch(:metrics)),
      }
    end
  end
end
