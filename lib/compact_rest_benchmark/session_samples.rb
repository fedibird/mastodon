# frozen_string_literal: true

module CompactRestBenchmark
  module SessionSamples
    def run_serializer(page, mode, phase, pair, order_name)
      records = @rendering.load(page)
      @counter.enable
      rendered, metrics = @instrument.measure do
        ActiveRecord::Base.connection.clear_query_cache
        ActiveRecord::Base.cache { @rendering.render(mode, records) }
      end
      finish_serializer({ page: page, mode: mode, phase: phase, pair: pair, order_name: order_name }, records, rendered, metrics)
    rescue StandardError => e
      record(page: page, layer: 'serializer', mode: mode, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
      nil
    ensure
      @counter.disable
    end

    def run_http(page, mode, phase, pair, order_name)
      captured, metrics = @instrument.measure { @http.timeline(page, compact: mode == :compact) }
      json = parse_json(captured['body'])
      failure = http_failure(captured, json, page, mode)
      @stop = true if failure && failure['kind'] == 'rate_limited'
      record(page: page, layer: 'http_timeline', mode: mode, phase: phase, pair: pair, order_name: order_name, success: failure.nil?, failure: failure, metrics: metrics.merge(byte_metrics(captured['body'])), primary_count: json && primary_ids(json, mode).size)
      { 'json' => json, 'status' => captured['status'], 'link_rels' => captured['link_rels'], 'ok' => failure.nil? }
    rescue StandardError => e
      record(page: page, layer: 'http_timeline', mode: mode, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
      nil
    end

    def run_relationships(page, http, phase, pair, order_name)
      return unless http && http['ok']

      ids = relationship_ids(http['json'])
      return record_empty_relationships(page, phase, pair, order_name) if ids.empty?

      captured, metrics = @instrument.measure { @http.relationships(ids) }
      json = parse_json(captured['body'])
      failure = relationship_failure(captured, json)
      @stop = true if failure && failure['kind'] == 'rate_limited'
      record(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: failure.nil?, failure: failure, metrics: metrics.merge(byte_metrics(captured['body'])), primary_count: ids.size)
      http['relationship_json'] = json if failure.nil?
    rescue StandardError => e
      record(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: false, failure: error_failure(e), metrics: {}, primary_count: nil)
    end

    def remember_equivalence(page, captured)
      note = @notes[page.name]
      note['pagination'] ||= pagination(captured)
      return if note['equivalence']

      nested = payload(captured[:nested])
      compact = payload(captured[:compact])
      return if nested.nil? || compact.nil?

      note['equivalence'] = Equivalence.compare(nested, compact)
      remember_relationships(note, compact, captured[:nested])
    end

    def remember_deflater(page)
      @notes[page.name]['rack_deflater'] = {
        'nested' => @http.deflater(page, compact: false),
        'compact' => @http.deflater(page, compact: true),
        'note' => 'Accept-Encoding gzip through Rack::Deflater in-process. Not nginx transfer size. Excluded from paired timings.',
      }
    rescue StandardError => e
      @notes[page.name]['rack_deflater'] = { 'error_class' => e.class.name }
    end

    private

    def finish_serializer(context, records, rendered, metrics)
      page = context.fetch(:page)
      ids = records.map { |status| status.id.to_s }
      failure = ids == page.expected_ids ? nil : { 'kind' => 'count_mismatch' }
      record(
        page: page, layer: 'serializer', mode: context.fetch(:mode), phase: context.fetch(:phase),
        pair: context.fetch(:pair), order_name: context.fetch(:order_name),
        success: failure.nil?, failure: failure, metrics: metrics.merge(byte_metrics(rendered['text'])).merge(serializer_counts),
        primary_count: ids.size
      )
      rendered
    end

    def record_empty_relationships(page, phase, pair, order_name)
      @notes[page.name]['relationship_get'] = 'not_issued_no_account_ids'
      record(page: page, layer: 'http_relationships', mode: :nested, phase: phase, pair: pair, order_name: order_name, success: true, failure: nil, metrics: { 'requests' => 0 }, primary_count: 0)
    end

    def record(**attrs)
      @samples << {
        'case' => attrs.fetch(:page).name,
        'layer' => attrs.fetch(:layer),
        'mode' => attrs.fetch(:mode).to_s,
        'phase' => attrs.fetch(:phase),
        'pair' => attrs.fetch(:pair),
        'order' => attrs.fetch(:order_name),
        'ok' => attrs.fetch(:success),
        'failure' => attrs[:failure],
        'primary_count' => attrs[:primary_count],
        'metrics' => stringify(attrs.fetch(:metrics)),
      }
    end

    def http_failure(captured, json, page, mode)
      return { 'kind' => 'rate_limited', 'http_status' => 429 } if captured['status'] == 429
      return { 'kind' => 'partial_206', 'http_status' => 206 } if captured['status'] == 206
      return { 'kind' => 'http_status', 'http_status' => captured['status'] } unless captured['status'] == 200
      return { 'kind' => 'invalid_json' } if json.nil?
      return { 'kind' => 'count_mismatch', 'http_status' => 200 } unless primary_ids(json, mode) == page.expected_ids

      nil
    end

    def relationship_failure(captured, json)
      return { 'kind' => 'rate_limited', 'http_status' => 429 } if captured['status'] == 429
      return { 'kind' => 'http_status', 'http_status' => captured['status'] } unless captured['status'] == 200
      return { 'kind' => 'invalid_json' } if json.nil?

      nil
    end

    def payload(side)
      return nil unless side

      http = side['http']
      return http['json'] if http && http['ok']

      side['serializer'] && side['serializer']['json']
    end

    def pagination(captured)
      {
        'nested_status' => captured.dig(:nested, 'http', 'status'),
        'nested_link_rels' => captured.dig(:nested, 'http', 'link_rels'),
        'compact_status' => captured.dig(:compact, 'http', 'status'),
        'compact_link_rels' => captured.dig(:compact, 'http', 'link_rels'),
      }
    end

    def remember_relationships(note, compact, nested_side)
      rows = nested_side && nested_side['http'] && nested_side['http']['relationship_json']
      return if rows.nil? || !compact.is_a?(Hash)

      note['relationships'] = Equivalence.compare_relationships(compact['relationships'], rows)
    end

    def primary_ids(json, mode)
      rows = mode == :compact ? json['statuses'] : json
      Array(rows).filter_map { |row| row['id'].to_s if row.is_a?(Hash) }
    end

    def relationship_ids(json)
      Array(json).flat_map do |status|
        source = status['reblog'].is_a?(Hash) ? status['reblog'] : status
        [source.dig('account', 'id'), source.dig('quote', 'account', 'id')]
      end.compact.uniq
    end

    def serializer_counts
      counts = @counter.counts
      {
        status_serializer_count: counts['REST::StatusSerializer'] || 0,
        nested_quote_serializer_count: counts['REST::NestedQuoteSerializer'] || 0,
        account_serializer_count: counts['REST::AccountSerializer'] || 0,
        relationship_serializer_count: counts['REST::RelationshipSerializer'] || 0,
      }
    end

    def byte_metrics(text)
      return { raw_bytes: nil, gzip_bytes: nil } if text.nil?

      { raw_bytes: text.bytesize, gzip_bytes: Zlib.gzip(text).bytesize }
    end

    def parse_json(body)
      JSON.parse(body)
    rescue JSON::ParserError, TypeError
      nil
    end

    def stringify(metrics)
      metrics.transform_keys(&:to_s)
    end

    def error_failure(exception)
      { 'kind' => 'exception', 'error_class' => exception.class.name, 'message' => redact(exception.message) }
    end

    def redact(message)
      message.to_s.gsub(/Bearer\s+\S+/i, 'Bearer redacted').gsub(/'[^']*'/, "'redacted'").slice(0, 180)
    end
  end
end
