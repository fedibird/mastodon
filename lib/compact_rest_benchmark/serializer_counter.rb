# frozen_string_literal: true

module CompactRestBenchmark
  # Counts serializer constructions for one explicit measurement. The wrapper
  # exists only while a benchmark sample is running.
  class SerializerCounter
    TARGETS = [
      'REST::StatusSerializer',
      'REST::NestedQuoteSerializer',
      'REST::AccountSerializer',
      'REST::RelationshipSerializer',
    ].freeze

    def initialize
      @counts = Hash.new(0)
      @originals = []
    end

    def counts
      @counts.dup
    end

    def enable
      @counts.clear
      @originals = TARGETS.filter_map { |name| wrap(name.constantize) }
    end

    def disable
      @originals.each do |klass, original|
        klass.define_singleton_method(:new, original)
      end
      @originals = []
    end

    private

    def wrap(klass)
      original = klass.method(:new)
      counter = @counts
      name = klass.name
      klass.define_singleton_method(:new) do |*args, **kwargs, &block|
        counter[name] += 1
        kwargs.empty? ? original.call(*args, &block) : original.call(*args, **kwargs, &block)
      end
      [klass, original]
    end
  end
end
