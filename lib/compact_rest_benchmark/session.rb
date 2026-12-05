# frozen_string_literal: true

module CompactRestBenchmark
  # AB/BA HTTP samples are finished before serializer samples, so serializer
  # work does not warm the HTTP comparison. Cache state is not isolated:
  # first_pass is uncontrolled and is not reported as cold.
  class Session
    include SessionSamples

    def initialize(viewer, token, pairs:, warmup:)
      @viewer = viewer
      @rendering = Rendering.new(viewer)
      @http = HttpProbe.new(token)
      @instrument = Instrumentation.new
      @counter = SerializerCounter.new
      @pairs = pairs
      @warmup = warmup
      @samples = []
      @notes = {}
      @held = []
      @relationship_rows = {}
      @stop = false
      @stop_reason = nil
    end

    attr_reader :samples, :notes, :stop, :stop_reason

    def record_setup_failure(name, exception)
      record_failure(name, 'fixture', 'exception', exception.class.name)
    end

    def run(page)
      @notes[page.name] = base_note(page)
      return record_shortfall(page) unless page.feed_matches_inserts

      run_http_pair(page, [:nested, :compact], 'first_pass', 0)
      run_http_pair(page, [:compact, :nested], 'first_pass', 1) unless @stop
      @warmup.times do |index|
        break if @stop

        run_http_pair(page, order_for(index), 'warmup', index)
      end
      @pairs.times do |index|
        break if @stop

        run_http_pair(page, order_for(index), 'warm', index)
      end
      measure_held_relationships unless @stop
      run_serializer_rounds(page) unless @stop
      remember_deflater(page) unless @stop
    end

    private

    def record_shortfall(page)
      @notes[page.name]['feed_matches_inserts'] = false
      @notes[page.name]['expected_count'] = page.expected_ids.size
      @notes[page.name]['feed_count'] = page.feed_ids.size
      record_failure(page.name, 'fixture', 'fixture_shortfall', nil)
    end

    def record_failure(name, layer, kind, error_class)
      @samples << {
        'case' => name,
        'layer' => layer,
        'mode' => 'nested',
        'phase' => 'setup',
        'pair' => 'setup',
        'order' => 'ab',
        'ok' => false,
        'cohort' => 'unpaired',
        'failure' => { 'kind' => kind, 'error_class' => error_class }.compact,
        'primary_count' => nil,
        'metrics' => {},
      }
    end

    def order_for(index)
      index.even? ? [:nested, :compact] : [:compact, :nested]
    end

    def order_name(order)
      order == [:nested, :compact] ? 'ab' : 'ba'
    end

    def run_http_pair(page, order, phase, index)
      pair = "#{phase}-#{index}"
      captured = {}
      order.each do |mode|
        break if @stop

        captured[mode] = run_http(page, mode, phase, pair, order_name(order))
      end
      compare_http(page, captured, pair)
      hold_nested(page, phase, pair, order, captured[:nested])
    end

    def hold_nested(page, phase, pair, order, nested)
      return unless phase == 'warm' && nested && nested['ok']

      @held << { page: page, phase: phase, pair: pair, order_name: order_name(order), json: nested['json'] }
    end

    def measure_held_relationships
      @held.each do |item|
        break if @stop

        run_relationships(item[:page], { 'ok' => true, 'json' => item[:json] }, item[:phase], item[:pair], item[:order_name])
      end
      @held.clear
    end

    def run_serializer_rounds(page)
      @warmup.times do |index|
        break if @stop

        run_serializer_pair(page, order_for(index), 'warmup', index)
      end
      @pairs.times do |index|
        break if @stop

        run_serializer_pair(page, order_for(index), 'warm', index)
      end
    end

    def run_serializer_pair(page, order, phase, index)
      pair = "#{phase}-serializer-#{index}"
      captured = {}
      order.each do |mode|
        break if @stop

        captured[mode] = run_serializer(page, mode, phase, pair, order_name(order))
      end
      compare_serializer(page, captured, pair)
    end

    def base_note(page)
      {
        'fixture_count' => page.expected_ids.size,
        'endpoint' => page.endpoint.to_s,
        'limit' => page.limit,
        'only_media' => page.only_media,
        'cursor' => cursor_label(page),
        'fetch_shape' => page.since_id.present? ? 'since_id_delta' : 'head_or_max_id',
        'feed_matches_inserts' => page.feed_matches_inserts,
        'cold' => 'unmeasured',
        'first_pass' => 'cache_uncontrolled',
        'equivalence' => { 'serializer' => tally, 'http_timeline' => tally },
        'relationships' => nil,
        'pagination' => { 'equal' => 0, 'unequal' => 0, 'difference_kinds' => [] },
        'rack_deflater' => nil,
      }
    end

    def cursor_label(page)
      kinds = []
      kinds << 'max_id' if page.max_id.present?
      kinds << 'since_id' if page.since_id.present?
      kinds.empty? ? 'none' : kinds.join('+')
    end

    def tally
      { 'compared_pairs' => 0, 'equivalent_pairs' => 0, 'inequivalent_pairs' => 0, 'unpaired' => 0, 'mismatch_fields' => {} }
    end
  end
end
