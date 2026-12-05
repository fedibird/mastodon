# frozen_string_literal: true

module CompactRestBenchmark
  # Runs AB/BA samples for one process. Payloads are discarded after comparison.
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
      @stop = false
    end

    attr_reader :samples, :notes, :stop

    def record_setup_failure(name, exception)
      @samples << {
        'case' => name,
        'layer' => 'fixture',
        'mode' => 'nested',
        'phase' => 'setup',
        'pair' => 'setup',
        'order' => 'ab',
        'ok' => false,
        'failure' => {
          'kind' => 'exception',
          'error_class' => exception.class.name,
          'message' => exception.message.to_s.gsub(/'[^']*'/, "'redacted'").slice(0, 180),
        },
        'primary_count' => nil,
        'metrics' => {},
      }
    end

    def run(page)
      @notes[page.name] = base_note(page)
      cold_orders.each_with_index { |order, index| run_pair(page, order, 'cold', index) }
      @warmup.times do |index|
        break if @stop

        run_pair(page, order_for(index), 'warmup', index)
      end
      @pairs.times do |index|
        break if @stop

        run_pair(page, order_for(index), 'warm', index)
      end
      remember_deflater(page) unless @stop
    end

    private

    def cold_orders
      [[:nested, :compact], [:compact, :nested]]
    end

    def order_for(index)
      index.even? ? [:nested, :compact] : [:compact, :nested]
    end

    def order_name(order)
      order == [:nested, :compact] ? 'ab' : 'ba'
    end

    def run_pair(page, order, phase, index)
      pair = "#{phase}-#{index}"
      captured = {}
      order.each do |mode|
        break if @stop

        captured[mode] = run_mode(page, mode, phase, pair, order_name(order))
      end
      remember_equivalence(page, captured)
    end

    def run_mode(page, mode, phase, pair, order_name)
      rendered = run_serializer(page, mode, phase, pair, order_name)
      http = run_http(page, mode, phase, pair, order_name)
      run_relationships(page, http, phase, pair, order_name) if mode == :nested
      { 'serializer' => rendered, 'http' => http }
    end

    def base_note(page)
      {
        'fixture_count' => page.expected_ids.size,
        'endpoint' => page.endpoint.to_s,
        'limit' => page.limit,
        'only_media' => page.only_media,
        'cursor' => page.max_id.present? ? 'max_id' : 'none',
        'equivalence' => nil,
        'relationships' => nil,
        'pagination' => nil,
        'rack_deflater' => nil,
      }
    end
  end
end
